import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createGitHubInstallationReaders, GitHubApiReadError } from './github-installation-readers.mjs';

const now = Date.parse('2026-12-18T12:00:00Z');
const installationId = 81;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const base = 'https://api.github.test';

function response(value, status = 200, headers = {}) {
  return new Response(value === null ? null : JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeReaders(fetchImpl, overrides = {}) {
  return createGitHubInstallationReaders({
    appId: 12345,
    privateKey: privatePem,
    fetchImpl,
    apiBase: base,
    now: () => now,
    ...overrides,
  });
}

function decodedJwt(token) {
  const [headerPart, payloadPart, signaturePart] = token.split('.');
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  return { header, payload, signaturePart, unsigned: `${headerPart}.${payloadPart}` };
}

function installationResponse(changes = {}) {
  return {
    id: installationId,
    repository_selection: 'selected',
    suspended_at: null,
    target_type: 'Organization',
    target_id: 555,
    ...changes,
  };
}

function privateRepository(id) {
  return { id, private: true, archived: false, fork: false, full_name: `org/repo-${id}` };
}

test('reads selected installation and paginates its repository metadata with a metadata-only token', async () => {
  const calls = [];
  const repoList = Array.from({ length: 101 }, (_, index) => privateRepository(index + 1));
  const readers = makeReaders(async (url, options) => {
    calls.push({ url: new URL(url), options });
    if (new URL(url).pathname === `/app/installations/${installationId}`) {
      return response(installationResponse());
    }
    if (new URL(url).pathname === `/app/installations/${installationId}/access_tokens`) {
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { permissions: { metadata: 'read' } });
      assert.equal(options.headers.authorization.startsWith('Bearer '), true);
      return response({
        token: 'ghs_transient_secret_token_value',
        expires_at: new Date(now + 60 * 60_000).toISOString(),
        repository_selection: 'selected',
        permissions: { metadata: 'read' },
      });
    }
    assert.equal(new URL(url).pathname, '/installation/repositories');
    const page = Number(new URL(url).searchParams.get('page'));
    assert.equal(new URL(url).searchParams.get('per_page'), '100');
    assert.equal(options.headers.authorization, 'Bearer ghs_transient_secret_token_value');
    const rows = page === 1 ? repoList.slice(0, 100) : repoList.slice(100);
    return response({ total_count: 101, repositories: rows });
  });

  const installation = await readers.readInstallation(installationId);
  assert.deepEqual(installation, {
    id: installationId,
    repository_selection: 'selected',
    suspended_at: null,
    target_type: 'Organization',
    target_id: 555,
  });
  const page = await readers.listInstallationRepositories(installationId);
  assert.equal(page.complete, true);
  assert.equal(page.repositories.length, 101);
  assert.equal(page.repositories[100].id, 101);
  assert.equal(Object.hasOwn(page, 'token'), false);
  assert.equal(JSON.stringify(page).includes('ghs_transient_secret_token_value'), false);

  const jwtCall = calls[0];
  const jwt = jwtCall.options.headers.authorization.slice('Bearer '.length);
  const { header, payload, signaturePart, unsigned } = decodedJwt(jwt);
  const { verify } = await import('node:crypto');
  assert.deepEqual(header, { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(payload, { iat: now / 1000 - 60, exp: now / 1000 + 480, iss: '12345' });
  assert.equal(verify('RSA-SHA256', Buffer.from(unsigned), publicKey, Buffer.from(signaturePart, 'base64url')), true);
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.equal(call.options.redirect, 'manual');
    assert.equal(call.options.headers['x-github-api-version'], '2022-11-28');
  }
});

test('rejects all-repository, over-permissioned or long-lived metadata token responses', async () => {
  for (const tokenResponse of [
    { repository_selection: 'all', permissions: { metadata: 'read' } },
    { repository_selection: 'selected', permissions: { metadata: 'read', contents: 'read' } },
  ]) {
    const readers = makeReaders(async (url) => {
      if (new URL(url).pathname.endsWith('/access_tokens')) {
        return response({ token: 'ghs_transient_secret_token_value', expires_at: new Date(now + 60 * 60_000).toISOString(), ...tokenResponse });
      }
      return response({ total_count: 0, repositories: [] });
    });
    await assert.rejects(readers.listInstallationRepositories(installationId), (error) =>
      error instanceof GitHubApiReadError && error.code === 'metadata_token_scope_invalid');
  }

  const longLived = makeReaders(async (url) => {
    if (new URL(url).pathname.endsWith('/access_tokens')) {
      return response({ token: 'ghs_transient_secret_token_value', expires_at: new Date(now + 2 * 60 * 60_000).toISOString(), repository_selection: 'selected', permissions: { metadata: 'read' } });
    }
    return response({ total_count: 0, repositories: [] });
  });
  await assert.rejects(longLived.listInstallationRepositories(installationId), (error) =>
    error instanceof GitHubApiReadError && error.code === 'metadata_token_expiry_invalid');
});

test('creates a short-lived contents-read token restricted to exactly one selected private repo', async () => {
  const calls = [];
  const readers = makeReaders(async (url, options) => {
    calls.push({ url: new URL(url), options });
    return response({
      token: 'ghs_exact_repository_contents_read_token',
      expires_at: new Date(now + 60 * 60_000).toISOString(),
      repository_selection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      repositories: [{ id: 441, private: true }],
    });
  });
  const result = await readers.createContentsReadToken(installationId, 441);
  assert.deepEqual(result, {
    token: 'ghs_exact_repository_contents_read_token',
    expiresAt: new Date(now + 60 * 60_000).toISOString(),
    repositoryId: 441,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, `/app/installations/${installationId}/access_tokens`);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    repository_ids: [441],
    permissions: { contents: 'read' },
  });
});

test('creates a Check Runs token restricted to checks write and metadata read for exactly one repo', async () => {
  const calls = [];
  const readers = makeReaders(async (url, options) => {
    calls.push({ url: new URL(url), options });
    return response({
      token: 'ghs_exact_repository_checks_write_token',
      expires_at: new Date(now + 60 * 60_000).toISOString(),
      repository_selection: 'selected',
      permissions: { checks: 'write', metadata: 'read' },
      repositories: [{ id: 441, private: true }],
    });
  });
  const result = await readers.createCheckWriteToken(installationId, 441);
  assert.deepEqual(result, {
    token: 'ghs_exact_repository_checks_write_token',
    expiresAt: now + 60 * 60_000,
    repositorySelection: 'selected',
    repositoryIds: [441],
    permissions: { checks: 'write', metadata: 'read' },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    repository_ids: [441],
    permissions: { checks: 'write', metadata: 'read' },
  });
});

test('rejects broader Check Runs token scopes, other repositories, and long expiry', async () => {
  const cases = [
    [{ repository_selection: 'all' }, 'check_token_scope_invalid'],
    [{ permissions: { checks: 'write', metadata: 'read', contents: 'read' } }, 'check_token_scope_invalid'],
    [{ permissions: { checks: 'write', metadata: 'write' } }, 'check_token_scope_invalid'],
    [{ repositories: [{ id: 442 }] }, 'check_token_scope_invalid'],
    [{ repositories: [{ id: 441 }, { id: 442 }] }, 'check_token_scope_invalid'],
    [{ expires_at: new Date(now + 80 * 60_000).toISOString() }, 'check_token_expiry_invalid'],
  ];
  for (const [changes, code] of cases) {
    const readers = makeReaders(async () => response({
      token: 'ghs_exact_repository_checks_write_token',
      expires_at: new Date(now + 60 * 60_000).toISOString(),
      repository_selection: 'selected',
      permissions: { checks: 'write', metadata: 'read' },
      repositories: [{ id: 441 }],
      ...changes,
    }));
    await assert.rejects(readers.createCheckWriteToken(installationId, 441), (error) => error.code === code);
  }
  const readers = makeReaders(async () => response({}));
  await assert.rejects(readers.createCheckWriteToken(0, 441), (error) => error.code === 'installation_id_invalid');
  await assert.rejects(readers.createCheckWriteToken(installationId, 0), (error) => error.code === 'repository_id_invalid');
});

test('rejects overbroad, mismatched, missing-repository and expired source tokens', async () => {
  const cases = [
    [{ repository_selection: 'all' }, 'contents_token_scope_invalid'],
    [{ permissions: { contents: 'write', metadata: 'read' } }, 'contents_token_scope_invalid'],
    [{ permissions: { contents: 'read', metadata: 'read', checks: 'write' } }, 'contents_token_scope_invalid'],
    [{ repositories: [{ id: 442 }] }, 'contents_token_scope_invalid'],
    [{ repositories: [{ id: 441 }, { id: 442 }] }, 'contents_token_scope_invalid'],
    [{ expires_at: new Date(now + 10_000).toISOString() }, 'installation_token_expiry_invalid'],
  ];
  for (const [changes, code] of cases) {
    const readers = makeReaders(async () => response({
      token: 'ghs_exact_repository_contents_read_token',
      expires_at: new Date(now + 60 * 60_000).toISOString(),
      repository_selection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      repositories: [{ id: 441 }],
      ...changes,
    }));
    await assert.rejects(readers.createContentsReadToken(installationId, 441), (error) => error.code === code);
  }
  const readers = makeReaders(async () => response({}));
  await assert.rejects(readers.createContentsReadToken(0, 441), (error) => error.code === 'installation_id_invalid');
  await assert.rejects(readers.createContentsReadToken(installationId, 0), (error) => error.code === 'repository_id_invalid');
});

test('fails closed on an installation that is all-repository, suspended, mismatched, or unavailable', async () => {
  const cases = [
    [{ repository_selection: 'all' }, 'installation_selection_invalid'],
    [{ id: 82 }, 'installation_selection_invalid'],
    [{ suspended_at: '2026-12-18T11:00:00Z' }, null],
  ];
  for (const [changes, expected] of cases) {
    const readers = makeReaders(async () => response(installationResponse(changes)));
    if (expected) {
      await assert.rejects(readers.readInstallation(installationId), (error) => error.code === expected);
    } else {
      assert.equal((await readers.readInstallation(installationId)).suspended_at, changes.suspended_at);
    }
  }

  const unavailable = makeReaders(async () => response({ message: 'do not expose this provider body' }, 503));
  await assert.rejects(unavailable.readInstallation(installationId), (error) => {
    assert.equal(error.code, 'github_api_status');
    assert.equal(error.status, 503);
    assert.equal(error.message.includes('do not expose'), false);
    return true;
  });
});

test('rejects redirects, invalid repository snapshots, and pagination races', async () => {
  const tokenPath = `/app/installations/${installationId}/access_tokens`;
  const goodToken = {
    token: 'ghs_transient_secret_token_value',
    expires_at: new Date(now + 60 * 60_000).toISOString(),
    repository_selection: 'selected',
    permissions: { metadata: 'read' },
  };
  const setup = async (listResponse) => makeReaders(async (url) => {
    const path = new URL(url).pathname;
    if (path === tokenPath) return response(goodToken);
    if (path === '/installation/repositories') return listResponse(url);
    throw new Error('unexpected request');
  }).listInstallationRepositories(installationId);

  await assert.rejects(setup(async () => new Response(null, { status: 302, headers: { location: 'https://attacker.invalid/' } })),
    (error) => error.code === 'github_api_redirect_rejected');
  await assert.rejects(setup(async () => response({ total_count: 1, repositories: [{ id: 0, private: true, archived: false, fork: false }] })),
    (error) => error.code === 'installation_repository_page_invalid');
  let page = 0;
  await assert.rejects(setup(async () => {
    page += 1;
    return response({ total_count: page === 1 ? 101 : 100, repositories: page === 1
      ? Array.from({ length: 100 }, (_, index) => privateRepository(index + 1))
      : [privateRepository(101)] });
  }), (error) => error.code === 'installation_repository_snapshot_changed');
});

test('validates API origin, key, IDs, pagination configuration, and bounded responses', async () => {
  assert.throws(() => makeReaders(async () => response({}), { apiBase: 'http://api.github.test' }), TypeError);
  assert.throws(() => createGitHubInstallationReaders({ appId: 0, privateKey: privatePem }), TypeError);
  assert.throws(() => createGitHubInstallationReaders({ appId: 1, privateKey: 'not a private key' }), TypeError);

  const readers = makeReaders(async () => response({ total_count: 1, repositories: [privateRepository(1)] }, 200, { 'content-length': String(2 * 1024 * 1024 + 1) }));
  await assert.rejects(readers.listInstallationRepositories(installationId), (error) => error.code === 'github_api_response_too_large');
  await assert.rejects(readers.readInstallation(0), (error) => error.code === 'installation_id_invalid');
});

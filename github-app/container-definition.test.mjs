import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dockerfile = readFileSync(new URL('../Dockerfile.github-app', import.meta.url), 'utf8');
const dockerignore = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8');
const defaultCompose = readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8');

test('the App image uses digest-pinned Node amd64, pinned Git, non-root and graceful stop', () => {
  assert.match(dockerfile, /^FROM node:24\.22\.1-bookworm-slim@sha256:[a-f0-9]{64}$/m);
  assert.match(dockerfile, /^ARG GIT_PACKAGE_VERSION=1:2\.39\.5-0\+deb12u3$/m);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, /^ENTRYPOINT \["node", "github-app\/host-entrypoint\.mjs"\]$/m);
});

test('App image context excludes local credentials, runtime data, tests and Git history', () => {
  for (const requiredPattern of [
    '.git', '.env', '.env.*', 'secrets/', '**/secrets/', 'backups/', 'data/', 'config/',
    '**/config/', '**/*.pem', '**/*.key', '**/*.dpapi', '**/*.sqlite*', '**/*.db', '**/*.test.mjs',
  ]) {
    assert.ok(dockerignore.split(/\r?\n/).includes(requiredPattern), `missing Docker ignore pattern: ${requiredPattern}`);
  }
});

test('App runtime is not added to the default Cheaply Git Compose startup', () => {
  assert.doesNotMatch(defaultCompose, /^\s{2}github-app:\s*$/m);
});

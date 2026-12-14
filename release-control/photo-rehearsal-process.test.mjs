import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPhotoRehearsalProcess } from './photo-rehearsal-process.mjs';

const commit = 'a'.repeat(40);
const hosting = 'fixture-hosting-token-value';
const hostingWriter = 'fixture-hosting-writer-token-value';
const evidence = 'fixture-evidence-token-value';
const observed = { verifiedCommit: commit, version: '0.3.20' };

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'photo-child-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout');
  const publisher = join(checkout, 'infra', 'photo-publisher');
  const path = {
    checkout, publisher, storeRoot: join(root, 'store'), verifiedInputs: join(root, 'inputs'),
    approvalPath: join(root, 'approval.json'),
    python: join(root, 'python.exe'), git: join(root, 'git.exe'), node: join(root, 'node.exe'),
  };
  await Promise.all([mkdir(publisher, { recursive: true }), mkdir(path.storeRoot), mkdir(path.verifiedInputs)]);
  await Promise.all([join(publisher, 'rehearse.py'), path.approvalPath, path.python, path.git, path.node]
    .map(file => writeFile(file, 'fixture')));
  const calls = [];
  const world = { dirty: '', ignored: '', commit, fail: false };
  const config = {
    ...path, commit,
    readHostingToken: async () => { calls.push('hosting'); return hosting; },
    readHostingWriteToken: async () => { calls.push('hosting-writer'); return hostingWriter; },
    readEvidenceToken: async () => { calls.push('evidence'); return evidence; },
    async execute(file, args, options) {
      calls.push({ file, args, options });
      if (file === path.git) {
        return { stdout: { 'rev-parse': world.commit, status: world.dirty, 'ls-files': world.ignored }[args[0]] };
      }
      if (world.fail) throw new Error(`fixture error carrying ${hosting}`);
      return { stdout: JSON.stringify(observed) };
    },
  };
  return { path, calls, world, config, store: join(path.storeRoot, `photo-${'b'.repeat(64)}`) };
}

test('stage checks the reviewed checkout and gives only its short-lived credentials to the shell-free child', async t => {
  const { config, path, store, calls } = await fixture(t);
  const run = await createPhotoRehearsalProcess(config);
  assert.deepEqual(await run({ action: 'stage', store, approvalPath: path.approvalPath }), observed);
  const gitCalls = calls.filter(value => value.file === path.git);
  assert.deepEqual(gitCalls.map(value => value.args[0]), ['rev-parse', 'status', 'ls-files']);
  assert.ok(gitCalls.every(value => !Object.keys(value.options.env).some(key => key.startsWith('CHEAPLY_'))));
  const python = calls.at(-1);
  assert.equal(python.file, path.python);
  assert.deepEqual(python.args.slice(0, 3), ['-I', '-B', '-c']);
  assert.deepEqual(python.args.slice(4), [
    join(path.publisher, 'rehearse.py'), 'stage', store, '--approval', path.approvalPath,
  ]);
  assert.ok(python.args.every(value => ![hosting, hostingWriter, evidence].some(token => value.includes(token))));
  assert.equal(python.options.env.CHEAPLY_PHOTO_FIREBASE_ACCESS_TOKEN, hostingWriter);
  assert.equal(python.options.env.CHEAPLY_GIT_PHOTO_EVIDENCE_TOKEN, evidence);
  assert.equal(python.options.env.CHEAPLY_PHOTO_VERIFIED_INPUTS, path.verifiedInputs);
  assert.equal(python.options.shell, undefined);
});

test('verification and rollback leave the evidence credential untouched and sanitize a lost response', async t => {
  const { config, path, store, calls, world } = await fixture(t);
  const run = await createPhotoRehearsalProcess(config);
  for (const action of ['verify-stage', 'rollback', 'verify-rollback']) {
    assert.deepEqual(await run({ action, store }), observed);
    const python = calls.at(-1);
    assert.deepEqual(python.args.slice(4), [join(path.publisher, 'rehearse.py'), action, store]);
    assert.equal(python.options.env.CHEAPLY_GIT_PHOTO_EVIDENCE_TOKEN, undefined);
    assert.equal(python.options.env.CHEAPLY_PHOTO_FIREBASE_ACCESS_TOKEN, action === 'rollback' ? hostingWriter : hosting);
  }
  assert.ok(!calls.includes('evidence'));
  world.fail = true;
  await assert.rejects(run({ action: 'verify-rollback', store }), {
    message: 'Photo rehearsal did not return a confirmed result',
  });
});

test('never obtains credentials for a wrong target, command, approval, or checkout', async t => {
  const { config, store, path, calls, world } = await fixture(t);
  const run = await createPhotoRehearsalProcess(config);
  for (const request of [
    { action: 'promote', store }, { action: 'stage', store, approvalPath: path.git },
    { action: 'verify-stage', store: path.checkout }, { action: 'rollback', store, approvalPath: path.approvalPath },
  ]) await assert.rejects(run(request), /exact protected Photo rehearsal command/);
  for (const state of [{ commit: 'c'.repeat(40) }, { dirty: ' M rehearsal.py' }, { ignored: 'unexpected.pyc' }]) {
    Object.assign(world, { commit, dirty: '', ignored: '' }, state);
    await assert.rejects(run({ action: 'verify-stage', store }), /differs from the reviewed source/);
  }
  assert.ok(calls.every(call => call.file === path.git));
});

test('a Hosting reader does not authorize a stage or restore', async t => {
  const { config, path, store, calls } = await fixture(t);
  const run = await createPhotoRehearsalProcess({ ...config, readHostingWriteToken: async () => { throw new Error('writer expired'); } });
  await assert.rejects(run({ action: 'stage', store, approvalPath: path.approvalPath }), /credentials are unavailable/);
  await assert.rejects(run({ action: 'rollback', store }), /credentials are unavailable/);
  assert.ok(calls.every(call => call.file === path.git));
  assert.deepEqual(await run({ action: 'verify-stage', store }), observed);
  assert.equal(calls.at(-1).options.env.CHEAPLY_PHOTO_FIREBASE_ACCESS_TOKEN, hosting);
});

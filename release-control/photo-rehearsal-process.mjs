import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';

const command = promisify(execFile);
const actions = new Set(['stage', 'verify-stage', 'rollback', 'verify-rollback']);
const requestDirectory = /^photo-[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const credentialPattern = /^[A-Za-z0-9._~-]{20,8192}$/;
const publisherDirectory = 'infra/photo-publisher';
const reviewedPaths = [publisherDirectory, 'scripts/fetch-models.mjs'];
const bootstrap = 'import runpy,sys; from pathlib import Path; entry=sys.argv.pop(1); sys.path.insert(0,str(Path(entry).parent)); runpy.run_path(entry,run_name="__main__")';

async function localPath(value, directory) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error('Photo rehearsal requires absolute host paths');
  const stat = await lstat(value);
  if (!(directory ? stat.isDirectory() : stat.isFile())) throw new Error('Photo rehearsal requires ordinary host files');
  return realpath(value);
}

async function credential(read) {
  let value;
  try { value = await read(); }
  catch { throw new Error('Photo rehearsal credentials are unavailable'); }
  if (typeof value !== 'string' || !credentialPattern.test(value)) {
    throw new Error('Photo rehearsal credentials are unavailable');
  }
  return value;
}

// Called only by the protected host worker after request admission and arming.
// The controller and Gitea Actions never start a process or receive credentials.
export async function createPhotoRehearsalProcess({
  checkout, commit, storeRoot, approvalPath, verifiedInputs, python, node, git,
  readHostingToken, readHostingWriteToken, readEvidenceToken, execute = command,
} = {}) {
  if (typeof commit !== 'string' || !commitPattern.test(commit) ||
      [readHostingToken, readHostingWriteToken, readEvidenceToken, execute].some(value => typeof value !== 'function')) {
    throw new Error('Photo rehearsal requires a pinned checkout and protected credential readers');
  }
  const [
    checkoutRoot, releaseRoot, approval, inputs, pythonFile, nodeFile, gitFile,
  ] = await Promise.all([
    localPath(checkout, true), localPath(storeRoot, true), localPath(approvalPath, false),
    localPath(verifiedInputs, true), localPath(python, false), localPath(node, false), localPath(git, false),
  ]);
  const entry = join(checkoutRoot, publisherDirectory, 'rehearse.py');
  if (await localPath(entry, false) !== entry) throw new Error('Photo rehearsal entry must stay in the reviewed checkout');
  const env = {
    ...Object.fromEntries(['SystemRoot', 'SystemDrive', 'WINDIR', 'TEMP', 'TMP']
      .filter(key => typeof process.env[key] === 'string').map(key => [key, process.env[key]])),
    PATH: [dirname(nodeFile), dirname(gitFile)].join(delimiter),
  };
  const options = { cwd: checkoutRoot, env, windowsHide: true, encoding: 'utf-8', maxBuffer: 128 * 1024 };

  async function gitOutput(args) {
    try { return (await execute(gitFile, args, { ...options, timeout: 30_000 })).stdout.trim(); }
    catch { throw new Error('Photo rehearsal could not verify its checkout'); }
  }

  return async function runReviewedRehearsal({ action, store, approvalPath: submittedApproval } = {}) {
    const name = typeof store === 'string' && isAbsolute(store) ? relative(releaseRoot, store) : '';
    if (!actions.has(action) || !requestDirectory.test(name) ||
        (action === 'stage' ? submittedApproval !== approval : submittedApproval !== undefined)) {
      throw new Error('Expected the exact protected Photo rehearsal command');
    }
    if (await gitOutput(['rev-parse', '--verify', 'HEAD']) !== commit ||
        await gitOutput(['status', '--porcelain', '--untracked-files=all', '--', ...reviewedPaths]) ||
        await gitOutput(['ls-files', '--others', '--ignored', '--exclude-standard', '--', ...reviewedPaths])) {
      throw new Error('Photo rehearsal checkout differs from the reviewed source');
    }
    const args = ['-I', '-B', '-c', bootstrap, entry, action, join(releaseRoot, name)];
    const mutates = action === 'stage' || action === 'rollback';
    const childEnv = { ...env, CHEAPLY_PHOTO_FIREBASE_ACCESS_TOKEN: await credential(mutates ? readHostingWriteToken : readHostingToken) };
    if (action === 'stage') {
      args.push('--approval', approval);
      childEnv.CHEAPLY_GIT_PHOTO_EVIDENCE_TOKEN = await credential(readEvidenceToken);
      childEnv.CHEAPLY_PHOTO_VERIFIED_INPUTS = inputs;
    }
    try {
      const { stdout } = await execute(pythonFile, args, { ...options, env: childEnv, timeout: 20 * 60_000 });
      return JSON.parse(stdout);
    } catch { throw new Error('Photo rehearsal did not return a confirmed result'); }
  };
}

import { request } from 'node:https';

const channel = 'sites/cheaply-pdf-preview/channels/r730-signed';
const projectNumber = '335982786296';
const previewUrl = 'https://cheaply-pdf-preview--r730-signed-1341tztf.web.app';
const endpoint = new URL(`https://firebasehosting.googleapis.com/v1beta1/${channel}`);
const releaseName = /^sites\/cheaply-pdf-preview\/(?:channels\/r730-signed\/)?releases\/[1-9][0-9]{0,20}$/;
const hostingVersion = /^sites\/cheaply-pdf-preview\/versions\/[a-f0-9]{16}$/;
const rollbackMessage = /^Cheaply PDF rollback [a-f0-9]{32}$/;
const tokenFormat = /^[A-Za-z0-9._~-]{20,8192}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const limit = 128 * 1024;
const unavailable = () => new Error('Verified PDF Hosting rollback readback is unavailable');

async function fetchChannel(token, signal) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const call = request(endpoint, { method: 'GET', family: 4, signal,
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}`,
      'Cache-Control': 'no-cache', 'x-goog-user-project': projectNumber },
  }, response => {
    if (response.statusCode !== 200 || !/^application\/json(?:;.*)?$/i.test(response.headers['content-type'] ?? '')) {
      response.destroy();
      reject(unavailable());
      return;
    }
    resolve(response);
  });
  call.once('error', () => reject(unavailable()));
  call.end();
  const response = await promise;
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > limit) throw unavailable();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

// The protected host provides a short-lived read credential for the isolated
// PDF staging project. The endpoint and request method are fixed here.
export function createPdfPreviewHostingReader({ readToken, readChannel = fetchChannel, now = Date.now } = {}) {
  if ([readToken, readChannel, now].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Expected a protected PDF Hosting token reader and clock');
  }
  return async function readPdfPreviewHosting(scope) {
    if (scope?.projectNumber !== projectNumber || scope.channel !== channel || scope.origin !== previewUrl) {
      throw unavailable();
    }
    try {
      const token = await readToken();
      if (typeof token !== 'string' || !tokenFormat.test(token)) throw unavailable();
      const response = await readChannel(token, AbortSignal.timeout(12_000));
      const release = response?.release;
      if (response?.name !== channel || ![previewUrl, `${previewUrl}/`].includes(response.url) ||
          !timestamp.test(response.expireTime ?? '') || !(Date.parse(response.expireTime) > now()) ||
          !['DEPLOY', 'ROLLBACK'].includes(release?.type) ||
          !releaseName.test(release?.name ?? '') || !hostingVersion.test(release?.version?.name ?? '') ||
          release.version.status !== 'FINALIZED' || !rollbackMessage.test(release.message ?? '')) throw unavailable();
      return { name: release.name, version: release.version.name, message: release.message };
    } catch { throw unavailable(); }
  };
}

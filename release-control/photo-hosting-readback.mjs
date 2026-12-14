import { request } from 'node:https';
import { Readable } from 'node:stream';

const provider = 'https://firebasehosting.googleapis.com';
const providerPaths = new Set([
  '/v1beta1/sites/photoeditor-cheaply/channels/live',
  '/v1beta1/sites/photoeditor-cheaply/channels/r730-photo-rehearsal',
]);
const publicOrigins = new Set([
  'https://photoeditor.cheaply.fr',
  'https://photoeditor-cheaply.web.app',
  'https://photoeditor-cheaply--r730-photo-rehearsal-rkkwki5x.web.app',
]);
const publicPaths = new Set(['/release.json', '/api/readyz.json']);
const unavailable = () => new Error('Photo HTTPS readback did not complete');

// The R730's default dual-stack fetch can stall before TLS. Force IPv4 for
// the publisher's fixed, HTTPS readback endpoints and do not follow redirects.
export function readPhotoHostingOverIpv4(input, options = {}) {
  const { method, headers, signal } = options;
  const url = new URL(input);
  const authenticated = url.origin === provider && providerPaths.has(url.pathname);
  const accepted = authenticated || (publicOrigins.has(url.origin) && publicPaths.has(url.pathname));
  if (!accepted || method !== 'GET' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected a pinned Photo HTTPS readback endpoint');
  }
  const outgoing = new Headers(headers);
  if (options.cache === 'no-store') outgoing.set('cache-control', 'no-cache');
  if (!authenticated && (outgoing.has('authorization') || outgoing.has('x-goog-user-project') || outgoing.has('cookie'))) {
    throw new Error('Credentials cannot be sent to a public Photo site');
  }
  return new Promise((resolve, reject) => {
    const operation = request(url, { method: 'GET', family: 4, headers: Object.fromEntries(outgoing), signal }, incoming => {
      if (incoming.statusCode !== 200) {
        incoming.destroy();
        reject(unavailable());
        return;
      }
      resolve(new Response(Readable.toWeb(incoming), { status: 200, headers: incoming.headers }));
    });
    operation.on('error', () => reject(unavailable()));
    operation.end();
  });
}

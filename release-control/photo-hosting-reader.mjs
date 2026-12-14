const hostingApi = 'https://firebasehosting.googleapis.com/v1beta1/';
const quotaProject = 'photoeditor-cheaply';
const liveChannel = 'sites/photoeditor-cheaply/channels/live';
const previewChannel = 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal';
const liveRelease = /^sites\/photoeditor-cheaply\/channels\/live\/releases\/[1-9][0-9]{0,20}$/;
const previewRelease = /^sites\/photoeditor-cheaply\/channels\/r730-photo-rehearsal\/releases\/[1-9][0-9]{0,20}$/;
const hostingVersion = /^sites\/photoeditor-cheaply\/versions\/[a-f0-9]{16}$/;
const credentialPattern = /^[A-Za-z0-9._~-]{20,8192}$/;
const jsonType = /^application\/json(?:;\s*charset=utf-8)?$/i;
const timestamp = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?Z$/;
const releaseTypes = new Set(['DEPLOY', 'ROLLBACK']);
const readTimeout = 15_000;
const maxChannelBytes = 128 * 1024;
const maxMessageLength = 1024;
const unavailable = 'Photo Hosting readback is unavailable';
const unexpected = 'Photo Hosting returned an unexpected channel';
const expired = 'Photo Hosting preview channel does not have a future expiry';

class Refusal extends Error {}
const refuse = message => { throw new Refusal(message); };
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function credential(read) {
  let value;
  try { value = await read(); }
  catch { throw new Error('Photo Hosting credentials are unavailable'); }
  if (typeof value !== 'string' || !credentialPattern.test(value)) {
    throw new Error('Photo Hosting credentials are unavailable');
  }
  return value;
}

// Requests only the fixed channel URL. Redirects, error statuses, and anything
// but bounded UTF-8 JSON are refused without reading provider error text.
async function readChannel(fetchImpl, channel, token, signal) {
  const response = await fetchImpl(hostingApi + channel, {
    method: 'GET', redirect: 'error', cache: 'no-store', signal,
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'x-goog-user-project': quotaProject },
  });
  if (response?.status !== 200 || response.redirected !== false ||
      !matches(jsonType, response.headers.get('content-type'))) {
    refuse(unavailable);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    if (!(chunk instanceof Uint8Array)) refuse(unavailable);
    length += chunk.byteLength;
    if (length > maxChannelBytes) refuse(unavailable);
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { refuse(unavailable); }
}

function channelReceipt(channel, name, releasePattern) {
  const release = channel?.release;
  const version = release?.version;
  const message = isRecord(release) && Object.hasOwn(release, 'message') ? release.message : '';
  if (!isRecord(channel) || channel.name !== name || !isRecord(release) || !matches(releasePattern, release.name) ||
      !releaseTypes.has(release.type) || !isRecord(version) || !matches(hostingVersion, version.name) ||
      version.status !== 'FINALIZED' || typeof message !== 'string' || message.length > maxMessageLength) {
    refuse(unexpected);
  }
  return { name: release.name, version: version.name, message };
}

// Google timestamps are UTC with up to nine fractional digits. Truncating to
// milliseconds never reports a later expiry than the provider's.
function expiryTime(value) {
  const parts = typeof value === 'string' ? timestamp.exec(value) : null;
  if (!parts) return NaN;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
  const millisecond = Number((parts[7] ?? '').padEnd(3, '0').slice(0, 3));
  const time = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  return new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : NaN;
}

// Read-only Hosting observation for the trusted publisher host. R730 calls the
// reader around its public probes, and the existing preflight compares these
// receipts with the approved baseline. No provider URL is ever followed.
export function createPhotoHostingReader({ readHostingToken, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if ([readHostingToken, fetchImpl, now].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Photo Hosting readback requires a protected token reader, fetch, and clock');
  }

  return async function readPhotoHostingChannels() {
    const token = await credential(readHostingToken);
    const controller = new AbortController();
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Refusal(unavailable)), readTimeout);
      });
      const [live, preview] = await Promise.race([deadline, Promise.all([liveChannel, previewChannel]
        .map(channel => readChannel(fetchImpl, channel, token, controller.signal)))]);
      const observed = {
        live: channelReceipt(live, liveChannel, liveRelease),
        preview: channelReceipt(preview, previewChannel, previewRelease),
      };
      const expiresAt = expiryTime(preview.expireTime);
      if (!(expiresAt > now())) refuse(expired);
      return { ...observed, previewExpiresAt: new Date(expiresAt).toISOString() };
    } catch (error) {
      // A failed channel aborts the other request, so one read never stands in
      // for both. Neither provider nor credential text leaves the reader.
      controller.abort();
      throw new Error(error instanceof Refusal ? error.message : unavailable);
    } finally { clearTimeout(timer); }
  };
}

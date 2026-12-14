import assert from 'node:assert/strict';
import test from 'node:test';
import { readPhotoHostingOverIpv4 } from './photo-hosting-readback.mjs';

test('accepts only pinned readback paths and refuses mutations before a request', () => {
  for (const [url, method] of [
    ['https://photoeditor.cheaply.fr/editor', 'GET'],
    ['https://photoeditor.cheaply.fr/release.json?redirect=1', 'GET'],
    ['https://photoeditor.cheaply.fr/release.json', 'POST'],
    ['http://photoeditor.cheaply.fr/release.json', 'GET'],
    ['https://example.invalid/release.json', 'GET'],
    ['https://firebasehosting.googleapis.com/v1beta1/sites/elsewhere/channels/live', 'GET'],
  ]) assert.throws(() => readPhotoHostingOverIpv4(url, { method }), /pinned Photo HTTPS/);
});

test('refuses to forward credentials to a public Photo site', () => {
  const url = 'https://photoeditor.cheaply.fr/release.json';
  for (const headers of [
    { Authorization: 'Bearer fixture-only' },
    { Cookie: 'session=fixture' },
    { 'X-Goog-User-Project': 'photoeditor-cheaply' },
  ]) assert.throws(() => readPhotoHostingOverIpv4(url, { method: 'GET', headers }), /Credentials cannot be sent/);
});

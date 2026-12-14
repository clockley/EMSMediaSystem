import test from 'node:test';
import assert from 'node:assert/strict';
import { b64urlEncode, json, randomB64url, safeEqual, sanitizeName, sha256Hex } from '../src/util.js';

test('b64urlEncode and randomB64url produce URL-safe unpadded strings', () => {
  assert.equal(b64urlEncode('hello?>>'), 'aGVsbG8_Pj4');
  const tok = randomB64url(32);
  assert.match(tok, /^[A-Za-z0-9_-]{43}$/);
  const did = randomB64url(16);
  assert.match(did, /^[A-Za-z0-9_-]{22}$/);
});

test('sha256Hex produces lowercase 64-char hex', async () => {
  const hash = await sha256Hex('abc');
  assert.equal(hash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('safeEqual checks exact equality including length', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('abc', null), false);
});

test('sanitizeName strips control chars, collapses whitespace, caps at 40 code points', () => {
  assert.equal(sanitizeName(null), 'Remote device');
  assert.equal(sanitizeName('  \u0000\u001f\u007f  '), 'Remote device');
  assert.equal(sanitizeName('  Pastor\t\n  John\u0007  '), 'Pastor John');
  const long = '😀'.repeat(50);
  assert.equal(Array.from(sanitizeName(long)).length, 40);
});

test('json sets security headers and no-store caching', async () => {
  const res = json(201, { ok: true }, { 'X-Custom': '1' });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('Content-Type'), 'application/json');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(res.headers.get('X-Custom'), '1');
  assert.deepEqual(await res.json(), { ok: true });
});

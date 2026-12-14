import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mintMeteredToken } from '../src/jwt.js';

function b64urlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

test('mintMeteredToken builds HS256 JWT with kid and Metered claims', async () => {
  const now = 1_700_000_000_500;
  const { token, expiresAt } = await mintMeteredToken({
    keyId: 'sk_id_test123',
    secret: 'sk_secret_value_abc',
    sub: 'h-hostpeer',
    room: 'ems/deadbeef',
    ttlSeconds: 300,
    now,
  });

  const parts = token.split('.');
  assert.equal(parts.length, 3);

  const header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
  assert.deepEqual(header, { alg: 'HS256', typ: 'JWT', kid: 'sk_id_test123' });

  const payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  assert.deepEqual(payload, {
    sub: 'h-hostpeer',
    channels: ['ems/deadbeef'],
    permissions: ['subscribe', 'presence', 'send'],
    iat: 1_700_000_000,
    exp: 1_700_000_300,
  });
  assert.equal(expiresAt, 1_700_000_300_000);

  const expectedSig = createHmac('sha256', 'sk_secret_value_abc')
    .update(`${parts[0]}.${parts[1]}`)
    .digest('base64url');
  assert.equal(parts[2], expectedSig);
});

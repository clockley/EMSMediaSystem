import { b64urlEncode } from './util.js';

const encoder = new TextEncoder();

export async function mintMeteredToken({ keyId, secret, sub, room, ttlSeconds = 300, now = Date.now() }) {
  if (typeof keyId !== 'string' || !keyId || typeof secret !== 'string' || !secret) {
    throw new Error('Missing Metered signing credentials');
  }
  if (typeof sub !== 'string' || !sub || typeof room !== 'string' || !room) {
    throw new Error('Missing token subject or room');
  }

  const iat = Math.floor(now / 1000);
  const exp = iat + ttlSeconds;

  const header = b64urlEncode(JSON.stringify({
    alg: 'HS256',
    typ: 'JWT',
    kid: keyId,
  }));

  const payload = b64urlEncode(JSON.stringify({
    sub,
    channels: [room],
    permissions: ['subscribe', 'presence', 'send'],
    iat,
    exp,
  }));

  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput));
  return {
    token: `${signingInput}.${b64urlEncode(sig)}`,
    expiresAt: exp * 1000,
  };
}

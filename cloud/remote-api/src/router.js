import { mintMeteredToken } from './jwt.js';
import { json, randomB64url, sha256Hex } from './util.js';

const MAX_BODY_BYTES = 4096;
const MAX_BEARER_CHARS = 128;
const SESSION_ID_RE = /^[0-9a-f]{64}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const PAIRING_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const CREDENTIAL_TTL_SECONDS = 300;
const POLL_INTERVAL_MS = 2000;

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) {
    return { allowed: true, headers: {} };
  }
  const allowedList = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowedList.includes(origin)) {
    return { allowed: false, headers: {} };
  }
  return {
    allowed: true,
    headers: {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Max-Age': '600',
    },
  };
}

async function checkLimit(binding, key) {
  if (!binding || typeof binding.limit !== 'function') {
    return true;
  }
  const res = await binding.limit({ key });
  return Boolean(res && res.success);
}

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
}

function readBearer(request) {
  const auth = request.headers.get('Authorization');
  if (!auth || !auth.startsWith('Bearer ')) {
    return null;
  }
  const token = auth.slice('Bearer '.length);
  if (!token || token.length > MAX_BEARER_CHARS) {
    return null;
  }
  return token;
}

async function readJsonBody(request) {
  const lenHeader = request.headers.get('Content-Length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (!Number.isFinite(declared) || declared < 0 || declared > MAX_BODY_BYTES) {
      return { ok: false };
    }
  }
  if (!request.body) return { ok: false };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let raw = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return { ok: false };
      }
      raw += decoder.decode(value, { stream: true });
    }
    const parsed = JSON.parse(raw + decoder.decode());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false };
  } finally {
    reader.releaseLock();
  }
}

function getSessionStub(env, sid) {
  if (!SESSION_ID_RE.test(sid)) {
    return null;
  }
  try {
    const id = env.REMOTE_SESSION.idFromString(sid);
    return env.REMOTE_SESSION.get(id);
  } catch {
    return null;
  }
}

function pairUrl(env, sid, pairingToken) {
  const origin = String(env.PWA_ORIGIN || 'https://remote.ems.church').replace(/\/+$/, '');
  return `${origin}/#pair=${sid}.${pairingToken}`;
}

async function credentialsPayload(env, res, issuedAt) {
  const keyId = env.METERED_SECRET_KEY_ID;
  const keySecret = env.METERED_SECRET_KEY;
  if (!keyId || !keySecret) return null;

  const minted = await mintMeteredToken({
    keyId,
    secret: keySecret,
    sub: res.selfId,
    room: res.room,
    ttlSeconds: CREDENTIAL_TTL_SECONDS,
    now: issuedAt,
  });

  const payload = {
    token: minted.token,
    expiresAt: minted.expiresAt,
    room: res.room,
    selfId: res.selfId,
    hostPeerId: res.hostPeerId,
    role: res.role,
  };
  if (res.role === 'host') {
    payload.approvedPeers = res.approvedPeers;
  }
  return payload;
}

export async function handle(request, env, { now = Date.now } = {}) {
  const cors = corsHeaders(request, env);
  if (!cors.allowed) {
    return json(403, { error: 'origin_forbidden' });
  }

  const respond = (status, body, extra = {}) => json(status, body, { ...cors.headers, ...extra });

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors.headers });
  }

  try {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === 'GET' && path === '/v1/health') {
      return respond(200, { ok: true, protocol: 1 });
    }

    if (method === 'POST' && path === '/v1/sessions') {
      if (!(await checkLimit(env.SESSION_LIMITER, clientIp(request)))) {
        return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      }
      const id = env.REMOTE_SESSION.newUniqueId();
      const sessionId = id.toString();
      const hostSecret = randomB64url(32);
      const pairingToken = randomB64url(32);
      const hostPeerId = `h-${randomB64url(16)}`;
      const [hostSecretHash, pairingTokenHash] = await Promise.all([
        sha256Hex(hostSecret),
        sha256Hex(pairingToken),
      ]);

      const stub = env.REMOTE_SESSION.get(id);
      const res = await stub.init({ sessionId, hostSecretHash, hostPeerId, pairingTokenHash });
      if (!res.ok) {
        return respond(res.status, { error: res.error });
      }

      return respond(201, {
        sessionId,
        hostSecret,
        hostPeerId,
        room: res.room,
        pairingToken,
        pairingExpiresAt: res.pairingExpiresAt,
        expiresAt: res.expiresAt,
        pairUrl: pairUrl(env, sessionId, pairingToken),
      });
    }

    if (method === 'POST' && path === '/v1/pair') {
      if (!(await checkLimit(env.PAIR_LIMITER, clientIp(request)))) {
        return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      }
      const body = await readJsonBody(request);
      if (!body.ok) {
        return respond(400, { error: 'bad_request' });
      }
      const pairing = body.value.pairing;
      if (typeof pairing !== 'string') {
        return respond(404, { error: 'pairing_invalid' });
      }
      const dot = pairing.indexOf('.');
      if (dot === -1 || pairing.indexOf('.', dot + 1) !== -1) {
        return respond(404, { error: 'pairing_invalid' });
      }
      const sid = pairing.slice(0, dot);
      const token = pairing.slice(dot + 1);
      if (!PAIRING_TOKEN_RE.test(token)) {
        return respond(404, { error: 'pairing_invalid' });
      }
      const stub = getSessionStub(env, sid);
      if (!stub) {
        return respond(404, { error: 'pairing_invalid' });
      }

      const deviceId = randomB64url(16);
      const deviceSecret = randomB64url(32);
      const peerId = `d-${deviceId}`;
      const [pairingTokenHash, deviceSecretHash] = await Promise.all([
        sha256Hex(token),
        sha256Hex(deviceSecret),
      ]);

      const res = await stub.pair({
        pairingTokenHash,
        deviceId,
        deviceSecretHash,
        peerId,
        name: body.value.deviceName,
      });
      if (!res.ok) {
        if (res.status === 404) {
          return respond(404, { error: 'pairing_invalid' });
        }
        return respond(res.status, { error: res.error });
      }
      return respond(201, {
        sessionId: sid,
        deviceId,
        deviceSecret,
        peerId,
        status: 'pending',
        pendingExpiresAt: res.pendingExpiresAt,
        pollIntervalMs: POLL_INTERVAL_MS,
      });
    }

    // Routes scoped to /v1/sessions/:sid...
    const matchSession = /^\/v1\/sessions\/([^/]+)(\/.*)?$/.exec(path);
    if (!matchSession) {
      return respond(404, { error: 'not_found' });
    }
    const sid = matchSession[1];
    const subPath = matchSession[2] || '';

    const stub = getSessionStub(env, sid);
    if (!stub) {
      return respond(404, { error: 'session_not_found' });
    }

    if (method === 'GET' && subPath === '') {
      const secret = readBearer(request);
      if (!secret) {
        return respond(401, { error: 'unauthorized' });
      }
      if (!(await checkLimit(env.POLL_LIMITER, `ip:${clientIp(request)}:${sid}`))) {
        return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      }
      const since = Number(url.searchParams.get('since'));
      const res = await stub.hostView(await sha256Hex(secret), Number.isSafeInteger(since) && since > 0 ? since : 0);
      if (!res.ok) {
        return respond(res.status, { error: res.error });
      }
      if (!(await checkLimit(env.POLL_LIMITER, `${sid}:host`))) {
        return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      }
      return respond(200, {
        expiresAt: res.expiresAt,
        pairing: res.pairing,
        devices: res.devices,
        revision: res.revision,
        longPoll: true,
      });
    }

    if (method === 'DELETE' && subPath === '') {
      const secret = readBearer(request);
      if (!secret) {
        return respond(401, { error: 'unauthorized' });
      }
      const res = await stub.close(await sha256Hex(secret));
      if (!res.ok) {
        return respond(res.status, { error: res.error });
      }
      return new Response(null, { status: 204, headers: cors.headers });
    }

    if (method === 'POST' && subPath === '/pairing-token') {
      const secret = readBearer(request);
      if (!secret) {
        return respond(401, { error: 'unauthorized' });
      }
      const pairingToken = randomB64url(32);
      const [hostSecretHash, pairingTokenHash] = await Promise.all([
        sha256Hex(secret),
        sha256Hex(pairingToken),
      ]);
      const res = await stub.rotatePairing(hostSecretHash, pairingTokenHash);
      if (!res.ok) {
        return respond(res.status, { error: res.error });
      }
      return respond(200, {
        pairingToken,
        pairingExpiresAt: res.pairingExpiresAt,
        pairUrl: pairUrl(env, sid, pairingToken),
      });
    }

    const matchDecide = /^\/devices\/([^/]+)\/(approve|reject|revoke)$/.exec(subPath);
    if (method === 'POST' && matchDecide) {
      const did = matchDecide[1];
      const action = matchDecide[2];
      if (!DEVICE_ID_RE.test(did)) {
        return respond(404, { error: 'device_not_found' });
      }
      const secret = readBearer(request);
      if (!secret) {
        return respond(401, { error: 'unauthorized' });
      }
      const res = await stub.decide(await sha256Hex(secret), did, action);
      if (!res.ok) {
        return respond(res.status, { error: res.error });
      }
      return respond(200, { device: res.device });
    }

    const matchDeviceStatus = /^\/devices\/([^/]+)$/.exec(subPath);
    if (method === 'GET' && matchDeviceStatus) {
      const did = matchDeviceStatus[1];
      if (!DEVICE_ID_RE.test(did)) {
        return respond(401, { error: 'unauthorized' });
      }
      const secret = readBearer(request);
      if (!secret) {
        return respond(401, { error: 'unauthorized' });
      }
      if (!(await checkLimit(env.POLL_LIMITER, `ip:${clientIp(request)}:${sid}:${did}`))) {
        return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      }
      const wait = url.searchParams.get('wait') === '1';
      const deviceSecretHash = await sha256Hex(secret);
      const res = await stub.deviceStatus(did, deviceSecretHash, wait);
      if (!res.ok) {
        return respond(res.status, { error: res.error });
      }
      if (!(await checkLimit(env.POLL_LIMITER, `${sid}:${did}`))) {
        return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      }
      let credentials;
      if (wait && res.status === 'approved') {
        if (!(await checkLimit(env.CRED_LIMITER, `${sid}:${did}`))) {
          return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
        }
        // Recheck after waiting and rate limiting in case the host revoked access.
        const auth = await stub.authorizeCredentials({ deviceId: did, deviceSecretHash });
        if (!auth.ok) return respond(auth.status, { error: auth.error });
        credentials = await credentialsPayload(env, auth, now());
        if (!credentials) return respond(503, { error: 'provider_unconfigured' });
      }
      return respond(200, {
        ...(wait && { longPoll: true, credentials }),
        status: res.status,
        pendingExpiresAt: res.pendingExpiresAt,
      });
    }

    if (method === 'POST' && subPath === '/credentials') {
      const body = await readJsonBody(request);
      if (!body.ok) {
        return respond(400, { error: 'bad_request' });
      }
      const hasDeviceId = Object.prototype.hasOwnProperty.call(body.value, 'deviceId')
        && body.value.deviceId !== undefined
        && body.value.deviceId !== null;
      const did = body.value.deviceId;
      if (hasDeviceId && (typeof did !== 'string' || !DEVICE_ID_RE.test(did))) {
        return respond(400, { error: 'bad_request' });
      }

      const secret = readBearer(request);
      if (!secret) {
        return respond(401, { error: 'unauthorized' });
      }
      if (!(await checkLimit(env.CRED_LIMITER, `ip:${clientIp(request)}:${sid}`))) {
        return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      }
      const secretHash = await sha256Hex(secret);
      const auth = hasDeviceId
        ? { deviceId: did, deviceSecretHash: secretHash }
        : { hostSecretHash: secretHash };
      const res = await stub.authorizeCredentials(auth);
      if (!res.ok) {
        return respond(res.status, { error: res.error });
      }

      const limitKey = hasDeviceId ? `${sid}:${did}` : `${sid}:host`;
      if (!(await checkLimit(env.CRED_LIMITER, limitKey))) {
        return respond(429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      }

      const payload = await credentialsPayload(env, res, now());
      if (!payload) return respond(503, { error: 'provider_unconfigured' });
      return respond(200, payload);
    }

    return respond(404, { error: 'not_found' });
  } catch {
    return respond(500, { error: 'internal' });
  }
}

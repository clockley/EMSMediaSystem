import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handle } from '../src/router.js';
import { SessionCore } from '../src/session-core.js';

function createFakeEnv(overrides = {}) {
  const cores = new Map();
  let counter = 0;

  const makeStub = (sid) => {
    if (!cores.has(sid)) {
      cores.set(sid, new SessionCore(null));
    }
    const core = cores.get(sid);
    return {
      async init(args) { return core.init(args, Date.now()); },
      async hostView(h) { return core.hostView(h, Date.now()); },
      async rotatePairing(h, p) { return core.rotatePairing(h, p, Date.now()); },
      async pair(args) { return core.pair(args, Date.now()); },
      async decide(h, d, a) { return core.decide(h, d, a, Date.now()); },
      async deviceStatus(d, s) { return core.deviceStatus(d, s, Date.now()); },
      async authorizeCredentials(auth) { return core.authorizeCredentials(auth, Date.now()); },
      async close(h) {
        const res = core.close(h, Date.now());
        if (res.ok) {
          cores.delete(sid);
        }
        return res;
      },
    };
  };

  return {
    ALLOWED_ORIGINS: 'https://remote.ems.church',
    PWA_ORIGIN: 'https://remote.ems.church',
    METERED_SECRET_KEY_ID: 'sk_id_test',
    METERED_SECRET_KEY: 'sk_secret_test',
    REMOTE_SESSION: {
      newUniqueId() {
        counter += 1;
        const hex = counter.toString(16).padStart(64, '0');
        return { toString: () => hex };
      },
      idFromString(sid) {
        if (!/^[0-9a-f]{64}$/.test(sid)) {
          throw new Error('invalid id');
        }
        return { toString: () => sid };
      },
      get(id) {
        return makeStub(id.toString());
      },
    },
    ...overrides,
  };
}

function makeLimiter(limit) {
  const counts = new Map();
  return {
    async limit({ key }) {
      const next = (counts.get(key) || 0) + 1;
      counts.set(key, next);
      return { success: next <= limit };
    },
  };
}

async function req(env, method, path, { origin, bearer, body } = {}) {
  const headers = new Headers();
  if (origin) headers.set('Origin', origin);
  if (bearer) headers.set('Authorization', `Bearer ${bearer}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const request = new Request(`https://remote-api.ems.church${path}`, {
    method,
    headers,
    body: typeof body === 'string' ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });
  return handle(request, env);
}

test('router full host + phone flow, token reuse, revocation, and close', async () => {
  const env = createFakeEnv();

  const health = await req(env, 'GET', '/v1/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, protocol: 1 });

  const createRes = await req(env, 'POST', '/v1/sessions');
  assert.equal(createRes.status, 201);
  const sess = await createRes.json();
  assert.match(sess.sessionId, /^[0-9a-f]{64}$/);
  assert.equal(sess.room, `ems/${sess.sessionId}`);
  assert.equal(sess.pairUrl, `https://remote.ems.church/#pair=${sess.sessionId}.${sess.pairingToken}`);

  const origin = 'https://remote.ems.church';
  const pairRes = await req(env, 'POST', '/v1/pair', {
    origin,
    body: { pairing: `${sess.sessionId}.${sess.pairingToken}`, deviceName: 'Pastor iPhone' },
  });
  assert.equal(pairRes.status, 201);
  assert.equal(pairRes.headers.get('Access-Control-Allow-Origin'), origin);
  const devA = await pairRes.json();
  assert.equal(devA.status, 'pending');
  assert.equal(devA.peerId, `d-${devA.deviceId}`);

  // Second use of same pairing token fails.
  const reuseRes = await req(env, 'POST', '/v1/pair', {
    origin,
    body: { pairing: `${sess.sessionId}.${sess.pairingToken}`, deviceName: 'Attacker' },
  });
  assert.equal(reuseRes.status, 404);
  assert.deepEqual(await reuseRes.json(), { error: 'pairing_invalid' });

  // Host sees pending device.
  const viewRes = await req(env, 'GET', `/v1/sessions/${sess.sessionId}`, { bearer: sess.hostSecret });
  assert.equal(viewRes.status, 200);
  const view = await viewRes.json();
  assert.equal(view.devices.length, 1);
  assert.equal(view.devices[0].deviceId, devA.deviceId);
  assert.equal(view.devices[0].status, 'pending');

  // Pending device cannot get credentials yet.
  const earlyCred = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/credentials`, {
    origin,
    bearer: devA.deviceSecret,
    body: { deviceId: devA.deviceId },
  });
  assert.equal(earlyCred.status, 403);

  // Approve device A.
  const appRes = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/devices/${devA.deviceId}/approve`, {
    bearer: sess.hostSecret,
  });
  assert.equal(appRes.status, 200);
  assert.equal((await appRes.json()).device.status, 'approved');

  // Device status shows approved.
  const stRes = await req(env, 'GET', `/v1/sessions/${sess.sessionId}/devices/${devA.deviceId}`, {
    origin,
    bearer: devA.deviceSecret,
  });
  assert.equal(stRes.status, 200);
  assert.equal((await stRes.json()).status, 'approved');

  // Device credentials return valid signed HS256 JWT.
  const dCredRes = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/credentials`, {
    origin,
    bearer: devA.deviceSecret,
    body: { deviceId: devA.deviceId },
  });
  assert.equal(dCredRes.status, 200);
  const dCred = await dCredRes.json();
  assert.equal(dCred.role, 'remote');
  assert.equal(dCred.selfId, devA.peerId);
  const [hdr, pay, sig] = dCred.token.split('.');
  const expectedSig = createHmac('sha256', env.METERED_SECRET_KEY).update(`${hdr}.${pay}`).digest('base64url');
  assert.equal(sig, expectedSig);

  // Host credentials include approvedPeers.
  const hCredRes = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/credentials`, {
    bearer: sess.hostSecret,
    body: {},
  });
  assert.equal(hCredRes.status, 200);
  const hCred = await hCredRes.json();
  assert.equal(hCred.role, 'host');
  assert.deepEqual(hCred.approvedPeers, [devA.peerId]);

  // Rotate token, pair device B, reject -> B creds 403.
  const rotRes = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/pairing-token`, {
    bearer: sess.hostSecret,
  });
  assert.equal(rotRes.status, 200);
  const rot = await rotRes.json();

  const pairBRes = await req(env, 'POST', '/v1/pair', {
    origin,
    body: { pairing: `${sess.sessionId}.${rot.pairingToken}`, deviceName: 'Device B' },
  });
  assert.equal(pairBRes.status, 201);
  const devB = await pairBRes.json();

  const rejRes = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/devices/${devB.deviceId}/reject`, {
    bearer: sess.hostSecret,
  });
  assert.equal(rejRes.status, 200);

  const bCredRes = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/credentials`, {
    origin,
    bearer: devB.deviceSecret,
    body: { deviceId: devB.deviceId },
  });
  assert.equal(bCredRes.status, 403);

  // Revoke A -> A creds 403.
  const revRes = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/devices/${devA.deviceId}/revoke`, {
    bearer: sess.hostSecret,
  });
  assert.equal(revRes.status, 200);
  const aRevCred = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/credentials`, {
    origin,
    bearer: devA.deviceSecret,
    body: { deviceId: devA.deviceId },
  });
  assert.equal(aRevCred.status, 403);

  // Delete session -> GET returns 404.
  const delRes = await req(env, 'DELETE', `/v1/sessions/${sess.sessionId}`, { bearer: sess.hostSecret });
  assert.equal(delRes.status, 204);
  const afterDel = await req(env, 'GET', `/v1/sessions/${sess.sessionId}`, { bearer: sess.hostSecret });
  assert.equal(afterDel.status, 404);
});

test('router CORS, body validation, unconfigured provider 503, and rate limiting', async () => {
  const env = createFakeEnv({
    METERED_SECRET_KEY_ID: '',
    METERED_SECRET_KEY: '',
    SESSION_LIMITER: makeLimiter(1),
  });

  // Forbidden origin.
  const badOrigin = await req(env, 'GET', '/v1/health', { origin: 'https://evil.example' });
  assert.equal(badOrigin.status, 403);
  assert.deepEqual(await badOrigin.json(), { error: 'origin_forbidden' });

  // Preflight allowed origin.
  const preflight = await req(env, 'OPTIONS', '/v1/pair', { origin: 'https://remote.ems.church' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://remote.ems.church');

  // Oversize and invalid JSON.
  const huge = await req(env, 'POST', '/v1/pair', { body: 'x'.repeat(5000) });
  assert.equal(huge.status, 400);
  const invalidJson = await req(env, 'POST', '/v1/pair', { body: '{bad' });
  assert.equal(invalidJson.status, 400);

  // Create one session; second hits SESSION_LIMITER -> 429.
  const s1 = await req(env, 'POST', '/v1/sessions');
  assert.equal(s1.status, 201);
  const sess = await s1.json();

  const s2 = await req(env, 'POST', '/v1/sessions');
  assert.equal(s2.status, 429);
  assert.equal(s2.headers.get('Retry-After'), '60');

  // Unconfigured Metered secrets: auth checked first (401 on bad bearer), then 503.
  const unauthCred = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/credentials`, {
    bearer: 'wrong',
    body: {},
  });
  assert.equal(unauthCred.status, 401);

  const unconfCred = await req(env, 'POST', `/v1/sessions/${sess.sessionId}/credentials`, {
    bearer: sess.hostSecret,
    body: {},
  });
  assert.equal(unconfCred.status, 503);
  assert.deepEqual(await unconfCred.json(), { error: 'provider_unconfigured' });
});

test('pairing stops reading an oversized chunked body', async () => {
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024)); },
    cancel() { canceled = true; },
  });
  const res = await handle(new Request('https://remote-api.ems.church/v1/pair', {
    method: 'POST', body, duplex: 'half',
  }), createFakeEnv());
  assert.equal(res.status, 400);
  assert.equal(canceled, true);
});

test('only an approved authenticated wait can mint credentials and it shares the POST limit', async () => {
  const env = createFakeEnv({ CRED_LIMITER: makeLimiter(1) });
  const s = await (await req(env, 'POST', '/v1/sessions')).json();
  const d = await (await req(env, 'POST', '/v1/pair', {
    body: { pairing: s.sessionId + '.' + s.pairingToken },
  })).json();
  const base = '/v1/sessions/' + s.sessionId;
  const path = base + '/devices/' + d.deviceId;
  const phone = { bearer: d.deviceSecret };
  const host = { bearer: s.hostSecret };
  const wait = () => req(env, 'GET', path + '?wait=1', phone);
  assert.equal((await (await wait()).json()).credentials, undefined);
  await req(env, 'POST', path + '/approve', host);
  assert.equal((await req(env, 'GET', path + '?wait=1', host)).status, 401);
  assert.equal((await (await req(env, 'GET', path, phone)).json()).credentials, undefined);
  const response = await wait();
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const { credentials, status, longPoll } = await response.json();
  assert.equal(status, 'approved');
  assert.equal(longPoll, true);
  assert.equal(credentials.selfId, d.peerId);
  assert.equal(credentials.hostPeerId, s.hostPeerId);
  assert.equal(credentials.role, 'remote');
  assert.ok(credentials.token);
  assert.equal((await wait()).status, 429);
  assert.equal((await req(env, 'POST', base + '/credentials', { ...phone, body: { deviceId: d.deviceId } })).status, 429);
  await req(env, 'POST', path + '/revoke', host);
  const revoked = await (await wait()).json();
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.credentials, undefined);
});

test('revocation while the approval response is rate limited prevents credentials from being issued', async () => {
  const env = createFakeEnv();
  const s = await (await req(env, 'POST', '/v1/sessions')).json();
  const d = await (await req(env, 'POST', '/v1/pair', {
    body: { pairing: s.sessionId + '.' + s.pairingToken },
  })).json();
  const path = '/v1/sessions/' + s.sessionId + '/devices/' + d.deviceId;
  const host = { bearer: s.hostSecret };
  assert.equal((await req(env, 'POST', path + '/approve', host)).status, 200);
  env.CRED_LIMITER = {
    async limit() {
      assert.equal((await req(env, 'POST', path + '/revoke', host)).status, 200);
      return { success: true };
    },
  };
  const response = await req(env, 'GET', path + '?wait=1', { bearer: d.deviceSecret });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'not_approved' });
});

test('unauthenticated requests cannot exhaust the host credential or poll limiter', async () => {
  const env = createFakeEnv({ CRED_LIMITER: makeLimiter(1), POLL_LIMITER: makeLimiter(1) });
  const s = await (await req(env, 'POST', '/v1/sessions')).json();
  const base = '/v1/sessions/' + s.sessionId;
  assert.equal((await req(env, 'POST', base + '/credentials', { body: {} })).status, 401);
  assert.equal((await req(env, 'GET', base)).status, 401);
  const hostCreds = await req(env, 'POST', base + '/credentials', { bearer: s.hostSecret, body: {} });
  assert.equal(hostCreds.status, 200);
  const hostPoll = await req(env, 'GET', base, { bearer: s.hostSecret });
  assert.equal(hostPoll.status, 200);
});

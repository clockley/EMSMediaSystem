import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const baseUrlArg = process.argv[2];
if (!baseUrlArg) {
  console.error('Usage: node scripts/smoke.mjs <baseUrl>');
  process.exit(2);
}
const baseUrl = baseUrlArg.replace(/\/+$/, '');
const PWA_ORIGIN = 'https://remote.ems.church';

async function call(method, path, { origin, bearer, body } = {}) {
  const headers = {};
  if (origin) headers.Origin = origin;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'error',
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, json };
}

async function step(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}: ${err.message}`);
    throw err;
  }
}

async function duringWait(path, options, change) {
  const pending = call('GET', path, options);
  const early = await Promise.race([pending, delay(100)]);
  assert.ok(!early, 'status returned before the change');
  await change();
  return pending;
}

async function main() {
  let sess;
  let devA;
  let devB;
  let rotated;

  await step('1. create session', async () => {
    const res = await call('POST', '/v1/sessions');
    assert.equal(res.status, 201);
    assert.ok(res.json?.sessionId && res.json?.hostSecret && res.json?.pairingToken);
    sess = res.json;
  });

  await step('2. pairing wakes the waiting desktop', async () => {
    const path = `/v1/sessions/${sess.sessionId}`;
    const host = { bearer: sess.hostSecret };
    const initial = await call('GET', path, host);
    assert.equal(initial.json?.longPoll, true);
    const roster = await duringWait(`${path}?since=${initial.json.revision}`, host, async () => {
      const res = await call('POST', '/v1/pair', {
        origin: PWA_ORIGIN,
        body: { pairing: `${sess.sessionId}.${sess.pairingToken}`, deviceName: 'Smoke Phone A' },
      });
      assert.equal(res.status, 201);
      assert.equal(res.json?.status, 'pending');
      devA = res.json;
    });
    assert.equal(roster.json?.devices?.[0]?.deviceId, devA.deviceId);
  });

  await step('3. reuse pairing token -> 404', async () => {
    const res = await call('POST', '/v1/pair', {
      origin: PWA_ORIGIN,
      body: { pairing: `${sess.sessionId}.${sess.pairingToken}`, deviceName: 'Replay' },
    });
    assert.equal(res.status, 404);
  });

  await step('4. host sees pending device A', async () => {
    const res = await call('GET', `/v1/sessions/${sess.sessionId}`, { bearer: sess.hostSecret });
    assert.equal(res.status, 200);
    const found = res.json?.devices?.find((d) => d.deviceId === devA.deviceId);
    assert.equal(found?.status, 'pending');
  });

  await step('5. approval wakes the phone with its own credentials', async () => {
    const path = `/v1/sessions/${sess.sessionId}/devices/${devA.deviceId}`;
    const phone = { origin: PWA_ORIGIN, bearer: devA.deviceSecret };
    const result = await duringWait(`${path}?wait=1`, phone, async () => {
      const res = await call('POST', `${path}/approve`, { bearer: sess.hostSecret });
      assert.equal(res.status, 200);
      assert.equal(res.json?.device?.status, 'approved');
    });
    assert.equal(result.json?.status, 'approved');
    assert.equal(result.json.credentials?.selfId, devA.peerId);
    assert.equal(result.json.credentials?.hostPeerId, sess.hostPeerId);
    assert.ok(result.json.credentials?.token);
  });

  await step('6. device A status is approved', async () => {
    const res = await call('GET', `/v1/sessions/${sess.sessionId}/devices/${devA.deviceId}`, {
      origin: PWA_ORIGIN,
      bearer: devA.deviceSecret,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json?.status, 'approved');
  });

  await step('7. device A and host credentials', async () => {
    const dRes = await call('POST', `/v1/sessions/${sess.sessionId}/credentials`, {
      origin: PWA_ORIGIN,
      bearer: devA.deviceSecret,
      body: { deviceId: devA.deviceId },
    });
    assert.equal(dRes.status, 200);
    assert.equal(dRes.json?.role, 'remote');
    assert.ok(dRes.json?.token && dRes.json?.room);

    const hRes = await call('POST', `/v1/sessions/${sess.sessionId}/credentials`, {
      bearer: sess.hostSecret,
      body: {},
    });
    assert.equal(hRes.status, 200);
    assert.equal(hRes.json?.role, 'host');
    assert.ok(Array.isArray(hCredPeers(hRes)) && hCredPeers(hRes).includes(devA.peerId));
  });

  await step('8. rotate token, pair device B, reject -> B creds 403', async () => {
    const rRes = await call('POST', `/v1/sessions/${sess.sessionId}/pairing-token`, {
      bearer: sess.hostSecret,
    });
    assert.equal(rRes.status, 200);
    rotated = rRes.json;

    const pRes = await call('POST', '/v1/pair', {
      origin: PWA_ORIGIN,
      body: { pairing: `${sess.sessionId}.${rotated.pairingToken}`, deviceName: 'Smoke Phone B' },
    });
    assert.equal(pRes.status, 201);
    devB = pRes.json;

    const path = `/v1/sessions/${sess.sessionId}/devices/${devB.deviceId}`;
    const result = await duringWait(`${path}?wait=1`, { bearer: devB.deviceSecret }, async () => {
      const rejRes = await call('POST', `${path}/reject`, { bearer: sess.hostSecret });
      assert.equal(rejRes.status, 200);
    });
    assert.equal(result.json?.status, 'rejected');
    assert.ok(result.json?.credentials === undefined, 'unexpected credentials after rejection');

    const bCred = await call('POST', `/v1/sessions/${sess.sessionId}/credentials`, {
      origin: PWA_ORIGIN,
      bearer: devB.deviceSecret,
      body: { deviceId: devB.deviceId },
    });
    assert.equal(bCred.status, 403);
  });

  await step('9. revoke A -> A creds 403', async () => {
    const revRes = await call('POST', `/v1/sessions/${sess.sessionId}/devices/${devA.deviceId}/revoke`, {
      bearer: sess.hostSecret,
    });
    assert.equal(revRes.status, 200);

    const aCred = await call('POST', `/v1/sessions/${sess.sessionId}/credentials`, {
      origin: PWA_ORIGIN,
      bearer: devA.deviceSecret,
      body: { deviceId: devA.deviceId },
    });
    assert.equal(aCred.status, 403);
  });

  await step('10. bad origin -> 403', async () => {
    const res = await call('GET', '/v1/health', { origin: 'https://evil.example' });
    assert.equal(res.status, 403);
  });

  await step('11. DELETE session -> GET 404', async () => {
    const del = await call('DELETE', `/v1/sessions/${sess.sessionId}`, { bearer: sess.hostSecret });
    assert.equal(del.status, 204);
    const get = await call('GET', `/v1/sessions/${sess.sessionId}`, { bearer: sess.hostSecret });
    assert.equal(get.status, 404);
  });
}

function hCredPeers(res) {
  return res.json?.approvedPeers;
}

main().catch(() => process.exit(1));

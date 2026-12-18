import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, SessionCore } from '../src/session-core.js';

const BASE = {
  sessionId: 'a'.repeat(64),
  hostSecretHash: 'h_hash_1',
  hostPeerId: 'h-host1',
  pairingTokenHash: 'p_hash_1',
};

test('SessionCore lifecycle, single-use token, host view redaction, and close', () => {
  const t0 = 1_000_000;
  const core = new SessionCore();

  const init = core.init(BASE, t0);
  assert.equal(init.ok, true);
  assert.equal(init.room, `ems/${BASE.sessionId}`);
  assert.equal(core.dirty, true);
  assert.equal(core.init(BASE, t0).status, 409);

  // Pair consumes token on first valid use.
  const pair1 = core.pair({
    pairingTokenHash: 'p_hash_1',
    deviceId: 'dev1',
    deviceSecretHash: 'd_hash_1',
    peerId: 'd-dev1',
    name: 'Pastor Phone',
  }, t0 + 1000);
  assert.equal(pair1.ok, true);

  // Reusing same token fails with 404 pairing_invalid.
  const pairReuse = core.pair({
    pairingTokenHash: 'p_hash_1',
    deviceId: 'dev2',
    deviceSecretHash: 'd_hash_2',
    peerId: 'd-dev2',
    name: 'Second',
  }, t0 + 2000);
  assert.deepEqual(pairReuse, { ok: false, status: 404, error: 'pairing_invalid' });

  // Host view exposes no secret hashes.
  const view = core.hostView('h_hash_1', t0 + 3000);
  assert.equal(view.ok, true);
  assert.equal(view.pairing.active, false);
  assert.equal(view.devices.length, 1);
  assert.equal(view.devices[0].status, 'pending');
  assert.equal(JSON.stringify(view).includes('h_hash_1'), false);
  assert.equal(JSON.stringify(view).includes('d_hash_1'), false);

  // Approve and verify credentials for both host and device.
  const approved = core.decide('h_hash_1', 'dev1', 'approve', t0 + 4000);
  assert.equal(approved.ok, true);
  assert.equal(approved.device.status, 'approved');

  const dCred = core.authorizeCredentials({ deviceId: 'dev1', deviceSecretHash: 'd_hash_1' }, t0 + 5000);
  assert.deepEqual(dCred, {
    ok: true,
    role: 'remote',
    selfId: 'd-dev1',
    room: `ems/${BASE.sessionId}`,
    hostPeerId: 'h-host1',
  });

  const hCred = core.authorizeCredentials({ hostSecretHash: 'h_hash_1' }, t0 + 5000);
  assert.deepEqual(hCred, {
    ok: true,
    role: 'host',
    selfId: 'h-host1',
    room: `ems/${BASE.sessionId}`,
    hostPeerId: 'h-host1',
    approvedPeers: ['d-dev1'],
  });

  // Revoke blocks subsequent credentials.
  const revoked = core.decide('h_hash_1', 'dev1', 'revoke', t0 + 6000);
  assert.equal(revoked.ok, true);
  assert.equal(revoked.device.status, 'revoked');
  assert.deepEqual(
    core.authorizeCredentials({ deviceId: 'dev1', deviceSecretHash: 'd_hash_1' }, t0 + 7000),
    { ok: false, status: 403, error: 'not_approved' },
  );

  assert.deepEqual(core.close('wrong', t0 + 8000), { ok: false, status: 401, error: 'unauthorized' });
  assert.deepEqual(core.close('h_hash_1', t0 + 8000), { ok: true });
});

test('SessionCore expiry for pairing, pending, idle, and absolute lifetime', () => {
  const t0 = 1_000_000;
  const core = new SessionCore();
  core.init(BASE, t0);

  // Pairing expires after pairingTtlMs; same 404 pairing_invalid error.
  assert.deepEqual(
    core.pair({
      pairingTokenHash: 'p_hash_1',
      deviceId: 'd1',
      deviceSecretHash: 'ds1',
      peerId: 'd-d1',
      name: 'Phone',
    }, t0 + LIMITS.pairingTtlMs),
    { ok: false, status: 404, error: 'pairing_invalid' },
  );

  // Rotate resets and allows pairing; device pending expires lazily.
  core.rotatePairing('h_hash_1', 'p_hash_2', t0 + LIMITS.pairingTtlMs + 10);
  const p = core.pair({
    pairingTokenHash: 'p_hash_2',
    deviceId: 'd1',
    deviceSecretHash: 'ds1',
    peerId: 'd-d1',
    name: 'Phone',
  }, t0 + LIMITS.pairingTtlMs + 20);
  assert.equal(p.ok, true);

  const expiredAt = p.pendingExpiresAt;
  assert.equal(core.deviceStatus('d1', 'ds1', expiredAt).status, 'expired');
  assert.deepEqual(
    core.decide('h_hash_1', 'd1', 'approve', expiredAt),
    { ok: false, status: 409, error: 'device_expired' },
  );
  assert.deepEqual(
    core.decide('h_hash_1', 'd1', 'reject', expiredAt),
    { ok: false, status: 409, error: 'invalid_transition' },
  );

  // Idle timeout expires if untouched.
  const idleCore = new SessionCore();
  idleCore.init(BASE, t0);
  assert.deepEqual(
    idleCore.hostView('h_hash_1', t0 + LIMITS.sessionIdleMs),
    { ok: false, status: 404, error: 'session_not_found' },
  );

  // Touch extends idle up to absoluteExpiresAt, never past it.
  const absCore = new SessionCore();
  absCore.init(BASE, t0);
  for (let t = t0 + 10 * 60 * 1000; t < t0 + LIMITS.sessionMaxMs; t += 10 * 60 * 1000) {
    const v = absCore.hostView('h_hash_1', t);
    assert.equal(v.ok, true);
    assert.ok(v.expiresAt <= t0 + LIMITS.sessionMaxMs);
  }
  assert.deepEqual(
    absCore.hostView('h_hash_1', t0 + LIMITS.sessionMaxMs),
    { ok: false, status: 404, error: 'session_not_found' },
  );
});

test('SessionCore failedPairs lockout, maxPending, maxApproved, maxDevices, and transitions', () => {
  const t0 = 1_000_000;
  const core = new SessionCore();
  core.init(BASE, t0);

  for (let i = 0; i < LIMITS.maxFailedPairs; i++) {
    const res = core.pair({
      pairingTokenHash: 'wrong',
      deviceId: `bad${i}`,
      deviceSecretHash: 's',
      peerId: 'd-bad',
      name: 'x',
    }, t0 + i);
    assert.deepEqual(res, { ok: false, status: 404, error: 'pairing_invalid' });
  }
  // Even the real token is now cleared after maxFailedPairs.
  assert.deepEqual(
    core.pair({
      pairingTokenHash: 'p_hash_1',
      deviceId: 'good',
      deviceSecretHash: 's',
      peerId: 'd-good',
      name: 'x',
    }, t0 + 100),
    { ok: false, status: 404, error: 'pairing_invalid' },
  );

  // Test maxPending & maxApproved.
  const core2 = new SessionCore();
  core2.init(BASE, t0);
  for (let i = 0; i < LIMITS.maxPending; i++) {
    core2.rotatePairing('h_hash_1', `pt${i}`, t0 + i);
    const res = core2.pair({
      pairingTokenHash: `pt${i}`,
      deviceId: `dev${i}`,
      deviceSecretHash: `ds${i}`,
      peerId: `d-dev${i}`,
      name: `Dev ${i}`,
    }, t0 + i);
    assert.equal(res.ok, true);
  }
  core2.rotatePairing('h_hash_1', 'pt_extra', t0 + 10);
  assert.deepEqual(
    core2.pair({
      pairingTokenHash: 'pt_extra',
      deviceId: 'dev_extra',
      deviceSecretHash: 'ds_extra',
      peerId: 'd-extra',
      name: 'Extra',
    }, t0 + 11),
    { ok: false, status: 429, error: 'too_many_devices' },
  );

  for (let i = 0; i < LIMITS.maxApproved; i++) {
    assert.equal(core2.decide('h_hash_1', `dev${i}`, 'approve', t0 + 20 + i).ok, true);
  }
  assert.deepEqual(
    core2.decide('h_hash_1', `dev${LIMITS.maxApproved}`, 'approve', t0 + 30),
    { ok: false, status: 409, error: 'too_many_approved' },
  );

  // Invalid transitions: cannot approve/reject/revoke a rejected device.
  assert.equal(core2.decide('h_hash_1', `dev${LIMITS.maxApproved}`, 'reject', t0 + 31).ok, true);
  for (const act of ['approve', 'reject', 'revoke']) {
    assert.deepEqual(
      core2.decide('h_hash_1', `dev${LIMITS.maxApproved}`, act, t0 + 32),
      { ok: false, status: 409, error: 'invalid_transition' },
    );
  }
  assert.deepEqual(
    core2.decide('h_hash_1', 'missing', 'approve', t0 + 33),
    { ok: false, status: 404, error: 'device_not_found' },
  );
});

test('host waits only at the current authorized revision and stop at expiry', () => {
  const core = new SessionCore();
  const now = 1000000;
  core.init(BASE, now);
  const hash = BASE.hostSecretHash;
  const initial = core.hostView(hash, now).revision;
  assert.equal(core.hostWaitMs('invalid', initial, now), 0);
  assert.equal(core.hostWaitMs(hash, 0, now), 0);
  assert.equal(core.hostWaitMs(hash, initial, now), 4000);
  assert.equal(core.hostWaitMs(hash, initial, now + LIMITS.pairingTtlMs - 25), 25);
  const device = core.pair({
    pairingTokenHash: BASE.pairingTokenHash,
    deviceId: 'd', deviceSecretHash: 'secret', peerId: 'peer', name: 'Phone',
  }, now);
  assert.equal(core.hostWaitMs(hash, initial, now), 0);
  const revision = core.hostView(hash, now).revision;
  assert.equal(core.hostWaitMs(hash, revision, device.pendingExpiresAt - 75), 75);
  assert.equal(core.hostWaitMs(hash, revision, now + LIMITS.sessionIdleMs), 0);
});

import { sanitizeName, safeEqual } from './util.js';

export const LIMITS = Object.freeze({
  sessionMaxMs: 12 * 60 * 60 * 1000,
  sessionIdleMs: 30 * 60 * 1000,
  pairingTtlMs: 5 * 60 * 1000,
  pendingTtlMs: 2 * 60 * 1000,
  maxApproved: 3,
  maxPending: 5,
  maxDevices: 20,
  maxFailedPairs: 10,
});

function effectiveStatus(device, now) {
  if (device.status === 'pending' && now >= device.pendingExpiresAt) {
    return 'expired';
  }
  return device.status;
}

function deviceView(deviceId, device, now) {
  return {
    deviceId,
    peerId: device.peerId,
    name: device.name,
    status: effectiveStatus(device, now),
    createdAt: device.createdAt,
    pendingExpiresAt: device.pendingExpiresAt,
  };
}

export class SessionCore {
  constructor(state = null) {
    this.state = state;
    this.dirty = false;
  }

  _requireActive(now) {
    if (!this.state || now >= this.state.expiresAt) {
      return { ok: false, status: 404, error: 'session_not_found' };
    }
    return null;
  }

  _requireHost(hostSecretHash, now) {
    const inactive = this._requireActive(now);
    if (inactive) {
      return inactive;
    }
    if (!safeEqual(this.state.hostSecretHash, hostSecretHash)) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    return null;
  }

  _touch(now) {
    const nextExpiry = Math.min(this.state.absoluteExpiresAt, now + LIMITS.sessionIdleMs);
    if (nextExpiry > this.state.expiresAt) {
      this.state.expiresAt = nextExpiry;
      this.dirty = true;
    }
  }

  init({ sessionId, hostSecretHash, hostPeerId, pairingTokenHash }, now) {
    if (this.state !== null) {
      return { ok: false, status: 409, error: 'session_exists' };
    }
    const absoluteExpiresAt = now + LIMITS.sessionMaxMs;
    const expiresAt = Math.min(absoluteExpiresAt, now + LIMITS.sessionIdleMs);
    const pairingExpiresAt = now + LIMITS.pairingTtlMs;
    this.state = {
      v: 1,
      sessionId,
      room: `ems/${sessionId}`,
      createdAt: now,
      absoluteExpiresAt,
      expiresAt,
      hostSecretHash,
      hostPeerId,
      pairing: {
        tokenHash: pairingTokenHash,
        expiresAt: pairingExpiresAt,
      },
      failedPairs: 0,
      devices: {},
      revision: 1,
    };
    this.dirty = true;
    return {
      ok: true,
      room: this.state.room,
      expiresAt: this.state.expiresAt,
      pairingExpiresAt,
    };
  }

  // Only an authenticated reader with the current revision can wait. Expiry
  // changes the effective roster without a write, so wake at that boundary.
  hostWaitMs(hostSecretHash, since, now) {
    if (!since || this._requireHost(hostSecretHash, now) || since !== this.state.revision) return 0;
    let end = Math.min(now + 4000, this.state.expiresAt);
    if (this.state.pairing?.expiresAt > now) end = Math.min(end, this.state.pairing.expiresAt);
    for (const d of Object.values(this.state.devices)) {
      if (effectiveStatus(d, now) === 'pending') end = Math.min(end, d.pendingExpiresAt);
    }
    return end - now;
  }

  hostView(hostSecretHash, now) {
    const err = this._requireHost(hostSecretHash, now);
    if (err) {
      return err;
    }
    this._touch(now);
    const pairingActive = Boolean(this.state.pairing && now < this.state.pairing.expiresAt);
    const devices = Object.entries(this.state.devices).map(([id, d]) => deviceView(id, d, now));
    return {
      ok: true,
      expiresAt: this.state.expiresAt,
      pairing: {
        active: pairingActive,
        expiresAt: pairingActive ? this.state.pairing.expiresAt : null,
      },
      devices,
      revision: this.state.revision,
    };
  }

  rotatePairing(hostSecretHash, pairingTokenHash, now) {
    const err = this._requireHost(hostSecretHash, now);
    if (err) {
      return err;
    }
    this._touch(now);
    const pairingExpiresAt = now + LIMITS.pairingTtlMs;
    this.state.pairing = {
      tokenHash: pairingTokenHash,
      expiresAt: pairingExpiresAt,
    };
    this.state.failedPairs = 0;
    this.state.revision += 1;
    this.dirty = true;
    return { ok: true, pairingExpiresAt };
  }

  pair({ pairingTokenHash, deviceId, deviceSecretHash, peerId, name }, now) {
    const inactive = this._requireActive(now);
    if (inactive) {
      return inactive;
    }

    const pairing = this.state.pairing;
    if (!pairing || now >= pairing.expiresAt || !safeEqual(pairing.tokenHash, pairingTokenHash)) {
      this.state.failedPairs += 1;
      if (pairing && this.state.failedPairs >= LIMITS.maxFailedPairs) {
        this.state.pairing = null;
        this.state.revision += 1;
      }
      this.dirty = true;
      return { ok: false, status: 404, error: 'pairing_invalid' };
    }

    // Prune expired pending devices before checking device limits.
    for (const [id, d] of Object.entries(this.state.devices)) {
      if (effectiveStatus(d, now) === 'expired') {
        delete this.state.devices[id];
        this.dirty = true;
      }
    }

    const allDevices = Object.values(this.state.devices);
    const pendingCount = allDevices.filter((d) => d.status === 'pending').length;
    if (pendingCount >= LIMITS.maxPending || allDevices.length >= LIMITS.maxDevices) {
      return { ok: false, status: 429, error: 'too_many_devices' };
    }

    const pendingExpiresAt = now + LIMITS.pendingTtlMs;
    this.state.pairing = null;
    this.state.failedPairs = 0;
    this.state.devices[deviceId] = {
      secretHash: deviceSecretHash,
      peerId,
      name: sanitizeName(name),
      status: 'pending',
      createdAt: now,
      pendingExpiresAt,
      decidedAt: null,
    };
    this.state.revision += 1;
    this.dirty = true;

    return { ok: true, pendingExpiresAt };
  }

  decide(hostSecretHash, deviceId, action, now) {
    const err = this._requireHost(hostSecretHash, now);
    if (err) {
      return err;
    }
    this._touch(now);

    const device = this.state.devices[deviceId];
    if (!device) {
      return { ok: false, status: 404, error: 'device_not_found' };
    }

    const status = effectiveStatus(device, now);
    if (action === 'approve') {
      if (status === 'expired') {
        return { ok: false, status: 409, error: 'device_expired' };
      }
      if (status !== 'pending') {
        return { ok: false, status: 409, error: 'invalid_transition' };
      }
      const approvedCount = Object.values(this.state.devices).filter((d) => d.status === 'approved').length;
      if (approvedCount >= LIMITS.maxApproved) {
        return { ok: false, status: 409, error: 'too_many_approved' };
      }
      device.status = 'approved';
      device.decidedAt = now;
    } else if (action === 'reject') {
      if (status !== 'pending') {
        return { ok: false, status: 409, error: 'invalid_transition' };
      }
      device.status = 'rejected';
      device.decidedAt = now;
    } else if (action === 'revoke') {
      if (status !== 'pending' && status !== 'approved') {
        return { ok: false, status: 409, error: 'invalid_transition' };
      }
      device.status = 'revoked';
      device.decidedAt = now;
    } else {
      return { ok: false, status: 409, error: 'invalid_transition' };
    }

    this.state.revision += 1;
    this.dirty = true;
    return { ok: true, device: deviceView(deviceId, device, now) };
  }

  deviceStatus(deviceId, deviceSecretHash, now) {
    const inactive = this._requireActive(now);
    if (inactive) {
      return inactive;
    }
    const device = this.state.devices[deviceId];
    if (!device || !safeEqual(device.secretHash, deviceSecretHash)) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    return {
      ok: true,
      status: effectiveStatus(device, now),
      pendingExpiresAt: device.pendingExpiresAt,
    };
  }

  authorizeCredentials(auth, now) {
    const inactive = this._requireActive(now);
    if (inactive) {
      return inactive;
    }

    if (auth && typeof auth.hostSecretHash === 'string') {
      if (!safeEqual(this.state.hostSecretHash, auth.hostSecretHash)) {
        return { ok: false, status: 401, error: 'unauthorized' };
      }
      this._touch(now);
      const approvedPeers = Object.values(this.state.devices)
        .filter((d) => d.status === 'approved')
        .map((d) => d.peerId);
      return {
        ok: true,
        role: 'host',
        selfId: this.state.hostPeerId,
        room: this.state.room,
        hostPeerId: this.state.hostPeerId,
        approvedPeers,
      };
    }

    const deviceId = auth?.deviceId;
    const deviceSecretHash = auth?.deviceSecretHash;
    const device = typeof deviceId === 'string' ? this.state.devices[deviceId] : null;
    if (!device || !safeEqual(device.secretHash, deviceSecretHash)) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    if (effectiveStatus(device, now) !== 'approved') {
      return { ok: false, status: 403, error: 'not_approved' };
    }
    return {
      ok: true,
      role: 'remote',
      selfId: device.peerId,
      room: this.state.room,
      hostPeerId: this.state.hostPeerId,
    };
  }

  close(hostSecretHash, now) {
    const err = this._requireHost(hostSecretHash, now);
    if (err) {
      return err;
    }
    return { ok: true };
  }
}

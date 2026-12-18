import { DurableObject } from 'cloudflare:workers';
import { SessionCore } from './session-core.js';

export class RemoteSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.waiters = new Map();
    this.core = new SessionCore(null);
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get('s');
      this.core = new SessionCore(saved ?? null);
    });
  }

  async _commit() {
    if (!this.core.dirty) {
      return;
    }
    await Promise.all([
      this.ctx.storage.put('s', this.core.state),
      this.ctx.storage.setAlarm(this.core.state.expiresAt),
    ]);
    this.core.dirty = false;
  }

  // Register synchronously with the status check. Never hold the DO input
  // gate while waiting. Abandoned requests expire even if nobody writes.
  #wait(key, ms) {
    const readers = this.waiters.get(key) ?? new Set();
    if (readers.size >= 4) return null;
    this.waiters.set(key, readers);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        readers.delete(finish);
        if (!readers.size) this.waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      readers.add(finish);
    });
  }

  #wake(key) {
    for (const finish of this.waiters.get(key) ?? []) finish();
  }

  #reset() {
    this.core = new SessionCore(null);
    for (const key of this.waiters.keys()) this.#wake(key);
  }

  async init(args) {
    const result = this.core.init(args, Date.now());
    await this._commit();
    return result;
  }

  async hostView(hostSecretHash, since = 0) {
    const ms = this.core.hostWaitMs(hostSecretHash, since, Date.now());
    if (ms > 0) {
      const waiting = this.#wait('host', ms);
      if (!waiting) return { ok: false, status: 429, error: 'rate_limited' };
      await waiting;
    }
    const result = this.core.hostView(hostSecretHash, Date.now());
    await this._commit();
    return result;
  }

  async rotatePairing(hostSecretHash, pairingTokenHash) {
    const result = this.core.rotatePairing(hostSecretHash, pairingTokenHash, Date.now());
    await this._commit();
    if (result.ok) this.#wake('host');
    return result;
  }

  async pair(args) {
    const before = this.core.state?.revision;
    const result = this.core.pair(args, Date.now());
    await this._commit();
    if (before !== this.core.state?.revision) this.#wake('host');
    return result;
  }

  async decide(hostSecretHash, deviceId, action) {
    const result = this.core.decide(hostSecretHash, deviceId, action, Date.now());
    await this._commit();
    if (result.ok) {
      this.#wake('host');
      this.#wake(deviceId);
    }
    return result;
  }

  async deviceStatus(deviceId, deviceSecretHash, wait = false) {
    const now = Date.now();
    const current = this.core.deviceStatus(deviceId, deviceSecretHash, now);
    if (!wait || !current.ok || current.status !== 'pending') return current;
    const ms = Math.min(10000, current.pendingExpiresAt - now, this.core.state.expiresAt - now);
    const waiting = this.#wait(deviceId, ms);
    if (!waiting) return { ok: false, status: 429, error: 'rate_limited' };
    await waiting;
    return this.core.deviceStatus(deviceId, deviceSecretHash, Date.now());
  }

  async authorizeCredentials(auth) {
    const result = this.core.authorizeCredentials(auth, Date.now());
    await this._commit();
    return result;
  }

  async close(hostSecretHash) {
    const result = this.core.close(hostSecretHash, Date.now());
    if (result.ok) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.#reset();
    }
    return result;
  }

  async alarm() {
    const now = Date.now();
    if (!this.core.state || now >= this.core.state.expiresAt) {
      await this.ctx.storage.deleteAll();
      this.#reset();
      return;
    }
    await this.ctx.storage.setAlarm(this.core.state.expiresAt);
  }
}

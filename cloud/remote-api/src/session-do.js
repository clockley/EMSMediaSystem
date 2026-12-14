import { DurableObject } from 'cloudflare:workers';
import { SessionCore } from './session-core.js';

export class RemoteSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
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
    await this.ctx.storage.put('s', this.core.state);
    await this.ctx.storage.setAlarm(this.core.state.expiresAt);
    this.core.dirty = false;
  }

  async init(args) {
    const result = this.core.init(args, Date.now());
    await this._commit();
    return result;
  }

  async hostView(hostSecretHash) {
    const result = this.core.hostView(hostSecretHash, Date.now());
    await this._commit();
    return result;
  }

  async rotatePairing(hostSecretHash, pairingTokenHash) {
    const result = this.core.rotatePairing(hostSecretHash, pairingTokenHash, Date.now());
    await this._commit();
    return result;
  }

  async pair(args) {
    const result = this.core.pair(args, Date.now());
    await this._commit();
    return result;
  }

  async decide(hostSecretHash, deviceId, action) {
    const result = this.core.decide(hostSecretHash, deviceId, action, Date.now());
    await this._commit();
    return result;
  }

  async deviceStatus(deviceId, deviceSecretHash) {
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
      this.core = new SessionCore(null);
    }
    return result;
  }

  async alarm() {
    const now = Date.now();
    if (!this.core.state || now >= this.core.state.expiresAt) {
      await this.ctx.storage.deleteAll();
      this.core = new SessionCore(null);
      return;
    }
    await this.ctx.storage.setAlarm(this.core.state.expiresAt);
  }
}

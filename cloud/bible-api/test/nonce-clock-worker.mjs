// Test-only entry point. Advance time in this isolated Worker without waiting
// for real alarms or adding maintenance methods to the production RPC surface.
import { AccountDevices as Devices, RequestNonces as Nonces, UpstreamBreaker as Breaker } from "../src/worker.mjs";
export { default } from "../src/worker.mjs";

export class AccountDevices extends Devices {
  async enrollAt(time, ...args) {
    return this.enroll(args[0], args[1], args[2], time, args[3] ?? null);
  }
  async verifyAt(time, ...args) {
    return this.verifyAndTouch(args[0], args[1], args[2], args[3], time, args[4] ?? false);
  }
  async listAt(time, ...args) {
    return this.list(args[0], args[1], args[2], time);
  }
  async removeAt(time, ...args) {
    return this.remove(args[0], args[1], args[2], args[3], time);
  }
  resetInstance() {
    this.ctx.abort("test restart");
  }
}

export class UpstreamBreaker extends Breaker {
  // Keep the simulated clock ahead of the runtime's real alarm scheduler.
  async reserveAt(time, kind, installation, extraWork = false) {
    const original = Date.now;
    Date.now = () => Date.UTC(2099, 0, 1) + time;
    try {
      if (kind === "alarm") {
        await this.ctx.storage.deleteAlarm();
        return await this.alarm();
      }
      return await this.reserve(kind, installation, extraWork);
    } finally {
      Date.now = original;
    }
  }

  seedLegacy(all, searches) {
    const timestamp = offset => Date.UTC(2099, 0, 1) + offset;
    this.ctx.storage.kv.put("misses", { all: all.map(timestamp), searches: searches.map(timestamp) });
  }

  async snapshot() {
    const { kv } = this.ctx.storage;
    return JSON.stringify({
      alarm: await this.ctx.storage.getAlarm(),
      metrics: kv.get("metrics"),
      stored: kv.get("misses")?.all.length ?? 0,
    });
  }

  resetInstance() {
    this.ctx.abort("test restart");
  }
}

export class RequestNonces extends Nonces {
  seedLegacyWork(id, time) {
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE work (id TEXT PRIMARY KEY, spent INTEGER NOT NULL, expires INTEGER NOT NULL)");
    sql.exec("INSERT INTO work VALUES (?, ?, ?)", id, time, time + 120_000);
  }

  async runAt(time, ...claim) {
    const original = Date.now;
    Date.now = () => time;
    try {
      if (claim.length) return (await this.claim(...claim)).status;
      await this.ctx.storage.deleteAlarm();
      await this.alarm();
    } finally {
      Date.now = original;
    }
  }

  resetInstance() {
    this.ctx.abort("test restart");
  }

  simulateLegacyStorage() {
    const { kv } = this.ctx.storage;
    kv.delete("idleUntil");
    kv.put("enrolledAt", Date.now());
    kv.put("contentSpends", [Date.now()]);
  }

  hasPricingHistory() {
    const { kv } = this.ctx.storage;
    return kv.get("enrolledAt") !== undefined || kv.get("contentSpends") !== undefined;
  }

  async snapshot() {
    const { storage } = this.ctx;
    const tables = storage.sql.exec(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('used', 'work') ORDER BY name",
    ).toArray();
    return JSON.stringify({
      alarm: await storage.getAlarm(),
      idleUntil: storage.kv.get("idleUntil") ?? null,
      rows: tables.map(({ name }) => storage.sql.exec(`SELECT COUNT(*) AS n FROM ${name}`).one().n),
    });
  }
}

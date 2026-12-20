// Test-only entry point. Advance time in this isolated Worker without waiting
// for real alarms or adding maintenance methods to the production RPC surface.
import { RequestNonces as Nonces } from "../src/worker.mjs";
export { default } from "../src/worker.mjs";

export class RequestNonces extends Nonces {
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
    this.ctx.storage.kv.delete("idleUntil");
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

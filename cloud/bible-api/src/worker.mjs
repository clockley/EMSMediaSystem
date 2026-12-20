import { DurableObject } from "cloudflare:workers";
import { MAX_RECENT_PROOFS, workCost } from "./altcha.mjs";
export { default } from "./index.mjs";

const PRUNE_DELAY_MS = 3 * 60_000;
const IDLE_TTL_MS = 24 * 60 * 60_000;

// One object per signing key across all PoPs and credential renewals.
export class RequestNonces extends DurableObject {
  #tablesReady = false;

  // deleteAll() drops the schema even if this instance stays in memory.
  #ensureTables() {
    if (this.#tablesReady) return;
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS used (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS work (id TEXT PRIMARY KEY, spent INTEGER NOT NULL, expires INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS work_spent ON work(spent)");
    this.#tablesReady = true;
  }

  async claim(nonce, expiresAt, scope, ticket) {
    const storage = this.ctx.storage;
    const scheduled = await storage.getAlarm();
    const now = Date.now();
    if (expiresAt <= now) return { status: "replay" };
    // A verified enrollment proof can expire in transit to this object.
    if (scope === "enroll" && (!ticket || ticket.expiresAt <= now)) return { status: "challenge", count: 0 };
    this.#ensureTables();
    if (!storage.sql.exec(
      "INSERT OR IGNORE INTO used VALUES (?, ?) RETURNING nonce", nonce, expiresAt,
    ).toArray().length) return { status: "replay" };

    // Commit activity and proof redemption together with the fresh nonce.
    storage.kv.put("idleUntil", now + IDLE_TTL_MS);
    const result = this.#claimWork(scope, ticket, now);
    // A returning key may have only its idle deletion alarm scheduled.
    const pruneAt = now + PRUNE_DELAY_MS;
    if (scheduled === null || scheduled > pruneAt) await storage.setAlarm(pruneAt);
    return result;
  }

  #claimWork(scope, ticket, now) {
    if (scope === "view") return { status: "ok" };

    // Stop counting once difficulty is saturated. Keep every unexpired ID for replay checks.
    const { sql } = this.ctx.storage;
    const { count } = sql.exec(
      "SELECT COUNT(*) AS count FROM (SELECT 1 FROM work WHERE spent > ? LIMIT ?)", now - 60_000, MAX_RECENT_PROOFS,
    ).one();
    if (!ticket || ticket.expiresAt <= now) return { status: "challenge", count };
    if (sql.exec("SELECT 1 FROM work WHERE id = ?", ticket.id).toArray().length) return { status: "replay" };
    if (ticket.cost < workCost(scope, count)) return { status: "challenge", count };
    sql.exec("INSERT INTO work VALUES (?, ?, ?)", ticket.id, now, Math.max(ticket.expiresAt, now + 60_000));
    return { status: "ok", count: count + 1 };
  }

  async alarm() {
    const storage = this.ctx.storage;
    const now = Date.now();
    let idleUntil = storage.kv.get("idleUntil");
    if (idleUntil === undefined) {
      // An old deployment may have scheduled pruning without recording activity.
      // A duplicate alarm after deletion must leave the empty object untouched.
      if (!storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE name = 'used'").toArray().length) return;
      idleUntil = now + IDLE_TTL_MS;
      storage.kv.put("idleUntil", idleUntil);
    }
    storage.sql.exec("DELETE FROM used WHERE expires <= ?", now);
    storage.sql.exec("DELETE FROM work WHERE expires <= ?", now);
    const { next } = storage.sql.exec(
      "SELECT MIN(expires) AS next FROM (SELECT expires FROM used UNION ALL SELECT expires FROM work)",
    ).one();
    if (next !== null) {
      await storage.setAlarm(next + 60_000);
    } else if (now < idleUntil) {
      await storage.setAlarm(idleUntil);
    } else {
      await storage.deleteAll();
      this.#tablesReady = false;
    }
  }
}

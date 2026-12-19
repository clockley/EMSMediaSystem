import { DurableObject } from "cloudflare:workers";
import { MAX_RECENT_PROOFS, workCost } from "./altcha.mjs";
export { default } from "./index.mjs";

// One object per signing key across all PoPs and credential renewals.
export class RequestNonces extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS used (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS work (id TEXT PRIMARY KEY, spent INTEGER NOT NULL, expires INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS work_spent ON work(spent)");
  }

  async claim(nonce, expiresAt, scope, ticket) {
    const storage = this.ctx.storage;
    if (await storage.getAlarm() === null) await storage.setAlarm(Date.now() + 180_000);
    // All checks and writes after the alarm setup are synchronous. A concurrent
    // request cannot spend the same solution or race a change in difficulty.
    const now = Date.now();
    const sql = storage.sql;
    if (expiresAt <= now || !sql.exec(
      "INSERT OR IGNORE INTO used VALUES (?, ?) RETURNING nonce", nonce, expiresAt,
    ).toArray().length) return { status: "replay" };
    if (scope === "view") return { status: "ok" };

    // Stop counting once difficulty is saturated. Keep every unexpired ID for replay checks.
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
    storage.sql.exec("DELETE FROM used WHERE expires <= ?", now);
    storage.sql.exec("DELETE FROM work WHERE expires <= ?", now);
    const { next } = storage.sql.exec(
      "SELECT MIN(expires) AS next FROM (SELECT expires FROM used UNION ALL SELECT expires FROM work)",
    ).one();
    if (next !== null) await storage.setAlarm(next + 60_000);
  }
}

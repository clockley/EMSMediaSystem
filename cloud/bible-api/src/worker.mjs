import { DurableObject } from "cloudflare:workers";
import { ENROLLMENT_BURST, validWorkParameters } from "./altcha.mjs";
import { decideMiss, liveMisses, missPolicy, WINDOW_MS } from "./miss-policy.mjs";
export { default } from "./index.mjs";

const PRUNE_DELAY_MS = 3 * 60_000;
const IDLE_TTL_MS = 24 * 60 * 60_000;
const SEARCH_WORK_UNITS = 4;

// Keep the timestamp lists readable by the previous deployment during rollback.
function saveMisses(kv, entries) {
  if (!entries.length) return kv.delete("misses");
  kv.put("misses", {
    entries, all: entries.map(entry => entry.at),
    searches: entries.filter(entry => entry.kind === "search").map(entry => entry.at),
  });
}

// One coordination point for the upstream account. Hits never visit this object.
export class UpstreamBreaker extends DurableObject {
  async reserve(kind, installation, extraWork = false) {
    const policy = missPolicy(this.env);
    if (!policy || typeof kind !== "string" || !Object.hasOwn(policy.reserve, kind) || typeof installation !== "string" ||
        !/^[0-9a-f]{32}$/.test(installation) || typeof extraWork !== "boolean") return null;

    const now = Date.now();
    const storage = this.ctx.storage;
    const { kv } = storage;
    const entries = liveMisses(kv.get("misses"), now);
    const { result, usage } = decideMiss(policy, entries, kind, installation, extraWork, now);
    // No await between reading the current window and committing a decision.
    if (result.status === "ok") {
      entries.push({ at: now, kind, installation });
      saveMisses(kv, entries);
    }

    // One aggregate log per active minute, even during a burst of rejections.
    const prior = kv.get("metrics");
    const metrics = prior ?? {
      startedAt: now, admitted: 0, rejected: 0, challenged: 0,
      byRoute: { catalog: 0, books: 0, chapter: 0, search: 0 },
      rejectedByRoute: { catalog: 0, books: 0, chapter: 0, search: 0 },
      denials: { global: 0, search: 0, reserved: 0, installation: 0, fairness: 0 },
      peak: 0, peakSearches: 0, peakShared: 0,
      limit: policy.total, searchLimit: policy.searches, sharedLimit: policy.shared,
    };
    if (result.status === "ok") {
      metrics.admitted++;
      metrics.byRoute[kind]++;
    } else if (result.status === "limited") {
      metrics.rejected++;
      metrics.rejectedByRoute[kind]++;
      metrics.denials[result.reason]++;
    } else {
      metrics.challenged++;
    }
    metrics.peak = Math.max(metrics.peak, usage.total);
    metrics.peakSearches = Math.max(metrics.peakSearches, usage.searches);
    metrics.peakShared = Math.max(metrics.peakShared, usage.shared);
    kv.put("metrics", metrics);
    if (!prior) await storage.setAlarm(now + WINDOW_MS);
    return result;
  }

  async alarm() {
    const storage = this.ctx.storage;
    const { kv } = storage;
    const now = Date.now();
    const metrics = kv.get("metrics");
    if (metrics) {
      const decisions = metrics.admitted + metrics.rejected;
      const summary = {
        event: "bible_upstream_budget", ...metrics, elapsedMs: now - metrics.startedAt,
        rejectionRate: decisions ? metrics.rejected / decisions : 0,
      };
      if (metrics.rejected) console.warn(summary);
      else console.info(summary);
      kv.delete("metrics");
    }
    // Clear installation hashes even when traffic stops entirely.
    const entries = liveMisses(kv.get("misses"), now);
    saveMisses(kv, entries);
    if (entries.length) await storage.setAlarm(entries.at(-1).at + WINDOW_MS);
  }
}

// One object per signing key across all PoPs and credential renewals.
export class RequestNonces extends DurableObject {
  #tablesReady = false;

  // deleteAll() drops the schema even if this instance stays in memory.
  #ensureTables() {
    if (this.#tablesReady) return;
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS used (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    sql.exec(`CREATE TABLE IF NOT EXISTS work (
      id TEXT PRIMARY KEY, spent INTEGER NOT NULL, expires INTEGER NOT NULL, units INTEGER NOT NULL DEFAULT 1
    )`);
    // Keep outstanding replay IDs and count pre-upgrade spends at their old price.
    if (!sql.exec("PRAGMA table_info(work)").toArray().some(column => column.name === "units")) {
      sql.exec("ALTER TABLE work ADD COLUMN units INTEGER NOT NULL DEFAULT 1");
    }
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

    const { sql } = this.ctx.storage;
    const live = ticket && ticket.expiresAt > now;
    if (live && sql.exec("SELECT 1 FROM work WHERE id = ?", ticket.id).toArray().length) return { status: "replay" };

    // Only initial enrollment can use a shorter prefix. Recheck the key's
    // recent activity when the proof is spent, including other operations.
    const count = scope === "enroll" ? sql.exec(
      "SELECT COALESCE(SUM(units), 0) AS count FROM (SELECT units FROM work WHERE spent > ? LIMIT ?)",
      now - 60_000, ENROLLMENT_BURST,
    ).one().count : 0;
    if (!live || !validWorkParameters(ticket, scope, count)) return { status: "challenge", count };

    sql.exec("INSERT INTO work (id, spent, expires, units) VALUES (?, ?, ?, ?)",
      ticket.id, now, Math.max(ticket.expiresAt, now + 60_000), scope === "search" ? SEARCH_WORK_UNITS : 1);
    return { status: "ok" };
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
    // Retire the previous deployment's per-key pricing history on normal cleanup.
    for (const key of ["enrolledAt", "contentSpends"]) {
      if (storage.kv.get(key) !== undefined) storage.kv.delete(key);
    }
    const { next } = storage.sql.exec(
      "SELECT MIN(expires) AS next FROM (SELECT expires FROM used UNION ALL SELECT expires FROM work)",
    ).one();
    if (next !== null) {
      await storage.setAlarm(next + 60_000);
    } else if (now < idleUntil) {
      await storage.setAlarm(idleUntil);
    } else {
      this.#tablesReady = false;
      await storage.deleteAll();
    }
  }
}

import { DurableObject } from "cloudflare:workers";
import { ENROLLMENT_BURST, validWorkParameters } from "./altcha.mjs";
import { decideMiss, liveMisses, missPolicy, WINDOW_MS } from "./miss-policy.mjs";
import { SharedCache } from "./shared-cache.mjs";
export { AccountDevices } from "./account-devices.mjs";
export { default } from "./index.mjs";

const PRUNE_DELAY_MS = 3 * 60_000;
const IDLE_TTL_MS = 24 * 60 * 60_000;
const SEARCH_WORK_UNITS = 4;
const FILL_TIMEOUT_MS = 10_000;
// Catalog replies can be much larger than content. Limit the number of
// outstanding RPCs that can receive the same payload at once.
const MAX_WAIT_UNITS = 128;

// Keep the timestamp lists readable by the previous deployment during rollback.
function saveMisses(kv, entries) {
  if (!entries.length) return kv.delete("misses");
  kv.put("misses", {
    entries, all: entries.map(entry => entry.at),
    searches: entries.filter(entry => entry.kind === "search").map(entry => entry.at),
  });
}

// Edge hits never visit this object. Check the shared ciphertext before
// spending a slot in the same RPC that already handles edge misses.
export class UpstreamBreaker extends DurableObject {
  #shared = new SharedCache();
  #fills = new Map();
  #unshareableFills = new Map();
  #waitUnits = 0;

  // Only an admitted caller can start a fill. Keep the handle private to
  // the Worker, and expire it even if that Worker never reports completion.
  #startFill(kind, slot) {
    const id = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(() => this.#finishFill(slot, id, false), FILL_TIMEOUT_MS);
    this.#fills.set(slot, { id, kind, timer, promise, resolve, units: 0 });
    return id;
  }

  #finishFill(slot, id, success) {
    const fill = this.#fills.get(slot);
    if (!fill || fill.id !== id) return;
    clearTimeout(fill.timer);
    this.#fills.delete(slot);
    this.#waitUnits -= fill.units;
    fill.resolve(success);
  }

  remember(kind, slot, at, bytes, id = null) {
    const fill = this.#fills.get(slot);
    if (fill ? fill.id !== id || fill.kind !== kind : id !== null) return;
    const now = Date.now();
    if (this.env.SHARED_CACHE === true) this.#shared.put(kind, slot, at, bytes, now);
    // A successful but oversized response can still be cached at the edge.
    // Its waiters must make their own quota decisions.
    if (at !== null && bytes === null) {
      this.#unshareableFills.set(slot, now + FILL_TIMEOUT_MS);
    }
    this.#finishFill(slot, id, at !== null);
  }

  async waitForFill(kind, installation, extraWork, slot) {
    const fill = this.#fills.get(slot);
    if (fill) {
      const units = kind === "catalog" ? 4 : 1;
      if (fill.kind !== kind || this.#waitUnits + units > MAX_WAIT_UNITS) return null;
      // Release the entire group on completion even if a waiter disconnects.
      fill.units += units;
      this.#waitUnits += units;
      if (!await fill.promise) return null;
    } else if (!this.#shared.get(kind, slot, Date.now())) {
      const now = Date.now();
      const unshareableUntil = this.#unshareableFills.get(slot) ?? 0;
      if (unshareableUntil <= now) {
        if (unshareableUntil) this.#unshareableFills.delete(slot);
        // A fast failure, timeout or restart can race the second RPC. Do not
        // turn every delayed waiter into a fresh independent upstream fetch.
        return null;
      }
    }
    // The fill may have finished before this RPC arrived. Recheck the
    // ciphertext and every admission constraint after the wait.
    return this.reserve(kind, installation, extraWork, slot);
  }

  async reserve(kind, installation, extraWork = false, slot = null, coordinate = false) {
    const policy = missPolicy(this.env);
    if (!policy || typeof kind !== "string" || !Object.hasOwn(policy.reserve, kind) || typeof installation !== "string" ||
        !/^[0-9a-f]{32}$/.test(installation) || typeof extraWork !== "boolean" ||
        (slot !== null && (typeof slot !== "string" || !/^[a-f0-9]{64}$/.test(slot)))) return null;

    const now = Date.now();
    const storage = this.ctx.storage;
    const { kv } = storage;
    const bytes = this.env.SHARED_CACHE === true && slot && this.#shared.get(kind, slot, now);
    let result, usage;
    if (bytes) {
      result = { status: "hit", bytes };
    } else {
      // Older Workers can read shared records but do not report failed fills.
      const claim = coordinate === true && slot && this.env.SHARED_CACHE === true;
      if (claim && this.#fills.has(slot)) return { status: "pending" };
      const entries = liveMisses(kv.get("misses"), now);
      ({ result, usage } = decideMiss(policy, entries, kind, installation, extraWork, now));
      // No await between reading the current window and committing a decision.
      if (result.status === "ok") {
        entries.push({ at: now, kind, installation });
        saveMisses(kv, entries);
        if (claim) result.fillId = this.#startFill(kind, slot);
      }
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
    metrics.sharedCacheHits ??= { catalog: 0, books: 0, chapter: 0, search: 0 };
    if (result.status === "hit") {
      metrics.sharedCacheHits[kind]++;
    } else if (result.status === "ok") {
      metrics.admitted++;
      metrics.byRoute[kind]++;
    } else if (result.status === "limited") {
      metrics.rejected++;
      metrics.rejectedByRoute[kind]++;
      metrics.denials[result.reason]++;
    } else {
      metrics.challenged++;
    }
    if (usage) {
      metrics.peak = Math.max(metrics.peak, usage.total);
      metrics.peakSearches = Math.max(metrics.peakSearches, usage.searches);
      metrics.peakShared = Math.max(metrics.peakShared, usage.shared);
    }
    kv.put("metrics", metrics);
    if (!prior) await storage.setAlarm(now + WINDOW_MS);
    return result;
  }

  async alarm() {
    const storage = this.ctx.storage;
    const { kv } = storage;
    const now = Date.now();
    this.#shared.prune(now);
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

import { DurableObject } from "cloudflare:workers";
export { DEFAULT_ACCOUNT_SEATS, DEFAULT_DEVICE_REMOVALS_PER_30_DAYS } from "./index.mjs";

export const REMOVAL_WINDOW_DAYS = 30;
export const REMOVAL_WINDOW_MS = REMOVAL_WINDOW_DAYS * 24 * 60 * 60_000;

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function normalizeDeviceId(value) {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  return UUID.test(id) ? id : "";
}

function normalizeKeyId(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeCountry(value) {
  const country = typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : "";
}

// One object per Clerk userId across all PoPs and installations.
export class AccountDevices extends DurableObject {
  #tablesReady = false;

  #ensureTables() {
    if (this.#tablesReady) return;
    const { sql } = this.ctx.storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS devices (
      key_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL UNIQUE,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      country TEXT NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS removals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key_id TEXT NOT NULL,
      removed_at INTEGER NOT NULL,
      counts_toward_limit INTEGER NOT NULL DEFAULT 1
    )`);
    if (!sql.exec("PRAGMA table_info(removals)").toArray().some(col => col.name === "counts_toward_limit")) {
      sql.exec("ALTER TABLE removals ADD COLUMN counts_toward_limit INTEGER NOT NULL DEFAULT 1");
    }
    sql.exec("CREATE INDEX IF NOT EXISTS removals_at ON removals(removed_at)");
    sql.exec("CREATE INDEX IF NOT EXISTS removals_key ON removals(key_id)");
    this.#tablesReady = true;
  }

  #withinSeats(keyId, seats) {
    const rows = this.ctx.storage.sql.exec(
      "SELECT key_id FROM devices ORDER BY last_seen DESC, first_seen ASC, key_id ASC LIMIT ?",
      seats,
    ).toArray();
    return rows.some(row => row.key_id === keyId);
  }

  #touch(keyId, country, now) {
    // Calls from different edges can reach this object out of timestamp order.
    this.ctx.storage.sql.exec(
      "UPDATE devices SET last_seen = ?, country = ? WHERE key_id = ? AND last_seen <= ?",
      now, country, keyId, now,
    );
  }

  #pruneRemovals(cutoff) {
    this.ctx.storage.sql.exec("DELETE FROM removals WHERE removed_at <= ?", cutoff);
  }

  #removalSummary(removalLimit, now) {
    const cutoff = now - REMOVAL_WINDOW_MS;
    this.#pruneRemovals(cutoff);
    const { sql } = this.ctx.storage;
    // If the configured cap fell, several removals may need to expire first.
    const counted = sql.exec(
      "SELECT removed_at FROM removals WHERE counts_toward_limit = 1 ORDER BY removed_at DESC",
    ).toArray();
    const removalsUsed = counted.length;
    const blocking = counted[removalLimit - 1];
    const nextRemovalAt = blocking ? blocking.removed_at + REMOVAL_WINDOW_MS : null;
    return { removalsUsed, removalsLimit: removalLimit, removalWindowDays: REMOVAL_WINDOW_DAYS, nextRemovalAt };
  }

  #listPayload(currentKeyId, seats, removalLimit, now) {
    const summary = this.#removalSummary(removalLimit, now);
    const rows = this.ctx.storage.sql.exec(
      "SELECT key_id, device_id, first_seen, last_seen, country FROM devices",
    ).toArray();
    const normalizedKey = normalizeKeyId(currentKeyId);
    const devices = rows.map(row => ({
      deviceId: row.device_id,
      firstSeen: Number(row.first_seen),
      lastSeen: Number(row.last_seen),
      country: row.country,
      current: Boolean(normalizedKey && row.key_id === normalizedKey),
    }));
    devices.sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
      return a.firstSeen - b.firstSeen;
    });
    return { seats, ...summary, devices };
  }

  enroll(keyId, country, seats, now = Date.now(), preferredDeviceId = null) {
    const normalizedKey = normalizeKeyId(keyId);
    const normalizedCountry = normalizeCountry(country);
    const preferred = preferredDeviceId ? normalizeDeviceId(preferredDeviceId) : null;
    if (!normalizedKey || !Number.isSafeInteger(seats) || seats < 1 ||
        (preferredDeviceId !== null && !preferred)) {
      return { status: "invalid" };
    }
    this.#ensureTables();
    this.#pruneRemovals(now - REMOVAL_WINDOW_MS);
    const { sql } = this.ctx.storage;
    const existing = sql.exec(
      "SELECT device_id, country FROM devices WHERE key_id = ?",
      normalizedKey,
    ).toArray()[0];
    const count = Number(sql.exec("SELECT COUNT(*) AS count FROM devices").one().count);

    if (existing) {
      if (preferred && existing.device_id !== preferred) {
        return { status: "device_mismatch" };
      }
      if (count > seats && !this.#withinSeats(normalizedKey, seats)) {
        return { status: "limit_reached" };
      }
      this.#touch(normalizedKey, normalizedCountry || existing.country, now);
      return { status: "ok", deviceId: existing.device_id, reused: true };
    }

    if (sql.exec("SELECT 1 FROM removals WHERE key_id = ? LIMIT 1", normalizedKey).toArray().length) {
      return { status: "removed" };
    }
    if (preferred && sql.exec("SELECT 1 FROM devices WHERE device_id = ?", preferred).toArray().length) {
      return { status: "device_mismatch" };
    }
    if (count >= seats) {
      return { status: "limit_reached" };
    }
    const deviceId = preferred || crypto.randomUUID();
    sql.exec(
      "INSERT INTO devices (key_id, device_id, first_seen, last_seen, country) VALUES (?, ?, ?, ?, ?)",
      normalizedKey, deviceId, now, now, normalizedCountry,
    );
    return { status: "ok", deviceId, reused: false };
  }

  verifyAndTouch(keyId, deviceId, country, seats, now = Date.now(), allowRegister = false) {
    const normalizedKey = normalizeKeyId(keyId);
    const normalizedDevice = normalizeDeviceId(deviceId);
    const normalizedCountry = normalizeCountry(country);
    if (!normalizedKey || !normalizedDevice || !Number.isSafeInteger(seats) || seats < 1) {
      return { status: "unregistered" };
    }
    this.#ensureTables();
    this.#pruneRemovals(now - REMOVAL_WINDOW_MS);
    const { sql } = this.ctx.storage;
    const existing = sql.exec(
      "SELECT device_id, country FROM devices WHERE key_id = ?",
      normalizedKey,
    ).toArray()[0];

    if (existing) {
      if (existing.device_id !== normalizedDevice) {
        return { status: "device_mismatch" };
      }
      const count = Number(sql.exec("SELECT COUNT(*) AS count FROM devices").one().count);
      if (count > seats && !this.#withinSeats(normalizedKey, seats)) {
        return { status: "limit_reached" };
      }
      this.#touch(normalizedKey, normalizedCountry || existing.country, now);
      return { status: "ok", deviceId: existing.device_id };
    }

    if (sql.exec("SELECT 1 FROM removals WHERE key_id = ? LIMIT 1", normalizedKey).toArray().length) {
      return { status: "removed" };
    }
    if (!allowRegister) {
      return { status: "unregistered" };
    }
    if (sql.exec("SELECT 1 FROM devices WHERE device_id = ?", normalizedDevice).toArray().length) {
      return { status: "device_mismatch" };
    }
    const count = Number(sql.exec("SELECT COUNT(*) AS count FROM devices").one().count);
    if (count >= seats) {
      return { status: "limit_reached" };
    }
    sql.exec(
      "INSERT INTO devices (key_id, device_id, first_seen, last_seen, country) VALUES (?, ?, ?, ?, ?)",
      normalizedKey, normalizedDevice, now, now, normalizedCountry,
    );
    return { status: "ok", deviceId: normalizedDevice };
  }

  list(currentKeyId, seats, removalLimit, now = Date.now()) {
    this.#ensureTables();
    return this.#listPayload(currentKeyId, seats, removalLimit, now);
  }

  remove(targetDeviceId, currentKeyId, seats, removalLimit, now = Date.now()) {
    this.#ensureTables();
    const target = normalizeDeviceId(targetDeviceId);
    const normalizedKey = normalizeKeyId(currentKeyId);
    const summary = this.#removalSummary(removalLimit, now);
    if (!target) {
      return { status: "not_found", ...this.#listPayload(normalizedKey, seats, removalLimit, now) };
    }
    const { sql } = this.ctx.storage;
    const row = sql.exec(
      "SELECT key_id, device_id FROM devices WHERE device_id = ?",
      target,
    ).toArray()[0];
    if (!row) {
      return { status: "not_found", ...this.#listPayload(normalizedKey, seats, removalLimit, now) };
    }
    const count = Number(sql.exec("SELECT COUNT(*) AS count FROM devices").one().count);
    const overCap = count > seats;
    if (!overCap && summary.removalsUsed >= removalLimit) {
      return { status: "removal_limit", ...this.#listPayload(normalizedKey, seats, removalLimit, now) };
    }
    sql.exec("DELETE FROM devices WHERE key_id = ?", row.key_id);
    sql.exec(
      "INSERT INTO removals (key_id, removed_at, counts_toward_limit) VALUES (?, ?, ?)",
      row.key_id, now, overCap ? 0 : 1,
    );
    return {
      status: "ok",
      removed: true,
      removedCurrent: Boolean(normalizedKey && row.key_id === normalizedKey),
      ...this.#listPayload(normalizedKey, seats, removalLimit, now),
    };
  }
}

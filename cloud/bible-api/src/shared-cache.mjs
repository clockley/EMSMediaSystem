export const MAX_AGE = 6 * 60 * 60_000;
export const CATALOG_MAX_AGE = 30 * 60_000;

const MiB = 1024 * 1024;
// Cap ciphertext bytes and entry counts independently. A long tail of unique
// searches cannot evict hot chapters or the catalog.
const limits = {
  catalog: { bytes: 2 * MiB, count: 2 },
  books: { bytes: MiB, count: 64 },
  chapter: { bytes: 4 * MiB, count: 512 },
  search: { bytes: MiB, count: 128 },
};

export function shareable(kind, bytes) {
  return Object.hasOwn(limits, kind) && bytes instanceof Uint8Array && bytes.byteLength > 28 &&
    bytes.byteLength <= (kind === "catalog" ? limits.catalog.bytes : MiB / 4);
}

// Volatile, local to the global breaker. Never write content to Durable Object
// storage. A restart simply leaves the ordinary edge caches in service.
export class SharedCache {
  #pools = new Map();

  #remove(pool, slot) {
    pool.bytes -= pool.records.get(slot).bytes.byteLength;
    pool.records.delete(slot);
  }

  get(kind, slot, now) {
    const pool = this.#pools.get(kind);
    const entry = pool?.records.get(slot);
    if (!entry) return null;
    if (entry.expires <= now) {
      this.#remove(pool, slot);
      return null;
    }
    // Refresh recency only. The original expiry never moves.
    pool.records.delete(slot);
    pool.records.set(slot, entry);
    return entry.bytes;
  }

  put(kind, slot, at, bytes, now) {
    if (typeof kind !== "string" || !shareable(kind, bytes) ||
        typeof slot !== "string" || !/^[a-f0-9]{64}$/.test(slot) ||
        !Number.isSafeInteger(at) || at > now) return;
    const expires = at + (kind === "catalog" ? CATALOG_MAX_AGE : MAX_AGE);
    if (expires <= now) return;
    let pool = this.#pools.get(kind);
    if (!pool) {
      pool = { records: new Map(), bytes: 0 };
      this.#pools.set(kind, pool);
    }
    const old = pool.records.get(slot);
    if (old && old.at >= at) return;
    if (old) this.#remove(pool, slot);
    const limit = limits[kind];
    while (pool.records.size >= limit.count || pool.bytes + bytes.byteLength > limit.bytes) {
      this.#remove(pool, pool.records.keys().next().value);
    }
    // Copy only the visible bytes so a small view can't pin a larger buffer.
    pool.records.set(slot, { bytes: new Uint8Array(bytes), at, expires });
    pool.bytes += bytes.byteLength;
  }

  prune(now) {
    for (const pool of this.#pools.values()) {
      for (const [slot, entry] of pool.records) {
        if (entry.expires <= now) this.#remove(pool, slot);
      }
    }
  }
}

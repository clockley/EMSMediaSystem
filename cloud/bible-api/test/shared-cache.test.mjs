import assert from "node:assert/strict";
import test from "node:test";
import { CATALOG_MAX_AGE, MAX_AGE, SharedCache } from "../src/shared-cache.mjs";

const slot = i => i.toString(16).padStart(64, "0");
const payload = n => new Uint8Array(n).fill(7);

test("reads, duplicate writes and late arrivals cannot extend shared cache expiry", () => {
  const cache = new SharedCache();
  for (const kind of ["catalog", "books", "chapter", "search"]) {
    const ttl = kind === "catalog" ? CATALOG_MAX_AGE : MAX_AGE;
    const body = payload(80);
    cache.put(kind, slot(1), 100, body, 101);
    body.fill(0);
    cache.put(kind, slot(1), 99, body, 102);
    cache.put(kind, slot(1), 100, body, 103);
    assert.deepEqual(cache.get(kind, slot(1), 99 + ttl), payload(80));
    assert.equal(cache.get(kind, slot(1), 100 + ttl), null);
    cache.put(kind, slot(1), 100, body, 100 + ttl);
    assert.equal(cache.get(kind, slot(1), 100 + ttl), null);
  }
});

test("byte limits evict the least recently used entries within each operation", () => {
  const cache = new SharedCache();
  const chunk = payload(256 * 1024);
  for (const [kind, count] of [["catalog", 8], ["books", 4], ["chapter", 16], ["search", 4]]) {
    for (let i = 0; i < count; i++) cache.put(kind, slot(i), 0, chunk, 0);
    // The catalog has a lower entry count cap than these chunk sizes would fill.
    if (kind === "catalog") {
      assert.equal(cache.get(kind, slot(5), 1), null);
      assert.ok(cache.get(kind, slot(6), 1));
      continue;
    }
    assert.ok(cache.get(kind, slot(0), 1));
    cache.put(kind, slot(count), 1, chunk, 1);
    assert.equal(cache.get(kind, slot(1), 1), null);
    assert.ok(cache.get(kind, slot(0), 1));
  }
  for (let i = 0; i < 500; i++) cache.put("search", slot(i), 2, chunk, 2);
  assert.ok(cache.get("chapter", slot(0), 2));
  assert.ok(cache.get("books", slot(0), 2));
  assert.ok(cache.get("catalog", slot(6), 2));
});

test("small records have a count cap and expired records are pruned", () => {
  const cache = new SharedCache();
  for (let i = 0; i <= 512; i++) cache.put("chapter", slot(i), 0, payload(64), 0);
  assert.equal(cache.get("chapter", slot(0), 1), null);
  assert.ok(cache.get("chapter", slot(1), 1));
  cache.put("chapter", slot(512), 100, payload(80), 100);
  cache.prune(MAX_AGE);
  assert.equal(cache.get("chapter", slot(1), 0), null);
  assert.deepEqual(cache.get("chapter", slot(512), MAX_AGE), payload(80));
});

test("oversized, future, invalid and truncated records are never retained", () => {
  const cache = new SharedCache();
  for (const [kind, key, at, bytes] of [
    ["search", slot(1), 0, payload(256 * 1024 + 1)],
    ["catalog", slot(2), 0, payload(2 * 1024 * 1024 + 1)],
    ["chapter", slot(3), 11, payload(80)],
    ["other", slot(4), 0, payload(80)],
    ["books", "not a slot", 0, payload(80)],
    ["chapter", slot(5), 0, payload(28)],
    ["catalog", slot(6), 0, "plaintext"],
  ]) {
    cache.put(kind, key, at, bytes, 10);
    assert.equal(cache.get(kind, key, 12), null);
  }
});

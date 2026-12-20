import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { decideMiss, liveMisses, missPolicy } from "../src/miss-policy.mjs";

const config = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const { vars } = JSON.parse(config.replace(/^\s*\/\/.*$/gm, ""));
const production = missPolicy(vars);

// Deterministic capacity model. No HTTP traffic, upstream quota or real keys.
function simulate(policy = production) {
  const entries = [];
  return (kind, installation, extraWork = false) => {
    const { result } = decideMiss(policy, entries, kind, installation, extraWork, 0);
    if (result.status === "ok") entries.push({ kind, installation, at: 0 });
    return result;
  };
}

test("5,000 independent cold chapter requests preserve metadata capacity", () => {
  const request = simulate();
  let chapters = 0;
  for (let i = 0; i < 5000; i++) {
    const result = request("chapter", i);
    if (result.status === "ok") chapters++;
    else assert.deepEqual(result, { status: "limited", reason: "reserved", retryAfter: 60 });
  }
  assert.equal(chapters, 240);
  for (let i = 0; i < 30; i++) {
    assert.equal(request("books", i).status, "ok");
    assert.equal(request("catalog", i).status, "ok");
  }
  assert.equal(request("catalog", 5001).reason, "global");
});

test("searches and books cannot spend protected chapter or catalog slots", () => {
  const request = simulate();
  for (let i = 0; i < 60; i++) assert.equal(request("search", i).status, "ok");
  assert.equal(request("search", 60).reason, "search");
  for (let i = 0; i < 60; i++) assert.equal(request("books", i).status, "ok");
  assert.equal(request("books", 60).reason, "reserved");
  for (let i = 0; i < 150; i++) assert.equal(request("chapter", i).status, "ok");
  assert.equal(request("chapter", 150).reason, "reserved");
  for (let i = 0; i < 30; i++) assert.equal(request("catalog", i).status, "ok");
  assert.equal(request("search", 1000).reason, "global");
});

test("installation caps, extra proof and priority for lighter callers apply independently", () => {
  const request = simulate();
  for (let i = 0; i < 6; i++) assert.equal(request("search", "busy").status, "ok");
  assert.equal(request("search", "busy", true).reason, "installation");
  for (let i = 0; i < 18; i++) assert.equal(request("chapter", "busy").status, "ok");
  assert.equal(request("books", "busy", true).reason, "installation");
  for (let i = 0; i < 3; i++) assert.equal(request("chapter", "reader").status, "ok");
  for (let i = 0; i < 39; i++) assert.equal(request("search", i).status, "ok");
  assert.equal(request("search", "reader").status, "challenge");
  assert.equal(request("search", "reader", true).status, "ok");
  for (let i = 0; i < 8; i++) assert.equal(request("search", i).status, "ok");
  assert.equal(request("search", "reader", true).reason, "fairness");
  assert.equal(request("search", "new").status, "ok");
  assert.equal(request("chapter", "reader").status, "ok");
});

test("retry time accounts for all windows, including a reduced installation allowance", () => {
  const policy = missPolicy({ ...vars, INSTALLATION_MISSES_PER_MINUTE: 2 });
  const entries = [0, 3000, 4000, 9000].map(at => ({ kind: "chapter", installation: "key", at }));
  const attempt = now => decideMiss(policy, liveMisses({ entries }, now), "chapter", "key", false, now).result;
  assert.equal(attempt(10_000).retryAfter, 54);
  assert.equal(attempt(63_999).retryAfter, 1);
  assert.equal(attempt(64_000).status, "ok");
});

test("a key's longer delay stays private when the global budget is also exhausted", () => {
  const policy = missPolicy({
    UPSTREAM_MISSES_PER_MINUTE: 3, SEARCH_MISSES_PER_MINUTE: 2, INSTALLATION_MISSES_PER_MINUTE: 1,
  });
  const entries = [0, 10_000, 20_000].map((at, installation) =>
    ({ at, installation, kind: installation ? "search" : "chapter" }));
  const blocked = installation => decideMiss(policy, entries, "chapter", installation, false, 30_000).result;
  assert.deepEqual(blocked(2), { status: "limited", reason: "global", retryAfter: 50, callerLimited: true });
  assert.deepEqual(blocked(3), { status: "limited", reason: "global", retryAfter: 30 });
});

test("invalid or inconsistent budgets fail closed", () => {
  for (const changes of [
    { CHAPTER_RESERVE_PER_MINUTE: 300 }, { BOOKS_RESERVE_PER_MINUTE: -1 },
    { CATALOG_RESERVE_PER_MINUTE: "0.5" }, { SEARCH_MISSES_PER_MINUTE: 91 },
    { INSTALLATION_MISSES_PER_MINUTE: 0 }, { INSTALLATION_SEARCHES_PER_MINUTE: "6x" },
  ]) assert.equal(missPolicy({ ...vars, ...changes }), null);
});

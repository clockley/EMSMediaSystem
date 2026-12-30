import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/web/pbkdf2";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { WebBibleRpcClient } from "../../../src/main-process/web_bible_rpc_client.mjs";
import { newInstallation, signRequest } from "../../../tests/helpers/bible-signatures.mjs";
import { challengeFrom, solve } from "./altcha-client.mjs";
import { challengeHeader, challengeSecret, verifyWork, WORK_COST, workPrefix } from "../src/altcha.mjs";

const bible = {
  id: "a556c5305ee15c3f-01", type: "text", abbreviation: "CSB", name: "Christian Standard Bible",
  language: { name: "English" }, countries: [{ id: "US" }], copyright: "Test notice",
};

async function localWorker(t, { outboundService, entry = "../src/worker.mjs", bindings } = {}) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
  });
  const worker = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: "2026-12-16", modules: true, script: bundle.outputFiles[0].text + `
      import { WorkerEntrypoint } from "cloudflare:workers";
      export class TestAccount extends WorkerEntrypoint {
        authorize(token, feature) {
          return token === "test-access" && feature === "licensed_bible_translations" ? { userId: "user_test" } : null;
        }
      }`,
    serviceBindings: { AUTH: { name: "bible", entrypoint: "TestAccount" } },
    name: "bible",
    bindings: {
      DEVICE_TOKEN_SECRET: randomBytes(32).toString("hex"), API_BIBLE_KEY: "test-only", DEV_COUNTRY: "US",
      UPSTREAM_MISSES_PER_MINUTE: 300, SEARCH_MISSES_PER_MINUTE: 60, SHARED_CACHE: true,
      ...bindings,
    },
    durableObjects: {
      REQUEST_NONCES: { className: "RequestNonces", useSQLite: true },
      UPSTREAM_BREAKER: { className: "UpstreamBreaker", useSQLite: true },
      ACCOUNT_DEVICES: { className: "AccountDevices", useSQLite: true },
    },
    queueProducers: { VIEWS: "test-views" },
    ratelimits: {
      ...Object.fromEntries(["LIMITER", "SEARCH_LIMITER", "IP_LIMITER", "ENROLLMENT_LIMITER"]
        .map((name, i) => [name, { namespace_id: String(4301 + i), simple: { limit: 120, period: 60 } }])),
      ENROLLMENT_PRESSURE: { namespace_id: "4305", simple: { limit: 1, period: 60 } },
    },
    outboundService: outboundService ?? (() => Response.json({ data: [bible] })),
  }));
  t.after(() => worker.dispose());
  return {
    worker,
    origin: (await worker.ready).origin,
    send: async req => worker.dispatchFetch(req.url, { method: "POST", headers: req.headers, body: await req.clone().text() }),
  };
}

async function signed(key, operation, credential, solution, body = {}, origin = "https://bible-api.ems.church") {
  return signRequest(new Request(origin + "/v1/" + operation, {
    method: "POST", body: JSON.stringify(body), headers: {
      "Content-Type": "application/json", "X-EMS-Access": "test-access",
      ...(credential && { "X-EMS-Device": credential.deviceId, Authorization: "Bearer " + credential.accessToken }),
      ...(solution && { "X-EMS-Altcha": solution }),
    },
  }), key);
}

const hour = 60 * 60_000;
const day = 24 * hour;
const snapshot = async stub => JSON.parse(await stub.snapshot());

function challengePrefix(response) {
  const { keyPrefix, cost } = challengeFrom(response).parameters;
  assert.equal(cost, 32);
  return keyPrefix;
}

function spendAt(stub, now, scope, keyPrefix, id = randomUUID()) {
  const ticket = keyPrefix ? { id, cost: WORK_COST, keyPrefix, expiresAt: now + 120_000 } : null;
  return stub.runAt(now, randomUUID(), now + 121_000, scope, ticket);
}

test("all authenticated proofs require at least 000 even after pruning and restart", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("REQUEST_NONCES");
  const key = ns.getByName("installation");
  const start = Date.now();
  assert.equal(await spendAt(key, start, "enroll", "0"), "challenge");
  assert.equal(await spendAt(key, start, "enroll", "00"), "ok");
  await key.runAt(start + 180_000);
  await assert.rejects(key.resetInstance(), /test restart/);
  const reloaded = ns.getByName("installation");
  for (const scope of ["renew", "versions", "books", "chapter", "search"]) {
    for (const prefix of ["0", "00"]) {
      assert.equal(await spendAt(reloaded, start + hour, scope, prefix), "challenge", scope);
    }
    assert.equal(await spendAt(reloaded, start + hour, scope, "000"), "ok", scope);
    assert.equal(await spendAt(reloaded, start + hour, scope, "0000"), "ok", scope);
  }
  assert.equal(await reloaded.hasPricingHistory(), false);
});

test("enrollment redemption rechecks the last minute of spending across operations", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("REQUEST_NONCES");
  const key = ns.getByName("installation");
  const start = Date.now();
  for (let i = 0; i < 14; i++) {
    assert.equal(await spendAt(key, start, "chapter", "000"), "ok");
  }
  assert.equal(await spendAt(key, start, "view"), "ok");
  assert.equal(await spendAt(key, start, "enroll", "00"), "ok");
  for (const prefix of ["00", "000"]) {
    assert.equal(await spendAt(key, start + 59_999, "enroll", prefix), "challenge");
  }
  assert.equal(await spendAt(key, start + 59_999, "enroll", "0000"), "ok");
  assert.equal(await spendAt(ns.getByName("other"), start + 59_999, "enroll", "00"), "ok");
  assert.equal(await spendAt(key, start + 60_000, "enroll", "00"), "ok");
});

test("search spends four units once and upgrading preserves live proofs", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("REQUEST_NONCES");
  const key = ns.getByName("upgrade");
  const start = Date.now();
  await key.seedLegacyWork("old", start);
  assert.equal(await spendAt(key, start, "chapter", "000", "old"), "replay");
  for (const id of ["a", "b", "c"]) {
    assert.equal(await spendAt(key, start, "search", "000", id), "ok");
  }
  assert.equal(await spendAt(key, start, "search", "000", "a"), "replay");
  assert.equal(await spendAt(key, start, "search"), "challenge");
  assert.equal(await spendAt(key, start, "chapter", "000"), "ok");
  // 1 old proof + 3 searches + 1 chapter = 14 units before enrollment.
  assert.equal(await spendAt(key, start, "enroll", "00"), "ok");
  await assert.rejects(key.resetInstance(), /test restart/);
  const reloaded = ns.getByName("upgrade");
  assert.equal(await spendAt(reloaded, start + 59_999, "enroll", "00"), "challenge");
  assert.equal(await spendAt(reloaded, start + 60_000, "enroll", "00"), "ok");
});

test("global misses share a rolling minute across concurrent callers and restarts", async t => {
  const { worker } = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs",
    bindings: { UPSTREAM_MISSES_PER_MINUTE: 3, SEARCH_MISSES_PER_MINUTE: 2 },
  });
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const reserve = async (time, search) => {
    const result = await ns.getByName("api.bible").reserveAt(time, search ? "search" : "chapter", "a".repeat(32));
    return result.status === "ok" ? 0 : result.retryAfter;
  };
  assert.equal(await reserve(0, false), 0);
  const burst = await Promise.all(Array.from({ length: 5 }, () => reserve(10_000, true)));
  assert.deepEqual(burst.sort(), [0, 0, 60, 60, 60]);
  await assert.rejects(ns.getByName("api.bible").resetInstance(), /test restart/);
  assert.equal(await reserve(59_999, false), 1);
  assert.equal(await reserve(59_999, true), 11);
  assert.equal(await reserve(60_000, true), 10);
  assert.equal(await reserve(60_000, false), 0, "search denials leave capacity for chapters");
  assert.equal(await reserve(70_000, true), 0);
});

test("legacy and per-key limits survive restart, report aggregate usage and clear idle storage", async t => {
  const { worker } = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs",
    bindings: {
      UPSTREAM_MISSES_PER_MINUTE: 10, SEARCH_MISSES_PER_MINUTE: 2,
      INSTALLATION_MISSES_PER_MINUTE: 1,
    },
  });
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const stub = ns.getByName("api.bible");
  const first = "a".repeat(32), second = "b".repeat(32);
  await stub.seedLegacy([0, 1000], [1000]);
  assert.equal((await stub.reserveAt(10_000, "search", first)).status, "ok");
  const search = await stub.reserveAt(10_000, "search", second);
  assert.equal(search.reason, "search");
  assert.equal(search.retryAfter, 51);
  await assert.rejects(stub.resetInstance(), /test restart/);
  const fresh = ns.getByName("api.bible");
  const own = await fresh.reserveAt(11_000, "chapter", first);
  assert.equal(own.reason, "installation");
  assert.equal(own.retryAfter, 59);
  assert.equal((await fresh.reserveAt(11_000, "catalog", second)).status, "ok");
  const { alarm, stored, metrics } = await snapshot(fresh);
  assert.equal(alarm, Date.UTC(2099, 0, 1) + 70_000);
  assert.equal(stored, 4);
  assert.equal(metrics.admitted, 2);
  assert.equal(metrics.rejected, 2);
  assert.deepEqual(metrics.byRoute, { catalog: 1, books: 0, chapter: 0, search: 1 });
  assert.deepEqual(metrics.rejectedByRoute, { catalog: 0, books: 0, chapter: 1, search: 1 });
  assert.deepEqual(metrics.denials, { global: 0, search: 1, reserved: 0, installation: 1, fairness: 0 });
  assert.deepEqual([metrics.peak, metrics.peakSearches, metrics.peakShared], [4, 2, 3]);
  assert.equal(JSON.stringify(metrics).includes(first), false);
  await fresh.reserveAt(70_000, "alarm");
  assert.deepEqual(await snapshot(fresh), { alarm: Date.UTC(2099, 0, 1) + 71_000, stored: 1 });
  await fresh.reserveAt(71_000, "alarm");
  assert.deepEqual(await snapshot(fresh), { alarm: null, stored: 0 });
});

test("the Worker admits one shared search miss and serves cached results while throttled", async t => {
  const calls = [];
  const { send } = await localWorker(t, {
    bindings: { UPSTREAM_MISSES_PER_MINUTE: 3, SEARCH_MISSES_PER_MINUTE: 1 },
    async outboundService(req) {
      calls.push(new URL(req.url).pathname);
      if (req.url.includes("/search?")) {
        // Keep the upstream response pending while the other request reaches the cache.
        await new Promise(resolve => setTimeout(resolve, 50));
        return Response.json({ data: { verses: [], total: 0 }, meta: { fumsToken: "test-search" } });
      }
      return Response.json({ data: [bible] });
    },
  });
  const key = newInstallation();
  const start = await send(await signed(key, "enroll"));
  const auth = await (await send(await signed(key, "enroll", null, await solve(start)))).json();
  const search = async offset => {
    const body = { id: bible.id, query: "love", offset };
    const challenge = await send(await signed(key, "search", auth, null, body));
    return signed(key, "search", auth, await solve(challenge), body);
  };
  const pair = [await search(0), await search(0)];
  const results = await Promise.all(pair.map(send));
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  const denied = await send(await search(25));
  assert.equal(denied.status, 429);
  assert.ok(Number(denied.headers.get("Retry-After")) > 0);
  assert.equal((await send(await search(0))).status, 200);
  assert.deepEqual(calls, ["/v1/bibles", `/v1/bibles/${bible.id}/search`]);
});

test("renewal and fresh enrollment keep the key's budget while another installation can fill the cache", async t => {
  let books = 0;
  const { send } = await localWorker(t, {
    bindings: { INSTALLATION_MISSES_PER_MINUTE: 1 },
    outboundService(req) {
      if (!req.url.includes("/books?")) return Response.json({ data: [bible] });
      books++;
      return Response.json({ data: [{ id: "JHN", name: "John", chapters: [{ id: "JHN.1", number: "1" }] }] });
    },
  });
  async function connect(key, previous) {
    const challenge = await send(await signed(key, "enroll", previous));
    const enrolled = await send(await signed(key, "enroll", previous, await solve(challenge)));
    const auth = await enrolled.json();
    const versions = await send(await signed(key, "versions", auth, await solve(enrolled)));
    assert.equal(versions.status, 200);
    return { auth, readBooks: async () => send(await signed(key, "books", auth, await solve(versions), { id: bible.id })) };
  }
  const key = newInstallation();
  const first = await connect(key); // The cold catalog spends the key's one slot.
  const renewed = await connect(key, first.auth);
  assert.equal(renewed.auth.deviceId, first.auth.deviceId);
  assert.equal((await renewed.readBooks()).status, 429);
  const replacement = await connect(key);
  assert.equal(replacement.auth.deviceId, first.auth.deviceId);
  assert.equal((await replacement.readBooks()).status, 429);
  assert.equal(books, 0);
  const other = await connect(newInstallation());
  assert.equal((await other.readBooks()).status, 200);
  assert.equal((await first.readBooks()).status, 200, "a cache hit needs no slot");
  assert.equal(books, 1);
});

test("distinct edge caches reuse the same encrypted records even at the global limit", async t => {
  const calls = [];
  const { send, worker } = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs",
    bindings: { UPSTREAM_MISSES_PER_MINUTE: 2, SEARCH_MISSES_PER_MINUTE: 1, CHAPTER_RESERVE_PER_MINUTE: 0 },
    outboundService(req) {
      calls.push(new URL(req.url).pathname);
      if (req.url.includes("/search?")) {
        return Response.json({ data: { verses: [], total: 0 }, meta: { fumsToken: "private-view" } });
      }
      return Response.json({ data: [bible] });
    },
  });
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const stub = ns.getByName("api.bible");
  const key = newInstallation();
  const challenge = await send(await signed(key, "enroll"));
  const auth = await (await send(await signed(key, "enroll", null, await solve(challenge)))).json();
  // Different origins produce distinct local cache URLs for the same signed operation.
  async function search(edge, offset = 0) {
    const request = proof => signed(key, "search", auth, proof, { id: bible.id, query: "love", offset }, edge);
    return send(await request(await solve(await send(await request()))));
  }
  const first = await search("https://first.example");
  assert.equal(first.status, 200);
  const firstReceipt = (await first.json()).receipt;
  const second = await search("https://second.example");
  assert.equal(second.status, 200);
  const secondReceipt = (await second.json()).receipt;
  assert.ok(firstReceipt && secondReceipt);
  assert.notEqual(firstReceipt, secondReceipt);
  assert.equal((await search("https://second.example")).status, 200);
  assert.equal((await search("https://second.example", 25)).status, 429);
  const { stored, metrics } = await snapshot(stub);
  assert.equal(stored, 2);
  assert.equal(metrics.admitted, 2);
  assert.equal(metrics.rejected, 1);
  assert.deepEqual(metrics.sharedCacheHits, { catalog: 1, books: 0, chapter: 0, search: 1 });
  assert.deepEqual(calls, ["/v1/bibles", `/v1/bibles/${bible.id}/search`]);
  // A restart drops volatile content but preserves the rolling quota and edge cache.
  await assert.rejects(stub.resetInstance(), /test restart/);
  assert.equal((await search("https://second.example")).status, 200);
  assert.equal((await search("https://third.example")).status, 429);
  assert.equal(calls.length, 2);
});

test("two signed cold edge requests share one catalog fetch at a one-call ceiling", async t => {
  let upstream = 0;
  const { send, worker } = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs",
    bindings: { UPSTREAM_MISSES_PER_MINUTE: 1, SEARCH_MISSES_PER_MINUTE: 1 },
    async outboundService() {
      upstream++;
      await new Promise(resolve => setTimeout(resolve, 100));
      return Response.json({ data: [bible] });
    },
  });
  const requests = [];
  for (const edge of ["https://one.example", "https://two.example"]) {
    const key = newInstallation();
    const challenge = await send(await signed(key, "enroll"));
    const enrolled = await send(await signed(key, "enroll", null, await solve(challenge)));
    const auth = await enrolled.json();
    requests.push(await signed(key, "versions", auth, await solve(enrolled), {}, edge));
  }
  const results = await Promise.all(requests.map(async req => {
    const res = await send(req);
    assert.equal(res.status, 200);
    const challenge = challengeFrom(res);
    assert.equal(challenge.parameters.data.device, req.headers.get("X-EMS-Device"));
    return (await res.json()).versions;
  }));
  assert.deepEqual(results[0], results[1]);
  assert.equal(upstream, 1);
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const { metrics } = await snapshot(ns.getByName("api.bible"));
  assert.equal(metrics.admitted, 1);
  assert.equal(metrics.sharedCacheHits.catalog, 1);
  assert.equal(metrics.rejected, 0);
});

test("concurrent cold locations spend one slot and receive the same encrypted result", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const stub = ns.getByName("api.bible");
  const slot = "a".repeat(64);
  const keys = Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(32, "0"));
  const results = await Promise.all(keys.map(key => stub.reserve("chapter", key, false, slot, true)));
  const leaders = results.filter(r => r.status === "ok");
  assert.equal(leaders.length, 1);
  const waiters = keys.filter((_, i) => results[i].status === "pending");
  assert.equal(waiters.length, 24);
  const reads = waiters.map(key => stub.waitForFill("chapter", key, false, slot));
  const bytes = new Uint8Array(randomBytes(512));
  await stub.remember("chapter", slot, Date.now(), bytes, leaders[0].fillId);
  for (const result of await Promise.all(reads)) {
    assert.equal(result.status, "hit");
    assert.deepEqual(result.bytes, bytes);
    assert.equal(result.fillId, undefined);
  }
  const state = await snapshot(stub);
  assert.equal(state.stored, 1);
  assert.equal(state.metrics.sharedCacheHits.chapter, 24);
  assert.equal(state.metrics.admitted, 1);
  assert.equal(JSON.stringify(state).includes(slot), false);
  assert.equal(JSON.stringify(state).includes(leaders[0].fillId), false);
});

test("failed fills release waiters, ignore late writes and keep their original quota charge", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const stub = ns.getByName("api.bible");
  const key = "1".repeat(32), slot = "b".repeat(64);
  const reserve = () => stub.reserve("books", key, false, slot, true);
  const first = await reserve();
  assert.equal((await reserve()).status, "pending");
  const waiting = stub.waitForFill("books", key, false, slot);
  await stub.remember("books", slot, null, null, first.fillId);
  assert.equal(await waiting, null);
  assert.equal(await stub.waitForFill("books", key, false, slot), null, "late waiters cannot trigger retries");
  assert.equal((await snapshot(stub)).stored, 1);
  const next = await reserve();
  assert.equal(next.status, "ok");
  assert.notEqual(next.fillId, first.fillId);
  await stub.remember("books", slot, Date.now(), new Uint8Array(512), first.fillId);
  assert.equal((await reserve()).status, "pending");
  const bytes = new Uint8Array(randomBytes(512));
  await stub.remember("books", slot, Date.now(), bytes, next.fillId);
  assert.deepEqual((await stub.waitForFill("books", key, false, slot)).bytes, bytes);
  assert.deepEqual((await reserve()).bytes, bytes);
  assert.equal((await snapshot(stub)).stored, 2);
});

test("an unshareable response cannot authorize an uncharged follow-up fetch", async t => {
  const { worker } = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs", bindings: { INSTALLATION_MISSES_PER_MINUTE: 1 },
  });
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const stub = ns.getByName("api.bible");
  const key = "2".repeat(32), slot = "c".repeat(64);
  const first = await stub.reserve("chapter", key, false, slot, true);
  const waiting = stub.waitForFill("chapter", key, false, slot);
  await stub.remember("chapter", slot, Date.now(), null, first.fillId);
  const denied = await waiting;
  assert.equal(denied.status, "limited");
  assert.equal(denied.reason, "installation");
  assert.equal((await snapshot(stub)).stored, 1);
});

test("a pressure proof is single-use and bound to the exact signed request body", async t => {
  let searches = 0;
  const { worker, send } = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs",
    bindings: {
      UPSTREAM_MISSES_PER_MINUTE: 4, SEARCH_MISSES_PER_MINUTE: 1,
      CATALOG_RESERVE_PER_MINUTE: 1, BOOKS_RESERVE_PER_MINUTE: 1, CHAPTER_RESERVE_PER_MINUTE: 1,
    },
    outboundService(req) {
      if (!req.url.includes("/search?")) return Response.json({ data: [bible] });
      searches++;
      return Response.json({ data: { verses: [], total: 0 }, meta: { fumsToken: "test-search" } });
    },
  });
  const key = newInstallation();
  const start = await send(await signed(key, "enroll"));
  const enrolled = await send(await signed(key, "enroll", null, await solve(start)));
  const auth = await enrolled.json();
  assert.equal((await send(await signed(key, "versions", auth, await solve(enrolled)))).status, 200);
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const stub = ns.getByName("api.bible");
  const installation = createHash("sha256").update("EMS:upstream:" + key.keyId).digest("hex").slice(0, 32);
  for (const kind of ["chapter", "books"]) assert.equal((await stub.reserve(kind, installation)).status, "ok");
  const search = (proof, offset = 0) => signed(key, "search", auth, proof, { id: bible.id, query: "love", offset });
  const attempt = await search(await solve(await send(await search())));
  const extra = await send(attempt);
  assert.equal(extra.status, 428);
  assert.equal(challengePrefix(extra), "0000");
  assert.equal(challengeFrom(extra).parameters.data.extraDigest, attempt.headers.get("Content-Digest"));
  assert.equal((await snapshot(stub)).stored, 3);
  assert.equal(searches, 0);
  const proof = await solve(extra);
  assert.equal((await send(await search(proof, 25))).status, 428);
  assert.equal((await send(await search(proof))).status, 200);
  assert.equal((await send(await search(proof))).status, 409);
  assert.equal(searches, 1);
});

test("enrollment prepares 000 immediately and all subsequent normal challenges keep it", async t => {
  const { send } = await localWorker(t, {
    outboundService: req => req.url.includes("/books?")
      ? Response.json({ data: [{ id: "JHN", name: "John", chapters: [{ id: "JHN.1", number: "1" }] }] })
      : Response.json({ data: [bible] }),
  });
  const key = newInstallation();
  const initial = await send(await signed(key, "enroll"));
  assert.equal(challengePrefix(initial), "00");
  const enrolled = await send(await signed(key, "enroll", null, await solve(initial)));
  const auth = await enrolled.json();
  assert.equal(challengeFrom(enrolled).parameters.data.scope, "versions");
  assert.equal(challengePrefix(enrolled), "000");
  const versions = await send(await signed(key, "versions", auth, await solve(enrolled)));
  assert.equal(versions.status, 200);
  assert.equal(challengeFrom(versions).parameters.data.scope, "books");
  assert.equal(challengePrefix(versions), "000");
  const books = await send(await signed(key, "books", auth, await solve(versions), { id: bible.id }));
  assert.equal(books.status, 200);
  assert.equal(challengeFrom(books).parameters.data.scope, "chapter");
  assert.equal(challengePrefix(books), "000");
  for (const operation of ["enroll", "versions", "books", "chapter", "search"]) {
    const response = await send(await signed(key, operation, auth));
    assert.equal(response.status, 428);
    assert.equal(challengeFrom(response).parameters.data.scope, operation === "enroll" ? "renew" : operation);
    assert.equal(challengePrefix(response), "000");
  }
});

test("pruning preserves live rows, then 24 hours idle removes all storage for only that key", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("REQUEST_NONCES");
  const first = ns.getByName("first");
  const other = ns.getByName("other");
  const start = Date.now();
  const ticket = { id: "proof", cost: WORK_COST, keyPrefix: "000", expiresAt: start + 120_000 };
  assert.equal(await first.runAt(start, "a", start + 121_000, "versions", ticket), "ok");
  assert.deepEqual(await snapshot(first), { alarm: start + 180_000, idleUntil: start + day, rows: [1, 1] });
  const last = start + 100_000;
  const expires = last + 121_000;
  await first.runAt(last, "b", expires, "view", null);
  await first.runAt(start + 180_000);
  assert.deepEqual(await snapshot(first), { alarm: expires + 60_000, idleUntil: last + day, rows: [1, 0] });
  assert.equal(await first.runAt(expires - 1, "b", expires, "view", null), "replay");
  await first.runAt(expires + 60_000);
  const pending = { alarm: last + day, idleUntil: last + day, rows: [0, 0] };
  assert.deepEqual(await snapshot(first), pending);

  await first.runAt(last + day - 1);
  assert.deepEqual(await snapshot(first), pending);
  await other.runAt(last + day - 1, "a", last + day + 120_000, "versions", null);
  await first.runAt(last + day);
  const empty = { alarm: null, idleUntil: null, rows: [] };
  assert.deepEqual(await snapshot(first), empty);
  assert.deepEqual((await snapshot(other)).rows, [1, 0]);
  await first.runAt(last + day + 1); // Duplicate alarm delivery.
  assert.deepEqual(await snapshot(first), empty);

  const returning = last + day + 2;
  const expired = { id: "enrollment", cost: WORK_COST, keyPrefix: "00", expiresAt: returning };
  const claim = ["c", returning + 121_000, "enroll"];
  assert.equal(await first.runAt(returning, ...claim, expired), "challenge");
  assert.deepEqual(await snapshot(first), empty);
  claim.push({ ...expired, expiresAt: returning + 120_000 });
  assert.equal(await first.runAt(returning, ...claim), "ok");
  assert.equal(await first.runAt(returning, ...claim), "replay");
  assert.deepEqual(await snapshot(first), { alarm: returning + 180_000, idleUntil: returning + day, rows: [1, 1] });
});

test("activity during the idle wait restores pruning and survives a restart and a stale alarm", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("REQUEST_NONCES");
  const key = ns.getByName("returning");
  const start = Date.now();
  await key.runAt(start, "a", start + 121_000, "view", null);
  await key.runAt(start + 180_000);
  assert.equal((await snapshot(key)).alarm, start + day);
  const latest = start + 3_600_000;
  await key.runAt(latest, "b", latest + 121_000, "renew", null);
  assert.equal((await snapshot(key)).alarm, latest + 180_000);
  await assert.rejects(key.resetInstance(), /test restart/);
  const reloaded = ns.getByName("returning");
  await reloaded.runAt(latest + 180_000);
  await reloaded.runAt(start + day);
  assert.deepEqual(await snapshot(reloaded), { alarm: latest + day, idleUntil: latest + day, rows: [0, 0] });
  await reloaded.runAt(latest + day);
  assert.deepEqual(await snapshot(reloaded), { alarm: null, idleUntil: null, rows: [] });
});

test("an existing pruning alarm starts the idle timer and cleanup preserves pinned credentials", async t => {
  const key = newInstallation();
  const auth = { deviceId: randomUUID(), accessToken: randomBytes(32).toString("hex") };
  const tokenHash = createHash("sha256").update(auth.accessToken).digest("hex");
  const { worker, send } = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs",
    bindings: { EMS_DEVICES: { [auth.deviceId]: { tokenHash, publicKey: key.keyId } } },
  });
  const read = async () => {
    const challenge = await send(await signed(key, "versions", auth));
    assert.equal(challenge.status, 428);
    const request = await signed(key, "versions", auth, await solve(challenge));
    assert.equal((await send(request)).status, 200);
    assert.equal((await send(request)).status, 409);
  };
  await read();
  const stub = (await worker.getDurableObjectNamespace("REQUEST_NONCES")).getByName(key.keyId);
  await stub.simulateLegacyStorage();
  assert.equal(await stub.hasPricingHistory(), true);
  const { alarm } = await snapshot(stub);
  await stub.runAt(alarm);
  assert.equal(await stub.hasPricingHistory(), false);
  assert.deepEqual(await snapshot(stub), { alarm: alarm + day, idleUntil: alarm + day, rows: [0, 0] });
  await stub.runAt(alarm + day);
  assert.deepEqual(await snapshot(stub), { alarm: null, idleUntil: null, rows: [] });
  await read();
});

test("published .NET sidecar solves all three prefixes (00, 000, 0000) and a second proof under global pressure", async t => {
  let searches = 0;
  const { origin, worker } = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs",
    bindings: {
      UPSTREAM_MISSES_PER_MINUTE: 4, SEARCH_MISSES_PER_MINUTE: 1,
      CATALOG_RESERVE_PER_MINUTE: 1, BOOKS_RESERVE_PER_MINUTE: 1, CHAPTER_RESERVE_PER_MINUTE: 1,
    },
    outboundService(req) {
      if (req.url.includes("/search?")) {
        searches++;
        return Response.json({ data: { verses: [], total: 0 }, meta: { fumsToken: "test-view" } });
      }
      if (req.url.includes("/books?")) {
        return Response.json({ data: [{ id: "JHN", name: "John", chapters: [{ id: "JHN.1", number: "1" }] }] });
      }
      if (req.url.includes("/chapters/JHN.1?")) {
        return Response.json({
          data: { id: "JHN.1", bibleId: bible.id, content: [
            { type: "text", text: "Example passage", attrs: { verseId: "JHN.1.1" } },
          ] },
          meta: { fumsToken: "test-view" },
        });
      }
      return Response.json({ data: [bible] });
    },
  });
  const devRoot = fileURLToPath(new URL("../../../derived/", import.meta.url));
  const client = new WebBibleRpcClient({ devRoot, allowLoopbackHttp: true });
  t.after(() => client.close());
  await client.call("webBible.setAccess", ["apibible", "test-access"]);
  const { deviceId, token } = await client.call("webBible.enrollProvider", ["apibible", { origin }]);
  const auth = { origin, deviceId, token };
  const status = await client.call("webBible.configureProvider", ["apibible", auth]);
  assert.equal(status.connected, true);
  const [version] = await client.call("bible.getVersions", []);
  assert.equal(version.attribution.abbreviation, "CSB");
  const passage = await client.call("bible.getPassage", [version.abbreviation, "John 1:1"]);
  assert.equal(passage.text, "Example passage");
  for (let i = 0; i < 2; i++) {
    const search = await client.call("bible.searchText", [version.abbreviation, "example"]);
    assert.deepEqual(search.results, []);
  }
  const ns = await worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const { metrics } = await snapshot(ns.getByName("api.bible"));
  assert.equal(searches, 1, "a cache hit can still serve at the global ceiling");
  assert.equal(metrics.challenged, 1);
  assert.equal(metrics.admitted, 4);
  assert.equal(metrics.rejected, 0);
  const renewal = await client.call("webBible.enrollProvider", ["apibible", auth]);
  assert.equal(renewal.deviceId, deviceId);
});

test("a large catalog is reused across concurrent signed requests in the Workers cache", async t => {
  const countries = [{ id: "US", name: "United States" }, { id: "GB", name: "United Kingdom" }];
  const catalog = Array.from({ length: 250 }, (_, i) => ({
    id: String(i).padStart(16, "0") + "-01", abbreviation: "T" + i, type: "text",
    name: "Test Bible " + i, copyright: "Test notice", countries, description: "x".repeat(14_000),
  }));
  let fetches = 0;
  const { send } = await localWorker(t, {
    outboundService: () => {
      fetches++;
      return Response.json({ data: catalog });
    },
  });
  const key = newInstallation();
  const challenge = await send(await signed(key, "enroll"));
  const enrolled = await send(await signed(key, "enroll", null, await solve(challenge)));
  const auth = await enrolled.json();
  const read = async () => {
    const request = await send(await signed(key, "versions", auth));
    const result = await send(await signed(key, "versions", auth, await solve(request)));
    assert.equal(result.status, 200);
    const { versions } = await result.json();
    assert.equal(versions.length, catalog.length);
    assert.ok(versions.every(v => v.description === undefined && v.notice === "Test notice"));
  };
  await read();
  await Promise.all(Array.from({ length: 6 }, read));
  assert.equal(fetches, 1);
});

test("Workers enrollment pressure groups native and preserved IPv6 by /64", async t => {
  const { send } = await localWorker(t);
  const enrollmentPrefix = async (ip, preserved) => {
    const req = await signed(newInstallation(), "enroll");
    req.headers.set("CF-Connecting-IP", ip);
    if (preserved) req.headers.set("CF-Connecting-IPv6", preserved);
    const res = await send(req);
    assert.equal(res.status, 428);
    return challengePrefix(res);
  };
  assert.equal(await enrollmentPrefix("2001:db8::1"), "00");
  assert.equal(await enrollmentPrefix("2001:0DB8:0:0:1::5"), "0000");
  assert.equal(await enrollmentPrefix("240.1.2.3", "2001:db8::a"), "0000");
  assert.equal(await enrollmentPrefix("2001:db8:0:1::1"), "00");
});

test("Workers authenticate against edge country before claiming a proof or serving content", async t => {
  const { worker } = await localWorker(t, { bindings: { DEV_COUNTRY: "" } });
  const key = newInstallation();
  const send = async (request, country) => {
    request.headers.set("CF-IPCountry", "US");
    return worker.dispatchFetch(request.url, {
      method: "POST", headers: request.headers, body: await request.text(), cf: { country },
    });
  };
  const challenge = await send(await signed(key, "enroll"), "US");
  const enrolled = await send(await signed(key, "enroll", null, await solve(challenge)), "US");
  assert.equal(enrolled.status, 200);
  const credential = await enrolled.json();
  const proof = await solve(enrolled);
  for (const country of ["GB", "XX", "T1"]) {
    const response = await send(await signed(key, "versions", credential, proof), country);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.has("X-EMS-Altcha-Challenge"), false);
    assert.deepEqual(await response.json(), { error: "Check the EMS device ID and Worker access token." });
  }
  assert.equal((await send(await signed(key, "versions", credential, proof), "US")).status, 200);
});

test("Workers SQLite prevents concurrent proof reuse even with different signed request IDs", async t => {
  const { send, worker } = await localWorker(t);
  const installation = newInstallation();
  const enroll = (proof, credential) => signed(installation, "enroll", credential, proof);
  const challenge = await send(await enroll());
  assert.equal(challenge.status, 428);
  assert.equal(challengeFrom(challenge).parameters.keySignature, undefined);
  assert.equal(challengePrefix(challenge), "00");
  const proof = await solve(challenge);
  const other = await send(await signed(newInstallation(), "enroll", null, proof));
  assert.equal(other.status, 428, "a proof cannot be transferred to another installation");
  assert.equal(challengePrefix(other), "0000", "additional keys share IP enrollment pressure");
  const altered = await enroll(proof);
  altered.headers.delete("X-EMS-Altcha");
  assert.equal((await send(altered)).status, 403, "proof header is signed");
  assert.deepEqual(await worker.listDurableObjectIds("RequestNonces"), [], "unfinished enrollments use no storage");
  const pair = await Promise.all([await enroll(proof), await enroll(proof)].map(async request => {
    const response = await send(request);
    return { response, body: await response.json() };
  }));
  assert.deepEqual(pair.map(({ response }) => response.status).sort(), [200, 409]);
  const { response: result, body: credential } = pair.find(({ response }) => response.ok);
  assert.equal((await worker.listDurableObjectIds("RequestNonces")).length, 1);
  assert.equal((await send(await signed(newInstallation(), "enroll", credential))).status, 401);
  const wrongOperation = await send(await enroll(await solve(result), credential));
  assert.equal(wrongOperation.status, 428);
  assert.equal(challengeFrom(wrongOperation).parameters.data.scope, "renew");
  const renewal = await enroll(await solve(wrongOperation), credential);
  const renewed = await send(renewal);
  assert.equal(renewed.status, 200);
  assert.equal(challengePrefix(renewed), "000");
  assert.equal((await renewed.json()).deviceId, credential.deviceId);
  assert.equal((await send(renewal)).status, 409);
});

test("a correctly signed 00 proof is replaced, 0000 is accepted, and extraDigest requires 0000", async t => {
  const bindings = { ALTCHA_SECRET: randomBytes(32).toString("hex") };
  const { send } = await localWorker(t, { bindings });
  const key = newInstallation();
  const start = await send(await signed(key, "enroll"));
  const enrolled = await send(await signed(key, "enroll", null, await solve(start)));
  const credential = await enrolled.json();
  const secret = await challengeSecret(bindings);
  const makeProof = async (keyPrefix, extraDigest) => {
    const challenge = await createChallenge({
      algorithm: "PBKDF2/SHA-256", deriveKey, keyLength: 32, cost: 32, keyPrefix,
      expiresAt: Math.floor(Date.now() / 1000) + 120, hmacSignatureSecret: secret,
      data: { keyId: key.keyId, scope: "versions", device: credential.deviceId, ...(extraDigest && { extraDigest }) },
    });
    return solve(new Response(null, { headers: { "X-EMS-Altcha-Challenge": btoa(JSON.stringify(challenge)) } }));
  };
  const versions = async proof => send(await signed(key, "versions", credential, proof));
  const retry = await versions(await makeProof("00"));
  assert.equal(retry.status, 428);
  assert.equal(challengePrefix(retry), "000");
  assert.equal((await versions(await makeProof("0000"))).status, 200);
  assert.equal((await versions(await solve(retry))).status, 200);
  const digest = "sha-256=:test-digest:";
  assert.equal(await verifyWork(await makeProof("000", digest), secret, key.keyId, credential.deviceId, "versions", digest), null);
});

test("signed prefixes require a single fixed-cost verification", async t => {
  const secret = randomBytes(32).toString("hex");
  const { keyId } = newInstallation();
  const derive = t.mock.method(crypto.subtle, "deriveBits");
  for (const [scope, count, extra, expected] of [
    ["enroll", 0, false, "00"],
    ["enroll", 15, false, "0000"],
    ["chapter", 0, false, "000"],
    ["chapter", 0, true, "0000"],
  ]) {
    const device = scope === "enroll" ? "" : randomUUID();
    const extraDigest = extra ? "sha-256=:test-digest:" : undefined;
    const headers = await challengeHeader(secret, keyId, device, scope, {
      count, requestNonce: randomUUID(), ...(extraDigest && { extraDigest }),
    });
    const challenge = challengeFrom(new Response(null, { headers }));
    assert.equal(challenge.parameters.keyPrefix, expected);
    assert.equal(challenge.parameters.cost, 32);
    // A plausible but incorrect solution reaches the complete verification path.
    const proof = btoa(JSON.stringify({ challenge, solution: { counter: 1, derivedKey: "0".repeat(64) } }));
    assert.equal(await verifyWork(proof, secret, keyId, device, scope, extraDigest), null);
    assert.equal(derive.mock.callCount(), 1);
    assert.equal(derive.mock.calls[0].arguments[0].iterations, 32);
    derive.mock.resetCalls();
  }
});

test("only initial enrollment can use the shorter prefix", () => {
  assert.equal(workPrefix("enroll", 14), "00");
  assert.equal(workPrefix("enroll", 15), "0000");
  for (const op of ["versions", "books", "renew", "chapter", "search", "devices", "devices/remove"]) {
    assert.equal(workPrefix(op, 0), "000");
    assert.equal(workPrefix(op, 1000), "000");
  }
});

test("UpstreamBreaker accepts positive integer strings and rejects invalid limits", async t => {
  const valid = await localWorker(t, {
    entry: "./nonce-clock-worker.mjs",
    bindings: { UPSTREAM_MISSES_PER_MINUTE: "3", SEARCH_MISSES_PER_MINUTE: "2" },
  });
  const validNs = await valid.worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
  const stub = validNs.getByName("api.bible");
  assert.equal(await stub.reserveAt(0, ["chapter"], "a".repeat(32)), null);
  assert.equal(await stub.reserveAt(0, "unknown", "a".repeat(32)), null);
  assert.equal(await stub.reserveAt(0, "catalog", "not-a-key"), null);
  assert.equal(await stub.reserveAt(0, "catalog", "a".repeat(32), "false"), null);
  assert.equal((await snapshot(stub)).stored, 0);
  assert.equal((await validNs.getByName("api.bible").reserveAt(0, "search", "a".repeat(32))).status, "ok");

  for (const bad of ["0", "-1", "3.5", "3x", ""]) {
    const invalid = await localWorker(t, {
      entry: "./nonce-clock-worker.mjs",
      bindings: { UPSTREAM_MISSES_PER_MINUTE: bad, SEARCH_MISSES_PER_MINUTE: "2" },
    });
    const ns = await invalid.worker.getDurableObjectNamespace("UPSTREAM_BREAKER");
    assert.equal(await ns.getByName("api.bible").reserveAt(0, "chapter", "a".repeat(32)), null, JSON.stringify(bad));
  }
});

test("AccountDevices persists seat caps, stable deviceIds, revocations and 30-day removal window across restarts", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("ACCOUNT_DEVICES");
  let stub = ns.getByName("user_registry");
  const t0 = Date.UTC(2026, 11, 1);

  const first = await stub.enrollAt(t0, "key-1", "US", 2);
  assert.equal(first.status, "ok");
  assert.equal(first.reused, false);
  const reEnroll = await stub.enrollAt(t0 + 1000, "key-1", "CA", 2);
  assert.equal(reEnroll.status, "ok");
  assert.equal(reEnroll.reused, true);
  assert.equal(reEnroll.deviceId, first.deviceId);

  const second = await stub.enrollAt(t0 + 2000, "key-2", "US", 2);
  assert.equal(second.status, "ok");
  assert.notEqual(second.deviceId, first.deviceId);
  assert.equal((await stub.enrollAt(t0 + 3000, "key-3", "US", 2)).status, "limit_reached");

  await assert.rejects(stub.resetInstance(), /test restart/);
  stub = ns.getByName("user_registry");

  const listed = await stub.listAt(t0 + 4000, "key-1", 2, 2);
  assert.equal(listed.seats, 2);
  assert.equal(listed.devices.length, 2);
  assert.equal(listed.devices[0].deviceId, first.deviceId);
  assert.equal(listed.devices[0].current, true);
  assert.equal(listed.devices[0].country, "CA");
  assert.ok(!JSON.stringify(listed).includes("key-1"));
  assert.ok(!JSON.stringify(listed).includes("key-2"));

  // Remove key-2 (1 of 2 removals used).
  const rm1 = await stub.removeAt(t0 + 5000, second.deviceId, "key-1", 2, 2);
  assert.equal(rm1.status, "ok");
  assert.equal(rm1.removedCurrent, false);
  assert.equal(rm1.removalsUsed, 1);
  assert.equal((await stub.verifyAt(t0 + 6000, "key-2", second.deviceId, "US", 2)).status, "removed");
  assert.equal((await stub.enrollAt(t0 + 6500, "key-2", "US", 2)).status, "removed");

  // Enroll key-3 and remove it (2 of 2 removals used).
  const third = await stub.enrollAt(t0 + 7000, "key-3", "US", 2);
  assert.equal(third.status, "ok");
  const rm2 = await stub.removeAt(t0 + 8000, third.deviceId, "key-1", 2, 2);
  assert.equal(rm2.status, "ok");
  assert.equal(rm2.removalsUsed, 2);
  assert.equal(rm2.nextRemovalAt, t0 + 5000 + 30 * 24 * 60 * 60_000);
  assert.equal((await stub.listAt(t0 + 8000, "key-1", 2, 1)).nextRemovalAt, t0 + 8000 + 30 * 24 * 60 * 60_000);
  assert.equal((await stub.listAt(t0 + 8000, "key-1", 2, 0)).nextRemovalAt, null);

  // Third removal within 30 days is denied; after window expires removed key can re-enroll and removal succeeds.
  assert.equal((await stub.removeAt(t0 + 9000, first.deviceId, "key-1", 2, 2)).status, "removal_limit");
  const afterWindow = t0 + 5000 + 30 * 24 * 60 * 60_000;
  const key2Reenrolled = await stub.enrollAt(afterWindow, "key-2", "US", 2);
  assert.equal(key2Reenrolled.status, "ok");
  assert.equal(key2Reenrolled.reused, false);
  const rm3 = await stub.removeAt(afterWindow + 1000, first.deviceId, "key-1", 2, 2);
  assert.equal(rm3.status, "ok");
  assert.equal(rm3.removedCurrent, true);
  assert.equal(rm3.removalsUsed, 2);

  // Seat downgrade (3 enrolled -> 1 seat): most recently active device keeps access/renewal,
  // excess devices get limit_reached and can be removed even when normal removal quota is full.
  const dgStub = ns.getByName("user_downgrade");
  const dA = await dgStub.enrollAt(t0, "kA", "US", 3);
  const dB = await dgStub.enrollAt(t0 + 1000, "kB", "US", 3);
  const dC = await dgStub.enrollAt(t0 + 2000, "kC", "US", 3);
  // Make kB the most recently active.
  assert.equal((await dgStub.verifyAt(t0 + 3000, "kB", dB.deviceId, "US", 3)).status, "ok");
  // A delayed touch or renewal must not change the winner of a downgrade.
  await dgStub.verifyAt(t0 + 1500, "kB", dB.deviceId, "CA", 3);
  await dgStub.enrollAt(t0 + 1800, "kB", "CA", 3);
  const latest = (await dgStub.listAt(t0 + 3200, "kB", 3, 2)).devices[0];
  assert.equal(latest.lastSeen, t0 + 3000);
  assert.equal(latest.country, "US");
  // Drop to 1 seat.
  assert.equal((await dgStub.enrollAt(t0 + 4000, "kB", "US", 1, dB.deviceId)).status, "ok");
  assert.equal((await dgStub.verifyAt(t0 + 4100, "kB", dB.deviceId, "US", 1)).status, "ok");
  assert.equal((await dgStub.enrollAt(t0 + 4200, "kA", "US", 1, dA.deviceId)).status, "limit_reached");
  assert.equal((await dgStub.verifyAt(t0 + 4300, "kA", dA.deviceId, "US", 1)).status, "limit_reached");
  assert.equal((await dgStub.enrollAt(t0 + 4400, "kC", "US", 1, dC.deviceId)).status, "limit_reached");
  assert.equal((await dgStub.verifyAt(t0 + 4500, "kC", dC.deviceId, "US", 1)).status, "limit_reached");
  // Over-cap removals bypass removalLimit=0 and do not increment removalsUsed.
  const dgRm1 = await dgStub.removeAt(t0 + 5000, dA.deviceId, "kB", 1, 0);
  assert.equal(dgRm1.status, "ok");
  assert.equal(dgRm1.removalsUsed, 0);
  const dgRm2 = await dgStub.removeAt(t0 + 5100, dC.deviceId, "kB", 1, 0);
  assert.equal(dgRm2.status, "ok");
  assert.equal(dgRm2.removalsUsed, 0);
  // Once back at cap (1 of 1), removalLimit=0 applies again.
  assert.equal((await dgStub.removeAt(t0 + 5200, dB.deviceId, "kB", 1, 0)).status, "removal_limit");
  // Removed excess keys cannot re-enroll during the 30-day window.
  assert.equal((await dgStub.verifyAt(t0 + 5300, "kA", dA.deviceId, "US", 1)).status, "removed");
  assert.equal((await dgStub.enrollAt(t0 + 5400, "kA", "US", 2)).status, "removed");
});

test("concurrent registry requests share the last seat and the last removal allowance", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("ACCOUNT_DEVICES");
  const stub = ns.getByName("user_concurrent");
  const now = Date.now();
  const first = await stub.enrollAt(now, "first", "US", 2);
  const attempts = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    stub.enrollAt(now + 1, "key-" + i, "US", 2)));
  assert.equal(attempts.filter(result => result.status === "ok").length, 1);
  assert.equal(attempts.filter(result => result.status === "limit_reached").length, 7);
  const winner = attempts.find(result => result.status === "ok");
  const removals = await Promise.all([first, winner].map(({ deviceId }) =>
    stub.removeAt(now + 2, deviceId, "other", 2, 1)));
  assert.deepEqual(removals.map(result => result.status).sort(), ["ok", "removal_limit"]);
  const list = await stub.listAt(now + 3, "other", 2, 1);
  assert.equal(list.removalsUsed, 1);
  assert.equal(list.devices.length, 1);
});

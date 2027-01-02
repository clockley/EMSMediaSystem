import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { challengeFrom, solve } from "../cloud/bible-api/test/altcha-client.mjs";
import { accountDevicesStore, newInstallation, nonceStore, signRequest } from "./helpers/bible-signatures.mjs";
import { deliverViews, serve as handleRequest } from "../cloud/bible-api/src/index.mjs";
import { SharedCache } from "../cloud/bible-api/src/shared-cache.mjs";
import { bookMetadata, chapterRows, compactCatalog, isAuthorizedVersionKjv, resolvePublisherInfoUrl } from "../cloud/bible-api/src/content.mjs";

const DEVICE_A = "123e4567-e89b-12d3-a456-426614174000";
const DEVICE_B = "223e4567-e89b-12d3-a456-426614174999";
const TOKEN_A = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const TOKEN_B = "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2";
const SESSION_ID = "987e6543-e21b-12d3-a456-426614174111";
const KJV_ID = "de4e12af7f28f599-02";
const CSB_ID = "a556c5305ee15c3f-01";
const CATALOG_TTL = 30 * 60_000;
const CONTENT_TTL = 6 * 60 * 60_000;

const installation = newInstallation();
let envSerial = 0;

async function serve(request, env, runtime, signer = installation) {
  if (request.method === "POST") await signRequest(request, signer, runtime.now());
  // Drain the clone before the Worker can cancel an oversized request stream.
  const body = request.body ? await request.clone().arrayBuffer() : null;
  const response = await handleRequest(request, env, runtime);
  if (response.status !== 428) return response;
  const retry = new Request(request.url, { method: request.method, headers: request.headers, body });
  Object.defineProperty(retry, "cf", { value: request.cf });
  retry.headers.set("X-EMS-Altcha", await solve(response));
  return handleRequest(await signRequest(retry, signer, runtime.now()), env, runtime);
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const buffered = new WeakMap();

function createMemoryCache() {
  const store = new Map();
  return {
    store,
    async match(req) {
      const hit = store.get(req.url);
      if (!hit) return undefined;
      // Buffer at put time so concurrent reads never consume a shared body.
      return new Response(buffered.get(hit), { headers: hit.headers });
    },
    async put(req, res) {
      const bytes = await res.arrayBuffer();
      const stored = new Response(bytes, { headers: res.headers });
      buffered.set(stored, bytes);
      store.set(req.url, stored);
    },
    async delete(req) {
      return store.delete(req.url);
    },
  };
}

function createEnv(overrides = {}) {
  const queued = [];
  return {
    queued,
    env: {
      AUTH: { authorize: (token, feature) => token === "test-access" && feature === "licensed_bible_translations" ? { userId: "user_test" } : null },
      WORKER_DOMAIN: "bible-api.ems.church",
      PLAN_KIND: "commercial",
      CACHE_REVISION: "1",
      // The Worker single-flights loads per cache key in module state; a unique
      // key keeps an earlier test's in-flight fill from serving a later test.
      API_BIBLE_KEY: `commercial-api-bible-secret-key-${++envSerial}`,
      REQUEST_NONCES: nonceStore(),
      UPSTREAM_BREAKER: { getByName: () => ({ reserve: async () => ({ status: "ok" }) }) },
      ALTCHA_SECRET: "test-only-ems-altcha-challenge-signing-secret",
      ENROLLMENT_PRESSURE: { async limit() { return { success: true }; } },
      EMS_DEVICES: JSON.stringify({
        [DEVICE_A]: { tokenHash: sha256(TOKEN_A), publicKey: installation.keyId },
        [DEVICE_B]: { tokenHash: sha256(TOKEN_B), publicKey: installation.keyId },
      }),
      LIMITER: { async limit() { return { success: true }; } },
      SEARCH_LIMITER: { async limit() { return { success: true }; } },
      VIEWS: { async send(msg) { queued.push(msg); } },
      ...overrides,
    },
  };
}

function makeWorkerRequest(path, body, { device = DEVICE_A, token = TOKEN_A, country = "US", method = "POST", ip = "192.0.2.1" } = {}) {
  const req = new Request(`https://bible-api.ems.church${path}`, {
    method,
    headers: {
      "X-EMS-Access": "test-access",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(device ? { "X-EMS-Device": device } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(ip ? { "CF-Connecting-IP": ip } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  Object.defineProperty(req, "cf", { value: { country }, enumerable: true });
  return req;
}

function createUpstreamMock() {
  const calls = [];
  const catalog = [
    {
      id: KJV_ID,
      type: "text",
      abbreviation: "KJV",
      name: "King James (Authorized) Version",
      language: { name: "English" },
      countries: [{ id: "US" }, { id: "GB" }],
      copyright: "Crown Copyright in UK",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: CSB_ID,
      type: "text",
      abbreviation: "CSB",
      name: "Christian Standard Bible",
      language: { name: "English" },
      countries: [{ id: "US" }, { id: "GB" }],
      copyright: "Copyright © 2017 by Holman Bible Publishers",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  const fetchMock = async (url, init) => {
    calls.push({ url, apiKey: init?.headers?.["api-key"] });
    if (url.includes("?include-full-details=true")) {
      return Response.json({ data: catalog });
    }
    if (url.endsWith("/books?include-chapters=true")) {
      return Response.json({
        data: [
          {
            id: "JHN",
            name: "John",
            nameLong: "The Gospel According to John",
            abbreviation: "Jhn",
            chapters: [
              { id: "JHN.intro", number: "intro" },
              { id: "JHN.1", number: "1" },
              { id: "JHN.2", number: "2" },
              { id: "JHN.3", number: "3" },
            ],
          },
        ],
      });
    }
    if (url.includes("/chapters/JHN.3")) {
      return Response.json({
        data: {
          id: "JHN.3",
          bibleId: "a556c5305ee15c3f-01",
          copyright: "CSB © 2017 Holman Bible Publishers",
          content: [
            {
              name: "para",
              type: "tag",
              items: [
                { name: "verse", type: "tag", attrs: { number: "16", sid: "JHN.3.16" } },
                { type: "text", text: "For God loved the world in this way: ", attrs: { verseId: "JHN.3.16" } },
                { type: "text", text: "he gave his one and only Son.", attrs: { verseId: "JHN.3.16" } },
                { name: "verse", type: "tag", attrs: { number: "17", sid: "JHN.3.17" } },
                { type: "text", text: "For God did not send his Son into the world to condemn the world.", attrs: { verseId: "JHN.3.17" } },
              ],
            },
          ],
        },
        meta: { fumsToken: "fums-secret-token-jhn-3" },
      });
    }
    if (url.includes("/search?")) {
      return Response.json({
        data: {
          total: 1,
          verses: [
            {
              id: "JHN.3.16",
              chapterId: "JHN.3",
              reference: "John 3:16",
              text: "For God loved the world in this way: he gave his one and only Son.",
            },
          ],
        },
        meta: { fumsToken: "fums-secret-token-search" },
      });
    }
    return new Response("Not found", { status: 404 });
  };
  return { calls, fetchMock, catalog };
}

const CONTENT_REQUESTS = [
  ["/v1/books", { id: CSB_ID }, "books"],
  ["/v1/chapter", { id: CSB_ID, chapter: "JHN.3" }, "rows"],
  ["/v1/search", { id: CSB_ID, query: "love" }, "results"],
];

function createCatalogHarness(overrides = {}) {
  const { env } = createEnv(overrides);
  const upstream = createUpstreamMock();
  const cache = createMemoryCache();
  const clock = { now: 1_700_000_000_000 };
  const runtime = { fetch: upstream.fetchMock, cache, now: () => clock.now };
  return {
    env, upstream, cache, clock, runtime,
    request(path = "/v1/versions", body = {}, options = {}) {
      return serve(makeWorkerRequest(path, body, options), env, runtime);
    },
    get catalogCalls() {
      return upstream.calls.filter(({ url }) => url.endsWith("?include-full-details=true")).length;
    },
    get contentCalls() {
      return upstream.calls.length - this.catalogCalls;
    },
  };
}

function translationPolicy(overrides = {}) {
  return {
    id: CSB_ID,
    shortText: "CSB publisher attribution",
    notice: "Christian Standard Bible publisher notice.",
    infoUrl: "https://bhpublishinggroup.com",
    countries: ["*"],
    publicDomain: false,
    ...overrides,
  };
}

async function expectContent(harness, options = {}) {
  for (const [path, body, field] of CONTENT_REQUESTS) {
    const response = await harness.request(path, body, options);
    assert.equal(response.status, 200, path);
    const result = await response.json();
    assert.ok(result[field].length, path);
    if (field !== "books") {
      assert.ok(result.receipt);
      assert.equal(result.maxAgeMs, CONTENT_TTL);
    }
  }
}

test("automatic catalog discovery shares encrypted metadata across countries/devices and expires at 30 minutes", async () => {
  const h = createCatalogHarness();
  assert.equal(Object.hasOwn(h.env, "BIBLES"), false);
  for (const [options, ids] of [
    [{}, [KJV_ID, CSB_ID]],
    [{ device: DEVICE_B, token: TOKEN_B }, [KJV_ID, CSB_ID]],
    [{ country: "GB", device: DEVICE_B, token: TOKEN_B }, [CSB_ID]],
  ]) {
    const response = await h.request("/v1/versions", {}, options);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual((await response.json()).versions.map(({ id }) => id), ids);
  }
  assert.equal(h.catalogCalls, 1);
  assert.equal(h.cache.store.size, 1);
  const [cacheKey, cached] = [...h.cache.store][0];
  assert.equal(cached.headers.get("Cache-Control"), "public, max-age=1800");
  const raw = await cached.clone().text();
  for (const secret of [h.env.API_BIBLE_KEY, TOKEN_A, TOKEN_B, DEVICE_A, DEVICE_B, CSB_ID, "Holman"]) {
    assert.ok(!raw.includes(secret));
    assert.ok(!cacheKey.includes(secret));
  }
  assert.equal(cached.headers.get("content-type"), "application/octet-stream");

  h.upstream.catalog[1].name = "Updated catalog name";
  h.clock.now += CATALOG_TTL - 1;
  assert.equal((await (await h.request()).json()).versions[1].name, "Christian Standard Bible");
  assert.equal(h.catalogCalls, 1);
  h.clock.now += 1;
  assert.equal((await (await h.request()).json()).versions[1].name, "Updated catalog name");
  assert.equal(h.catalogCalls, 2);
  assert.equal(h.cache.store.size, 1);
  h.clock.now += CATALOG_TTL - 1;
  assert.equal((await h.request()).status, 200);
  assert.equal(h.catalogCalls, 2, "Reads must not extend the catalog lifetime");
  h.clock.now += 1;
  assert.equal((await h.request()).status, 200);
  assert.equal(h.catalogCalls, 3);
});

test("encrypted catalog excludes unused upstream fields and keeps country grants isolated", async () => {
  const h = createCatalogHarness();
  const bible = h.upstream.catalog[1];
  bible.description = "ignored".repeat(100_000);
  bible.countries = [{ id: "us" }, { id: "US" }, { id: "CA" }, { id: "CA GB" }];
  const versions = async country => {
    const response = await h.request("/v1/versions", {}, { country });
    return (await response.json()).versions?.map(v => v.id) || [];
  };
  assert.ok((await versions("US")).includes(CSB_ID));
  const [entry] = h.cache.store.values();
  assert.ok((await entry.clone().arrayBuffer()).byteLength < 2048);
  assert.ok((await versions("CA")).includes(CSB_ID));
  for (const country of ["SC", "GB", "XX"]) assert.ok(!(await versions(country)).includes(CSB_ID));
  assert.equal(h.catalogCalls, 1);
});

test("cache entries are bound to their slots, bounded on read and authenticated before reuse", async () => {
  const h = createCatalogHarness();
  const books = () => h.request("/v1/books", { id: CSB_ID });
  assert.equal((await books()).status, 200);
  const [[catalogKey, catalog], [bookKey, metadata]] = h.cache.store;
  // A valid ciphertext from a different cache slot must fail authentication.
  h.cache.store.set(bookKey, catalog.clone());
  assert.ok((await (await books()).json()).books[0].code);
  assert.equal(h.contentCalls, 2);
  const corrupted = new Uint8Array(await metadata.arrayBuffer());
  corrupted[corrupted.length - 1] ^= 1;
  h.cache.store.set(bookKey, new Response(corrupted));
  assert.equal((await books()).status, 200);
  assert.equal(h.contentCalls, 3);
  let cancelled = false;
  const match = h.cache.match;
  h.cache.match = req => req.url === catalogKey ? match(req) : new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(64 * 1024)); },
    cancel() { cancelled = true; },
  }));
  assert.equal((await books()).status, 200);
  assert.equal(cancelled, true);
  assert.equal(h.contentCalls, 4);
  assert.equal(h.catalogCalls, 1);
});

test("catalog expiry is separate from six-hour books, chapter, and search caches", async () => {
  const h = createCatalogHarness();
  const start = h.clock.now;
  await expectContent(h);
  assert.equal(h.catalogCalls, 1);
  assert.equal(h.contentCalls, 3);
  assert.deepEqual([...h.cache.store.values()].map((r) => r.headers.get("Cache-Control")).sort(), [
    "public, max-age=1800", ...Array(3).fill("public, max-age=21600"),
  ]);
  h.clock.now = start + CATALOG_TTL;
  await expectContent(h, { device: DEVICE_B, token: TOKEN_B });
  assert.equal(h.catalogCalls, 2);
  assert.equal(h.contentCalls, 3);
  h.clock.now = start + CONTENT_TTL - 1;
  await expectContent(h);
  assert.equal(h.catalogCalls, 3);
  assert.equal(h.contentCalls, 3);
  h.clock.now += 1;
  await expectContent(h);
  assert.equal(h.catalogCalls, 3);
  assert.equal(h.contentCalls, 6);
});

test("search rejects short Latin and non-alphanumeric queries before opening even the catalog", async () => {
  const h = createCatalogHarness();
  let opens = 0;
  h.runtime.openCache = () => { opens++; return h.cache; };
  const search = query => h.request("/v1/search", { id: CSB_ID, query, limit: 99, offset: 501 });
  for (const query of [null, "  ", "I", " of ", "é!", "a\u0301 b.", "…★🙂", "a".repeat(201)]) {
    assert.equal((await search(query)).status, 400, String(query));
  }
  assert.equal(opens, 0);
  assert.equal(h.upstream.calls.length, 0);
  for (const query of [" God ", "愛", "אל", "3:16", "a".repeat(200)]) {
    assert.equal((await search(query)).status, 200);
    const params = new URL(h.upstream.calls.at(-1).url).searchParams;
    assert.equal(params.get("query"), query.trim());
    assert.equal(params.get("limit"), "50");
    assert.equal(params.get("offset"), "500");
  }
});

// Wait for both proofs before the first cache read. The second caller should
// join that read, so a barrier inside cache.match would deadlock.
function concurrentReads(h) {
  const { promise, resolve } = Promise.withResolvers();
  const nonces = h.env.REQUEST_NONCES;
  let ready = 0;
  h.env.REQUEST_NONCES = { getByName: id => ({ async claim(...args) {
    const result = await nonces.getByName(id).claim(...args);
    if (result.status === "ok" && ++ready <= 2) {
      if (ready === 2) resolve();
      await promise;
    }
    return result;
  } }) };
  const match = h.cache.match;
  const reads = [];
  h.cache.match = async key => {
    reads.push(key.url);
    await new Promise(done => setTimeout(done, 25));
    return match(key);
  };
  return reads;
}

test("identical cold searches share the catalog and search fills but issue per-device receipts", async () => {
  const admissions = [];
  const h = createCatalogHarness({
    UPSTREAM_BREAKER: { getByName: name => ({ reserve: async (kind, key) => {
      admissions.push([name, kind, key]);
      return { status: "ok" };
    } }) },
  });
  const body = { id: CSB_ID, query: "love" };
  const other = { device: DEVICE_B, token: TOKEN_B };
  const reads = concurrentReads(h);
  const [a, b] = await Promise.all([
    h.request("/v1/search", body),
    h.request("/v1/search", { ...body, query: " love ", offset: 0 }, other),
  ]);
  assert.equal(reads.length, 2);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(h.catalogCalls, 1);
  assert.equal(h.contentCalls, 1);
  const key = sha256("EMS:upstream:" + installation.keyId).slice(0, 32);
  assert.deepEqual(admissions, [["api.bible", "catalog", key], ["api.bible", "search", key]]);
  assert.equal(challengeFrom(a).parameters.data.device, DEVICE_A);
  assert.equal(challengeFrom(b).parameters.data.device, DEVICE_B);
  const first = await a.json(), second = await b.json();
  assert.deepEqual(first.results, second.results);
  const view = { receipt: first.receipt, sessionId: SESSION_ID };
  assert.equal((await h.request("/v1/view", view, other)).status, 400);
  assert.equal((await h.request("/v1/view", { ...view, receipt: second.receipt }, other)).status, 202);
  assert.equal((await h.request("/v1/view", view)).status, 202);
});

test("warm requests share one decrypted catalog while enforcing each country's permissions", async () => {
  const h = createCatalogHarness();
  assert.equal((await h.request()).status, 200);
  const reads = concurrentReads(h);
  const [us, gb] = await Promise.all([h.request(), h.request("/v1/versions", {}, { country: "GB" })]);
  assert.deepEqual((await us.json()).versions.map(v => v.id), [KJV_ID, CSB_ID]);
  assert.deepEqual((await gb.json()).versions.map(v => v.id), [CSB_ID]);
  assert.equal(reads.length, 1);
  assert.equal(h.catalogCalls, 1);
});

test("a throttled installation cannot block another caller waiting for the same cold catalog", async () => {
  const other = newInstallation();
  const attempts = [];
  const h = createCatalogHarness({
    EMS_DEVICES: JSON.stringify({
      [DEVICE_A]: { tokenHash: sha256(TOKEN_A), publicKey: installation.keyId },
      [DEVICE_B]: { tokenHash: sha256(TOKEN_B), publicKey: other.keyId },
    }),
    UPSTREAM_BREAKER: { getByName: () => ({ reserve: async (kind, key) => {
      attempts.push(key);
      return attempts.length === 1
        ? { status: "limited", reason: "installation", retryAfter: 17 }
        : { status: "ok" };
    } }) },
  });
  concurrentReads(h);
  const results = await Promise.all([
    h.request(),
    serve(makeWorkerRequest("/v1/versions", {}, { device: DEVICE_B, token: TOKEN_B }), h.env, h.runtime, other),
  ]);
  assert.deepEqual(results.map(res => res.status).sort(), [200, 429]);
  const denied = results.findIndex(res => res.status === 429);
  assert.equal(results[denied].headers.get("Retry-After"), "17");
  assert.deepEqual(attempts, [denied, 1 - denied].map(i =>
    sha256("EMS:upstream:" + [installation, other][i].keyId).slice(0, 32)));
  assert.equal(h.catalogCalls, 1);
});

test("a shared search never forwards one device's pressure challenge or request digest to another", async () => {
  let attempts = 0;
  const h = createCatalogHarness({
    UPSTREAM_BREAKER: { getByName: () => ({ reserve: async kind =>
      ({ status: kind === "search" && ++attempts === 1 ? "challenge" : "ok" }) }) },
  });
  concurrentReads(h);
  const bodies = [{ id: CSB_ID, query: "love" }, { id: CSB_ID, query: " love ", offset: 0 }];
  const responses = await Promise.all([
    h.request("/v1/search", bodies[0]),
    h.request("/v1/search", bodies[1], { device: DEVICE_B, token: TOKEN_B }),
  ]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 428]);
  for (const [i, response] of responses.entries()) {
    const { data, keyPrefix } = challengeFrom(response).parameters;
    assert.equal(data.device, [DEVICE_A, DEVICE_B][i]);
    assert.equal(keyPrefix, response.status === 428 ? "0000" : "000");
    const digest = createHash("sha256").update(JSON.stringify(bodies[i])).digest("base64");
    assert.equal(data.extraDigest, response.status === 428 ? "sha-256=:" + digest + ":" : undefined);
  }
  assert.equal(attempts, 2);
  assert.equal(h.contentCalls, 1);
});

test("a stalled breaker cannot pin the shared lookup or trigger a late upstream fetch", async t => {
  t.mock.method(console, "error", () => {});
  const h = createCatalogHarness();
  const { promise, resolve } = Promise.withResolvers();
  const original = h.env.UPSTREAM_BREAKER;
  h.env.UPSTREAM_BREAKER = { getByName: () => ({ reserve: () => promise }) };
  assert.equal((await h.request()).status, 503);
  assert.equal(h.catalogCalls, 0);
  h.env.UPSTREAM_BREAKER = original;
  assert.equal((await h.request()).status, 200);
  resolve({ status: "ok" });
  await new Promise(done => setImmediate(done));
  assert.equal(h.catalogCalls, 1);
});

test("a stalled cache stream is cancelled without evicting the entry or pinning later callers", async () => {
  const h = createCatalogHarness();
  let cancelled = false, deleted = false;
  const match = h.cache.match;
  h.cache.match = () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(100)); },
    cancel() { cancelled = true; },
  }));
  h.cache.delete = () => { deleted = true; };
  assert.equal((await h.request()).status, 200);
  assert.equal(cancelled, true);
  assert.equal(deleted, false);
  h.cache.match = match;
  assert.equal((await h.request()).status, 200);
  assert.equal(h.catalogCalls, 1);
});

test("a cache response arriving after timeout releases its body and never replaces the fresh result", async t => {
  t.mock.method(console, "warn", () => {});
  const h = createCatalogHarness();
  const { promise, resolve } = Promise.withResolvers();
  const match = h.cache.match;
  h.cache.match = () => promise;
  assert.equal((await h.request()).status, 200);
  let cancelled = false;
  resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await new Promise(done => setImmediate(done));
  assert.equal(cancelled, true);
  h.cache.match = match;
  assert.equal((await h.request()).status, 200);
  assert.equal(h.catalogCalls, 1);
});

test("the breaker guards only misses, fails closed and permits retries after failures", async t => {
  const log = t.mock.method(console, "error", () => {});
  const h = createCatalogHarness();
  const search = offset => h.request("/v1/search", { id: CSB_ID, query: "love", offset });
  assert.equal((await search(0)).status, 200);
  const working = h.env.UPSTREAM_BREAKER;
  for (const breaker of [
    undefined,
    { getByName: () => ({ reserve: async () => null }) },
    { getByName: () => ({ reserve: async () => { throw new Error("secret failure"); } }) },
  ]) {
    h.env.UPSTREAM_BREAKER = breaker;
    assert.equal((await search(25)).status, 503);
  }
  assert.ok(!JSON.stringify(log.mock.calls).includes("secret"));
  h.env.UPSTREAM_BREAKER = { getByName: () => ({ reserve: async () => ({ status: "limited", reason: "global", retryAfter: 17 }) }) };
  const blocked = await search(25);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("Retry-After"), "17");
  assert.equal(blocked.headers.get("Cache-Control"), "no-store");
  assert.equal((await search(0)).status, 200);
  assert.equal(h.contentCalls, 1);
  h.env.UPSTREAM_BREAKER = working;
  h.runtime.fetch = async () => new Response(null, { status: 503 });
  assert.equal((await search(25)).status, 502);
  h.runtime.fetch = h.upstream.fetchMock;
  assert.equal((await search(25)).status, 200);
  assert.equal(h.contentCalls, 2);
  h.clock.now += CATALOG_TTL;
  delete h.env.UPSTREAM_BREAKER;
  assert.equal((await search(0)).status, 503, "warm results still require current permissions");
  assert.equal(h.catalogCalls, 1);
});

function sharedCacheHarness() {
  const shared = new SharedCache();
  const h = createCatalogHarness({ SHARED_CACHE: true });
  const breaker = {
    reserve(kind, installation, extraWork, slot) {
      const bytes = shared.get(kind, slot, h.clock.now);
      if (bytes) return { status: "hit", bytes };
      if (breaker.full) return { status: "limited", reason: "global", retryAfter: 10 };
      return { status: "ok" };
    },
    remember(kind, slot, at, bytes) {
      assert.match(slot, /^[a-f0-9]{64}$/);
      shared.put(kind, slot, at, bytes, h.clock.now);
    },
  };
  h.env.UPSTREAM_BREAKER = { getByName: () => breaker };
  return { h, breaker };
}

test("shared ciphertext warms new edge caches with the original expiry and fresh device receipts", async () => {
  const { h, breaker } = sharedCacheHarness();
  const chapter = options => h.request("/v1/chapter", { id: CSB_ID, chapter: "JHN.3" }, options);
  const other = { device: DEVICE_B, token: TOKEN_B };
  const first = await (await chapter()).json();
  h.cache.store.clear();
  h.clock.now += 5 * 60_000;
  breaker.full = true;
  const second = await (await chapter(other)).json();
  assert.deepEqual(second.rows, first.rows);
  assert.notEqual(second.receipt, first.receipt);
  assert.deepEqual([...h.cache.store.values()].map(r => r.headers.get("Cache-Control")), [
    "public, max-age=1500", "public, max-age=21300",
  ]);
  for (const hit of h.cache.store.values()) assert.equal(hit.headers.get("Cache-Tag"), "ems-bible");
  const view = { receipt: second.receipt, sessionId: SESSION_ID };
  assert.equal((await h.request("/v1/view", view)).status, 400);
  assert.equal((await h.request("/v1/view", view, other)).status, 202);
  h.cache.store.clear();
  assert.equal((await chapter({ country: "GB" })).status, 429);
  h.env.PLAN_KIND = "starter";
  assert.equal((await chapter()).status, 429);
  h.env.PLAN_KIND = "commercial";
  h.env.BIBLES = [translationPolicy({ excludedCountries: ["US"] })];
  assert.equal((await chapter()).status, 403);
  delete h.env.BIBLES;
  h.env.REMOVED_BIBLES = [CSB_ID];
  assert.equal((await chapter()).status, 403);
  h.env.REMOVED_BIBLES = [];
  h.env.CACHE_REVISION = "2";
  assert.equal((await chapter()).status, 429);
  h.env.CACHE_REVISION = "1";
  h.clock.now += 25 * 60_000;
  assert.equal((await chapter()).status, 429, "stale permissions cannot authorize a shared chapter");
  assert.equal(h.catalogCalls, 1);
  assert.equal(h.contentCalls, 1);
});

test("a damaged shared copy cannot grant a free upstream fetch or block a permitted refresh", async () => {
  const { h, breaker } = sharedCacheHarness();
  assert.equal((await h.request()).status, 200);
  h.cache.store.clear();
  const reserve = breaker.reserve;
  breaker.reserve = (...args) => {
    const result = reserve(...args);
    if (result.bytes) return { status: "hit", bytes: new Uint8Array(result.bytes.length) };
    return result;
  };
  breaker.full = true;
  assert.equal((await h.request()).status, 429);
  assert.equal(h.catalogCalls, 1);
  breaker.full = false;
  assert.equal((await h.request()).status, 200);
  assert.equal(h.catalogCalls, 2);
  h.cache.store.clear();
  breaker.reserve = reserve;
  breaker.full = true;
  h.env.SHARED_CACHE = false;
  assert.equal((await h.request()).status, 429);
});

test("a shared catalog expiring during promotion must refresh before it authorizes content", async () => {
  const { h, breaker } = sharedCacheHarness();
  assert.equal((await h.request()).status, 200);
  h.cache.store.clear();
  h.clock.now += CATALOG_TTL - 1000;
  const put = h.cache.put;
  h.cache.put = async (...args) => {
    h.clock.now += 1000;
    return put(...args);
  };
  breaker.full = true;
  assert.equal((await h.request()).status, 429);
  assert.equal(h.catalogCalls, 1);
});

test("permission and revision changes during a content wait cannot release stale Scripture", async () => {
  for (const [change, expected] of [
    [catalog => catalog.splice(1, 1), 403],
    [catalog => { catalog[1].updatedAt = "new-edition"; }, 503],
    [() => {}, 200],
  ]) {
    const { h, breaker } = sharedCacheHarness();
    assert.equal((await h.request()).status, 200);
    h.clock.now += CATALOG_TTL - 100;
    const reserve = breaker.reserve;
    breaker.reserve = (...args) => args[0] === "chapter" ? { status: "pending" } : reserve(...args);
    breaker.waitForFill = () => {
      change(h.upstream.catalog);
      h.clock.now += 100;
      return { status: "ok" };
    };
    const res = await h.request("/v1/chapter", { id: CSB_ID, chapter: "JHN.3" });
    assert.equal(res.status, expected);
    assert.equal(h.catalogCalls, 2);
    const result = await res.json();
    assert.equal(Boolean(result.rows), expected === 200);
    assert.equal(Boolean(result.receipt), expected === 200);
  }
});

test("an unavailable shared fill fails closed without leaking a handle or making an upstream call", async t => {
  const { h, breaker } = sharedCacheHarness();
  const log = t.mock.method(console, "error", () => {});
  breaker.reserve = () => ({ status: "pending" });
  breaker.waitForFill = () => { throw new Error("private fill identifier"); };
  const res = await h.request();
  assert.equal(res.status, 503);
  assert.equal(h.catalogCalls, 0);
  assert.ok(!(await res.text()).includes("private fill"));
  assert.ok(!JSON.stringify(log.mock.calls).includes("private fill"));
});

test("content caches isolate country, plan, and optional policy while reusing the shared catalog", async () => {
  const h = createCatalogHarness();
  await expectContent(h);
  await expectContent(h, { device: DEVICE_B, token: TOKEN_B });
  assert.equal(h.contentCalls, 3);
  await expectContent(h, { country: "GB" });
  assert.equal(h.contentCalls, 6);
  h.env.PLAN_KIND = "starter";
  await expectContent(h);
  assert.equal(h.contentCalls, 9);
  h.env.BIBLES = [translationPolicy()];
  await expectContent(h);
  assert.equal(h.contentCalls, 12);
  assert.equal(h.catalogCalls, 1);
});

test("health and versions signal policy and plan changes to cached desktops without exposing policy", async () => {
  const h = createCatalogHarness();
  const revisions = new Set();
  for (const changes of [{}, { PLAN_KIND: "starter" }, { BIBLES: [translationPolicy()] },
    { BIBLES: [translationPolicy({ excludedCountries: ["GB"] })] }]) {
    Object.assign(h.env, changes);
    const health = await handleRequest(new Request("https://bible-api.ems.church/v1/health"), h.env, h.runtime);
    const status = await health.json();
    assert.match(status.purgeRevision, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(status).includes(CSB_ID));
    assert.equal((await (await h.request()).json()).purgeRevision, status.purgeRevision);
    revisions.add(status.purgeRevision);
  }
  assert.equal(revisions.size, 4);
  assert.equal(h.catalogCalls, 1);
});

test("catalog revocations block every warm content cache at the refresh boundary", async (t) => {
  for (const [name, revoke] of [
    ["removed translation", (catalog) => catalog.splice(1, 1)],
    ["revoked country", (catalog) => { catalog[1].countries = [{ id: "GB" }]; }],
    ["missing copyright", (catalog) => { delete catalog[1].copyright; }],
    ["non-text translation", (catalog) => { catalog[1].type = "audio"; }],
  ]) {
    await t.test(name, async () => {
      const h = createCatalogHarness();
      await expectContent(h);
      revoke(h.upstream.catalog);
      h.clock.now += CATALOG_TTL - 1;
      await expectContent(h);
      assert.equal(h.catalogCalls, 1);
      h.clock.now += 1;
      for (const [path, body] of CONTENT_REQUESTS) {
        const response = await h.request(path, body);
        assert.equal(response.status, 403, path);
        assert.equal(response.headers.get("Cache-Control"), "no-store");
        assert.deepEqual(await response.json(), { error: "Translation unavailable." });
      }
      assert.deepEqual((await (await h.request()).json()).versions.map(({ id }) => id), [KJV_ID]);
      assert.equal(h.catalogCalls, 2);
      assert.equal(h.contentCalls, 3, "Revocation must not fetch or return cached content");
    });
  }
});

test("takedown denies warm entries before cache access and termination closes every POST", async (t) => {
  const h = createCatalogHarness();
  const health = async () => {
    const res = await handleRequest(new Request("https://bible-api.ems.church/v1/health"), h.env, h.runtime);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    return res.json();
  };
  const before = await health();
  assert.equal(before.disabled, false);
  assert.equal((await (await h.request()).json()).purgeRevision, before.purgeRevision);
  await expectContent(h);
  for (const res of h.cache.store.values()) assert.equal(res.headers.get("Cache-Tag"), "ems-bible");
  h.env.REMOVED_BIBLES = [CSB_ID];
  assert.notEqual((await health()).purgeRevision, before.purgeRevision);
  const reads = t.mock.method(h.cache, "match");
  for (const [path, body] of CONTENT_REQUESTS) {
    const response = await h.request(path, body);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(h.contentCalls, 3);
  assert.deepEqual((await (await h.request()).json()).versions.map(v => v.id), [KJV_ID]);
  h.env.BIBLES = [translationPolicy()];
  assert.equal((await h.request()).status, 403);
  h.env.REMOVED_BIBLES = "*";
  assert.equal((await health()).disabled, true);
  const count = h.upstream.calls.length;
  for (const path of ["versions", "enroll", "books", "chapter", "search", "view"]) {
    assert.equal((await h.request("/v1/" + path, {})).status, 403);
  }
  assert.equal(h.upstream.calls.length, count);
  h.env.REMOVED_BIBLES = ["bad-id"];
  assert.equal((await h.request()).status, 503);
});

test("API key and cache revision independently isolate catalog and all content entries", async (t) => {
  for (const binding of ["API_BIBLE_KEY", "CACHE_REVISION"]) {
    await t.test(binding, async () => {
      const h = createCatalogHarness();
      await expectContent(h);
      const oldKeys = new Set(h.cache.store.keys());
      h.env[binding] += "-rotated";
      h.upstream.catalog[1].copyright = "New account or revision notice";
      await expectContent(h);
      assert.equal(h.catalogCalls, 2);
      assert.equal(h.contentCalls, 6);
      assert.equal(h.cache.store.size, 8);
      assert.ok([...oldKeys].every((key) => h.cache.store.has(key)));
      assert.equal((await (await h.request()).json()).versions[1].notice, "New account or revision notice");
      assert.ok(h.upstream.calls.slice(4).every(({ apiKey }) => apiKey === h.env.API_BIBLE_KEY));

      h.env[binding] += "-revoked";
      h.upstream.catalog.splice(1, 1);
      for (const [path, body] of CONTENT_REQUESTS) {
        assert.equal((await h.request(path, body)).status, 403);
      }
      assert.equal(h.catalogCalls, 3);
      assert.equal(h.contentCalls, 6);
    });
  }
});

test("a refreshed catalog updatedAt invalidates content before its six-hour expiry", async () => {
  const h = createCatalogHarness();
  await expectContent(h);
  h.upstream.catalog[1].updatedAt = "2026-12-19T00:00:00.000Z";
  h.clock.now += CATALOG_TTL;
  await expectContent(h);
  assert.equal(h.catalogCalls, 2);
  assert.equal(h.contentCalls, 6);
});

test("automatic attribution retains copyright and does not infer public-domain status", async () => {
  const h = createCatalogHarness();
  Object.assign(h.upstream.catalog[1], {
    abbreviationLocal: "CSB local", nameLocal: "Localized Bible", language: { id: "eng" },
    copyright: "  Public Domain  ", publicDomain: true,
  });
  const { versions } = await (await h.request()).json();
  assert.deepEqual(versions[1], {
    id: CSB_ID, updatedAt: "2026-12-01T00:00:00.000Z",
    abbreviation: "CSB local", name: "Localized Bible", language: "eng",
    copyright: "Public Domain", notice: "Public Domain", shortText: "Public Domain",
    infoUrl: "", publicDomain: false, requiresAttribution: true, apiBibleUrl: "",
  });
  h.env.PLAN_KIND = "starter";
  const starter = await (await h.request()).json();
  assert.equal(starter.planKind, "starter");
  assert.equal(starter.versions[1].apiBibleUrl, "https://api.bible");
  assert.equal(starter.versions[1].requiresAttribution, true);
  assert.equal(h.catalogCalls, 1);
});

test("resolvePublisherInfoUrl extracts and matches IP-holder sites without inventing api.bible", async () => {
  const realWorldCases = [
    ["Amplified® Bible, Copyright © 2015, The Lockman Foundation. All rights reserved. lockman.org", "https://lockman.org"],
    ["Christian Standard Bible® and CSB® are federally registered trademarks of Holman Bible Publishers. All rights reserved. bhpublishinggroup.com", "https://bhpublishinggroup.com"],
    ["New American Standard Bible®, Copyright © 1995, The Lockman Foundation. All rights reserved. lockman.org", "https://lockman.org"],
    ["New American Standard Bible® 2020, Copyright © 2020, The Lockman Foundation. All rights reserved. lockman.org", "https://lockman.org"],
    ["Holy Bible, New Living Translation, Copyright © 2014, Tyndale House Publishers. All rights reserved. tyndale.com", "https://tyndale.com"],
    ["Holy Bible, New Living Translation, Catholic Edition, Copyright © 2015, Tyndale House Publishers. All rights reserved. tyndale.com", "https://tyndale.com"],
    ["Holy Bible, New Living Translation, Anglicized, Copyright © 2015, Tyndale House Publishers. All rights reserved. tyndale.com", "https://tyndale.com"],
    ["New King James Version®, Copyright © 1982, Thomas Nelson. All rights reserved. http://harpercollins.com", "https://harpercollins.com"],
    ["Good News Translation in Today’s English Version- Second Edition Copyright, Copyright © 1992 American Bible Society. All rights reserved. http://americanbible.org", "https://americanbible.org"],
  ];
  for (const [copyright, expected] of realWorldCases) {
    assert.equal(resolvePublisherInfoUrl({ copyright }), expected, copyright);
  }

  // Publisher-name fallback when copyright omits the domain.
  assert.equal(
    resolvePublisherInfoUrl({ copyright: "Copyright © 2017 by Holman Bible Publishers" }),
    "https://bhpublishinggroup.com",
  );
  assert.equal(
    resolvePublisherInfoUrl({ copyright: "Copyright © 2020, The Lockman Foundation" }),
    "https://lockman.org",
  );
  assert.equal(
    resolvePublisherInfoUrl({ copyright: "Copyright © 2015, Tyndale House Publishers" }),
    "https://tyndale.com",
  );
  assert.equal(
    resolvePublisherInfoUrl({ copyright: "Copyright © 1982, Thomas Nelson" }),
    "https://harpercollins.com",
  );
  assert.equal(
    resolvePublisherInfoUrl({ copyright: "Copyright © 1992 American Bible Society" }),
    "https://americanbible.org",
  );

  // Extract from upstream info when copyright has no URL or known publisher.
  assert.equal(
    resolvePublisherInfoUrl({
      copyright: "All rights reserved.",
      info: "For licensing terms visit https://publisher-rights.org/permissions.",
    }),
    "https://publisher-rights.org/permissions",
  );

  // Ignore non-publisher hosts, emails, credentials, ports, localhost, and raw IPs.
  assert.equal(
    resolvePublisherInfoUrl({
      copyright: "Hosted by https://api.bible and https://creativecommons.org/licenses/by/4.0/",
      info: "Contact permissions@unknownpress.org or http://127.0.0.1:8080/docs or https://user:pass@evil.org or https://localhost/test",
    }),
    "",
  );
  assert.equal(
    resolvePublisherInfoUrl({ copyright: "Public Domain" }),
    "",
  );

  // Verify Worker catalog discovery emits the resolved infoUrl and BIBLES policy still overrides it.
  const h = createCatalogHarness();
  h.upstream.catalog[1].copyright = "Copyright © 2017 by Holman Bible Publishers";
  const autoResponse = await (await h.request()).json();
  assert.equal(autoResponse.versions[0].infoUrl, "");
  assert.equal(autoResponse.versions[1].infoUrl, "https://bhpublishinggroup.com");
  assert.equal(autoResponse.versions[1].apiBibleUrl, "");

  h.env.BIBLES = [translationPolicy({ infoUrl: "https://override.bhpublishinggroup.com/terms" })];
  const policyResponse = await (await h.request()).json();
  assert.equal(policyResponse.versions[0].infoUrl, "https://override.bhpublishinggroup.com/terms");
});

test("incomplete or unsupported catalog metadata fails closed without hiding valid translations", async (t) => {
  for (const [name, change] of [
    ["missing type", { type: undefined }], ["audio", { type: "audio" }],
    ["invalid ID", { id: "not-a-bible-id" }],
    ["missing abbreviation", { abbreviation: undefined }], ["blank name", { name: " " }],
    ["missing copyright", { copyright: undefined }], ["blank copyright", { copyright: " " }],
    ["non-string copyright", { copyright: 123 }],
    ["missing countries", { countries: undefined }], ["empty countries", { countries: [] }],
    ["string countries", { countries: ["US"] }], ["wildcard country", { countries: [{ id: "*" }] }],
    ["missing country IDs", { countries: [{ name: "United States" }] }],
    ["non-string country ID", { countries: [{ id: 123 }] }],
    ["unavailable country", { countries: [{ id: "GB" }] }],
  ]) {
    await t.test(name, async () => {
      const h = createCatalogHarness();
      Object.assign(h.upstream.catalog[0], change);
      const response = await h.request();
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).versions.map(({ id }) => id), [CSB_ID]);
      for (const [path, body] of CONTENT_REQUESTS) {
        assert.equal((await h.request(path, { ...body, id: h.upstream.catalog[0].id })).status, 403);
      }
      assert.equal(h.contentCalls, 0);
    });
  }
});

test("unknown request countries fail closed and KJV restrictions survive catalog availability", async () => {
  const h = createCatalogHarness();
  const restricted = "GB IM JE GG AI BM IO VG KY FK GI MS PN SH GS TC".split(" ");
  h.upstream.catalog[0].countries.push(...restricted.map((id) => ({ id })));
  h.upstream.catalog[1].countries.push(...restricted.map((id) => ({ id })));
  for (const country of [undefined, "", "XX", "T1", "USA"]) {
    // Explicitly remove cf metadata for the undefined case (the request helper defaults to US).
    const request = country === undefined
      ? new Request(makeWorkerRequest("/v1/versions", {}))
      : makeWorkerRequest("/v1/versions", {}, { country });
    const response = await serve(request, h.env, h.runtime);
    assert.equal(response.status, 403);
  }
  for (const country of restricted) {
    const response = await h.request("/v1/versions", {}, { country });
    assert.deepEqual((await response.json()).versions.map(({ id }) => id), [CSB_ID]);
    assert.equal((await h.request("/v1/books", { id: KJV_ID }, { country })).status, 403);
  }
  h.env.DEV_COUNTRY = "US";
  assert.equal((await h.request("/v1/versions", {}, { country: "XX" })).status, 200);
  assert.deepEqual((await (await h.request("/v1/versions", {}, { country: "GB" })).json()).versions.map(({ id }) => id), [CSB_ID]);
  assert.equal(h.catalogCalls, 1);
});

test("catalog refresh failures never fall back to stale permissions or warm content", async (t) => {
  for (const [name, reply, status] of [
    ["invalid catalog shape", () => Response.json({ data: {} }), 502],
    ["missing catalog", () => Response.json({}), 502],
    ["empty catalog", () => Response.json({ data: [] }), 403],
    ["upstream revocation", () => new Response(null, { status: 403 }), 403],
    ["upstream outage", () => new Response(null, { status: 503 }), 502],
    ["upstream throttle", () => new Response(null, { status: 429 }), 429],
  ]) {
    await t.test(name, async () => {
      const h = createCatalogHarness();
      await expectContent(h);
      h.clock.now += CATALOG_TTL;
      let attempts = 0;
      h.runtime.fetch = async (url) => {
        assert.ok(url.endsWith("?include-full-details=true"));
        attempts += 1;
        return reply();
      };
      for (const [path, body] of [["/v1/versions", {}], ...CONTENT_REQUESTS]) {
        const response = await h.request(path, body);
        assert.equal(response.status, status);
        assert.equal(response.headers.get("Cache-Control"), "no-store");
        assert.deepEqual(Object.keys(await response.json()), ["error"]);
      }
      assert.equal(attempts, name === "empty catalog" ? 1 : 4);
      assert.equal(h.contentCalls, 3);
    });
  }
});

test("upstream transport and response failures have actionable errors without leaking details", async (t) => {
  for (const [name, fetchReply, status, message] of [
    ["timeout", () => { throw new DOMException("secret upstream URL", "TimeoutError"); }, 504, "API.Bible request timed out. Please try again."],
    ["network", () => { throw new TypeError("secret api-key"); }, 502, "Could not reach API.Bible. Please try again."],
    ["invalid JSON", () => new Response("<html>secret response</html>"), 502, "API.Bible returned an invalid or oversized response."],
    ["oversized body", () => new Response("{}", { headers: { "Content-Length": String(9 * 1024 * 1024) } }), 502, "API.Bible returned an invalid or oversized response."],
  ]) {
    await t.test(name, async (t) => {
      const log = t.mock.method(console, "error", () => {});
      const h = createCatalogHarness();
      await expectContent(h);
      h.clock.now += CATALOG_TTL;
      h.runtime.fetch = fetchReply;
      const response = await h.request("/v1/chapter", { id: CSB_ID, chapter: "JHN.3" });
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error: message });
      assert.equal(h.contentCalls, 3, "stale permissions cannot authorize cached Scripture");
      assert.deepEqual(log.mock.calls[0].arguments, [{ event: "bible_request_failed", operation: "chapter", status, category: message }]);
      assert.ok(!JSON.stringify(log.mock.calls).includes("secret"));
    });
  }
});

test("an early UTF-8 decoding failure cancels the unfinished upstream body", async t => {
  const h = createCatalogHarness();
  const log = t.mock.method(console, "error", () => {});
  let cancelled = false;
  h.runtime.fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([0xff])); },
    cancel() { cancelled = true; },
  }));
  assert.equal((await h.request()).status, 502);
  assert.equal(cancelled, true);
  assert.equal(log.mock.callCount(), 1);
});

test("Bible upstream requests use compatible redirect handling and never follow credential-bearing redirects", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = createCatalogHarness();
  const upstream = h.runtime.fetch;
  h.runtime.fetch = async (url, init) => {
    assert.equal(init.redirect, "manual");
    return upstream(url, init);
  };
  await expectContent(h);
  h.clock.now += CATALOG_TTL;
  let requests = 0;
  h.runtime.fetch = async (url, init) => {
    assert.ok(url.startsWith("https://rest.api.bible/"));
    assert.equal(init.redirect, "manual");
    requests++;
    return new Response(null, { status: 302, headers: { Location: "https://other.example/" } });
  };
  const response = await h.request();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "API.Bible returned an unexpected redirect." });
  assert.equal(requests, 1);
});

test("FUMS delivery uses manual redirects and retries rather than forwarding view tokens", async (t) => {
  t.mock.method(console, "warn", () => {});
  let acknowledged = false;
  let retried = false;
  await deliverViews({ messages: [{ body: { t: "private-view-token" }, attempts: 1,
    ack() { acknowledged = true; }, retry() { retried = true; } }] }, async (url, init) => {
    assert.equal(new URL(url).hostname, "fums.api.bible");
    assert.equal(init.redirect, "manual");
    return new Response(null, { status: 302, headers: { Location: "https://other.example/" } });
  });
  assert.equal(acknowledged, false);
  assert.equal(retried, true);
});

test("FUMS delivery omits malformed account IDs and still delivers legacy views", async () => {
  const urls = [];
  const messages = [undefined, "user_private", "A".repeat(64), sha256("user_test")].map((uId, index) => ({
    body: { t: String(index), uId },
    ack() {},
    retry() { assert.fail("unexpected retry"); },
  }));
  await deliverViews({ messages }, async (url) => {
    const { searchParams } = new URL(url);
    urls[Number(searchParams.get("t"))] = searchParams.get("uId");
    return new Response();
  });
  assert.deepEqual(urls, [null, null, null, sha256("user_test")]);
});

test("optional cache failures do not block freshly authorized Bible results", async (t) => {
  for (const operation of ["match", "delete", "put"]) {
    await t.test(operation, async (t) => {
      const log = t.mock.method(console, "warn", () => {});
      const h = createCatalogHarness();
      if (operation === "delete") {
        h.cache.match = async () => Response.json({ ciphertext: "invalid" });
      }
      h.cache[operation] = async () => { throw new Error("secret cache detail"); };
      assert.equal((await h.request()).status, 200);
      await expectContent(h);
      assert.ok(log.mock.calls.length > 0);
      assert.deepEqual(log.mock.calls[0].arguments, [{ event: "bible_cache_failed", operation }]);
      assert.ok(!JSON.stringify(log.mock.calls).includes("secret"));
    });
  }
});

test("optional policies allow automatic discovery when absent, null, or empty", async () => {
  const h = createCatalogHarness();
  for (const value of [undefined, null, [], "[]"]) {
    h.env.BIBLES = value;
    const response = await h.request();
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).versions.map(({ id }) => id), [KJV_ID, CSB_ID]);
  }
  assert.equal(h.catalogCalls, 1);
});

test("optional policies narrow cached discovery and override attribution without granting catalog access", async () => {
  const h = createCatalogHarness();
  await expectContent(h);
  const policy = translationPolicy({ publicDomain: true });
  h.env.BIBLES = JSON.stringify([policy]);
  const { versions } = await (await h.request()).json();
  assert.equal(versions.length, 1);
  assert.equal(versions[0].id, CSB_ID);
  for (const field of ["notice", "shortText", "infoUrl", "publicDomain"]) {
    assert.equal(versions[0][field], policy[field]);
  }
  assert.equal(versions[0].requiresAttribution, false);
  assert.equal(versions[0].copyright, h.upstream.catalog[1].copyright);
  assert.equal((await h.request("/v1/books", { id: KJV_ID })).status, 403);
  h.env.BIBLES = [translationPolicy({ countries: ["GB"] })];
  for (const [path, body] of CONTENT_REQUESTS) assert.equal((await h.request(path, body)).status, 403);
  assert.equal((await h.request("/v1/versions", {}, { country: "GB" })).status, 200);
  h.env.BIBLES = [translationPolicy({ excludedCountries: ["US"] })];
  assert.equal((await h.request()).status, 403);
  h.env.BIBLES = [translationPolicy({ countries: ["CA"] })];
  assert.equal((await h.request("/v1/versions", {}, { country: "CA" })).status, 403);
  h.env.BIBLES = [translationPolicy({ id: KJV_ID })];
  assert.equal((await h.request("/v1/versions", {}, { country: "GB" })).status, 403);
  h.env.BIBLES = [translationPolicy({ id: "aaaaaaaaaaaaaaaa-01" })];
  assert.equal((await h.request("/v1/books", { id: "aaaaaaaaaaaaaaaa-01" })).status, 403);
  assert.equal(h.catalogCalls, 1);
  assert.equal(h.contentCalls, 3);
});

test("malformed optional policies fail before catalog or content access", async () => {
  for (const policies of [
    "not-json", "null", {}, [null], Array(51).fill(translationPolicy()),
    [translationPolicy(), translationPolicy({ excludedCountries: ["US"] })],
    ...[
      { id: "invalid" }, { notice: " " }, { shortText: "" }, { infoUrl: "http://publisher.example" },
      { infoUrl: "https://[" }, { infoUrl: "https://user:private@publisher.example" },
      { countries: [] }, { countries: ["us"] }, { countries: "US" },
      { countries: [["US"]] }, { excludedCountries: "US" }, { excludedCountries: ["us"] },
      { excludedCountries: ["*"] }, { publicDomain: "false" },
    ].map((change) => [translationPolicy(change)]),
  ]) {
    const { env } = createEnv({ BIBLES: policies });
    const response = await serve(makeWorkerRequest("/v1/versions", {}), env, noContentRuntime());
    assert.equal(response.status, 503, JSON.stringify(policies));
    assert.deepEqual(await response.json(), { error: "Invalid optional Worker translation policy." });
  }
});

const SIGNING_SECRET = "test-only-device-signing-secret-32-bytes-minimum";
const ENROLLMENT_TIME = 1_700_000_000_000;
const DAY = 86_400_000;

function createPublicEnv(overrides = {}) {
  return createEnv({
    EMS_DEVICES: undefined,
    DEVICE_TOKEN_SECRET: SIGNING_SECRET,
    ACCOUNT_DEVICES: accountDevicesStore(),
    IP_LIMITER: { async limit() { return { success: true }; } },
    ENROLLMENT_LIMITER: { async limit() { return { success: true }; } },
    ...overrides,
  });
}

function noContentRuntime(now = ENROLLMENT_TIME) {
  return {
    now: () => now,
    fetch: async () => { throw new Error("Unexpected upstream fetch"); },
    cache: {
      async match() { throw new Error("Unexpected cache read"); },
      async put() { throw new Error("Unexpected cache write"); },
    },
  };
}

async function enroll(env, options = {}, now = ENROLLMENT_TIME, signer = installation) {
  const res = await serve(makeWorkerRequest("/v1/enroll", {}, { device: "", token: "", ...options }), env, noContentRuntime(now), signer);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ["accessToken", "deviceId", "expiresAt", "tokenType"]);
  assert.match(body.deviceId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.match(body.accessToken, /^[A-Za-z0-9_-]{32,128}$/); // Desktop keyring contract.
  assert.equal(body.accessToken.length, 80);
  assert.match(body.accessToken, /^ems3_[A-Za-z0-9_-]{75}$/);
  const record = Buffer.from(body.accessToken.slice(5), "base64url");
  assert.equal(record.length, 56);
  assert.equal(record.subarray(0, 16).toString("hex"), body.deviceId.replaceAll("-", ""));
  assert.equal(record.readBigUInt64BE(16), BigInt(body.expiresAt / 1000));
  const country = (options.country ?? "US").trim().toUpperCase();
  assert.deepEqual(record.subarray(24), createHmac("sha256", env.DEVICE_TOKEN_SECRET)
    .update(`EMS:ems-bible-api:device:ems3:${signer.keyId}:${country}`).update(record.subarray(0, 24)).digest());
  assert.equal(body.tokenType, "Bearer");
  assert.equal(body.expiresAt, Math.floor(now / 1000) * 1000 + DAY);
  assert.ok(!JSON.stringify(body).includes(SIGNING_SECRET));
  assert.ok(!JSON.stringify(body).includes(env.API_BIBLE_KEY));
  return body;
}

test("public enrollment works without a registry, authorizes all routes, and renews device-bound views", async () => {
  const { env, queued } = createPublicEnv();
  const credential = await enroll(env);
  const otherKey = newInstallation();
  const other = await enroll(env, {}, ENROLLMENT_TIME, otherKey);
  assert.notEqual(other.deviceId, credential.deviceId);
  const auth = { device: credential.deviceId.toUpperCase(), token: credential.accessToken };
  const upstream = createUpstreamMock();
  const cache = createMemoryCache();
  const runtime = { fetch: upstream.fetchMock, cache, now: () => ENROLLMENT_TIME + 1000 };
  const id = "a556c5305ee15c3f-01";
  for (const [path, body, field] of [
    ["/v1/versions", {}, "versions"],
    ["/v1/books", { id }, "books"],
    ["/v1/search", { id, query: "love" }, "results"],
  ]) {
    const res = await serve(makeWorkerRequest(path, body, auth), env, runtime);
    assert.equal(res.status, 200);
    assert.ok((await res.json())[field].length);
  }
  const chapter = await serve(makeWorkerRequest("/v1/chapter", { id, chapter: "JHN.3" }, auth), env, runtime);
  assert.equal(chapter.status, 200);
  const { receipt } = await chapter.json();
  const renewed = await enroll(env, auth, ENROLLMENT_TIME + 60_000);
  assert.equal(renewed.deviceId, credential.deviceId);
  assert.notEqual(renewed.accessToken, credential.accessToken);
  runtime.now = () => ENROLLMENT_TIME + 61_000;
  const view = { receipt, sessionId: SESSION_ID };
  const forged = await serve(makeWorkerRequest("/v1/view", view, { device: other.deviceId, token: other.accessToken }), env, runtime, otherKey);
  assert.equal(forged.status, 400);
  const accepted = await serve(makeWorkerRequest("/v1/view", view, { device: renewed.deviceId, token: renewed.accessToken }), env, runtime);
  assert.equal(accepted.status, 202);
  assert.equal(queued[0].dId, credential.deviceId);
  const abroadKey = newInstallation();
  const abroad = await enroll(env, { country: " gb " }, runtime.now(), abroadKey);
  const gb = await serve(makeWorkerRequest("/v1/versions", {}, {
    device: abroad.deviceId, token: abroad.accessToken, country: "GB", ip: "192.0.2.2",
  }), env, runtime, abroadKey);
  assert.deepEqual((await gb.json()).versions.map((b) => b.abbreviation), ["CSB"]);
  for (const entry of cache.store.values()) {
    const text = await entry.clone().text();
    assert.ok(!text.includes("For God loved the world"));
    assert.ok(!text.includes(credential.accessToken));
  }
  const expired = await serve(makeWorkerRequest("/v1/versions", {}, auth), env, { ...runtime, now: () => credential.expiresAt });
  assert.equal(expired.status, 401); // Authentication still precedes a warm cache.
});

test("signed credentials require the enrollment country on every route, including renewal and views", async () => {
  const { env, queued } = createPublicEnv({ DEV_COUNTRY: "US" });
  const credential = await enroll(env);
  const auth = { device: credential.deviceId, token: credential.accessToken };
  const runtime = noContentRuntime();
  for (const route of ["enroll", "versions", "books", "chapter", "search", "view"]) {
    const request = makeWorkerRequest(`/v1/${route}`, {}, { ...auth, country: "GB" });
    request.headers.set("CF-IPCountry", "US");
    const response = await handleRequest(await signRequest(request, installation, runtime.now()), env, runtime);
    assert.equal(response.status, 401, route);
    assert.equal(response.headers.has("X-EMS-Altcha-Challenge"), false);
  }
  assert.equal(queued.length, 0);
  const local = makeWorkerRequest("/v1/versions", {}, { ...auth, country: "XX" });
  assert.equal((await handleRequest(await signRequest(local, installation, runtime.now()), env, runtime)).status, 428);

  delete env.DEV_COUNTRY;
  for (const country of [null, "", "XX", "T1", "USA"]) {
    const request = makeWorkerRequest("/v1/enroll", {}, { country, device: "", token: "" });
    request.headers.set("CF-IPCountry", "US");
    assert.equal((await serve(request, env, runtime)).status, 403);
    assert.equal((await serve(makeWorkerRequest("/v1/versions", {}, { ...auth, country }), env, runtime)).status, 401);
  }
});

test("compact credentials reject tampering, wrong device, malformed records, expiry, and key rotation", async () => {
  const { env } = createPublicEnv();
  const credential = await enroll(env);
  const auth = { device: credential.deviceId, token: credential.accessToken };
  const record = Buffer.from(credential.accessToken.slice(5), "base64url");
  const signRecord = (expiry, context = "EMS:ems-bible-api:device:ems3:", suffix = ":US") => {
    const payload = Buffer.from(record.subarray(0, 24));
    payload.writeBigUInt64BE(expiry, 16);
    const signature = createHmac("sha256", SIGNING_SECRET).update(context).update(installation.keyId)
      .update(suffix).update(payload).digest();
    return `ems3_${Buffer.concat([payload, signature]).toString("base64url")}`;
  };
  const tamper = (offset) => {
    const copy = Buffer.from(record);
    copy[offset] ^= 1;
    return `ems3_${copy.toString("base64url")}`;
  };
  const alteredUuid = Buffer.from(record);
  Buffer.from(DEVICE_A.replaceAll("-", ""), "hex").copy(alteredUuid, 0);
  const exp = BigInt(credential.expiresAt / 1000);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const noncanonical = credential.accessToken.slice(0, -1) + alphabet[alphabet.indexOf(credential.accessToken.at(-1)) + 1];
  assert.deepEqual(Buffer.from(noncanonical.slice(5), "base64url"), record);
  const cases = [
    { token: `ems3_${alteredUuid.toString("base64url")}`, device: DEVICE_A },
    ...[0, 15, 16, 23, 24, 55].map((offset) => ({ token: tamper(offset) })),
    { device: DEVICE_B },
    { device: "invalid" },
    { token: "ems1.invalid.invalid" },
    { token: "ems2_" + credential.accessToken.slice(5) },
    { token: credential.accessToken.slice(0, -1) },
    { token: credential.accessToken + "A" },
    { token: credential.accessToken + "=" },
    { token: noncanonical },
    { token: "x".repeat(129) },
    { token: "x".repeat(31) },
    { token: "" },
    { token: signRecord(exp, "EMS:another-service:device:ems3:") },
    { token: signRecord(exp, "EMS:ems-bible-api:device:ems2:") },
    { token: signRecord(exp, "EMS:ems-bible-api:device:ems3:", "") }, // Pre-country token.
    ...[0n, 86_399n, exp + 31n, exp + 86_400n, 0xffffffffffffffffn]
      .map((value) => ({ token: signRecord(value) })),
  ];
  for (const change of cases) {
    const res = await serve(makeWorkerRequest("/v1/versions", {}, { ...auth, ...change }), env, noContentRuntime());
    assert.equal(res.status, 401, JSON.stringify(change));
    assert.equal(res.headers.get("Cache-Control"), "no-store");
  }
  for (const path of ["/v1/versions", "/v1/enroll", "/v1/view"]) {
    const res = await serve(makeWorkerRequest(path, {}, auth), env, noContentRuntime(credential.expiresAt));
    assert.equal(res.status, 401);
  }
  // Even a registered hash cannot turn an expired signed token into a static token.
  const registered = { ...env, EMS_DEVICES: JSON.stringify({ [credential.deviceId]: sha256(credential.accessToken) }) };
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}, auth), registered, noContentRuntime(credential.expiresAt))).status, 401);
  const rotated = { ...env, DEVICE_TOKEN_SECRET: SIGNING_SECRET + "rotated" };
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}, auth), rotated, noContentRuntime())).status, 401);
  const upstream = createUpstreamMock();
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}, auth), env, {
    fetch: upstream.fetchMock, cache: createMemoryCache(), now: () => credential.expiresAt - 1,
  })).status, 200);
});

test("compact expiry encoding works beyond 32-bit Unix time and rounds to seconds", async () => {
  const { env } = createPublicEnv();
  const clock = 0x1_0000_0000 * 1000 + 999;
  const credential = await enroll(env, {}, clock);
  const renewed = await enroll(env, { device: credential.deviceId, token: credential.accessToken }, clock + 1000);
  assert.equal(renewed.deviceId, credential.deviceId);
  assert.equal(renewed.expiresAt, credential.expiresAt + 1000);
});

test("registry-only and mixed deployments require pinned keys on static tokens and support authenticated migration", async () => {
  const { env: legacy } = createEnv();
  assert.equal((await serve(makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }), legacy, noContentRuntime())).status, 503);
  const { env } = createPublicEnv({ EMS_DEVICES: legacy.EMS_DEVICES });
  const upstream = createUpstreamMock();
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}, { device: DEVICE_A.toUpperCase() }), env, {
    fetch: upstream.fetchMock, cache: createMemoryCache(), now: () => ENROLLMENT_TIME,
  })).status, 200);
  assert.equal((await enroll(env, { device: DEVICE_A, token: TOKEN_A })).deviceId, DEVICE_A);
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}, { token: TOKEN_B }), env, noContentRuntime())).status, 401);
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}), { ...env, EMS_DEVICES: "{}" }, noContentRuntime())).status, 401);
  // Registry corruption must not affect independently verified signed credentials.
  const signed = await enroll({ ...env, EMS_DEVICES: "not-json" });
  await enroll({ ...env, EMS_DEVICES: "not-json" }, { device: signed.deviceId, token: signed.accessToken });
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}), { ...env, EMS_DEVICES: "not-json" }, noContentRuntime())).status, 503);
});

test("enrollment validates bounded empty JSON and never silently replaces supplied invalid credentials", async () => {
  const { env } = createPublicEnv();
  for (const body of [null, [], "text", { deviceId: DEVICE_A }, { extra: "x".repeat(1024) }, undefined]) {
    const res = await serve(makeWorkerRequest("/v1/enroll", body, { device: "", token: "" }), env, noContentRuntime());
    assert.equal(res.status, 400);
  }
  for (const raw of ["{", " ".repeat(1025) + "{}"] ) {
    const request = new Request("https://bible-api.ems.church/v1/enroll", { method: "POST", body: raw });
    assert.equal((await serve(request, env, noContentRuntime())).status, 400);
  }
  for (const options of [{ device: DEVICE_A, token: "" }, { device: "", token: TOKEN_A }, { device: DEVICE_A, token: TOKEN_A }]) {
    assert.equal((await serve(makeWorkerRequest("/v1/enroll", {}, options), env, noContentRuntime())).status, 401);
  }
  for (const [path, method, body] of [["/v1/enroll", "GET", undefined], ["/v1/enroll?device=x", "POST", {}]]) {
    assert.equal((await serve(makeWorkerRequest(path, body, { method }), env, noContentRuntime())).status, 404);
  }
});

test("IP throttling precedes authentication and shares an allowance across devices and routes", async () => {
  const keys = [];
  const { env, queued } = createPublicEnv({ IP_LIMITER: { async limit({ key }) { keys.push(key); return { success: false }; } } });
  for (const [path, device] of [["/v1/enroll", ""], ["/v1/versions", DEVICE_A], ["/v1/search", DEVICE_B], ["/v1/view", DEVICE_A]]) {
    const request = makeWorkerRequest(path, {}, { device, token: "invalid" });
    request.headers.set("X-Forwarded-For", device || "203.0.113.1");
    const res = await serve(request, env, noContentRuntime());
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("Retry-After"), "60");
  }
  assert.equal(new Set(keys).size, 1);
  assert.equal(keys[0], `ip:${sha256("192.0.2.1")}`);
  await serve(makeWorkerRequest("/v1/enroll", {}, { ip: "192.0.2.2" }), env, noContentRuntime());
  assert.notEqual(keys[4], keys[0]);
  await serve(makeWorkerRequest("/v1/enroll", {}, { ip: "" }), env, noContentRuntime());
  assert.equal(keys[5], `ip:${sha256("unknown")}`);
  assert.equal(queued.length, 0);
});

test("all IP limiters share one bucket per IPv6 /64 across address spellings and host IDs", async () => {
  const keys = [];
  const record = { async limit({ key }) { keys.push(key); return { success: true }; } };
  const { env } = createPublicEnv({ IP_LIMITER: record, ENROLLMENT_LIMITER: record, ENROLLMENT_PRESSURE: record });
  const runtime = noContentRuntime();
  async function bucket(ip, preservedIPv6) {
    keys.length = 0;
    const req = makeWorkerRequest("/v1/enroll", {}, { device: "", token: "", ip });
    req.headers.set("X-Forwarded-For", "203.0.113.1");
    if (preservedIPv6) req.headers.set("CF-Connecting-IPv6", preservedIPv6);
    const res = await handleRequest(await signRequest(req, installation, runtime.now()), env, runtime);
    assert.equal(res.status, 428);
    assert.match(keys[0], /^ip:[a-f0-9]{64}$/);
    assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
    return keys[0];
  }
  const prefix = await bucket("2001:db8::1");
  assert.equal(await bucket("2001:0DB8:0000:0000:ffff:abcd:0123:4567"), prefix);
  assert.equal(await bucket("2001:db8::abcd:192.0.2.1"), prefix);
  assert.notEqual(await bucket("2001:db8:0:1::1"), prefix);
  assert.equal(await bucket("2001:db8:0:1::"), await bucket("2001:db8::1:2:3:4:5"));
  assert.equal(await bucket("::"), await bucket("::1"));
  assert.equal(await bucket("::ffff:192.0.2.1"), await bucket("192.0.2.1"));
  assert.equal(await bucket("0:0:0:0:0:FFFF:C000:0201"), await bucket("192.0.2.1"));
  assert.equal(await bucket("2001::db8::1"), await bucket(""));
  assert.equal(await bucket("240.0.2.1", "2001:db8::12"), prefix);
  assert.equal(await bucket("252.12.3.4", "2001:db8::34"), prefix);
  assert.equal(await bucket("240.0.2.1", "invalid"), await bucket(""));
  assert.equal(await bucket("192.0.2.1", "2001:db8::12"), await bucket("192.0.2.1"));
  assert.equal(await bucket("2001:db8::1", "2001:db8:1::12"), prefix);
  assert.equal(await bucket("", "2001:db8::12"), await bucket(""));
});

test("enrollment, device, and search limits reject before upstream/cache work and fail closed", async () => {
  const counts = new Map();
  const { env } = createPublicEnv({ ENROLLMENT_LIMITER: { async limit({ key }) {
    counts.set(key, (counts.get(key) || 0) + 1);
    return { success: counts.get(key) <= 2 };
  } } });
  const credential = await enroll(env);
  assert.deepEqual([...counts.values()], [2], "both the challenge and the signed solution count");
  const auth = { device: credential.deviceId, token: credential.accessToken };
  for (const options of [{ device: "", token: "" }, auth]) {
    const res = await serve(makeWorkerRequest("/v1/enroll", {}, options), env, noContentRuntime());
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("Retry-After"), "60");
  }
  await enroll(env, { ip: "192.0.2.2" });
  for (const [binding, path] of [["LIMITER", "/v1/versions"], ["SEARCH_LIMITER", "/v1/search"]]) {
    const limited = { ...env, [binding]: { async limit({ key }) {
      assert.equal(key, credential.deviceId);
      return { success: false };
    } } };
    assert.equal((await serve(makeWorkerRequest(path, {}, auth), limited, noContentRuntime())).status, 429);
  }
  for (const binding of ["IP_LIMITER", "ENROLLMENT_LIMITER", "ENROLLMENT_PRESSURE", "LIMITER", "SEARCH_LIMITER"]) {
    const missing = { ...env, [binding]: undefined };
    assert.equal((await serve(makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }), missing, noContentRuntime())).status, 503);
  }
  const broken = { ...env, IP_LIMITER: { async limit() { throw new Error("unavailable"); } } };
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}, auth), broken, noContentRuntime())).status, 503);
  for (const secret of [undefined, "short"]) {
    const { env: unconfigured } = createPublicEnv({ DEVICE_TOKEN_SECRET: secret });
    assert.equal((await serve(makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }), unconfigured, noContentRuntime())).status, 503);
  }
});

test("Worker health endpoint identifies bible-api.ems.church and commercial plan", async () => {
  const { env } = createEnv();
  const res = await serve(
    makeWorkerRequest("/v1/health", undefined, { method: "GET", device: "", token: "" }),
    env,
    { fetch: async () => new Response(), cache: createMemoryCache(), now: () => 1_000_000 },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.domain, "bible-api.ems.church");
  assert.equal(body.planKind, "commercial");
});

test("Worker encrypts edge cache, enforces KJV UK Crown Copyright territory, and queues FUMS views", async () => {
  const { env, queued } = createEnv();
  const cache = createMemoryCache();
  const upstream = createUpstreamMock();
  let clock = 1_700_000_000_000;

  // US request sees both KJV and CSB; GB request filters out KJV per Section 9.8.
  const usVersionsRes = await serve(
    makeWorkerRequest("/v1/versions", {}, { country: "US" }),
    env,
    { fetch: upstream.fetchMock, cache, now: () => clock },
  );
  assert.equal(usVersionsRes.status, 200);
  const usVersions = (await usVersionsRes.json()).versions;
  assert.deepEqual(usVersions.map((v) => v.abbreviation), ["KJV", "CSB"]);
  assert.equal(usVersions[1].apiBibleUrl, "");

  const gbVersionsRes = await serve(
    makeWorkerRequest("/v1/versions", {}, { country: "GB" }),
    env,
    { fetch: upstream.fetchMock, cache, now: () => clock },
  );
  const gbVersions = (await gbVersionsRes.json()).versions;
  assert.deepEqual(gbVersions.map((v) => v.abbreviation), ["CSB"]);

  // Chapter fetch populates encrypted cache and returns device-bound receipt.
  const chap1 = await serve(
    makeWorkerRequest("/v1/chapter", { id: "a556c5305ee15c3f-01", chapter: "JHN.3" }),
    env,
    { fetch: upstream.fetchMock, cache, now: () => clock },
  );
  assert.equal(chap1.status, 200);
  const chapData = await chap1.json();
  assert.equal(chapData.rows.length, 2);
  assert.equal(chapData.rows[0].verseNumber, 16);
  assert.ok(chapData.receipt);

  // Verify no plaintext Scripture or FUMS token sits in Cloudflare PoP cache storage.
  for (const cachedResp of cache.store.values()) {
    const rawCachedText = await cachedResp.clone().text();
    assert.ok(!rawCachedText.includes("For God loved the world"));
    assert.ok(!rawCachedText.includes("fums-secret-token-jhn-3"));
  }

  // Repeat chapter call hits encrypted cache without calling rest.api.bible again.
  const beforeCalls = upstream.calls.length;
  const chap2 = await serve(
    makeWorkerRequest("/v1/chapter", { id: "a556c5305ee15c3f-01", chapter: "JHN.3" }),
    env,
    { fetch: upstream.fetchMock, cache, now: () => clock + 60_000 },
  );
  assert.equal(chap2.status, 200);
  assert.equal(upstream.calls.length, beforeCalls);

  // Bumping CACHE_REVISION invalidates old PoP cache entries immediately.
  env.CACHE_REVISION = "2";
  const chap3 = await serve(
    makeWorkerRequest("/v1/chapter", { id: "a556c5305ee15c3f-01", chapter: "JHN.3" }),
    env,
    { fetch: upstream.fetchMock, cache, now: () => clock + 60_000 },
  );
  assert.equal(chap3.status, 200);
  assert.ok(upstream.calls.length > beforeCalls);

  // Device B cannot submit Device A's FUMS view receipt.
  const forgedView = await serve(
    makeWorkerRequest(
      "/v1/view",
      { receipt: chapData.receipt, sessionId: SESSION_ID },
      { device: DEVICE_B, token: TOKEN_B },
    ),
    env,
    { fetch: upstream.fetchMock, cache, now: () => clock + 1000 },
  );
  assert.equal(forgedView.status, 400);
  assert.equal(queued.length, 0);

  // Device A's legitimate FUMS view enqueues and delivers to https://fums.api.bible/f3.
  const validView = await serve(
    makeWorkerRequest("/v1/view", { receipt: chapData.receipt, sessionId: SESSION_ID }),
    env,
    { fetch: upstream.fetchMock, cache, now: () => clock + 1000 },
  );
  assert.equal(validView.status, 202);
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0], {
    t: "fums-secret-token-jhn-3",
    dId: DEVICE_A,
    sId: SESSION_ID,
    uId: sha256("user_test"),
  });

  const fumsDeliveries = [];
  let acked = 0;
  await deliverViews(
    {
      messages: [
        {
          body: queued[0],
          attempts: 1,
          ack() { acked += 1; },
          retry() { throw new Error("unexpected retry"); },
        },
      ],
    },
    async (fumsUrl) => {
      fumsDeliveries.push(fumsUrl);
      return new Response("", { status: 200 });
    },
  );
  assert.equal(acked, 1);
  assert.equal(fumsDeliveries.length, 1);
  const parsedFums = new URL(fumsDeliveries[0]);
  assert.equal(parsedFums.origin + parsedFums.pathname, "https://fums.api.bible/f3");
  assert.equal(parsedFums.searchParams.get("t"), "fums-secret-token-jhn-3");
  assert.equal(parsedFums.searchParams.get("dId"), DEVICE_A);
  assert.equal(parsedFums.searchParams.get("sId"), SESSION_ID);
  assert.equal(parsedFums.searchParams.get("uId"), sha256("user_test"));
  assert.ok(!fumsDeliveries[0].includes("user_test"));
});

test("chapterRows matches USX start markers to dotted text IDs and skips displayed verse numbers", () => {
  const content = [{
    type: "tag", name: "para", items: [
      { type: "tag", name: "verse", attrs: { number: "1", style: "v", sid: "GEN 1:1" },
        items: [{ type: "text", text: "1" }] },
      { type: "text", text: "First ", attrs: { verseId: "GEN.1.1" } },
      { type: "tag", name: "char", items: [{ type: "text", text: "verse." }] },
      { type: "tag", name: "verse", attrs: { number: "2-3", sid: "GEN 1:2-3" } },
      { type: "text", text: "Merged.", attrs: { verseId: "GEN.1.2-GEN.1.3" } },
    ],
  }];
  assert.deepEqual(chapterRows({ id: "GEN.1", content }, "GEN.1"), [
    { verse: 1, verseNumber: 1, text: "First verse." },
    { verse: 2, verseNumber: 2, verseEnd: 3, text: "Merged." },
  ]);
});

test("chapter requests reject mismatched verse markers without logging upstream content", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const h = createCatalogHarness();
  const upstream = h.runtime.fetch;
  h.runtime.fetch = async (url, init) => {
    if (!url.includes("/chapters/")) return upstream(url, init);
    return Response.json({
      data: { bibleId: CSB_ID, id: "JHN.3", content: [
        { name: "verse", attrs: { sid: "JHN 4:16", number: "16" } },
        { type: "text", text: "private chapter text" },
      ] },
      meta: { fumsToken: "private receipt" },
    });
  };
  const response = await h.request("/v1/chapter", { id: CSB_ID, chapter: "JHN.3" });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "API.Bible returned invalid chapter content." });
  assert.ok(!JSON.stringify(log.mock.calls).includes("private"));
  assert.equal(h.cache.store.size, 1, "Only the catalog should be cached");
});

test("chapterRows preserves combined verse bridges verbatim without altering Scripture text", () => {
  const rows = chapterRows(
    {
      id: "GEN.1",
      content: [
        {
          name: "para",
          type: "tag",
          items: [
            { name: "verse", type: "tag", attrs: { sid: "GEN.1.1-GEN.1.2" } },
            {
              type: "text",
              text: "In the beginning, when God created the universe, the earth was formless and desolate.",
              attrs: { verseId: "GEN.1.1-GEN.1.2" },
            },
            { name: "verse", type: "tag", attrs: { number: "3" } },
            { type: "text", text: "Then God commanded, Let there be light." },
          ],
        },
      ],
    },
    "GEN.1",
  );
  assert.deepEqual(rows, [
    {
      verse: 1,
      verseNumber: 1,
      verseEnd: 2,
      text: "In the beginning, when God created the universe, the earth was formless and desolate.",
    },
    {
      verse: 3,
      verseNumber: 3,
      text: "Then God commanded, Let there be light.",
    },
  ]);
});

test("every private route requires a fresh signature over the exact URI, headers and body", async () => {
  const { env, queued } = createPublicEnv();
  const runtime = noContentRuntime();
  const credential = await enroll(env);
  const auth = { device: credential.deviceId, token: credential.accessToken };
  const send = req => handleRequest(req, env, runtime);
  const signed = (path, opts = auth, ms = ENROLLMENT_TIME) =>
    signRequest(makeWorkerRequest(path, {}, opts), installation, ms);
  for (const path of ["/v1/enroll", "/v1/versions", "/v1/books", "/v1/chapter", "/v1/search", "/v1/view"]) {
    assert.equal((await send(makeWorkerRequest(path, {}, auth))).status, 403);
    const stolen = await signRequest(makeWorkerRequest(path, {}, auth), newInstallation(), ENROLLMENT_TIME);
    assert.equal((await send(stolen)).status, 401);
  }
  assert.equal((await send(makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }))).status, 403);
  for (const skew of [-121_000, 121_000]) {
    const req = await signed("/v1/enroll", { device: "", token: "" }, ENROLLMENT_TIME + skew);
    assert.equal((await send(req)).status, 403);
  }
  const original = await signed("/v1/enroll");
  const mutate = (url, body, edit = () => {}) => {
    const headers = new Headers(original.headers);
    edit(headers);
    return new Request(url, { method: "POST", headers, body });
  };
  for (const request of [
    mutate(original.url.replace("/enroll", "/versions"), "{}"),
    mutate(original.url.replace("bible-api.", "other."), "{}"),
    mutate(original.url, "{ }"),
    mutate(original.url, "{ }", headers => headers.set("content-digest",
      "sha-256=:" + createHash("sha256").update("{ }").digest("base64") + ":")),
    mutate(original.url, "{}", headers => headers.set("authorization", "Bearer " + TOKEN_B)),
    mutate(original.url, "{}", headers => headers.set("x-ems-device", DEVICE_B)),
    mutate(original.url, "{}", headers => headers.set("x-ems-access", "other")),
    mutate(original.url, "{}", headers => { headers.delete("authorization"); headers.delete("x-ems-device"); }),
    mutate(original.url, "{}", headers => headers.append("signature", headers.get("signature"))),
    mutate(original.url, "{}", headers => headers.set("signature", "ems=:" + Buffer.alloc(64).toString("base64") + ":")),
    mutate(original.url, "{}", headers => headers.set("signature-input", headers.get("signature-input").replace("ecdsa-p256-sha256", "none"))),
  ]) assert.equal((await send(request)).status, 403);
  assert.equal((await send(original)).status, 428, "invalid requests must not consume valid nonces");
  assert.equal(queued.length, 0);
});

test("expired, malformed, tampered and misdirected ALTCHA proofs never reach content", async t => {
  const { env } = createEnv();
  const runtime = noContentRuntime();
  const submit = async (proof, path = "/v1/versions", options) => {
    const request = makeWorkerRequest(path, {}, options);
    if (proof) request.headers.set("X-EMS-Altcha", proof);
    return handleRequest(await signRequest(request, installation, runtime.now()), env, runtime);
  };
  const start = await submit();
  assert.equal(start.status, 428);
  assert.equal(start.headers.get("cache-control"), "no-store");
  const proof = await solve(start);
  const edit = apply => {
    const value = JSON.parse(Buffer.from(proof, "base64").toString());
    apply(value);
    return Buffer.from(JSON.stringify(value)).toString("base64");
  };
  for (const bad of [
    "not-base64", btoa("{}"),
    edit(p => { p.challenge.signature = "0".repeat(64); }),
    edit(p => { p.challenge.parameters.cost++; }),
    edit(p => { p.challenge.parameters.cost = 99999999; }),
    edit(p => { p.challenge.parameters.keyPrefix = "00"; }),
    edit(p => { p.challenge.parameters.keyPrefix = "0000"; }),
    edit(p => { p.challenge.parameters.keyPrefix = "00000"; }),
    edit(p => { p.challenge.parameters.keyPrefix = ["00"]; }),
    edit(p => { p.challenge.parameters.keyPrefix = "0f"; }),
    edit(p => { p.solution.derivedKey = "0".repeat(64); }),
    edit(p => { p.solution.derivedKey = [p.solution.derivedKey]; }),
  ]) assert.equal((await submit(bad)).status, 428);
  assert.equal((await submit(proof, "/v1/books")).status, 428);
  assert.equal((await submit(proof, "/v1/versions", { device: DEVICE_B, token: TOKEN_B })).status, 428);
  const expires = challengeFrom(start).parameters.expiresAt * 1000;
  t.mock.method(Date, "now", () => expires);
  assert.equal((await submit(proof)).status, 428);
  delete env.ALTCHA_SECRET;
  assert.equal((await submit()).status, 503, "static deployments require a challenge secret");
});

test("initial enrollment verifies ALTCHA before looking up replay storage", async t => {
  const lookups = [];
  const { env } = createPublicEnv({ REQUEST_NONCES: {
    getByName(keyId) {
      lookups.push(keyId);
      throw new Error("offline");
    },
  } });
  const runtime = noContentRuntime();
  for (const [path, body] of [["/v1/devices", {}], ["/v1/devices/remove", { deviceId: DEVICE_A }]]) {
    const request = makeWorkerRequest(path, body, { device: "", token: "" });
    const response = await handleRequest(await signRequest(request, installation, runtime.now(), SESSION_ID), env, runtime);
    assert.equal(response.status, 428);
    assert.equal(challengeFrom(response).parameters.data.requestNonce, SESSION_ID);
    assert.deepEqual(lookups, [], "device management must also require proof before allocating storage");
  }
  const submit = async (solution, key = installation, nonce) => {
    const req = makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" });
    if (solution) req.headers.set("X-EMS-Altcha", solution);
    return handleRequest(await signRequest(req, key, runtime.now(), nonce), env, runtime);
  };
  const first = await submit(null, installation, SESSION_ID);
  assert.equal(first.status, 428);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const proof = await solve(first);
  const edit = change => {
    const payload = JSON.parse(atob(proof));
    change(payload);
    return btoa(JSON.stringify(payload));
  };
  for (const bad of [
    "not-base64",
    edit(p => { p.challenge.signature = "0".repeat(64); }),
    edit(p => { p.challenge.parameters.data.requestNonce = DEVICE_A; }),
    edit(p => { p.solution.derivedKey = "0".repeat(64); }),
  ]) assert.equal((await submit(bad)).status, 428);
  assert.equal((await submit(proof, newInstallation())).status, 428);
  assert.equal((await submit(proof, installation, SESSION_ID)).status, 409);
  assert.deepEqual(lookups, []);

  assert.equal((await submit(proof)).status, 503, "a verified solution still requires replay storage");
  assert.deepEqual(lookups, [installation.keyId]);
  const expires = challengeFrom(first).parameters.expiresAt * 1000;
  t.mock.method(Date, "now", () => expires);
  assert.equal((await submit(proof)).status, 428);
  assert.deepEqual(lookups, [installation.keyId], "expired solutions must stay stateless");
});

test("nonce redemption is once per installation, including enrollment, renewals and view reports", async () => {
  // Node's Request.clone() drops the simulated Cloudflare metadata.
  const { env, queued } = createPublicEnv({ DEV_COUNTRY: "US" });
  const runtime = noContentRuntime();
  const start = makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" });
  const first = await signRequest(start, installation, ENROLLMENT_TIME);
  const submit = request => handleRequest(request, env, runtime);
  const challenge = await submit(first.clone());
  assert.equal(challenge.status, 428);
  first.headers.set("X-EMS-Altcha", await solve(challenge));
  await signRequest(first, installation, ENROLLMENT_TIME);
  const pair = await Promise.all([submit(first.clone()), submit(first.clone())]);
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
  const credential = await pair.find(r => r.ok).json();
  const auth = { device: credential.deviceId, token: credential.accessToken };
  const nonce = /nonce="([^"]+)"/.exec(first.headers.get("signature-input"))[1];
  const reused = await signRequest(makeWorkerRequest("/v1/enroll", {}, auth), installation, ENROLLMENT_TIME, nonce);
  assert.equal((await submit(reused)).status, 409);
  const another = await signRequest(makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }), newInstallation(), ENROLLMENT_TIME, nonce);
  assert.equal((await submit(another)).status, 428);
  const upstream = createUpstreamMock();
  const res = await serve(makeWorkerRequest("/v1/chapter", { id: CSB_ID, chapter: "JHN.3" }, auth), env,
    { ...runtime, fetch: upstream.fetchMock, cache: createMemoryCache() });
  const { receipt } = await res.json();
  const view = await signRequest(makeWorkerRequest("/v1/view", { receipt, sessionId: SESSION_ID }, auth), installation, ENROLLMENT_TIME);
  // Reporting is independent of the challenge service, including a configuration outage.
  const reporting = { ...env, ALTCHA_SECRET: "invalid", ENROLLMENT_PRESSURE: undefined };
  const accepted = await handleRequest(view.clone(), reporting, runtime);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.headers.has("X-EMS-Altcha-Challenge"), false);
  assert.equal((await submit(view)).status, 409);
  assert.equal(queued.length, 1);
  for (const binding of [undefined, { getByName() { throw new Error("offline"); } }]) {
    env.REQUEST_NONCES = binding;
    assert.equal((await serve(makeWorkerRequest("/v1/enroll", {}, auth), env, runtime)).status, 503);
  }
});

test("static tokens are rejected without the registered installation key", async () => {
  const { env } = createEnv();
  const req = await signRequest(makeWorkerRequest("/v1/versions", {}), newInstallation(), ENROLLMENT_TIME);
  assert.equal((await handleRequest(req, env, noContentRuntime())).status, 401);
  env.EMS_DEVICES = JSON.stringify({ [DEVICE_A]: sha256(TOKEN_A) });
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}), env, noContentRuntime())).status, 401);
});

test("isAuthorizedVersionKjv enforces Crown Copyright without blocking AVD/AVB", () => {
  for (const allowed of [
    { abbreviation: "AVD", name: "Smith & Van Dyke" },
    { abbreviation: "AVB", name: "Alkitab Versi Borneo" },
    { abbreviation: "NKJV", name: "New King James Version" },
    { abbreviation: "ENG", abbreviationLocal: "NKJV", name: "Holy Bible" },
    { abbreviation: "CSB", name: "Christian Standard Bible" },
  ]) {
    assert.equal(isAuthorizedVersionKjv(allowed), false, JSON.stringify(allowed));
  }
  for (const restricted of [
    { abbreviation: "KJV", name: "Holy Bible" },
    { abbreviation: "AV", name: "Holy Bible" },
    { abbreviation: "AV-1611", name: "Holy Bible" },
    { abbreviation: "ENGKJV", name: "Holy Bible" },
    { abbreviation: "KJA", name: "Holy Bible" },
    { abbreviation: "ENG", abbreviationLocal: "KJV", name: "Holy Bible" },
    { abbreviation: "ENG", name: "Holy Bible", nameLocal: "King James Version" },
    { abbreviation: "ENG", name: "The Authorized (King James) Version" },
  ]) {
    assert.equal(isAuthorizedVersionKjv(restricted), true, JSON.stringify(restricted));
  }
});

test("compactCatalog and bookMetadata fall back cleanly on blank or non-string fields", () => {
  const [entry] = compactCatalog([{
    id: CSB_ID,
    type: "text",
    abbreviation: "CSB",
    abbreviationLocal: "   ",
    name: "Christian Standard Bible",
    nameLocal: 42,
    language: { name: "  ", id: "eng" },
    updatedAt: { bad: true },
    copyright: "Test notice",
    countries: [{ id: "US" }],
  }]);
  assert.equal(entry.abbreviation, "CSB");
  assert.equal(entry.name, "Christian Standard Bible");
  assert.equal(entry.language, "eng");
  assert.equal(entry.updatedAt, "");

  const books = bookMetadata([
    { id: "GEN", name: "   ", chapters: [{ id: "GEN.1", number: "1" }] },
    { id: "EXO", name: 123, chapters: [{ id: "EXO.1", number: "1" }] },
    {
      id: "JHN",
      name: " John ",
      nameLong: "   ",
      abbreviation: { bad: true },
      chapters: [{ id: "JHN.1", number: "1" }],
    },
  ]);
  assert.deepEqual(books, [{
    id: 1,
    code: "JHN",
    name: "John",
    title: "John",
    abbreviation: "JHN",
    testament: "NT",
    aliases: ["JHN"],
    chapters: 1,
    numbers: [1],
  }]);
});

test("invalid id, chapter, and unknown country fail before opening cache or fetching catalog", async () => {
  const h = createCatalogHarness();
  let opens = 0;
  h.runtime.openCache = () => { opens++; return h.cache; };

  assert.equal((await h.request("/v1/chapter", { id: CSB_ID, chapter: "bad" })).status, 400);
  assert.equal((await h.request("/v1/books", { id: "not-a-bible-id" })).status, 403);
  for (const country of ["", "XX", "T1"]) {
    assert.equal((await h.request("/v1/versions", {}, { country })).status, 403);
    assert.equal((await h.request("/v1/books", { id: CSB_ID }, { country })).status, 403);
  }
  assert.equal(opens, 0);
  assert.equal(h.catalogCalls, 0);

  // Malformed BIBLES policy must still fail closed with 503 ahead of input/country checks.
  h.env.BIBLES = "not-json";
  assert.equal((await h.request("/v1/chapter", { id: "bad", chapter: "bad" }, { country: "XX" })).status, 503);
  assert.equal(opens, 0);
  assert.equal(h.catalogCalls, 0);
});

test("short DEVICE_TOKEN_SECRET fails fast on enroll even when ALTCHA_SECRET is set", async (t) => {
  t.mock.method(console, "error", () => {});
  let nonceLookups = 0;
  const { env } = createPublicEnv({
    DEVICE_TOKEN_SECRET: "too-short",
    ALTCHA_SECRET: "test-only-ems-altcha-challenge-signing-secret",
    REQUEST_NONCES: {
      getByName() { nonceLookups++; throw new Error("unexpected"); },
    },
  });
  const req = await signRequest(
    makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }),
    installation,
    ENROLLMENT_TIME,
  );
  const res = await handleRequest(req, env, noContentRuntime());
  assert.equal(res.status, 503);
  assert.equal(nonceLookups, 0);
});

test("malformed non-object EMS_DEVICES returns 503 while undefined returns 401", async (t) => {
  t.mock.method(console, "error", () => {});
  const { env } = createPublicEnv({ EMS_DEVICES: undefined });
  assert.equal((await serve(makeWorkerRequest("/v1/versions", {}), env, noContentRuntime())).status, 401);
  for (const bad of ["null", "[]"]) {
    assert.equal((await serve(makeWorkerRequest("/v1/versions", {}), { ...env, EMS_DEVICES: bad }, noContentRuntime())).status, 503);
  }
});

test("malformed null upstream payloads on books, search, and chapter return 502", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = createCatalogHarness();
  const baseFetch = h.runtime.fetch;
  h.runtime.fetch = async (url, init) => {
    if (url.includes("?include-full-details=true")) return baseFetch(url, init);
    return new Response("null", { headers: { "Content-Type": "application/json" } });
  };
  for (const [path, body] of CONTENT_REQUESTS) {
    const res = await h.request(path, body);
    assert.equal(res.status, 502, path);
  }
});

test("deliverViews acks despite cancel rejection and only forwards allowed string fields", async (t) => {
  t.mock.method(console, "warn", () => {});
  let acked = 0;
  let retried = 0;
  const seen = [];
  await deliverViews({
    messages: [
      {
        body: { t: "tok-1", dId: DEVICE_A, sId: SESSION_ID, extra: "drop-me", num: 123 },
        attempts: 1,
        ack() { acked++; },
        retry() { retried++; },
      },
      {
        body: { dId: DEVICE_A },
        attempts: 1,
        ack() { acked++; },
        retry() { retried++; },
      },
    ],
  }, async (url) => {
    seen.push(url);
    return {
      ok: true,
      body: { cancel() { return Promise.reject(new Error("cancel failed")); } },
    };
  });
  assert.equal(acked, 1);
  assert.equal(retried, 1);
  assert.equal(seen.length, 1);
  const parsed = new URL(seen[0]);
  assert.deepEqual([...parsed.searchParams.entries()], [
    ["t", "tok-1"],
    ["dId", DEVICE_A],
    ["sId", SESSION_ID],
  ]);
});

test("account grants gate enrollment, renewal and all cached content, including static devices", async () => {
  const { env } = createPublicEnv();
  const runtime = noContentRuntime();
  const credential = await enroll(env);
  for (const opts of [{ device: "", token: "" }, { device: credential.deviceId, token: credential.accessToken }]) {
    const req = makeWorkerRequest("/v1/enroll", {}, opts);
    req.headers.delete("X-EMS-Access");
    assert.equal((await serve(req, env, runtime)).status, 402);
  }

  const h = createCatalogHarness();
  assert.equal((await h.request()).status, 200);
  await expectContent(h);
  const count = h.upstream.calls.length;
  for (const [path, body] of [["/v1/versions", {}], ...CONTENT_REQUESTS]) {
    const req = makeWorkerRequest(path, body);
    req.headers.set("X-EMS-Access", "expired-or-wrong-feature");
    const denied = await serve(req, h.env, h.runtime);
    assert.equal(denied.status, 402, path);
    assert.equal(denied.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await denied.json(), { error: "Web Bibles requires an active EMS subscription." });
  }
  delete h.env.AUTH;
  assert.equal((await h.request()).status, 503);
  assert.equal(h.upstream.calls.length, count);
});

test("FUMS receipts bind per-user SHA-256 uId across cached chapters, search, and grant expiry", async () => {
  const users = new Map([
    ["grant-user-1", "user_alpha123"],
    ["grant-user-2", "user_beta456"],
  ]);
  const { env, queued } = createEnv({
    RECEIPT_SECRET: "test-receipt-secret-for-uid-binding-32b",
    AUTH: {
      authorize: (token, feature) =>
        feature === "licensed_bible_translations" && users.has(token)
          ? { userId: users.get(token) }
          : null,
    },
  });
  const cache = createMemoryCache();
  const upstream = createUpstreamMock();
  const clock = 1_700_000_000_000;

  // User 1 fetches chapter and search; User 2 hits the same encrypted edge cache entry.
  const chap1Req = makeWorkerRequest("/v1/chapter", { id: CSB_ID, chapter: "JHN.3" });
  chap1Req.headers.set("X-EMS-Access", "grant-user-1");
  const chap1 = await (await serve(chap1Req, env, { fetch: upstream.fetchMock, cache, now: () => clock })).json();

  const search1Req = makeWorkerRequest("/v1/search", { id: CSB_ID, query: "world" });
  search1Req.headers.set("X-EMS-Access", "grant-user-1");
  const search1 = await (await serve(search1Req, env, { fetch: upstream.fetchMock, cache, now: () => clock })).json();

  const chap2Req = makeWorkerRequest("/v1/chapter", { id: CSB_ID, chapter: "JHN.3" });
  chap2Req.headers.set("X-EMS-Access", "grant-user-2");
  const chap2 = await (await serve(chap2Req, env, { fetch: upstream.fetchMock, cache, now: () => clock + 1000 })).json();

  // Edge cache never stores raw user IDs or hashed user IDs.
  for (const cachedResp of cache.store.values()) {
    const rawCachedText = await cachedResp.clone().text();
    for (const rawId of users.values()) {
      assert.ok(!rawCachedText.includes(rawId));
      assert.ok(!rawCachedText.includes(sha256(rawId)));
    }
  }

  // /v1/view works without X-EMS-Access (after grant expiry) and preserves the receipt's uId.
  for (const receipt of [chap1.receipt, search1.receipt, chap2.receipt]) {
    const viewReq = makeWorkerRequest("/v1/view", { receipt, sessionId: SESSION_ID });
    viewReq.headers.delete("X-EMS-Access");
    const res = await serve(viewReq, env, { fetch: upstream.fetchMock, cache, now: () => clock + 2000 });
    assert.equal(res.status, 202);
  }
  assert.deepEqual(queued, [
    { t: "fums-secret-token-jhn-3", dId: DEVICE_A, sId: SESSION_ID, uId: sha256("user_alpha123") },
    { t: "fums-secret-token-search", dId: DEVICE_A, sId: SESSION_ID, uId: sha256("user_alpha123") },
    { t: "fums-secret-token-jhn-3", dId: DEVICE_A, sId: SESSION_ID, uId: sha256("user_beta456") },
  ]);

  // Verify search view delivery sends uId to fums.api.bible/f3 without leaking PII.
  const sentUrls = [];
  await deliverViews(
    { messages: [{ body: queued[1], attempts: 1, ack() {}, retry() { throw new Error("unexpected retry"); } }] },
    async (fumsUrl) => {
      sentUrls.push(fumsUrl);
      return new Response("", { status: 200 });
    },
  );
  const parsedSearch = new URL(sentUrls[0]);
  assert.equal(parsedSearch.searchParams.get("t"), "fums-secret-token-search");
  assert.equal(parsedSearch.searchParams.get("uId"), sha256("user_alpha123"));
  assert.ok(!sentUrls[0].includes("user_alpha123"));

  // Legacy receipts without uId stay valid during rolling deploy; invalid uId values are rejected.
  const { webcrypto } = await import("node:crypto");
  const keyMaterial = await webcrypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`EMS:view:v1:${DEVICE_A.toLowerCase()}:${env.RECEIPT_SECRET}`),
  );
  const aesKey = await webcrypto.subtle.importKey("raw", keyMaterial, "AES-GCM", false, ["encrypt"]);
  async function mint(payload) {
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, new TextEncoder().encode(JSON.stringify(payload))),
    );
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv, 0);
    out.set(ct, iv.length);
    return Buffer.from(out).toString("base64");
  }
  const legacyReceipt = await mint({ token: "legacy-token", expires: clock + 60_000 });
  const legacyRes = await serve(
    makeWorkerRequest("/v1/view", { receipt: legacyReceipt, sessionId: SESSION_ID }),
    env,
    { fetch: upstream.fetchMock, cache, now: () => clock + 3000 },
  );
  assert.equal(legacyRes.status, 202);
  assert.deepEqual(queued.at(-1), { t: "legacy-token", dId: DEVICE_A, sId: SESSION_ID });

  for (const badUid of ["user_alpha123", "", "not-hex", "a".repeat(63), "A".repeat(64)]) {
    const badReceipt = await mint({ token: "bad-token", expires: clock + 60_000, uId: badUid });
    const badRes = await serve(
      makeWorkerRequest("/v1/view", { receipt: badReceipt, sessionId: SESSION_ID }),
      env,
      { fetch: upstream.fetchMock, cache, now: () => clock + 3000 },
    );
    assert.equal(badRes.status, 400);
  }
});

test("account device registry enforces seat caps, stable deviceIds, self-service removals and missing binding", async () => {
  const { env: missing } = createPublicEnv({ ACCOUNT_DEVICES: undefined });
  assert.equal((await serve(makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }), missing, noContentRuntime())).status, 503);

  const { env, queued } = createPublicEnv({
    AUTH: {
      authorize: (token, feature) =>
        feature === "licensed_bible_translations" && token === "test-access"
          ? { userId: "user_church", seats: 2 }
          : null,
    },
    DEVICE_REMOVALS_PER_30_DAYS: 2,
  });
  const upstream = createUpstreamMock();
  const runtime = { fetch: upstream.fetchMock, cache: createMemoryCache(), now: () => ENROLLMENT_TIME };
  const key1 = newInstallation();
  const key2 = newInstallation();
  const key3 = newInstallation();

  const d1 = await enroll(env, {}, ENROLLMENT_TIME, key1);
  const d1Again = await enroll(env, {}, ENROLLMENT_TIME + 5000, key1);
  assert.equal(d1Again.deviceId, d1.deviceId);
  const d2 = await enroll(env, {}, ENROLLMENT_TIME, key2);

  // Third distinct key is rejected at the 2-seat cap.
  const full = await serve(makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }), env, runtime, key3);
  assert.equal(full.status, 403);
  assert.equal((await full.json()).error, "Your plan's device limit is full. Remove an unused computer in Preferences.");

  // Copied token without matching private key cannot authenticate.
  const stolen = await serve(makeWorkerRequest("/v1/versions", {}, { device: d1.deviceId, token: d1.accessToken }), env, runtime, key3);
  assert.equal(stolen.status, 401);

  // /v1/devices rejects device credentials and works from the un-enrolled key3 PC.
  assert.equal(
    (await serve(makeWorkerRequest("/v1/devices", {}, { device: d1.deviceId, token: d1.accessToken }), env, runtime, key1)).status,
    401,
  );
  const listRes = await serve(makeWorkerRequest("/v1/devices", {}, { device: "", token: "" }), env, runtime, key3);
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.equal(listed.seats, 2);
  assert.equal(listed.devices.length, 2);
  assert.ok(!JSON.stringify(listed).includes(key1.keyId));
  assert.ok(!JSON.stringify(listed).includes(key2.keyId));

  // Fetch a chapter receipt for d1 before removing it; /v1/view must remain exempt after removal.
  const chapter = await (await serve(
    makeWorkerRequest("/v1/chapter", { id: CSB_ID, chapter: "JHN.3" }, { device: d1.deviceId, token: d1.accessToken }),
    env, runtime, key1,
  )).json();

  // Remove d1 from key3 -> frees seat, revokes d1 token on content routes, keeps /v1/view working.
  const rm1 = await serve(
    makeWorkerRequest("/v1/devices/remove", { deviceId: d1.deviceId }, { device: "", token: "" }),
    env, runtime, key3,
  );
  assert.equal(rm1.status, 200);
  const rm1Body = await rm1.json();
  assert.equal(rm1Body.removed, true);
  assert.equal(rm1Body.removedCurrent, false);
  assert.equal(rm1Body.removalsUsed, 1);

  const revoked = await serve(
    makeWorkerRequest("/v1/versions", {}, { device: d1.deviceId, token: d1.accessToken }),
    env, runtime, key1,
  );
  assert.equal(revoked.status, 403);
  assert.equal((await revoked.json()).error, "This computer was removed from your EMS account.");

  // Removed key cannot re-enroll even while a seat is free.
  const reEnrollRemoved = await serve(
    makeWorkerRequest("/v1/enroll", {}, { device: "", token: "" }),
    env, runtime, key1,
  );
  assert.equal(reEnrollRemoved.status, 403);
  assert.equal((await reEnrollRemoved.json()).error, "This computer was removed from your EMS account.");

  const viewReq = makeWorkerRequest("/v1/view", { receipt: chapter.receipt, sessionId: SESSION_ID }, { device: d1.deviceId, token: d1.accessToken });
  viewReq.headers.delete("X-EMS-Access");
  assert.equal((await serve(viewReq, { ...env, ACCOUNT_DEVICES: undefined }, runtime, key1)).status, 202);
  assert.equal(queued.length, 1);

  // key3 can now enroll.
  const d3 = await enroll(env, {}, ENROLLMENT_TIME, key3);
  // Remove d3 (2nd removal used) -> 3rd removal returns 429 with Retry-After.
  const rm2 = await serve(
    makeWorkerRequest("/v1/devices/remove", { deviceId: d3.deviceId }, { device: "", token: "" }),
    env, runtime, key3,
  );
  assert.equal(rm2.status, 200);
  assert.equal((await rm2.json()).removedCurrent, true);

  const rm3 = await serve(
    makeWorkerRequest("/v1/devices/remove", { deviceId: d2.deviceId }, { device: "", token: "" }),
    env, runtime, key3,
  );
  assert.equal(rm3.status, 429);
  assert.ok(Number(rm3.headers.get("Retry-After")) > 0);
  assert.equal((await rm3.json()).error, "Device removal limit reached. Try again later.");

  // Missing deviceId returns 404.
  const missingDevice = await serve(
    makeWorkerRequest("/v1/devices/remove", { deviceId: SESSION_ID }, { device: "", token: "" }),
    env, runtime, key3,
  );
  assert.equal(missingDevice.status, 404);
});

test("numeric string seat vars succeed, invalid strings return 503, and seat downgrade keeps top active devices", async () => {
  const { env: strEnv } = createPublicEnv({
    DEFAULT_ACCOUNT_SEATS: "3",
    DEVICE_REMOVALS_PER_30_DAYS: "2",
  });
  const runtime = { fetch: createUpstreamMock().fetchMock, cache: createMemoryCache(), now: () => ENROLLMENT_TIME };
  const okList = await serve(makeWorkerRequest("/v1/devices", {}, { device: "", token: "" }), strEnv, runtime, newInstallation());
  assert.equal(okList.status, 200);
  const okBody = await okList.json();
  assert.equal(okBody.seats, 3);
  assert.equal(okBody.removalsLimit, 2);

  for (const bad of ["03", "3x", "-1"]) {
    const { env: badSeats } = createPublicEnv({ DEFAULT_ACCOUNT_SEATS: bad });
    assert.equal(
      (await serve(makeWorkerRequest("/v1/devices", {}, { device: "", token: "" }), badSeats, runtime, newInstallation())).status,
      503,
      `DEFAULT_ACCOUNT_SEATS=${bad}`,
    );
    const { env: badRemovals } = createPublicEnv({ DEVICE_REMOVALS_PER_30_DAYS: bad });
    assert.equal(
      (await serve(makeWorkerRequest("/v1/devices", {}, { device: "", token: "" }), badRemovals, runtime, newInstallation())).status,
      503,
      `DEVICE_REMOVALS_PER_30_DAYS=${bad}`,
    );
  }

  // Seat downgrade probe: enroll 3 computers at 3 seats, drop grant to 1 seat.
  let grantSeats = 3;
  const { env: dgEnv } = createPublicEnv({
    AUTH: {
      authorize: (token, feature) =>
        feature === "licensed_bible_translations" && token === "test-access"
          ? { userId: "user_dg", seats: grantSeats }
          : null,
    },
    DEVICE_REMOVALS_PER_30_DAYS: 0,
  });
  const k1 = newInstallation();
  const k2 = newInstallation();
  const k3 = newInstallation();
  const d1 = await enroll(dgEnv, {}, ENROLLMENT_TIME, k1);
  const d2 = await enroll(dgEnv, {}, ENROLLMENT_TIME + 1000, k2);
  const d3 = await enroll(dgEnv, {}, ENROLLMENT_TIME + 2000, k3);
  grantSeats = 1;

  // Most recently active (k3) can renew and fetch Scripture.
  const dgRuntime = { fetch: createUpstreamMock().fetchMock, cache: createMemoryCache(), now: () => ENROLLMENT_TIME + 3000 };
  const k3Renew = await serve(
    makeWorkerRequest("/v1/enroll", {}, { device: d3.deviceId, token: d3.accessToken }),
    dgEnv, dgRuntime, k3,
  );
  assert.equal(k3Renew.status, 200);
  const k3Versions = await serve(
    makeWorkerRequest("/v1/versions", {}, { device: d3.deviceId, token: d3.accessToken }),
    dgEnv, dgRuntime, k3,
  );
  assert.equal(k3Versions.status, 200);

  // Excess computers (k1, k2) are rejected on both renewal and /v1/versions.
  for (const [k, d] of [[k1, d1], [k2, d2]]) {
    assert.equal(
      (await serve(makeWorkerRequest("/v1/enroll", {}, { device: d.deviceId, token: d.accessToken }), dgEnv, dgRuntime, k)).status,
      403,
    );
    assert.equal(
      (await serve(makeWorkerRequest("/v1/versions", {}, { device: d.deviceId, token: d.accessToken }), dgEnv, dgRuntime, k)).status,
      403,
    );
  }

  // Over-cap removals succeed without counting toward the 30-day cap (even with limit=0).
  for (const d of [d1, d2]) {
    const rm = await serve(
      makeWorkerRequest("/v1/devices/remove", { deviceId: d.deviceId }, { device: "", token: "" }),
      dgEnv, dgRuntime, k3,
    );
    assert.equal(rm.status, 200);
    assert.equal((await rm.json()).removalsUsed, 0);
  }
});

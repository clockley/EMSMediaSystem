import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { accountDevicesStore, newInstallation, nonceStore } from "./helpers/bible-signatures.mjs";
import { serve } from "../cloud/bible-api/src/index.mjs";
import { BibleService, createSidecarWebBibleProvider, WEB_BIBLE_SETTINGS_KEY } from "../src/main-process/bible_service.mjs";
import { WebBibleRpcClient } from "../src/main-process/web_bible_rpc_client.mjs";
import { loadEmprojSnapshot, saveEmprojSnapshot } from "../src/main-process/emproj.mjs";
import { scriptureDisplayReference } from "../src/shared/app-bible-reference-utils.mjs";
import {
  bibleVersionOptionLabel,
  parseBibleProviderVersion,
  registerKnownWebBibleProviderId,
} from "../src/shared/bible-providers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DERIVED_ROOT = path.join(REPO_ROOT, "derived");
const OPERATOR = { isPrivilegedSender: true };
const LOCAL_DEVICE_ID = "123e4567-e89b-42d3-a456-426614174000";
const LEGACY_TOKEN = "C1o2M3m4E5r6C7i8A9l0T1o2K3e4N5p6Q7r8S9t0";
// Share a throwaway key across loopback-only child restarts, never the operator's keyring.
const installation = newInstallation();
process.env.EMS_BIBLE_LOOPBACK_TEST_KEY = installation.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const DAY = 86_400_000;
const NATIVE_STORAGE_ERROR = "Native credential storage is unavailable or access was denied.";

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function createFakeSafeStorage({ backend = "gnome_libsecret", available = true } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buf) => {
      const text = Buffer.from(buf).toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("Decryption failed");
      return text.slice(4);
    },
  };
}

test("multi-provider version helpers", () => {
  assert.deepEqual(parseBibleProviderVersion("KJV"), {
    providerId: "local",
    remoteVersionId: "KJV",
    rawVersion: "KJV",
    isWeb: false,
  });
  assert.deepEqual(parseBibleProviderVersion("apibible.a556c5305ee15c3f-01"), {
    providerId: "apibible",
    remoteVersionId: "a556c5305ee15c3f-01",
    rawVersion: "apibible.a556c5305ee15c3f-01",
    isWeb: true,
  });

  // Slide/lower-third display reference must use official API.Bible abbreviation, not internal key.
  assert.equal(
    scriptureDisplayReference("John 3:16", "apibible.a556c5305ee15c3f-01", {
      abbreviation: "CSB",
    }),
    "John 3:16 CSB",
  );
  assert.equal(
    bibleVersionOptionLabel(
      {
        abbreviation: "apibible.de4e12af7f28f599-02",
        providerLabel: "API.Bible",
        attribution: { abbreviation: "KJV" },
      },
      new Set(["KJV"]),
    ),
    "KJV (API.Bible)",
  );
});

async function createHarness(t, { safeStorage = null } = {}) {
  const queuedViews = [];
  const openedUrls = [];
  const requests = [];
  const issued = [];
  const handshakes = [];
  const serverErrors = [];
  const credentials = { entries: new Map(), calls: [], fail: null };
  const cf = { country: "US" };

  const workerEnv = {
    REQUEST_NONCES: nonceStore(),
    ACCOUNT_DEVICES: accountDevicesStore(),
    UPSTREAM_BREAKER: { getByName: () => ({ reserve: async () => ({ status: "ok" }) }) },
    WORKER_DOMAIN: "bible-api.ems.church",
    PLAN_KIND: "commercial",
    CACHE_REVISION: "1",
    API_BIBLE_KEY: "commercial-key",
    AUTH: { authorize: (token, feature) => token === "test-access" && feature === "licensed_bible_translations" ? { userId: "user_test" } : null },
    DEVICE_TOKEN_SECRET: "test-only-device-signing-secret-32-bytes-minimum",
    IP_LIMITER: { async limit() { return { success: true }; } },
    ENROLLMENT_PRESSURE: { async limit() { return { success: true }; } },
    ENROLLMENT_LIMITER: { async limit() { return { success: true }; } },
    LIMITER: { async limit() { return { success: true }; } },
    SEARCH_LIMITER: { async limit() { return { success: true }; } },
    VIEWS: { async send(msg) { queuedViews.push(msg); } },
  };
  const catalog = [
    {
      id: "a556c5305ee15c3f-01",
      type: "text",
      abbreviation: "CSB",
      name: "Christian Standard Bible",
      language: { name: "English" },
      countries: [{ id: "US" }],
      copyright: "Copyright © 2017 Holman Bible Publishers",
      updatedAt: "2026-12-18T00:00:00.000Z",
    },
  ];
  const upstreamFetch = async (url) => {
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
            chapters: [{ id: "JHN.3", number: "3" }],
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
                { name: "verse", type: "tag", attrs: { number: "16", style: "v", sid: "JHN 3:16" },
                  items: [{ type: "text", text: "16" }] },
                {
                  type: "text",
                  text: "For God loved the world in this way: he gave his one and only Son.",
                  attrs: { verseId: "JHN.3.16" },
                },
              ],
            },
          ],
        },
        meta: { fumsToken: "fums-live-sidecar-token" },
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
        meta: { fumsToken: "fums-search-sidecar-token" },
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const cfReq = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers: req.headers,
        body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
      });
      Object.defineProperty(cfReq, "cf", { value: { ...cf } });
      const cfRes = await serve(cfReq, workerEnv, {
        fetch: upstreamFetch,
        cache: null,
        now: () => Date.now(),
        // Token-expiry scenarios advance the JS clock by a day, not the native process clock.
        signatureNow: () => new Date().getTime(),
      });
      if (cfRes.status === 428) handshakes.push(req.url);
      else requests.push({
        path: req.url,
        authorization: cfReq.headers.get("Authorization"),
        deviceId: cfReq.headers.get("X-EMS-Device"),
        status: cfRes.status,
      });
      const body = Buffer.from(await cfRes.arrayBuffer());
      if (req.url === "/v1/enroll" && cfRes.status === 200) issued.push(JSON.parse(body));
      res.writeHead(cfRes.status, Object.fromEntries(cfRes.headers.entries()));
      res.end(body);
    } catch (error) {
      serverErrors.push(error);
      res.writeHead(500);
      res.end();
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.deepEqual(serverErrors, []);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const settingsState = { [WEB_BIBLE_SETTINGS_KEY]: { providers: { apibible: {} } } };
  const settingsWrites = [];

  const localClient = {
    async call(method, params = []) {
      if (method === "bible.ready") return { ready: true };
      if (method === "bible.getVersions") {
        return [
          {
            abbreviation: "KJV",
            version: "King James Version",
            attribution: { abbreviation: "KJV", publicDomain: true },
          },
        ];
      }
      if (method === "bible.getPassage") {
        return {
          version: params[0],
          reference: params[1],
          text: "Local KJV verse text",
          verses: [{ verse: 16, text: "Local KJV verse text" }],
        };
      }
      if (method === "bible.searchText") {
        return { version: params[0], query: params[1], mode: "words", results: [] };
      }
      throw new Error(`Unexpected local call: ${method}`);
    },
    close() {},
  };

  let webClient;
  let bibleService;
  function startService() {
    webClient = new WebBibleRpcClient({
      app: { isPackaged: false },
      devRoot: DERIVED_ROOT,
      allowLoopbackHttp: true,
    });
    assert.ok(webClient.isAvailable(), "Build the native web-bible-rpc sidecar before running this test");
    const realRequest = webClient.request.bind(webClient);
    // Both startup rawCall and normal calls pass here. Only OS credential storage is replaced;
    // enrollment, configuration, reads, and usage reporting execute in the real .NET process.
    t.mock.method(webClient, "request", async (session, method, params = []) => {
      if (!method.startsWith("webBible.credentials.")) return realRequest(session, method, params);
      const operation = method.slice("webBible.credentials.".length);
      credentials.calls.push({ operation, params: structuredClone(params) });
      assert.ok(["get", "set", "delete"].includes(operation));
      assert.equal(params.length, operation === "set" ? 3 : 2);
      const [providerId, localId, payload] = params;
      assert.equal(providerId, "apibible");
      assert.equal(localId, settingsState[WEB_BIBLE_SETTINGS_KEY].deviceId);
      if (credentials.fail === operation) {
        throw Object.assign(new Error(NATIVE_STORAGE_ERROR), { code: -32000 });
      }
      const key = `${providerId}:${localId}`;
      if (operation === "get") return structuredClone(credentials.entries.get(key) ?? null);
      if (operation === "set") {
        assert.deepEqual(Object.keys(payload).sort(), ["origin", "token"]);
        credentials.entries.set(key, structuredClone(payload));
        return { saved: true };
      }
      credentials.entries.delete(key);
      return { deleted: true };
    });
    bibleService = new BibleService({
      bibleRpcClient: localClient,
      webBibleRpcClient: webClient,
      getWebBibleGrant: async () => ({ token: "test-access" }),
      readSettings: () => settingsState,
      writeSettings: async (patch) => {
        settingsWrites.push(structuredClone(patch));
        Object.assign(settingsState, structuredClone(patch));
      },
      safeStorage,
      onCachePurge: () => ({ operator: true, remote: true, live: true }),
      openExternal: async (url) => { openedUrls.push(url); },
      platform: "linux",
    });
    bibleService.registerProvider(createSidecarWebBibleProvider({ webBibleRpcClient: webClient, defaultOrigin: origin }));
    const service = bibleService;
    t.after(async () => {
      const child = service.webBibleRpcClient.child;
      const closed = child ? once(child, "close") : Promise.resolve();
      service.close();
      await closed;
    });
  }
  startService();
  return {
    get service() { return bibleService; },
    get webClient() { return webClient; },
    get record() { return settingsState[WEB_BIBLE_SETTINGS_KEY].providers.apibible; },
    get localId() { return settingsState[WEB_BIBLE_SETTINGS_KEY].deviceId; },
    get credential() { return credentials.entries.get(`apibible:${this.localId}`); },
    origin, settingsState, settingsWrites, workerEnv, cf, catalog, credentials, requests, handshakes, issued, queuedViews, openedUrls,
    async status() {
      const result = await bibleService.handleRpc("bible.providers.list", [], OPERATOR);
      return result.providers.find((provider) => provider.providerId === "apibible");
    },
    configure(input) {
      return bibleService.handleRpc("bible.providers.configure", ["apibible", input], OPERATOR);
    },
    async restart({ application = false } = {}) {
      const child = webClient.child;
      const closed = child ? once(child, "close") : Promise.resolve();
      if (application) bibleService.close();
      else webClient.stop();
      await closed;
      if (application) startService();
    },
  };
}

function assertNoSecrets(harness, ...values) {
  const serialized = JSON.stringify([harness.settingsState, harness.settingsWrites, ...values]);
  for (const secret of [LEGACY_TOKEN, harness.workerEnv.API_BIBLE_KEY,
    harness.workerEnv.DEVICE_TOKEN_SECRET, ...harness.issued.map((entry) => entry.accessToken)]) {
    if (secret) assert.ok(!serialized.includes(secret), "Settings and public results must not expose secrets");
  }
}

test("Web Bibles ignore saved and renderer-supplied URLs and replace credentials for other origins", async t => {
  const h = await createHarness(t);
  const oldOrigin = "https://other.ems.church";
  h.settingsState[WEB_BIBLE_SETTINGS_KEY].deviceId = LOCAL_DEVICE_ID;
  Object.assign(h.record, { origin: oldOrigin, keyring: true });
  h.credentials.entries.set("apibible:" + LOCAL_DEVICE_ID, { origin: oldOrigin, token: LEGACY_TOKEN });

  const status = await h.status();
  assert.equal(status.connected, true);
  assert.equal(status.origin, h.origin);
  assert.equal(h.requests[0].authorization, null);
  assert.equal(h.credential.origin, h.origin);
  assert.notEqual(h.credential.token, LEGACY_TOKEN);
  assert.ok(!("origin" in h.record));

  await h.configure({ origin: oldOrigin });
  assert.equal(h.issued.length, 1);
  assert.ok(!("origin" in h.record));
  h.record.origin = oldOrigin;
  await h.service.listAccountDevices();
  const health = t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  await h.service.checkWebCache();
  assert.equal(health.mock.calls[0].arguments[0], h.origin + "/v1/health");
});

test("BibleService automatically enrolls and routes across local, API.Bible, and custom providers", async (t) => {
  const harness = await createHarness(t, { safeStorage: createFakeSafeStorage({ backend: "basic_text" }) });
  const { service: bibleService, queuedViews, openedUrls } = harness;

  // Register a second custom web provider to verify multi-provider extensibility.
  registerKnownWebBibleProviderId("customweb");
  bibleService.registerProvider({
    id: "customweb",
    kind: "web",
    displayName: "Custom Web Provider",
    defaultOrigin: "https://custom-bible.ems.church",
    async getVersions() {
      return [
        {
          abbreviation: "customweb.WEB1",
          version: "World English Bible (Web)",
          provider: "customweb",
          providerLabel: "CustomWeb",
          attribution: { abbreviation: "WEB", publicDomain: true },
        },
      ];
    },
    async status({ deviceId }) {
      return { providerId: "customweb", kind: "web", connected: true, deviceId };
    },
    async call(method, [version, reference]) {
      return { version, reference, text: "Custom web provider passage" };
    },
  });

  // Non-privileged renderer frames cannot mutate provider credentials.
  await assert.rejects(
    () =>
      bibleService.handleRpc(
        "bible.providers.configure",
        ["apibible", { origin: harness.origin }],
        { isPrivilegedSender: false },
      ),
    /operator window/,
  );

  assert.equal(harness.webClient.child, null);
  assert.equal(harness.credentials.calls.length, 0);
  assert.equal(harness.requests.length, 0);

  // An ordinary renderer read returns local Bibles immediately while enrolling in the background.
  const initialLocalVersions = await bibleService.handleRpc("bible.getVersions", []);
  assert.deepEqual(initialLocalVersions.map((v) => v.abbreviation), ["KJV"]);
  const initialProviders = await bibleService.handleRpc("bible.providers.list", [], OPERATOR);
  await bibleService.waitForWebVersions();
  const versions = await bibleService.handleRpc("bible.getVersions", []);
  assert.equal(initialProviders.defaultOrigin, "https://bible-api.ems.church");
  const apiStatus = initialProviders.providers.find((p) => p.providerId === "apibible");
  assert.equal(apiStatus.connected, true);
  assert.equal(apiStatus.versionCount, 1);
  assert.equal(harness.issued.length, 1);
  const { deviceId, accessToken, expiresAt } = harness.issued[0];
  assert.notEqual(initialProviders.deviceId, deviceId);
  assert.equal(apiStatus.deviceId, deviceId);
  assert.deepEqual(harness.record, { keyring: true, deviceId, expiresAt });
  assert.deepEqual(harness.credential, { origin: harness.origin, token: accessToken });
  assert.deepEqual(harness.credentials.calls.map((call) => call.operation), ["get", "set"]);
  assert.deepEqual(harness.handshakes, ["/v1/enroll"], "version discovery uses the prepared proof");
  assert.deepEqual(harness.requests[0], {
    path: "/v1/enroll", authorization: null, deviceId: null, status: 200,
  });
  assertNoSecrets(harness, initialProviders, versions);

  // Aggregated versions combine local, API.Bible Web Bible sidecar, and custom web provider.
  assert.deepEqual(
    versions.map((v) => v.abbreviation),
    ["KJV", "apibible.a556c5305ee15c3f-01", "customweb.WEB1"],
  );
  assert.equal(harness.workerEnv.BIBLES, undefined);
  const attribution = versions[1].attribution;
  assert.equal(attribution.abbreviation, "CSB");
  assert.equal(attribution.text, harness.catalog[0].copyright);
  assert.equal(attribution.copyrightInfo, harness.catalog[0].copyright);
  assert.equal(attribution.shortText, harness.catalog[0].copyright);
  assert.equal(attribution.infoUrl, "https://bhpublishinggroup.com");
  assert.equal(attribution.publicDomain, false);
  assert.equal(attribution.requiresAttribution, true);

  // Routing works seamlessly across all three providers!
  const localPassage = await bibleService.handleRpc("bible.getPassage", ["KJV", "John 3:16"]);
  assert.equal(localPassage.text, "Local KJV verse text");

  const customPassage = await bibleService.handleRpc("bible.getPassage", [
    "customweb.WEB1",
    "John 3:16",
  ]);
  assert.equal(customPassage.text, "Custom web provider passage");

  // Simulate sidecar restart to prove automatic OS-keyring credential reseeding!
  await harness.restart();

  const apiPassage = await bibleService.handleRpc("bible.getPassage", [
    "apibible.a556c5305ee15c3f-01",
    "John 3:16",
  ]);
  assert.equal(
    apiPassage.text,
    "For God loved the world in this way: he gave his one and only Son.",
  );
  assert.ok(apiPassage.attribution?.viewId);
  assert.equal(harness.issued.length, 1);
  assert.deepEqual(harness.credentials.calls.map((call) => call.operation), ["get", "set", "get"]);

  // Report actual live presentation usage -> Web Bible sidecar -> Cloudflare Worker -> FUMS queue!
  const usageResult = await bibleService.handleRpc(
    "bible.reportUsage",
    [
      {
        version: "apibible.a556c5305ee15c3f-01",
        viewId: apiPassage.attribution.viewId,
        displayKind: "live",
        reference: "John 3:16",
      },
    ],
    { isPrivilegedSender: true },
  );
  assert.equal(usageResult.accepted, true);
  assert.ok(!harness.handshakes.includes("/v1/view"), "reporting a view never needs a proof");
  assert.equal(queuedViews.length, 1);
  assert.equal(queuedViews[0].t, "fums-live-sidecar-token");
  assert.equal(queuedViews[0].dId, deviceId);
  assert.equal(queuedViews[0].uId, sha256("user_test"));

  // Report browse, stage, remote-browse, remote-slides, remote-live, and search usage!
  for (const displayKind of ["browse", "stage", "remote-browse", "remote-slides", "remote-live"]) {
    const result = await bibleService.handleRpc(
      "bible.reportUsage",
      [
        {
          version: "apibible.a556c5305ee15c3f-01",
          viewId: apiPassage.attribution.viewId,
          displayKind,
          reference: `John 3:16 (${displayKind})`,
        },
      ],
      { isPrivilegedSender: true },
    );
    assert.equal(result.accepted, true);
  }
  const searchResponse = await bibleService.handleRpc("bible.searchText", [
    "apibible.a556c5305ee15c3f-01",
    "loved",
  ]);
  assert.ok(searchResponse.results[0].attribution?.viewId);
  const searchUsage = await bibleService.handleRpc(
    "bible.reportUsage",
    [
      {
        version: "apibible.a556c5305ee15c3f-01",
        viewId: searchResponse.results[0].attribution.viewId,
        displayKind: "search",
        reference: "loved",
      },
    ],
    { isPrivilegedSender: true },
  );
  assert.equal(searchUsage.accepted, true);
  assert.equal(queuedViews.length, 7);
  assert.equal(queuedViews.at(-1).t, "fums-search-sidecar-token");
  for (const view of queuedViews) {
    assert.equal(view.dId, deviceId);
    assert.equal(view.uId, sha256("user_test"));
  }
  for (const request of harness.requests.filter((request) => request.path !== "/v1/enroll")) {
    assert.equal(request.deviceId, deviceId);
    assert.equal(request.authorization, `Bearer ${accessToken}`);
    assert.ok(request.status < 300);
  }

  // Automatically discovered attribution URLs are allowlisted, not arbitrary URLs.
  await bibleService.handleRpc(
    "bible.openAttributionUrl",
    ["apibible.a556c5305ee15c3f-01", "https://bhpublishinggroup.com"],
    { isPrivilegedSender: true },
  );
  assert.deepEqual(openedUrls, ["https://bhpublishinggroup.com"]);
  await assert.rejects(
    () =>
      bibleService.handleRpc(
        "bible.openAttributionUrl",
        ["apibible.a556c5305ee15c3f-01", "https://attacker.example.com"],
        { isPrivilegedSender: true },
      ),
    /does not match/,
  );
});

function seedLegacyCredentials(harness, safeStorage) {
  const encrypted = safeStorage.encryptString(JSON.stringify({
    origin: harness.origin, token: LEGACY_TOKEN,
  })).toString("base64");
  harness.settingsState[WEB_BIBLE_SETTINGS_KEY] = {
    deviceId: LOCAL_DEVICE_ID,
    providers: { apibible: { origin: harness.origin, encrypted } },
  };
  harness.workerEnv.EMS_DEVICES = JSON.stringify({ [LOCAL_DEVICE_ID]: { tokenHash: sha256(LEGACY_TOKEN), publicKey: installation.keyId } });
  return encrypted;
}

function useClock(t) {
  const clock = { now: Date.now() };
  t.mock.method(Date, "now", () => clock.now);
  return clock;
}

test("BibleService consults the selected edition before requesting a chapter from the Worker", async t => {
  const { service, requests, handshakes } = await createHarness(t);
  const version = "apibible.a556c5305ee15c3f-01";
  const read = (method, ...args) => service.handleRpc(`bible.${method}`, [version, ...args]);
  // This edition lists John 3 only, with a single verse numbered 16.
  assert.equal(await read("getChapterInfo", "JHN", 2), 0);
  assert.ok((await read("getText", "Jude", "2")).error);
  assert.ok((await read("getPassage", "John 4:1")).error);
  assert.ok((await read("resolveReference", "John 3:16-1")).error);
  assert.deepEqual(requests.map(r => r.path), ["/v1/enroll", "/v1/versions", "/v1/books"]);
  assert.ok(!handshakes.includes("/v1/chapter"));

  const [missing, resolved, text, passage] = await Promise.all([
    read("resolveReference", "John 3:15-16"), read("resolveReference", "Jhn 3:16"),
    read("getText", "John", "3"), read("getPassage", "John 3:16"),
  ]);
  assert.equal(missing.error, "Verse unavailable.");
  assert.equal(missing.firstAvailableVerse, 16);
  assert.equal(missing.text, undefined);
  assert.equal(missing.attribution, undefined);
  assert.equal(resolved.reference, "John 3:16");
  assert.ok(passage.attribution.viewId);
  assert.notEqual(passage.attribution.viewId, text.attribution.viewId);
  assert.deepEqual(requests.slice(3).map(r => r.path), ["/v1/chapter"]);
  await service.purgeProviderCache();
  assert.equal((await read("resolveReference", "John 3:16")).reference, "John 3:16");
  assert.deepEqual(requests.slice(4).map(r => r.path), ["/v1/versions", "/v1/books", "/v1/chapter"]);
});

test("Worker removal reaches a warm desktop, revokes views and logs only the outcome", async t => {
  const { service, workerEnv, status } = await createHarness(t);
  const log = [];
  let cleared = 0;
  service.onCachePurge = () => { cleared++; return { operator: true, remote: true, live: true }; };
  service.logPurge = entry => log.push(entry);
  const version = "apibible.a556c5305ee15c3f-01";
  const read = () => service.handleRpc("bible.getPassage", [version, "John 3:16"]);
  await service.handleRpc("bible.getVersions");
  await service.waitForWebVersions();
  const passage = await read();
  assert.equal((await status()).cacheEntries, 1);
  await service.checkWebCache();
  assert.equal(cleared, 0);
  workerEnv.REMOVED_BIBLES = [version.slice(9)];
  await service.checkWebCache();
  assert.equal(cleared, 1);
  assert.equal((await status()).cacheEntries, 0);
  assert.equal(service.allowedAttributionUrls.has(version), false);
  await assert.rejects(service.reportUsage({ version, viewId: passage.attribution.viewId }), /expired/);
  await assert.rejects(read);
  assert.equal((await service.handleRpc("bible.getPassage", ["KJV", "John 3:16"])).text, "Local KJV verse text");
  assert.equal(log.length, 1);
  assert.deepEqual(Object.keys(log[0]).sort(), ["finishedAt", "live", "operator", "reason", "remote", "sidecar", "startedAt"]);
  assert.ok(Date.parse(log[0].finishedAt) >= Date.parse(log[0].startedAt));
  assert.equal(log[0].reason, "revision");
  assert.ok(log[0].sidecar && log[0].operator && log[0].remote && log[0].live);

  workerEnv.REMOVED_BIBLES = [];
  await read();
  workerEnv.REMOVED_BIBLES = "*";
  await service.checkWebCache();
  assert.equal(cleared, 2);
  assert.equal(log[1].reason, "termination");
  await assert.rejects(read);
});

test("offline expiry is fixed across cache hits and purges on resume without a network call", async t => {
  const clock = useClock(t);
  const { service, status } = await createHarness(t);
  const log = [];
  service.logPurge = entry => log.push(entry);
  const read = () => service.handleRpc("bible.getText", ["apibible.a556c5305ee15c3f-01", "John", "3"]);
  await read();
  const offline = t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  clock.now += 6 * 60 * 60_000 - 1;
  await read();
  await service.checkWebCache();
  assert.equal(log.length, 0);
  assert.equal((await status()).cacheEntries, 1);
  clock.now++;
  await service.checkWebCache();
  assert.equal(offline.mock.callCount(), 1);
  assert.equal(log[0].reason, "expiry");
  assert.equal((await status()).cacheEntries, 0);
});

test("only operators can purge, late reads are discarded and sidecar errors still blank outputs", async () => {
  const read = Promise.withResolvers();
  const log = [];
  let displays = 0;
  const service = new BibleService({
    onCachePurge: () => { displays++; return { operator: true, remote: true, live: true }; },
    logPurge: entry => log.push(entry),
  });
  service.registerProvider({
    id: "apibible", kind: "web", call: () => read.promise,
    purgeCache: async () => { throw new Error("private detail"); },
  });
  const pending = service.handleRpc("bible.getText", ["apibible.example", "John", "3"]);
  await assert.rejects(service.handleRpc("bible.providers.purgeCache", []), /operator window/);
  assert.equal(displays, 0);
  await assert.rejects(service.handleRpc("bible.providers.purgeCache", [], OPERATOR), /incomplete/);
  read.resolve({ text: "stale" });
  await assert.rejects(pending, /cleared/);
  assert.equal(displays, 1);
  assert.equal(log[0].sidecar, false);
  assert.equal(log[0].operator, true);
  await assert.rejects(service.handleRpc("bible.getText", ["apibible.example", "John", "3"]), /being cleared/);
  assert.ok(!JSON.stringify(log).includes("private detail"));
  service.close();
});

test("a read waiting on configuration cannot reload the sidecar after removal", async t => {
  const { service } = await createHarness(t);
  const waiting = Promise.withResolvers();
  service.prepareWebProviders = () => waiting.promise;
  const pending = service.handleRpc("bible.getText", ["apibible.example", "John", "3"]);
  await service.purgeProviderCache();
  waiting.resolve();
  await assert.rejects(pending, /cleared/);
  assert.equal(service.webBibleRpcClient.child, null);
});

test("missing display confirmation blocks reads until retry without starting a cold sidecar", async t => {
  const { service } = await createHarness(t);
  const log = [];
  service.logPurge = entry => log.push(entry);
  service.onCachePurge = () => ({ operator: true, remote: true });
  const purge = () => service.handleRpc("bible.providers.purgeCache", ["apibible"], OPERATOR);
  await assert.rejects(purge, /incomplete/);
  assert.equal(log[0].live, false);
  assert.equal(service.webBibleRpcClient.child, null);
  await assert.rejects(service.handleRpc("bible.getText", ["apibible.example", "John", "3"]), /being cleared/);
  service.onCachePurge = () => ({ operator: true, remote: true, live: true });
  assert.deepEqual(await purge(), { purged: true });
  assert.equal(log[1].live, true);
  assert.equal(service.purgeRetry, null);
  assert.equal(service.webBibleRpcClient.child, null);
});

test("legacy encrypted credentials migrate to native storage once and survive application restart", async (t) => {
  const safeStorage = createFakeSafeStorage();
  const harness = await createHarness(t, { safeStorage });
  seedLegacyCredentials(harness, safeStorage);
  const decrypt = t.mock.method(safeStorage, "decryptString");
  const encrypt = t.mock.method(safeStorage, "encryptString");

  const status = await harness.status();
  assert.equal(status.connected, true);
  assert.equal(status.deviceId, LOCAL_DEVICE_ID);
  assert.deepEqual(harness.credential, { origin: harness.origin, token: LEGACY_TOKEN });
  assert.deepEqual(harness.record, {
    keyring: true, deviceId: LOCAL_DEVICE_ID, expiresAt: 0,
  });
  assert.equal(harness.issued.length, 0);
  assert.deepEqual(harness.credentials.calls.map((call) => call.operation), ["set"]);
  assert.equal(decrypt.mock.callCount(), 1);
  assert.equal(encrypt.mock.callCount(), 0);

  await harness.restart({ application: true });
  const restarted = await harness.status();
  assert.equal(restarted.connected, true);
  assert.equal(restarted.deviceId, LOCAL_DEVICE_ID);
  assert.equal(decrypt.mock.callCount(), 1);
  assert.deepEqual(harness.credentials.calls.map((call) => call.operation), ["set", "get"]);
  assert.equal(harness.issued.length, 0);
  assertNoSecrets(harness, status, restarted);
});

test("failed legacy migration preserves the encrypted record until a successful native write", async (t) => {
  for (const failure of ["basic_text", "unavailable", "decrypt", "set"]) {
    await t.test(failure, async (t) => {
      const safeStorage = createFakeSafeStorage();
      const harness = await createHarness(t, { safeStorage });
      const encrypted = seedLegacyCredentials(harness, safeStorage);
      let mock;
      if (failure === "basic_text") mock = t.mock.method(safeStorage, "getSelectedStorageBackend", () => "basic_text");
      if (failure === "unavailable") mock = t.mock.method(safeStorage, "isEncryptionAvailable", () => false);
      if (failure === "decrypt") mock = t.mock.method(safeStorage, "decryptString", () => { throw new Error("Decryption failed"); });
      if (failure === "set") harness.credentials.fail = "set";

      const status = await harness.status();
      assert.equal(status.connected, false);
      assert.match(status.lastError, /keyring|Decryption failed|Native credential storage/);
      assert.equal(harness.record.encrypted, encrypted);
      assert.equal(harness.record.keyring, undefined);
      assert.equal(harness.credentials.entries.size, 0);
      assert.equal(harness.requests.length, 0);
      const versions = await harness.service.handleRpc("bible.getVersions", []);
      assert.deepEqual(versions.map((version) => version.abbreviation), ["KJV"]);
      await assert.rejects(() => harness.configure({}), /keyring|Decryption failed|Native credential storage/);
      assert.equal(harness.record.encrypted, encrypted);

      mock?.mock.restore();
      harness.credentials.fail = null;
      await harness.configure({});
      const recovered = await harness.status();
      assert.equal(recovered.connected, true);
      assert.equal(recovered.lastError, undefined);
      assert.equal(harness.record.encrypted, undefined);
      assert.equal(harness.credential.token, LEGACY_TOKEN);
      assert.equal(harness.issued.length, 0);
      assertNoSecrets(harness, status, recovered);
    });
  }
});

test("native storage read/write failures keep local Bibles available and back off automatic enrollment", async (t) => {
  for (const operation of ["get", "set"]) {
    await t.test(operation, async (t) => {
      const clock = useClock(t);
      const harness = await createHarness(t);
      harness.credentials.fail = operation;
      const versions = await harness.service.handleRpc("bible.getVersions", []);
      assert.deepEqual(versions.map((version) => version.abbreviation), ["KJV"]);
      const status = await harness.status();
      assert.equal(status.connected, false);
      assert.equal(status.configured, false);
      assert.equal(status.lastError, NATIVE_STORAGE_ERROR);
      assert.equal(harness.credentials.entries.size, 0);
      assert.deepEqual(harness.record, {});
      assert.equal(harness.issued.length, operation === "get" ? 0 : 1);
      assert.ok(harness.requests.every((request) => request.path === "/v1/enroll"));
      const callsBeforeRetry = harness.credentials.calls.length;
      await harness.service.handleRpc("bible.getVersions", []);
      assert.equal(harness.credentials.calls.length, callsBeforeRetry);
      const passage = await harness.service.handleRpc("bible.getPassage", ["KJV", "John 3:16"]);
      assert.equal(passage.text, "Local KJV verse text");

      harness.credentials.fail = null;
      clock.now += 60_001;
      const recovered = await harness.status();
      assert.equal(recovered.connected, true);
      assert.equal(recovered.lastError, undefined);
      assert.equal(harness.credential.token, harness.issued.at(-1).accessToken);
      assertNoSecrets(harness, status, recovered, versions);
    });
  }
});

test("Worker enrollment failures surface sanitized errors and explicit retry bypasses backoff", async (t) => {
  for (const httpStatus of [429, 503]) {
    await t.test(`HTTP ${httpStatus}`, async (t) => {
      const harness = await createHarness(t);
      const secret = harness.workerEnv.DEVICE_TOKEN_SECRET;
      if (httpStatus === 429) {
        harness.workerEnv.ENROLLMENT_LIMITER = { async limit() { return { success: false }; } };
      } else {
        harness.workerEnv.DEVICE_TOKEN_SECRET = "";
        harness.workerEnv.EMS_DEVICES = "{}";
      }
      const status = await harness.status();
      assert.equal(status.connected, false);
      assert.equal(status.lastError, `Bible Worker enrollment failed (HTTP ${httpStatus}).`);
      assert.deepEqual(harness.requests.map((request) => [request.path, request.status]), [["/v1/enroll", httpStatus]]);
      assert.equal(harness.credentials.entries.size, 0);
      assert.deepEqual(harness.record, {});
      assert.deepEqual((await harness.service.handleRpc("bible.getVersions", [])).map((version) => version.abbreviation), ["KJV"]);
      assert.equal(harness.requests.length, 1);
      await assert.rejects(() => harness.configure({}), new RegExp(`HTTP ${httpStatus}`));
      assert.equal(harness.requests.length, 2);

      harness.workerEnv.DEVICE_TOKEN_SECRET = secret;
      harness.workerEnv.ENROLLMENT_LIMITER = { async limit() { return { success: true }; } };
      await harness.configure({});
      const recovered = await harness.status();
      assert.equal(recovered.connected, true);
      assert.equal(recovered.lastError, undefined);
      assert.equal(harness.issued.length, 1);
      assertNoSecrets(harness, status, recovered);
    });
  }
});

test("enrolled credentials survive missing translations and reconnect without another enrollment", async (t) => {
  const clock = useClock(t);
  const harness = await createHarness(t);
  harness.catalog[0].countries = [{ id: "GB" }];
  const status = await harness.status();
  assert.equal(status.connected, false);
  assert.equal(status.configured, true);
  assert.equal(status.lastError, "No translations enabled here.");
  assert.equal(harness.issued.length, 1);
  const credential = structuredClone(harness.credential);
  const record = structuredClone(harness.record);
  assert.equal(credential.token, harness.issued[0].accessToken);
  assert.deepEqual((await harness.service.handleRpc("bible.getVersions", [])).map((version) => version.abbreviation), ["KJV"]);

  harness.catalog[0].countries = [{ id: "US" }];
  clock.now += 60_001;
  const recovered = await harness.status();
  assert.equal(recovered.connected, true);
  assert.equal(recovered.lastError, undefined);
  assert.equal(recovered.versionCount, 1);
  assert.deepEqual(harness.credential, credential);
  assert.deepEqual(harness.record, record);
  assert.equal(harness.issued.length, 1);
  assert.deepEqual(harness.credentials.calls.map((call) => call.operation), ["get", "set", "get"]);
  assertNoSecrets(harness, status, recovered);
});

test("a pre-signature desktop token is replaced once and the new credential survives restart", async (t) => {
  const harness = await createHarness(t);
  const record = Buffer.alloc(56);
  Buffer.from(LOCAL_DEVICE_ID.replaceAll("-", ""), "hex").copy(record);
  record.writeBigUInt64BE(BigInt(Math.floor((Date.now() + DAY) / 1000)), 16);
  const token = "ems2_" + record.toString("base64url");
  harness.settingsState[WEB_BIBLE_SETTINGS_KEY].deviceId = LOCAL_DEVICE_ID;
  Object.assign(harness.record, { keyring: true, deviceId: LOCAL_DEVICE_ID, expiresAt: Date.now() + DAY });
  harness.credentials.entries.set("apibible:" + LOCAL_DEVICE_ID, { origin: harness.origin, token });

  assert.equal((await harness.status()).connected, true);
  assert.equal(harness.requests[0].status, 401);
  assert.match(harness.credential.token, /^ems3_/);
  const upgraded = harness.credential.token;
  await harness.restart({ application: true });
  assert.equal((await harness.status()).connected, true);
  assert.equal(harness.issued.length, 1);
  assert.equal(harness.credential.token, upgraded);
});

test("a country change during active use re-enrolls once and retries the read", async (t) => {
  const harness = await createHarness(t);
  harness.catalog[0].countries.push({ id: "GB" });
  assert.equal((await harness.status()).connected, true);
  const child = harness.webClient.child;
  const version = "apibible." + harness.catalog[0].id;
  harness.cf.country = "GB";
  const read = () => harness.service.handleRpc("bible.getBookInfo", [version, "John"]);
  assert.deepEqual(await Promise.all([read(), read()]), [3, 3]);
  assert.equal(harness.issued.length, 2);
  assert.equal(harness.issued[1].deviceId, harness.issued[0].deviceId);
  assert.equal(harness.credential.token, harness.issued[1].accessToken);
  assert.ok(harness.requests.some(r => r.path === "/v1/books" && r.status === 401));

  // A metadata refresh can also be the first network request after travel.
  await harness.service.purgeProviderCache();
  harness.cf.country = "US";
  await harness.service.handleRpc("bible.getVersions", []);
  await harness.service.waitForWebVersions();
  const versions = await harness.service.handleRpc("bible.getVersions", []);
  assert.ok(versions.some(v => v.abbreviation === version));
  assert.equal(harness.issued.length, 3);
  assert.equal(harness.credential.token, harness.issued[2].accessToken);
  assert.equal(harness.webClient.child, child);
  assertNoSecrets(harness, versions);
});

test("a country change on a view replaces the credential without replaying the old receipt", async t => {
  const harness = await createHarness(t);
  const usOnly = "de4e12af7f28f599-02";
  harness.catalog.push({ ...harness.catalog[0], id: usOnly, countries: [{ id: "US" }] });
  harness.catalog[0].countries.push({ id: "GB" });
  const version = "apibible." + harness.catalog[0].id;
  const read = () => harness.service.handleRpc("bible.getPassage", [version, "John 3:16"]);
  const report = passage => harness.service.reportUsage({ version, viewId: passage.attribution.viewId });
  await harness.service.handleRpc("bible.getVersions", []);
  await harness.service.waitForWebVersions();
  assert.ok(harness.service.allowedAttributionUrls.has("apibible." + usOnly));
  const passage = await read();
  harness.cf.country = "GB";
  assert.equal((await report(passage)).accepted, false);
  assert.equal(harness.issued.length, 2);
  assert.equal(harness.service.allowedAttributionUrls.has("apibible." + usOnly), false);
  assert.equal((await harness.status()).pendingViews, 0);
  assert.deepEqual(harness.requests.filter(r => r.path === "/v1/view").map(r => r.status), [401]);
  assert.equal(harness.queuedViews.length, 0);
  assert.equal((await report(await read())).accepted, true);
  assert.deepEqual(harness.queuedViews.map(v => v.dId), [harness.issued[1].deviceId]);
});

test("travel recovery stops if the new credential is also rejected", async (t) => {
  const harness = await createHarness(t);
  assert.equal((await harness.status()).connected, true);
  // The network changes again between enrollment and the versions probe.
  Object.defineProperty(harness.cf, "country", { get: () => harness.issued.length === 1 ? "GB" : "US" });
  const version = "apibible." + harness.catalog[0].id;
  await assert.rejects(harness.service.handleRpc("bible.getBookInfo", [version, "John"]), { code: -32001 });
  assert.equal(harness.issued.length, 2);
  assert.equal(harness.requests.at(-1).status, 401);
});

test("an unknown country blocks enrollment without blaming the signature", async (t) => {
  const harness = await createHarness(t);
  harness.cf.country = "XX";
  const status = await harness.status();
  assert.equal(status.lastError, "Enrollment requires a known country.");
  assert.equal(harness.issued.length, 0);
  assert.equal(harness.handshakes.length, 0);
});

test("a rejected static credential never triggers public enrollment on a read", async (t) => {
  const safeStorage = createFakeSafeStorage();
  const harness = await createHarness(t, { safeStorage });
  seedLegacyCredentials(harness, safeStorage);
  assert.equal((await harness.status()).connected, true);
  delete harness.workerEnv.EMS_DEVICES;
  const version = "apibible." + harness.catalog[0].id;
  await assert.rejects(harness.service.handleRpc("bible.getBookInfo", [version, "John"]), { code: -32001 });
  assert.equal((await harness.status()).connected, false);
  assert.equal(harness.credential.token, LEGACY_TOKEN);
  assert.equal(harness.issued.length, 0);
});

test("signed credentials renew, expire, and recover from Worker signing-key rotation", async (t) => {
  for (const scenario of ["renewal", "expired", "rejected renewal", "rotation on restart"]) {
    await t.test(scenario, async (t) => {
      const clock = useClock(t);
      const harness = await createHarness(t);
      assert.equal((await harness.status()).connected, true);
      const initial = harness.issued[0];
      const localId = harness.localId;
      const previousChild = harness.webClient.child;
      if (scenario === "expired") clock.now = initial.expiresAt;
      else if (scenario !== "rotation on restart") clock.now = initial.expiresAt - 4 * 60_000;
      if (scenario.includes("rotation") || scenario === "rejected renewal") {
        harness.workerEnv.DEVICE_TOKEN_SECRET += "-rotated";
      }
      if (scenario === "rotation on restart") await harness.restart();

      await harness.service.handleRpc("bible.getVersions", []);
      await harness.service.waitForWebVersions();
      const versions = await harness.service.handleRpc("bible.getVersions", []);
      assert.deepEqual(versions.map((version) => version.abbreviation), ["KJV", "apibible.a556c5305ee15c3f-01"]);
      const status = await harness.status();
      assert.equal(status.connected, true);
      assert.equal(status.lastError, undefined);
      assert.equal(harness.issued.length, 2);
      const renewed = harness.issued[1];
      assert.notEqual(renewed.accessToken, initial.accessToken);
      assert.equal(renewed.expiresAt, Math.floor(clock.now / 1000) * 1000 + DAY);
      assert.equal(harness.localId, localId);
      assert.equal(status.deviceId, renewed.deviceId);
      assert.equal(harness.credential.token, renewed.accessToken);
      assert.deepEqual(harness.record, {
        keyring: true, deviceId: renewed.deviceId, expiresAt: renewed.expiresAt,
      });
      const enrollments = harness.requests.filter((request) => request.path === "/v1/enroll").slice(1);
      if (scenario === "renewal") {
        assert.equal(renewed.deviceId, initial.deviceId);
        assert.ok(renewed.expiresAt > initial.expiresAt);
        assert.deepEqual(enrollments, [{
          path: "/v1/enroll", authorization: `Bearer ${initial.accessToken}`, deviceId: initial.deviceId, status: 200,
        }]);
      } else {
        assert.equal(renewed.deviceId, initial.deviceId);
        assert.deepEqual(enrollments.at(-1), {
          path: "/v1/enroll", authorization: null, deviceId: null, status: 200,
        });
        if (scenario === "rejected renewal") {
          assert.equal(enrollments.length, 2);
          assert.deepEqual(enrollments[0], {
            path: "/v1/enroll", authorization: `Bearer ${initial.accessToken}`, deviceId: initial.deviceId, status: 401,
          });
        } else {
          assert.equal(enrollments.length, 1);
        }
        if (scenario === "rotation on restart") {
          assert.notEqual(harness.webClient.child, previousChild);
          assert.ok(harness.requests.some((request) => request.path === "/v1/versions" && request.status === 401));
        }
      }
      assert.equal(harness.credentials.calls.filter((call) => call.operation === "set").length, 2);
      assertNoSecrets(harness, status, versions);
    });
  }
});

test("a failed renewal preserves saved credentials and does not fall back to anonymous enrollment on 429", async (t) => {
  const clock = useClock(t);
  const harness = await createHarness(t);
  await harness.status();
  const initial = harness.issued[0];
  const credential = structuredClone(harness.credential);
  const record = structuredClone(harness.record);
  clock.now = initial.expiresAt - 4 * 60_000;
  harness.workerEnv.ENROLLMENT_LIMITER = { async limit() { return { success: false }; } };

  const status = await harness.status();
  assert.equal(status.connected, false);
  assert.match(status.lastError, /HTTP 429/);
  assert.deepEqual(harness.credential, credential);
  assert.deepEqual(harness.record, record);
  assert.deepEqual(harness.requests.filter((request) => request.path === "/v1/enroll").slice(1), [{
    path: "/v1/enroll", authorization: `Bearer ${initial.accessToken}`, deviceId: initial.deviceId, status: 429,
  }]);
  await harness.status();
  assert.equal(harness.requests.filter((request) => request.path === "/v1/enroll").length, 2);

  harness.workerEnv.ENROLLMENT_LIMITER = { async limit() { return { success: true }; } };
  await harness.configure({});
  assert.equal((await harness.status()).connected, true);
  assert.equal(harness.issued[1].deviceId, initial.deviceId);
  assertNoSecrets(harness, status);
});

test("disabled providers stay disabled across sidecar and application restarts until explicitly enabled", async (t) => {
  const harness = await createHarness(t);
  await harness.status();
  const initial = harness.issued[0];
  const localId = harness.localId;
  await harness.restart({ application: true });
  assert.equal((await harness.status()).connected, true);
  assert.equal(harness.issued.length, 1);
  assert.equal(harness.credential.token, initial.accessToken);

  await harness.configure(null);
  assert.equal(harness.credentials.entries.size, 0);
  assert.deepEqual(harness.record, { disabled: true });
  assert.equal(harness.credentials.calls.at(-1).operation, "delete");
  const callsBeforeRestart = harness.credentials.calls.length;
  const requestsBeforeRestart = harness.requests.length;
  for (const application of [false, true]) {
    await harness.restart({ application });
    const status = await harness.status();
    assert.equal(status.connected, false);
    assert.equal(status.configured, false);
    assert.equal(status.disabled, true);
    assert.equal(status.lastError, undefined);
    assert.deepEqual((await harness.service.handleRpc("bible.getVersions", [])).map((version) => version.abbreviation), ["KJV"]);
    assert.equal(harness.credentials.calls.length, callsBeforeRestart);
    assert.equal(harness.requests.length, requestsBeforeRestart);
    assert.equal(harness.localId, localId);
  }

  await harness.configure({});
  const enabled = await harness.status();
  assert.equal(enabled.connected, true);
  assert.equal(enabled.disabled, false);
  assert.equal(harness.issued.length, 2);
  assert.equal(enabled.deviceId, initial.deviceId);
  assert.equal(harness.localId, localId);
  assertNoSecrets(harness, enabled);
});

test("failed native credential deletion does not mark the provider disabled or erase its record", async (t) => {
  const harness = await createHarness(t);
  await harness.status();
  const record = structuredClone(harness.record);
  const credential = structuredClone(harness.credential);
  harness.credentials.fail = "delete";
  await assert.rejects(() => harness.configure(null), /Native credential storage/);
  assert.deepEqual(harness.record, record);
  assert.deepEqual(harness.credential, credential);
  const status = await harness.status();
  assert.equal(status.connected, true);
  assert.equal(status.disabled, false);
  harness.credentials.fail = null;
  await harness.configure(null);
  assert.equal(harness.credentials.entries.size, 0);
  assert.equal(harness.record.disabled, true);
  assertNoSecrets(harness, status);
});

test(".emproj project persistence stores reference-only metadata and never leaks API.Bible Scripture text", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-web-bible-emproj-"));
  const projectPath = path.join(root, "service.emproj");
  const secretVerseText = "UNIQUE_COPYRIGHTED_CSB_VERSE_TEXT_DO_NOT_PERSIST";
  try {
    await saveEmprojSnapshot(projectPath, {
      project: { name: "Sunday Service" },
      mediaQueue: [
        {
          id: "cue-web-bible-1",
          type: "bible",
          path: "bible://apibible.a556c5305ee15c3f-01%3AJohn%203%3A16",
          name: "John 3:16 CSB",
          bible: {
            version: "apibible.a556c5305ee15c3f-01",
            reference: "John 3:16",
            book: "John",
            bookAbbreviation: "Jhn",
            chapter: 3,
            verse: 16,
            selectedVerses: [16],
            text: secretVerseText,
            verseRows: [{ verse: 16, verseNumber: 16, text: secretVerseText }],
            attribution: {
              abbreviation: "CSB",
              shortText: "CSB © 2017 Holman",
              viewId: "secret-view-id-not-persisted",
            },
          },
        },
      ],
    });

    const rawBytes = await readFile(projectPath);
    assert.ok(!rawBytes.includes(Buffer.from(secretVerseText, "utf8")));
    assert.ok(!rawBytes.includes(Buffer.from("secret-view-id-not-persisted", "utf8")));

    const loaded = await loadEmprojSnapshot(projectPath);
    const item = loaded.mediaQueue[0];
    assert.equal(item.type, "bible");
    assert.equal(item.bible.version, "apibible.a556c5305ee15c3f-01");
    assert.equal(item.bible.reference, "John 3:16");
    assert.equal(item.bible.text, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("subscription changes gate a warm chapter, purge displays and preserve local Bibles", async t => {
  const { service, requests, settingsState, status, webClient } = await createHarness(t);
  const allowed = service.getWebBibleGrant;
  const deny = async () => { throw Object.assign(new Error("Subscription required"), { code: -32003 }); };
  let cleared = 0;
  service.onCachePurge = () => { cleared++; return { operator: true, remote: true, live: true }; };
  const read = () => service.handleRpc("bible.getPassage", ["apibible.a556c5305ee15c3f-01", "John 3:16"]);
  const versions = () => service.handleRpc("bible.getVersions");
  service.getWebBibleGrant = deny;
  assert.deepEqual((await versions()).map(v => v.abbreviation), ["KJV"]);
  assert.equal(requests.length, 0);
  service.getWebBibleGrant = allowed;
  await service.accountChanged(true);
  await versions();
  await service.waitForWebVersions();
  assert.equal((await versions()).length, 2);
  await read();
  assert.equal((await status()).cacheEntries, 1);
  assert.ok(!JSON.stringify(settingsState).includes("test-access"));
  service.getWebBibleGrant = deny;
  await assert.rejects(read, /Subscription required/);
  assert.equal(cleared, 1);
  assert.equal(webClient.child, null);
  assert.deepEqual((await versions()).map(v => v.abbreviation), ["KJV"]);
  service.getWebBibleGrant = allowed;
  await service.accountChanged(true);
  await versions();
  await service.waitForWebVersions();
  assert.equal((await versions()).length, 2, "a returning subscriber reconnects with the saved device ID");
  await service.accountChanged(false);
  assert.equal(cleared, 2);
  assert.equal(webClient.child, null);
});

test("account device listing, self-removal, and remote removal (-32004) work end to end", async (t) => {
  const harness = await createHarness(t);
  let purged = 0;
  harness.service.onCachePurge = () => { purged++; return { operator: true, remote: true, live: true }; };
  assert.equal((await harness.status()).connected, true);
  const initial = harness.issued[0];

  const listed = await harness.service.handleRpc("bible.devices.list", ["apibible"], OPERATOR);
  assert.equal(listed.seats, 3);
  assert.equal(listed.devices.length, 1);
  assert.equal(listed.devices[0].deviceId, initial.deviceId);
  assert.equal(listed.devices[0].current, true);
  assert.ok(!JSON.stringify(listed).includes(installation.keyId));

  // Self-removal disconnects, deletes credential, disables auto-reconnect, and purges cache.
  const removed = await harness.service.handleRpc("bible.devices.remove", ["apibible", initial.deviceId], OPERATOR);
  assert.equal(removed.removedCurrent, true);
  assert.equal(harness.credentials.entries.size, 0);
  assert.equal(harness.record.disabled, true);
  assert.equal(purged, 1);
  assert.equal((await harness.status()).connected, false);

  // Attempting to reconnect the removed key is rejected by the Worker even when a seat is free.
  await assert.rejects(
    () => harness.configure({}),
    /This computer was removed from your EMS account\./,
  );
  assert.equal(harness.issued.length, 1);

  // Remote removal in a separate account triggers -32004 on next read, disables without auto-re-enroll, and blocks reconnect.
  const remoteHarness = await createHarness(t);
  assert.equal((await remoteHarness.status()).connected, true);
  const enrolled = remoteHarness.issued[0];
  const registry = remoteHarness.workerEnv.ACCOUNT_DEVICES.getByName("user_test");
  await registry.remove(enrolled.deviceId, "other-key", 3, 2, Date.now());
  const version = "apibible." + remoteHarness.catalog[0].id;
  await assert.rejects(
    () => remoteHarness.service.handleRpc("bible.getBookInfo", [version, "John"]),
    { code: -32004 },
  );
  assert.equal(remoteHarness.credentials.entries.size, 0);
  assert.equal(remoteHarness.record.disabled, true);
  assert.equal(remoteHarness.issued.length, 1, "remote removal must not silently re-enroll");
  assert.equal((await remoteHarness.status()).connected, false);
  await assert.rejects(
    () => remoteHarness.configure({}),
    /This computer was removed from your EMS account\./,
  );
});

test("removal during renewal or startup clears the saved credential and displays exactly once", async t => {
  for (const path of ["renewal", "startup"]) {
    await t.test(path, async t => {
      const clock = useClock(t);
      const h = await createHarness(t);
      const { deviceId } = await h.status();
      if (path === "renewal") {
        // Start a fresh display window shortly before the 24-hour token expires.
        clock.now = h.record.expiresAt - 60 * 60_000;
        await h.service.handleRpc("bible.getVersions");
        await h.service.waitForWebVersions();
      }
      const purges = [];
      h.service.logPurge = entry => purges.push(entry.reason);
      await h.workerEnv.ACCOUNT_DEVICES.getByName("user_test").remove(deviceId, "other", 3, 2, clock.now);
      if (path === "renewal") clock.now = h.record.expiresAt - 60_000;
      else await h.restart();
      const [status] = await Promise.all([h.status(), h.service.getVersions()]);
      assert.equal(status.connected, false);
      assert.match(status.lastError, /computer was removed/);
      assert.equal(h.record.disabled, true);
      assert.equal(h.credentials.entries.size, 0);
      assert.deepEqual(purges, ["removed"]);
      assert.equal(h.credentials.calls.filter(c => c.operation === "delete").length, 1);
      await h.status();
      assert.equal(h.issued.length, 1);
    });
  }
});

test("a seat downgrade evicts cached data and freeing a seat reconnects a saved provider", async t => {
  const h = await createHarness(t);
  const purges = [];
  h.service.logPurge = entry => purges.push(entry.reason);
  const { deviceId } = await h.status();
  const other = await h.workerEnv.ACCOUNT_DEVICES.getByName("user_test").enroll("other", "CA", 3, Date.now() + 1000);
  h.workerEnv.DEFAULT_ACCOUNT_SEATS = 1;
  const version = "apibible." + h.catalog[0].id;
  await assert.rejects(h.service.handleRpc("bible.getBookInfo", [version, "John"]), { code: -32005 });
  assert.deepEqual(purges, ["seat-limit"]);
  assert.equal((await h.status()).connected, false);
  assert.equal(h.record.deviceId, deviceId);
  assert.equal(h.credential.token, h.issued[0].accessToken);
  await h.service.handleRpc("bible.devices.remove", ["apibible", other.deviceId], OPERATOR);
  assert.equal((await h.status()).connected, true);
  assert.equal(h.issued.length, 1);
});

test("late and duplicate removal errors cannot disconnect a replacement credential or purge twice", async t => {
  const h = await createHarness(t);
  const purges = [];
  h.service.logPurge = entry => purges.push(entry.reason);
  const { deviceId } = await h.status();
  const provider = h.service.providers.get("apibible");
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const obsolete = h.service.withCredentialRecovery(provider, () => {
    started.resolve();
    return pending.promise;
  });
  await started.promise;
  await h.configure({});
  const removed = Object.assign(new Error("This computer was removed from your EMS account."), { code: -32004 });
  pending.reject(removed);
  await assert.rejects(obsolete, { code: -32004 });
  assert.equal(h.record.deviceId, deviceId);
  assert.equal((await h.status()).connected, true);
  assert.deepEqual(purges, []);

  const bothReading = Promise.withResolvers();
  let readers = 0;
  const fail = () => h.service.withCredentialRecovery(provider, async () => {
    if (++readers === 2) bothReading.resolve();
    await bothReading.promise;
    throw removed;
  });
  await Promise.all([assert.rejects(fail(), { code: -32004 }), assert.rejects(fail(), { code: -32004 })]);
  assert.equal(h.credentials.calls.filter(c => c.operation === "delete").length, 1);
  assert.deepEqual(purges, ["removed"]);
});

test("a queued device removal cannot follow the operator into a different account", async t => {
  const h = await createHarness(t);
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  t.mock.method(h.webClient, "ready", async () => { started.resolve(); await waiting.promise; });
  const remove = () => h.service.handleRpc("bible.devices.remove", ["apibible", LOCAL_DEVICE_ID], OPERATOR);
  await assert.rejects(h.service.handleRpc("bible.devices.remove", ["apibible", LOCAL_DEVICE_ID]), /operator window/);
  const pending = remove();
  await started.promise;
  await h.service.accountChanged(false);
  await h.service.accountChanged(true);
  waiting.resolve();
  await assert.rejects(pending, /account changed/);
  assert.equal(h.requests.length, 0);
});

test("a delayed translation preference write cannot restore a removed computer", async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const settings = {
    [WEB_BIBLE_SETTINGS_KEY]: {
      deviceId: LOCAL_DEVICE_ID,
      providers: { apibible: { keyring: true, deviceId: LOCAL_DEVICE_ID } },
    },
  };
  const service = new BibleService({
    readSettings: () => settings,
    writeSettings: async patch => {
      if (patch[WEB_BIBLE_SETTINGS_KEY].disabledVersions && !patch[WEB_BIBLE_SETTINGS_KEY].providers.apibible.disabled) {
        started.resolve();
        await release.promise;
      }
      Object.assign(settings, patch);
    },
    getWebBibleGrant: async () => ({ token: "test-access" }),
    onCachePurge: () => ({ operator: true, remote: true, live: true }),
    webBibleRpcClient: {
      isAvailable: () => true,
      ready: async () => true,
      call: async method => {
        if (method === "webBible.removeDevice") return { removed: true, removedCurrent: true, devices: [] };
        if (method === "bible.getVersions") return ["ASV", "KJV"].map(abbreviation => ({ abbreviation, provider: "apibible" }));
        return {};
      },
    },
  });
  const visibility = service.setVersionsEnabled({ versions: ["ASV"], enabled: false });
  await started.promise;
  const removal = service.removeAccountDevice("apibible", LOCAL_DEVICE_ID);
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await Promise.all([visibility, removal]);
  assert.deepEqual(settings[WEB_BIBLE_SETTINGS_KEY].disabledVersions, ["ASV"]);
  assert.equal(settings[WEB_BIBLE_SETTINGS_KEY].providers.apibible.disabled, true);
  service.close();
});

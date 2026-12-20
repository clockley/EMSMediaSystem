import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { WebBibleRpcClient } from "../../../src/main-process/web_bible_rpc_client.mjs";
import { newInstallation, signRequest } from "../../../tests/helpers/bible-signatures.mjs";
import { challengeFrom, solve } from "./altcha-client.mjs";
import { workCost } from "../src/altcha.mjs";

async function localWorker(t, { outboundService, entry = "../src/worker.mjs", bindings } = {}) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
  });
  const worker = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: "2026-12-16", modules: true, script: bundle.outputFiles[0].text,
    bindings: {
      DEVICE_TOKEN_SECRET: randomBytes(32).toString("hex"), API_BIBLE_KEY: "test-only", DEV_COUNTRY: "US",
      ...bindings,
    },
    durableObjects: { REQUEST_NONCES: { className: "RequestNonces", useSQLite: true } },
    queueProducers: { VIEWS: "test-views" },
    ratelimits: {
      ...Object.fromEntries(["LIMITER", "SEARCH_LIMITER", "IP_LIMITER", "ENROLLMENT_LIMITER"]
        .map((name, i) => [name, { namespace_id: String(4301 + i), simple: { limit: 120, period: 60 } }])),
      ENROLLMENT_PRESSURE: { namespace_id: "4305", simple: { limit: 1, period: 60 } },
    },
    outboundService: outboundService ?? (() => Response.json({ data: [{
      id: "a556c5305ee15c3f-01", type: "text", abbreviation: "CSB", name: "Christian Standard Bible",
      language: { name: "English" }, countries: [{ id: "US" }], copyright: "Test notice",
    }] })),
  }));
  t.after(() => worker.dispose());
  return {
    worker,
    origin: (await worker.ready).origin,
    send: req => worker.dispatchFetch(req.url, { method: "POST", headers: req.headers, body: "{}" }),
  };
}

async function signed(key, operation, credential, solution) {
  return signRequest(new Request("https://bible-api.ems.church/v1/" + operation, {
    method: "POST", body: "{}", headers: {
      "Content-Type": "application/json",
      ...(credential && { "X-EMS-Device": credential.deviceId, Authorization: "Bearer " + credential.accessToken }),
      ...(solution && { "X-EMS-Altcha": solution }),
    },
  }), key);
}

const day = 24 * 60 * 60_000;
const snapshot = async stub => JSON.parse(await stub.snapshot());

test("pruning preserves live rows, then 24 hours idle removes all storage for only that key", async t => {
  const { worker } = await localWorker(t, { entry: "./nonce-clock-worker.mjs" });
  const ns = await worker.getDurableObjectNamespace("REQUEST_NONCES");
  const first = ns.getByName("first");
  const other = ns.getByName("other");
  const start = Date.now();
  const ticket = { id: "proof", cost: 150, expiresAt: start + 120_000 };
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
  const expired = { id: "enrollment", cost: 4000, expiresAt: returning };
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
  const { alarm } = await snapshot(stub);
  await stub.runAt(alarm);
  assert.deepEqual(await snapshot(stub), { alarm: alarm + day, idleUntil: alarm + day, rows: [0, 0] });
  await stub.runAt(alarm + day);
  assert.deepEqual(await snapshot(stub), { alarm: null, idleUntil: null, rows: [] });
  await read();
});

test("published .NET sidecar enrolls, loads versions and renews against the local Worker", async t => {
  const { origin } = await localWorker(t);
  const devRoot = fileURLToPath(new URL("../../../derived/", import.meta.url));
  const client = new WebBibleRpcClient({ devRoot, allowLoopbackHttp: true });
  t.after(() => client.close());
  const { deviceId, token } = await client.call("webBible.enrollProvider", ["apibible", { origin }]);
  const auth = { origin, deviceId, token };
  const status = await client.call("webBible.configureProvider", ["apibible", auth]);
  assert.equal(status.connected, true);
  const [version] = await client.call("bible.getVersions", []);
  assert.equal(version.attribution.abbreviation, "CSB");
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

test("Workers SQLite prevents concurrent proof reuse even with different signed request IDs", async t => {
  const { send, worker } = await localWorker(t);
  const installation = newInstallation();
  const enroll = (proof, credential) => signed(installation, "enroll", credential, proof);
  const challenge = await send(await enroll());
  assert.equal(challenge.status, 428);
  assert.equal(challengeFrom(challenge).parameters.keySignature, undefined);
  assert.equal(challengeFrom(challenge).parameters.cost, workCost("enroll", 0));
  const proof = await solve(challenge);
  const other = await send(await signed(newInstallation(), "enroll", null, proof));
  assert.equal(other.status, 428, "a proof cannot be transferred to another installation");
  assert.equal(challengeFrom(other).parameters.cost, 8000, "additional keys share IP enrollment pressure");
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
  assert.equal((await renewed.json()).deviceId, credential.deviceId);
  assert.equal((await send(renewal)).status, 409);
});

test("a stockpiled proof below the current difficulty is replaced before serving content", async t => {
  const { send } = await localWorker(t);
  const key = newInstallation();
  const start = await send(await signed(key, "enroll"));
  const enrolled = await send(await signed(key, "enroll", null, await solve(start)));
  assert.equal(enrolled.status, 200);
  const credential = await enrolled.json();
  const saved = await solve(enrolled);
  const versions = async proof => send(await signed(key, "versions", credential, proof));
  for (let count = 1; count < 15; count++) {
    const request = await versions();
    assert.equal(challengeFrom(request).parameters.cost, workCost("versions", 0));
    const result = await versions(await solve(request));
    assert.equal(result.status, 200);
  }
  const retry = await versions(saved);
  assert.equal(retry.status, 428);
  assert.equal(challengeFrom(retry).parameters.cost, workCost("versions", 0) * 2);
  assert.equal((await versions(await solve(retry))).status, 200);
  assert.deepEqual([14, 15, 30, 60, 1000].map(n => workCost("search", n)), [800, 1600, 3200, 6400, 6400]);
});

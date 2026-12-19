import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { WebBibleRpcClient } from "../../../src/main-process/web_bible_rpc_client.mjs";
import { newInstallation, signRequest } from "../../../tests/helpers/bible-signatures.mjs";
import { challengeFrom, solve } from "./altcha-client.mjs";
import { workCost } from "../src/altcha.mjs";

async function localWorker(t, outboundService) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../src/worker.mjs", import.meta.url))],
    bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
  });
  const worker = new Miniflare({
    // Match the local runtime bundled with this project's pinned Wrangler.
    compatibilityDate: "2026-07-01", modules: true, script: bundle.outputFiles[0].text,
    bindings: { DEVICE_TOKEN_SECRET: randomBytes(32).toString("hex"), API_BIBLE_KEY: "test-only", DEV_COUNTRY: "US" },
    durableObjects: { REQUEST_NONCES: { className: "RequestNonces", useSQLite: true } },
    queueProducers: { VIEWS: "test-views" },
    ratelimits: {
      ...Object.fromEntries(["IP_LIMITER", "ENROLLMENT_LIMITER", "LIMITER", "SEARCH_LIMITER"]
        .map(name => [name, { simple: { limit: 120, period: 60 } }])),
      ENROLLMENT_PRESSURE: { simple: { limit: 1, period: 60 } },
    },
    outboundService: outboundService ?? (() => Response.json({ data: [{
      id: "a556c5305ee15c3f-01", type: "text", abbreviation: "CSB", name: "Christian Standard Bible",
      language: { name: "English" }, countries: [{ id: "US" }], copyright: "Test notice",
    }] })),
  });
  t.after(() => worker.dispose());
  return {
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
  const { send } = await localWorker(t, () => {
    fetches++;
    return Response.json({ data: catalog });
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
  const { send } = await localWorker(t);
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
  const pair = await Promise.all([await enroll(proof), await enroll(proof)].map(send));
  assert.deepEqual(pair.map(response => response.status).sort(), [200, 409]);
  const result = pair.find(response => response.ok);
  const credential = await result.json();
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

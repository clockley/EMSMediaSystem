import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebBibleRpcClient } from "../../../src/main-process/web_bible_rpc_client.mjs";

const devRoot = fileURLToPath(new URL("../../../derived/", import.meta.url));
const deviceId = "123e4567-e89b-42d3-a456-426614174000";
const token = "LegacySecretThatMustNeverAppearInErrors1234";
const privateText = "PrivateServerDetailsMustNotAppearInErrors";

function rejects(code) {
  return (error) => {
    assert.equal(error.code, code);
    for (const secret of [deviceId, token, privateText]) assert.ok(!error.message.includes(secret));
    return true;
  };
}

async function setup(t) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ path: req.url, headers: req.headers, body });
    const reply = state.reply(req.url, body);
    res.writeHead(reply.status ?? 200, { "Content-Type": "application/json", ...reply.headers });
    if (reply.chunked) res.write("");
    res.end(reply.raw ?? JSON.stringify(reply.data));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new WebBibleRpcClient({ devRoot, allowLoopbackHttp: true });
  t.after(() => {
    client.close();
    server.close();
    server.closeAllConnections();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (method, ...args) => client.call(method, args);
  const state = { call, requests, origin, enroll: (options = { origin }) => call("webBible.enrollProvider", "apibible", options) };
  return state;
}

test("stdio fails closed without a profile, redacts errors and continues after malformed JSON", () => {
  const client = new WebBibleRpcClient({ devRoot });
  const lines = ["get", "set", "delete"].map((op, id) => JSON.stringify({
    method: `webBible.credentials.${op}`, id,
    params: ["apibible", deviceId, ...(op === "set" ? [{ origin: "https://ems.church", token }] : [])],
  }));
  lines.push("", `{"token":"${token}"`, JSON.stringify({ id: "ok", method: "bible.ready" }));
  const result = spawnSync(client.binaryPath(), [], {
    env: { ...process.env, EMS_BIBLE_PROFILE_DIR: "" }, encoding: "utf8", input: lines.join("\r\n"),
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.ok(!result.stdout.includes(token));
  const responses = result.stdout.trim().split("\n").map(JSON.parse);
  assert.deepEqual(responses.map(r => r.error?.code), [-32000, -32000, -32000, -32700, undefined]);
  assert.deepEqual(responses.at(-1), { jsonrpc: "2.0", id: "ok", result: { ready: true } });
});

test("invalid Unicode IDs and oversized lines cannot crash the sidecar or desynchronize subsequent requests", () => {
  const client = new WebBibleRpcClient({ devRoot });
  const ready = id => JSON.stringify({ id, method: "bible.ready" });
  const result = spawnSync(client.binaryPath(), [], {
    encoding: "utf8",
    input: [ready("\ud800"), ready(1), ready({ bad: true }), ready("x".repeat(1024 * 1024)), ready(2)].join("\n"),
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const replies = result.stdout.trim().split("\n").map(JSON.parse);
  assert.deepEqual(replies.map(r => r.id), [null, 1, null, null, 2]);
  assert.deepEqual(replies.map(r => r.error?.code ?? r.result.ready), [-32600, true, -32600, -32600, true]);
});

test("sidecar bounds challenge parameters and signs at most two retries", async t => {
  const h = await setup(t);
  const challenge = (overrides = {}, scope = "enroll") => {
    const signature = h.requests.at(-1).headers["signature-input"];
    const keyId = /keyid="([^"]+)"/.exec(signature)[1];
    const parameters = {
      algorithm: "PBKDF2/SHA-256", keyPrefix: "000", keyLength: 32, cost: 32,
      salt: "1".repeat(32), nonce: "2".repeat(32), expiresAt: Math.floor(Date.now() / 1000) + 120,
      data: { keyId, scope, device: scope === "enroll" ? "" : deviceId }, ...overrides,
    };
    return Buffer.from(JSON.stringify({ parameters, signature: "3".repeat(64) })).toString("base64");
  };
  const reject = encoded => ({ status: 428, headers: { "X-EMS-Altcha-Challenge": encoded }, raw: privateText });
  for (const bad of [
    () => "not-base64", () => "A".repeat(1600), () => challenge({ cost: 8001 }),
    ...[150, 300, 400, 600, 800, 1200, 1600, 3200, 4000, 6400, 8000].map(cost =>
      () => challenge({ cost, keyPrefix: "00" })),
    () => challenge({ expiresAt: 1 }), () => challenge({ keyLength: 99999999 }),
    () => challenge({ algorithm: "unknown" }), () => challenge({ keyPrefix: "00000000" }),
    () => challenge({ keyPrefix: null }), () => challenge({ keyPrefix: "00" }),
    () => challenge({ cost: 32, keyPrefix: "0" }), () => challenge({ cost: 32, keyPrefix: "00a" }),
    () => challenge({ cost: 32, keyPrefix: "00000" }), () => challenge({ cost: 32, keyPrefix: ["00"] }),
    () => challenge({ cost: 8000, keyPrefix: "0000" }), () => challenge({ cost: 150, keyPrefix: "000" }),
    () => challenge({ cost: 31, keyPrefix: "000" }), () => challenge({ cost: 33, keyPrefix: "00" }),
    () => challenge({ data: { keyId: "another", scope: "enroll", device: "" } }),
  ]) {
    const before = h.requests.length;
    h.reply = () => reject(bad());
    await assert.rejects(h.enroll(), rejects(-32000));
    assert.equal(h.requests.length, before + 1, "invalid challenge cannot trigger a retry");
  }
  h.requests.length = 0;
  h.reply = () => reject(challenge({ keyPrefix: "000" }, "renew"));
  await assert.rejects(h.enroll({ origin: h.origin, deviceId, token }), rejects(-32000));
  assert.equal(h.requests.length, 1, "renewal rejects the enrollment-only prefix");

  h.requests.length = 0;
  h.reply = () => reject(challenge());
  await assert.rejects(h.enroll(), rejects(-32000));
  assert.equal(h.requests.length, 3);
  const headers = h.requests.map(r => r.headers);
  assert.equal(headers[0]["x-ems-altcha"], undefined);
  assert.ok(headers.slice(1).every(h => h["x-ems-altcha"] && h["signature-input"].includes('"x-ems-altcha"')));
  assert.equal(new Set(headers.map(h => h["signature-input"])).size, 3);
  assert.deepEqual(await h.call("bible.ready"), { ready: true });
});

test("enrollment and renewal send only the intended headers and do not configure a connection", async t => {
  const h = await setup(t);
  const success = {
    deviceId: deviceId.toUpperCase(), accessToken: "ems2_" + "A".repeat(75),
    tokenType: "Bearer", expiresAt: Date.now() + 60_000, extra: privateText,
  };
  h.reply = () => ({ data: success, headers: { "Content-Type": "application/json; charset=utf-8" } });
  for (const renewal of [false, true]) {
    const options = { origin: h.origin + "/", ...(renewal && { token, deviceId: deviceId.toUpperCase() }) };
    assert.deepEqual(await h.enroll(options), {
      origin: h.origin, deviceId, token: success.accessToken, tokenType: "Bearer", expiresAt: success.expiresAt,
    });
    const request = h.requests.at(-1);
    assert.equal(request.path, "/v1/enroll");
    assert.deepEqual(request.body, {});
    assert.equal(request.headers.authorization, renewal ? `Bearer ${token}` : undefined);
    assert.equal(request.headers["x-ems-device"], renewal ? deviceId : undefined);
    assert.equal(request.headers["cache-control"], "no-store");
    const [status] = await h.call("webBible.listProviders");
    assert.equal(status.connected, false);
    assert.equal(status.deviceId, "");
    assert.equal(status.lastError, undefined);
  }
});

test("enrollment rejects malformed inputs before network access", async t => {
  const h = await setup(t);
  h.reply = () => ({ status: 500, data: {} });
  const { origin } = h;
  for (const options of [null, [], {}, { origin: 7 }, { origin, token }, { origin, deviceId },
    { origin, deviceId: null, token: null }, { origin, token, deviceId: " " + deviceId },
    { origin, token: token + "\r\nX-Test: 1", deviceId }, { origin, token: "X".repeat(129), deviceId },
    { origin, extra: privateText }]) await assert.rejects(h.enroll(options), rejects(-32602));
  for (const bad of ["", " ", "/", "https://ems.church", "https://other.ems.church", "https://bible-api.ems.church:8443",
    "https://example.com", "https://evil-ems.church", "https://ems.church.evil",
    "http://ems.church", "https://secret@ems.church", "https://-test.ems.church", "https://b..ems.church",
    "https://ems.church:0", "https://ems.church:65536", "https://ems.church//", "http://localhost:8788",
    "http://127.0.0.2", "http://[::1]", origin + "/v1", origin + "?x", origin + "#x", "x".repeat(2049)])
    await assert.rejects(h.enroll({ origin: bad }), rejects(-32602));
  const locked = new WebBibleRpcClient({ devRoot });
  t.after(() => locked.close());
  await assert.rejects(locked.call("webBible.enrollProvider", ["apibible", { origin }]), rejects(-32602));
  assert.equal(h.requests.length, 0);
});

test("enrollment validates response shape, expiry, size, redirects and sanitized errors", async t => {
  const h = await setup(t);
  const valid = { deviceId, accessToken: token, tokenType: "Bearer", expiresAt: Date.now() + 60_000 };
  const renew = () => h.enroll({ origin: h.origin, deviceId, token });
  const boundary = JSON.stringify(valid).padEnd(4096);
  h.reply = () => ({ raw: boundary });
  assert.equal((await renew()).token, token);
  for (const reply of [
    { raw: "bad JSON" }, { data: null }, { data: [] }, { data: {} },
    { raw: `{"deviceId":"${privateText}",${JSON.stringify(valid).slice(1)}` },
    { raw: boundary + " ", chunked: true }, { raw: boundary + " ", headers: { "Content-Length": 4097 } },
    { data: valid, headers: { "Content-Type": "text/plain" } },
  ]) {
    h.reply = () => reply;
    await assert.rejects(renew(), rejects(-32000));
  }
  for (const [key, values] of Object.entries({
    deviceId: [undefined, " " + deviceId, "abcdefab-1234-4567-890a-123456789abc"],
    accessToken: [undefined, ".", 42, token + ".", "A".repeat(129)], tokenType: [undefined, "Basic", null],
    expiresAt: [undefined, -1, null, Date.now() - 1000, "9999999999999", 9999999999999.5, 2 ** 53],
  })) {
    for (const value of values) {
      h.reply = () => ({ data: { ...valid, [key]: value } });
      await assert.rejects(renew(), rejects(-32000));
    }
  }
  for (const status of [201, 204, 301, 302, 303, 307, 308, 400, 401, 403, 404, 429, 500, 502, 503]) {
    h.reply = () => ({ status, headers: { Location: h.origin + "/redirect" }, data: { error: privateText + token } });
    await assert.rejects(renew(), rejects(status === 401 ? -32001 : -32000));
  }
  assert.ok(h.requests.every(r => r.path === "/v1/enroll"));
  assert.deepEqual(await h.call("webBible.ready"), { ready: true });
});

test("content and error bodies have limits even when chunked and no arbitrary server errors reach IPC", async t => {
  const h = await setup(t);
  const configure = () => h.call("webBible.configureProvider", "apibible", { origin: h.origin, token, deviceId });
  const data = { versions: [{ id: "test", abbreviation: "T", name: "Test", notice: "Notice", shortText: "T", infoUrl: "" }] };
  for (const chunked of [true, false]) {
    h.reply = () => ({ status: 502, chunked, data: { error: privateText } });
    await assert.rejects(configure(), rejects(-32000));
    h.reply = () => ({ chunked, raw: JSON.stringify(data).padEnd(8 * 1024 * 1024 + 1) });
    await assert.rejects(configure(), rejects(-32000));
  }
  h.reply = () => ({ data });
  assert.equal((await configure()).connected, true);
  await assert.rejects(h.call("bible.getPassage", "apibible.test", "x".repeat(70_000)), rejects(-32600));
  assert.deepEqual(await h.call("webBible.ready"), { ready: true });
});

test("chapter reads and verse resolution use only the requested edition's coverage", async t => {
  const h = await setup(t);
  const book = (code, name, numbers) => ({
    id: 1, code, name, title: name, abbreviation: code, testament: "OT",
    chapters: Math.max(...numbers), numbers,
  });
  const full = "apibible.full";
  const partial = "apibible.partial";
  const reads = [];
  h.reply = (path, { id, chapter }) => {
    if (path === "/v1/versions") return { data: { versions: ["full", "partial"].map(id => ({
      id, abbreviation: "T", name: "Test", notice: "Notice", shortText: "T", infoUrl: "",
    })) } };
    if (path === "/v1/books") return { data: { books: id === "full"
      ? [book("GEN", "Genesis", Array.from({ length: 50 }, (_, i) => i + 1)), book("JUD", "Jude", [1])]
      : [book("GEN", "Genesis", [5, 3]), { ...book("JUD", "Jude", [1]), numbers: [] }] } };
    if (path !== "/v1/chapter") return { status: 500, data: {} };
    reads.push({ id, chapter });
    const rows = [1, 4].map(verse => ({ verse, verseNumber: verse, text: "Text" }));
    if (id === "full") rows[0].verseEnd = 3;
    return { data: { rows, receipt: "receipt", maxAgeMs: 60_000 } };
  };
  const { call, origin } = h;
  await call("webBible.configureProvider", "apibible", { origin, token, deviceId });
  for (const [version, code, chapter] of [
    [full, "GEN", 51], [full, "JUD", 2], [partial, "JUD", 1], [partial, "GEN", 4],
  ]) {
    assert.equal(await call("bible.getChapterInfo", version, code, chapter), 0);
    assert.ok((await call("bible.getText", version, code, String(chapter))).error);
    for (const method of ["bible.resolveReference", "bible.getPassage"]) {
      assert.ok((await call(method, version, `${code} ${chapter}:1`)).error);
    }
  }
  for (const selector of ["0", "2-1", "1-101", "1,", "", "1x"]) {
    assert.ok((await call("bible.getText", full, "Genesis", `3:${selector}`)).error);
  }
  assert.equal((await call("bible.suggestReferences", partial, "Gen")).suggestions[0].chapter, 3);
  await call("bible.suggestReferences", partial, "Gen 3:2");
  assert.equal((await call("bible.resolveReference", partial, "Gen 3")).chapter, 3);
  assert.deepEqual(reads, [], "invalid references, suggestions and chapter-only resolution need no chapter");

  const resolved = await call("bible.resolveReference", full, "GEN 3:2-4");
  assert.deepEqual(resolved.selectedVerses, [2, 3, 4]);
  assert.equal(resolved.attribution, undefined);
  assert.deepEqual((await call("bible.getPassage", full, "GEN 3:2-4")).selectedVerses, [1, 4]);
  for (const selector of ["2", "1-4", "1,3", "5"]) {
    assert.equal((await call("bible.resolveReference", partial, `GEN 3:${selector}`)).error, "Verse unavailable.");
  }
  assert.deepEqual((await call("bible.suggestReferences", partial, "GEN 3:2")).suggestions, []);
  assert.equal((await call("bible.resolveReference", partial, "GEN 3:1,4")).reference, "Genesis 3:1,4");
  assert.equal(await call("bible.getChapterInfo", full, "GEN", 4), 4);
  assert.deepEqual(reads, [
    { id: "full", chapter: "GEN.3" }, { id: "partial", chapter: "GEN.3" }, { id: "full", chapter: "GEN.4" },
  ]);
});

test("translation, passage, search, caching, view retries and deduplication share one process", async t => {
  const h = await setup(t);
  const { origin, call } = h;
  const version = "apibible.test";
  const book = { id: 43, code: "JHN", name: "John", title: "John", abbreviation: "Jhn", testament: "NT",
    chapters: 21, numbers: [1, 3], aliases: ["Jn"] };
  const rows = [{ verse: 16, verseNumber: 16, text: "First." }, { verse: 17, verseNumber: 17, verseEnd: 18, text: "Second." }];
  const receipt = "private-receipt";
  const data = {
    "/v1/versions": { versions: [{ id: "test", abbreviation: "T", name: "Test", notice: "Notice", shortText: "T", infoUrl: "" }] },
    "/v1/books": { books: [book] },
    "/v1/chapter": { rows, receipt, maxAgeMs: 60_000, copyright: "chapter notice" },
    "/v1/search": { receipt, maxAgeMs: 60_000, results: [
      { bookCode: "JHN", chapter: 3, verse: 16, reference: "John 3:16", text: "First." },
    ] },
    "/v1/view": { accepted: true },
  };
  let offline = false;
  h.reply = route => route === "/v1/view" && offline ? { status: 503, data: {} } : { data: data[route] };
  const status = () => call("webBible.listProviders").then(s => s[0]);
  assert.deepEqual(await call("bible.getVersions"), []);
  await call("webBible.configureProvider", "apibible", { origin, token, deviceId });
  assert.deepEqual(await call("bible.getVersions", "other"), []);
  const [meta] = await call("bible.getVersions");
  assert.equal(meta.abbreviation, version);
  assert.equal(meta.attribution.abbreviation, "T");
  assert.equal(meta.attribution.requiresAttribution, true);
  assert.deepEqual((await call("bible.getBookMetadata", version)).books, [book]);
  assert.equal(await call("bible.getBookInfo", version, "Jn"), 21);
  assert.equal(await call("bible.getChapterInfo", version, "John", 3), 18);
  assert.equal((await call("bible.resolveReference", version, "Jn 3 : 16")).reference, "John 3:16");
  assert.equal((await call("bible.suggestReferences", version, "Joh")).suggestions[0].label, "John 1");
  assert.equal((await call("bible.getPassage", version, "John 3:15")).error, "Verse unavailable.");
  const passage = await call("bible.getPassage", version, "JHN 3:16-18");
  assert.equal(passage.text, "16. First.\n17. Second.");
  assert.deepEqual(passage.verses, rows);
  assert.deepEqual(passage.selectedVerses, [16, 17]);
  assert.equal(passage.attribution.copyright, "chapter notice");
  assert.ok(!JSON.stringify(passage).includes(receipt));
  const text = await call("bible.getText", version, "John", "3:18");
  assert.deepEqual(text.verseRows, [rows[1]]);
  assert.notEqual(passage.attribution.viewId, text.attribution.viewId);
  assert.equal((await status()).cacheEntries, 1);
  assert.deepEqual(h.requests.map(r => r.path), ["/v1/versions", "/v1/books", "/v1/chapter"]);
  const search = await call("bible.searchText", version, " first ", { limit: 100, offset: 501 });
  assert.deepEqual(h.requests.at(-1).body, { id: "test", query: "first", limit: 50, offset: 500 });
  assert.equal(search.results[0].book, "John");
  const event = { viewId: passage.attribution.viewId, reference: passage.reference, displayKind: "preview" };
  offline = true;
  assert.deepEqual(await call("bible.reportUsage", event), { accepted: true, queued: true, deduplicated: false });
  assert.equal((await status()).pendingViews, 1);
  offline = false;
  assert.equal((await call("bible.reportUsage", event)).deduplicated, true);
  assert.equal((await call("bible.reportUsage", { ...event, version, displayKind: "live" })).deduplicated, false);
  assert.equal((await status()).pendingViews, 0);
  const views = h.requests.filter(r => r.path === "/v1/view");
  assert.equal(views.length, 3);
  for (const view of views) assert.deepEqual(view.body, { receipt, sessionId: views[0].body.sessionId });
  const reference = "private reference ".repeat(3000);
  for (const [suffix, duplicate] of [["a", false], ["a ", true], ["b", false]]) {
    const result = await call("bible.reportUsage", { ...event, reference: reference + suffix });
    assert.equal(result.deduplicated, duplicate);
    assert.deepEqual(h.requests.at(-1).body, { receipt, sessionId: views[0].body.sessionId });
  }
  offline = true;
  for (let i = 0; i < 6; i++) {
    const result = await call("bible.reportUsage", { ...event, reference: "view " + i });
    assert.equal(result.queued, true);
  }
  assert.equal((await status()).pendingViews, 6);
  const before = h.requests.length;
  await call("bible.getPassage", version, "John 1");
  assert.deepEqual(h.requests.slice(before).map(r => r.path), ["/v1/view", "/v1/chapter"]);
  assert.equal((await status()).pendingViews, 6);
  offline = false;
  await call("bible.reportUsage", { ...event, reference: "recovered" });
  assert.equal((await status()).pendingViews, 2);
  await call("webBible.purgeCache", "apibible");
  assert.equal((await status()).cacheEntries, 0);
  assert.equal((await status()).pendingViews, 0);
  assert.equal((await status()).versionCount, 0);
  await assert.rejects(call("bible.reportUsage", event), rejects(-32000));
  const fresh = await call("bible.getPassage", version, "John 3");
  const current = { ...event, viewId: fresh.attribution.viewId };
  offline = true;
  assert.equal((await call("bible.reportUsage", current)).queued, true);
  h.reply = () => ({ status: 401, data: { error: token + privateText } });
  const beforeRejectedFlush = h.requests.length;
  await assert.rejects(call("bible.reportUsage", { ...current, reference: "after travel" }), rejects(-32001));
  assert.equal((await status()).pendingViews, 0);
  assert.equal((await status()).cacheEntries, 0);
  assert.equal((await status()).connected, false);
  assert.deepEqual(await call("bible.getVersions"), []);
  await assert.rejects(call("bible.getVersions", "apibible"), rejects(-32001));
  await assert.rejects(call("bible.getPassage", version, "John 3"), rejects(-32001));
  assert.equal(h.requests.length, beforeRejectedFlush + 1, "never send the rejected token again");
  assert.ok(!(await status()).lastError.includes(token));
  const disconnected = await call("webBible.configureProvider", "apibible", null);
  assert.equal(disconnected.connected, false);
  assert.equal(disconnected.deviceId, "");
  assert.equal(disconnected.pendingViews, 0);
});

test("device list and remove RPCs omit device headers, surface static errors and clear state on removedCurrent", async t => {
  const h = await setup(t);
  const { origin, call } = h;
  const now = Date.now();
  const devicePayload = {
    seats: 3, removalsUsed: 1, removalsLimit: 2, removalWindowDays: 30, nextRemovalAt: null,
    devices: [{ deviceId, firstSeen: now - 5000, lastSeen: now, country: "US", current: true }],
  };
  h.reply = (path) => {
    if (path === "/v1/versions") return { data: { versions: [{ id: "test", abbreviation: "T", name: "Test", notice: "N", shortText: "T", infoUrl: "" }] } };
    if (path === "/v1/devices") return { data: devicePayload };
    if (path === "/v1/devices/remove") return { data: { ...devicePayload, devices: [], removalsUsed: 2, removed: true, removedCurrent: true } };
    return { status: 404, data: { error: privateText } };
  };
  await call("webBible.setAccess", "apibible", "test-access");
  await call("webBible.configureProvider", "apibible", { origin, token, deviceId });

  const listed = await call("webBible.listDevices", "apibible", origin);
  assert.equal(listed.seats, 3);
  assert.equal(listed.devices[0].current, true);
  assert.equal(h.requests.at(-1).headers.authorization, undefined);
  assert.equal(h.requests.at(-1).headers["x-ems-device"], undefined);
  assert.equal(h.requests.at(-1).headers["x-ems-access"], "test-access");

  const reply = h.reply;
  h.reply = () => ({ data: devicePayload });
  await assert.rejects(call("webBible.removeDevice", "apibible", origin, deviceId), rejects(-32000));
  assert.equal((await call("webBible.listProviders"))[0].connected, true);
  h.reply = reply;
  const removed = await call("webBible.removeDevice", "apibible", origin, deviceId.toUpperCase());
  assert.equal(removed.removedCurrent, true);
  assert.deepEqual(h.requests.at(-1).body, { deviceId });
  assert.equal(h.requests.at(-1).headers.authorization, undefined);
  assert.equal(h.requests.at(-1).headers["x-ems-device"], undefined);
  const [afterRemove] = await call("webBible.listProviders");
  assert.equal(afterRemove.connected, false);
  assert.equal(afterRemove.deviceId, "");

  h.reply = () => ({ status: 429, data: { error: "Device removal limit reached. Try again later." } });
  await assert.rejects(call("webBible.removeDevice", "apibible", origin, deviceId), {
    code: -32000, message: "Device removal limit reached. Try again later.",
  });

  h.reply = () => ({ status: 403, data: { error: "Your plan's device limit is full. Remove an unused computer in Preferences." } });
  await assert.rejects(h.enroll(), {
    code: -32005, message: "Your plan's device limit is full. Remove an unused computer in Preferences.",
  });

  h.reply = () => ({ status: 403, data: { error: "This computer was removed from your EMS account." } });
  await assert.rejects(h.enroll(), {
    code: -32004, message: "This computer was removed from your EMS account.",
  });
  h.reply = reply;
  await call("webBible.configureProvider", "apibible", { origin, token, deviceId });
  h.reply = () => ({ status: 403, data: { error: "This computer was removed from your EMS account." } });
  await assert.rejects(h.enroll({ origin, token, deviceId }), rejects(-32004));
  await assert.rejects(call("bible.getVersions", "apibible"), rejects(-32004));
  assert.equal((await call("webBible.listProviders"))[0].connected, false);

  h.reply = (path) => path === "/v1/versions"
    ? { data: { versions: [{ id: "test", abbreviation: "T", name: "Test", notice: "N", shortText: "T", infoUrl: "" }] } }
    : { status: 403, data: { error: "This computer was removed from your EMS account." } };
  await call("webBible.configureProvider", "apibible", { origin, token, deviceId });
  await assert.rejects(call("bible.getBookMetadata", "apibible.test"), rejects(-32004));
  await assert.rejects(call("bible.getVersions", "apibible"), rejects(-32004));
});

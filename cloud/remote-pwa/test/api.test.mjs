import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { ApiError, createApi } from "../public/api.mjs";

const phone = { sessionId: "s", deviceId: "d", deviceSecret: "secret", peerId: "d-d" };
const credentials = { role: "remote", room: "ems/s", selfId: "d-d", hostPeerId: "h-host", token: "a.b.c" };

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body = {} } = handler(url, init);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, fetchImpl };
}

test("pairing sends only the code and name, with no cookies or referrer", async () => {
  const f = fakeFetch(() => ({ status: 201, body: { deviceId: "d" } }));
  const api = createApi({ base: "https://api.test", fetchImpl: f.fetchImpl });
  await api.pair("sid.tok", "Phone");
  const { url, init } = f.calls[0];
  assert.equal(url, "https://api.test/v1/pair");
  assert.deepEqual(JSON.parse(init.body), { pairing: "sid.tok", deviceName: "Phone" });
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  assert.equal(init.referrerPolicy, "no-referrer");
  assert.equal(init.headers.Authorization, undefined);
});

test("status and credentials use the device secret as a bearer token", async () => {
  const f = fakeFetch((_, { method }) => ({ body: method === "POST" ? credentials : { status: "approved", credentials } }));
  const api = createApi({ base: "https://api.test", fetchImpl: f.fetchImpl });
  await api.status(phone);
  await api.credentials(phone);
  assert.equal(f.calls[0].url, "https://api.test/v1/sessions/s/devices/d");
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer secret");
  assert.equal(f.calls[1].url, "https://api.test/v1/sessions/s/credentials");
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { deviceId: "d" });
  assert.deepEqual((await api.status(phone, undefined, { wait: true })).credentials, credentials);
  assert.equal(f.calls[2].url, "https://api.test/v1/sessions/s/devices/d?wait=1");
  assert.equal(f.calls[2].init.headers.Authorization, "Bearer secret");
});

test("errors carry the HTTP status and Worker error code", async () => {
  const f = fakeFetch(() => ({ status: 404, body: { error: "pairing_invalid" } }));
  const api = createApi({ base: "https://api.test", fetchImpl: f.fetchImpl });
  await assert.rejects(api.pair("a.b", "x"), (e) => e instanceof ApiError && e.status === 404 && e.code === "pairing_invalid");
  const down = createApi({ fetchImpl: async () => { throw new TypeError("offline"); } });
  await assert.rejects(down.pair("a.b", "x"), (e) => e.status === 0 && e.code === "network");
});

test("a stalled credential response releases the caller for a fresh attempt", async () => {
  let requests = 0;
  const api = createApi({ timeoutMs: 10, fetchImpl: async (_url, { signal }) => ({
    ok: true,
    json: () => ++requests > 1 ? credentials : new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  }) });
  await assert.rejects(api.credentials(phone), e => e.code === "network");
  assert.deepEqual(await api.credentials(phone), credentials);
});

test("both credential paths reject a different device, session, or role", async () => {
  for (const mixup of [{ selfId: "another" }, { room: "ems/other" }, { role: "host" }, { hostPeerId: phone.peerId }]) {
    const bad = { ...credentials, ...mixup };
    const f = fakeFetch((_, { method }) => ({ body: method === "GET" ? { status: "approved", credentials: bad } : bad }));
    const api = createApi({ fetchImpl: f.fetchImpl });
    await assert.rejects(api.status(phone, undefined, { wait: true }), { code: "invalid_credentials" });
    await assert.rejects(api.credentials(phone), { code: "invalid_credentials" });
  }
});

test("a recovered link or ended session aborts outstanding requests and releases listeners", async () => {
  const api = createApi({ fetchImpl: (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }) });
  for (const end of ["probe", "session"]) {
    const session = new AbortController();
    const probe = new AbortController();
    const request = api.credentials(phone, session.signal, probe.signal);
    (end === "probe" ? probe : session).abort();
    await assert.rejects(request, { code: "network" });
    for (const source of [session, probe]) assert.equal(getEventListeners(source.signal, "abort").length, 0);
  }
  const session = new AbortController();
  const pair = api.pair("a.b", "Phone", session.signal);
  const status = api.status(phone, session.signal, { wait: true });
  session.abort();
  await assert.rejects(pair, { code: "network" });
  await assert.rejects(status, { code: "network" });
  assert.equal(getEventListeners(session.signal, "abort").length, 0);
});

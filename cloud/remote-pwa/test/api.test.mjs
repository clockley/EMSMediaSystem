import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, createApi } from "../public/api.mjs";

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
  const f = fakeFetch(() => ({ body: { status: "approved" } }));
  const api = createApi({ base: "https://api.test", fetchImpl: f.fetchImpl });
  const d = { sessionId: "s", deviceId: "d", deviceSecret: "secret" };
  await api.status(d);
  await api.credentials(d);
  assert.equal(f.calls[0].url, "https://api.test/v1/sessions/s/devices/d");
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer secret");
  assert.equal(f.calls[1].url, "https://api.test/v1/sessions/s/credentials");
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { deviceId: "d" });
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
    json: () => ++requests > 1 ? { token: "fresh" } : new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  }) });
  const phone = { sessionId: "s", deviceId: "d", deviceSecret: "secret" };
  await assert.rejects(api.credentials(phone), e => e.code === "network");
  assert.deepEqual(await api.credentials(phone), { token: "fresh" });
});

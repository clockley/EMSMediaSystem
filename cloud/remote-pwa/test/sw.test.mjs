import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const script = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
const origin = "https://remote.ems.church";

function worker() {
  const events = {};
  const network = [];
  const installed = new Map();
  let version;
  runInNewContext(script, {
    URL,
    self: {
      location: { origin },
      addEventListener: (name, fn) => { events[name] = fn; },
      skipWaiting: () => {},
    },
    caches: {
      open: async (key) => {
        version = key;
        return { addAll: async (paths) => {
          for (const path of paths) installed.set(origin + path, "installed");
        } };
      },
      match: async (request, options) => {
        assert.equal(options.cacheName, version);
        return installed.get(request.url);
      },
    },
    fetch: async (request) => { network.push(request.url); return "network"; },
  });
  return {
    installed, network,
    install: () => new Promise((resolve) => events.install({ waitUntil: resolve })),
    request(url, method = "GET") {
      let result;
      events.fetch({ request: { method, url }, respondWith: (response) => { result = response; } });
      return result;
    },
  };
}

test("reopening uses the installed shell without waiting for the network", async () => {
  const sw = worker();
  await sw.install();
  for (const path of ["/", "/app.css", "/app.mjs", "/api.mjs", "/connection.mjs", "/protocol.mjs", "/bible.mjs", "/scanner.mjs"]) {
    assert.equal(await sw.request(origin + path), "installed", path);
  }
  assert.deepEqual(sw.network, []);
  sw.installed.delete(origin + "/app.mjs");
  assert.equal(await sw.request(origin + "/app.mjs"), "network");
});

test("the worker leaves credentials, signaling and non-shell requests alone", async () => {
  const sw = worker();
  await sw.install();
  assert.equal(sw.request("https://remote-api.ems.church/v1/sessions/test/credentials", "POST"), undefined);
  assert.equal(sw.request("https://rms.metered.ca/"), undefined);
  assert.equal(sw.request(origin + "/app.mjs?v=next"), undefined);
  assert.equal(sw.request(origin + "/api.mjs", "POST"), undefined);
  assert.equal(sw.request(origin + "/unknown"), undefined);
});

import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { AuthService } from "../../../src/main-process/auth_service.mjs";

test("published F# server isolates malformed lines and requires a native profile", () => {
  const service = new AuthService({ devRoot: fileURLToPath(new URL("../../../derived/", import.meta.url)) });
  const request = (id, method, params = []) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const result = spawnSync(service.client.binaryPath(), [], {
    env: { ...process.env, EMS_AUTH_PROFILE_DIR: "" }, encoding: "utf8", timeout: 10000,
    input: [
      "{bad", "x".repeat(5000), request(1, "auth.status"), request(2, "auth.grant", ["secret"]),
      request(3, "auth.start", ["https://example.com"]), request(4, "auth.cancel"), "",
    ].join("\n"),
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.ok(!result.stdout.includes("secret"));
  const replies = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.error?.code), [-32600, -32600, -32000, -32602, -32602, undefined]);
  assert.deepEqual(replies.at(-1), { jsonrpc: "2.0", id: 4, result: { pending: false } });
});

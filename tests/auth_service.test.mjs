import { test } from "node:test";
import assert from "node:assert/strict";
import { AuthService } from "../src/main-process/auth_service.mjs";

test("only Preferences can start login or manage the account and no renderer can request grants", async () => {
  const calls = [], opened = [], changed = [];
  const service = new AuthService({
    client: { async call(method, args) {
      calls.push([method, args]);
      if (method === "auth.start") return {
        pending: true, verificationUri: "https://accounts.ems.church/device", userCode: "ABCD-EFGH",
        retryAfterMs: 5000, deviceCode: "secret",
      };
      return { signedIn: true, webBibles: true, email: "person@example.com", token: "secret" };
    } },
    openExternal: async url => opened.push(url), onChange: paid => changed.push(paid),
  });
  await assert.rejects(service.handle("start", false));
  await assert.rejects(service.handle("grant", true));
  assert.throws(() => service.webBibleGrant("https://other.ems.church"));
  assert.throws(() => service.webBibleGrant("http://127.0.0.1:8000"));
  assert.equal(calls.length, 0);
  const pending = await service.handle("start", true);
  assert.equal(pending.userCode, "ABCD-EFGH");
  assert.ok(!JSON.stringify(pending).includes("secret"));
  assert.deepEqual(opened, ["https://accounts.ems.church/device?user_code=ABCD-EFGH"]);
  const account = await service.handle("poll", true);
  assert.ok(!JSON.stringify(account).includes("secret"));
  assert.deepEqual(changed, [true]);
  await service.webBibleGrant("https://bible-api.ems.church");
  assert.deepEqual(calls.at(-1), ["auth.grant", ["licensed_bible_translations"]]);
  await service.handle("logout", true);
  assert.deepEqual(changed, [true, false]);
});

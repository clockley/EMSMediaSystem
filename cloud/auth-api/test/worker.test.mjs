import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { authorize, session } from "../src/access.mjs";

const account = "user_example";
const env = {
  CLERK_CLIENT_ID: "client_ems",
  CLERK_APPLICATION_ID: "oauthapp_ems",
  CLERK_PUBLISHABLE_KEY: "pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk",
  CLERK_SECRET_KEY: "sk_test_only_for_local_worker",
  ACCESS_SECRET: "independent-test-secret-do-not-deploy",
};
const oauth = "oat_opaque_desktop_token";
const now = Date.now();
const access = {
  clientId: env.CLERK_CLIENT_ID, subject: account, expired: false, revoked: false,
  expiration: Math.floor(now / 1000) + 3600, scopes: ["openid", "email", "offline_access"],
};
const paid = {
  status: "active", periodStart: now - 60_000, periodEnd: now + 86400_000,
  plan: { isDefault: false, forPayerType: "user", features: [{ slug: "licensed_bible_translations" }] },
};

function clerk({ token = access, item = paid, user = { id: account } } = {}) {
  return {
    idPOAuthAccessToken: { verify: async () => token },
    users: { getUser: async () => user },
    billing: { getUserBillingSubscription: async () => ({ subscriptionItems: [item] }) },
  };
}

test("wrong client, revoked, expired, wrong audience, missing scope and user status are rejected", async () => {
  for (const change of [
    { clientId: "other" }, { revoked: true }, { expired: true }, { expiration: 1 },
    { subject: "org_example" }, { scopes: [] }, { aud: ["https://example.org"] }, { act: {} },
  ]) {
    assert.equal(await session(clerk({ token: { ...access, ...change } }), env, oauth), null);
  }
  assert.equal(await session(clerk({ user: { id: account, banned: true } }), env, oauth), null);
  assert.equal(await session(clerk({ user: null }), env, oauth), null);
  const deletedUserClerk = clerk();
  deletedUserClerk.users.getUser = async () => { throw Object.assign(new Error("not found"), { status: 404 }); };
  assert.equal(await session(deletedUserClerk, env, oauth), null);
});

test("sign-in is independent of features and a grant cannot outlive the billing period", async () => {
  for (const change of [
    { status: "past_due" }, { status: "canceled" }, { endedAt: now }, { periodEnd: now - 1 },
    { periodStart: now + 100000 }, { plan: null }, { plan: { ...paid.plan, isDefault: true } },
    { plan: { ...paid.plan, features: [{ slug: "licensed_bible_translations_extra" }] } },
  ]) {
    const state = await session(clerk({ item: { ...paid, ...change } }), env, oauth);
    assert.equal(state.userId, account);
    assert.deepEqual(state.grants, {});
  }
  const exp = now + 60_000;
  const state = await session(clerk({ item: { ...paid, periodEnd: exp, plan: {
    ...paid.plan, features: [{ slug: "cloud_sync" }],
  } } }), env, oauth);
  assert.ok(state.grants.cloud_sync.expiresAt <= exp);
  assert.equal(state.grants.licensed_bible_translations, undefined);
  const token = state.grants.cloud_sync.token;
  assert.deepEqual(await authorize(env, token, "cloud_sync"), { userId: account });
  assert.equal(await authorize(env, token, "licensed_bible_translations"), null);
  assert.equal(await authorize(env, token, "unknown"), null);
  assert.equal(await authorize(env, token + "bad", "cloud_sync"), null);

  for (const billingError of [
    Object.assign(new Error("not found"), { status: 404 }),
    Object.assign(new Error("billing disabled"), { status: 403, errors: [{ code: "billing_not_enabled" }] }),
  ]) {
    const noBillingClerk = clerk();
    noBillingClerk.billing.getUserBillingSubscription = async () => { throw billingError; };
    const noBillingState = await session(noBillingClerk, env, oauth);
    assert.equal(noBillingState.userId, account);
    assert.deepEqual(noBillingState.grants, {});
  }
  const otherForbiddenClerk = clerk();
  otherForbiddenClerk.billing.getUserBillingSubscription = async () => {
    throw Object.assign(new Error("forbidden"), { status: 403, errors: [{ code: "authentication_invalid" }] });
  };
  await assert.rejects(() => session(otherForbiddenClerk, env, oauth), /forbidden/);
});

test("workerd runs the Clerk SDK with mocked Clerk endpoints and verifies private grants", async t => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../src/worker.mjs", import.meta.url))],
    format: "esm", bundle: true, write: false, external: ["cloudflare:workers", "node:*"],
    conditions: ["workerd", "worker", "browser"],
  });
  const calls = [];
  const worker = new Miniflare(convertV4MiniflareOptions({
    name: "auth", compatibilityDate: "2026-12-16", compatibilityFlags: ["nodejs_compat"],
    modules: true, script: bundle.outputFiles[0].text, bindings: env,
    serviceBindings: { AUTH: { name: "auth", entrypoint: "Access" } },
    ratelimits: { AUTH_LIMITER: { namespace_id: "4401", simple: { limit: 60, period: 60 } } },
    async outboundService(req) {
      const url = new URL(req.url);
      calls.push(url.pathname);
      assert.equal(url.origin, "https://api.clerk.com");
      assert.equal(req.headers.get("Authorization"), "Bearer " + env.CLERK_SECRET_KEY);
      if (url.pathname === "/oauth_applications/access_tokens/verify") {
        assert.deepEqual(await req.json(), { access_token: oauth });
        return Response.json({
          object: "clerk_idp_oauth_access_token", client_id: access.clientId, subject: account,
          scopes: access.scopes, revoked: false, expired: false, expiration: access.expiration,
        });
      }
      if (url.pathname === "/v1/users/" + account) return Response.json({ object: "user", id: account });
      if (url.pathname === "/v1/users/" + account + "/billing/subscription") {
        return Response.json({
          object: "commerce_subscription", status: "active", subscription_items: [{
            status: "active", period_start: paid.periodStart, period_end: paid.periodEnd,
            plan: { is_default: false, for_payer_type: "user", features: [{ slug: "licensed_bible_translations" }] },
          }],
        });
      }
      if (url.pathname === "/v1/oauth_applications/oauthapp_ems/revoke_token") {
        assert.deepEqual(await req.json(), { token: oauth });
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  }));
  t.after(() => worker.dispose());
  const send = (path, opts) => worker.dispatchFetch("https://auth-api.ems.church" + path, opts);
  const options = { method: "POST", headers: { Authorization: "Bearer " + oauth } };
  assert.deepEqual(await (await send("/v1/config")).json(), { clientId: access.clientId });
  assert.equal((await send("/v1/config?x=1")).status, 404);
  assert.equal((await send("/v1/session", { method: "POST" })).status, 401);
  assert.equal((await send("/v1/session?token=bad", options)).status, 404);
  assert.equal((await send("/v1/logout?x=1", options)).status, 404);
  assert.match(await (await send("/plans")).text(), /mountPricingTable/);
  assert.equal((await send("/plans?__clerk_handshake=example")).status, 200);
  assert.equal(calls.length, 0);
  const res = await send("/v1/session", options);
  assert.equal(res.status, 200, JSON.stringify(calls));
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  const state = await res.json();
  assert.ok(!JSON.stringify(state).includes(oauth));
  assert.equal(state.userId, account);
  assert.equal(state.grants.cloud_sync, undefined);
  const binding = (await worker.getBindings()).AUTH;
  const token = state.grants.licensed_bible_translations.token;
  assert.equal((await binding.authorize(token, "licensed_bible_translations")).userId, account);
  assert.equal(await binding.authorize(token, "cloud_sync"), null);
  assert.equal((await send("/v1/logout", options)).status, 200);
  assert.equal(calls.length, 4);
});

test("a grant expires after five minutes even when the OAuth and billing periods continue", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const state = await session(clerk(), env, oauth);
  const grant = state.grants.licensed_bible_translations;
  assert.equal(grant.expiresAt, Math.floor(now / 1000) * 1000 + 300000);
  assert.deepEqual(await authorize(env, grant.token, "licensed_bible_translations"), { userId: account });
  t.mock.timers.tick(300000);
  assert.equal(await authorize(env, grant.token, "licensed_bible_translations"), null);
});

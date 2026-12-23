import { WorkerEntrypoint } from "cloudflare:workers";
import { createClerkClient } from "@clerk/backend";
import { authorize, session } from "./access.mjs";
import { pricingPage } from "./plans.mjs";

export class Access extends WorkerEntrypoint {
  authorize(token, feature) {
    return authorize(this.env, token, feature);
  }
}

function json(status, body) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function handle(request, env) {
  const { pathname, search } = new URL(request.url);
  const path = request.method + " " + pathname;
  if (path === "GET /plans") return pricingPage(env.CLERK_PUBLISHABLE_KEY);
  if (search || !["GET /v1/config", "POST /v1/session", "POST /v1/logout"].includes(path)) {
    return json(404, { error: "Unknown account operation." });
  }
  if (!env.CLERK_CLIENT_ID || !env.CLERK_SECRET_KEY || !env.CLERK_APPLICATION_ID || !env.ACCESS_SECRET) {
    return json(503, { error: "Account service is not configured." });
  }
  if (path === "GET /v1/config") return json(200, { clientId: env.CLERK_CLIENT_ID });
  const { success } = await env.AUTH_LIMITER.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
  if (!success) return json(429, { error: "Try again shortly." });

  const token = /^Bearer ([A-Za-z0-9._~-]{16,4096})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token) return json(401, { error: "Sign in to ems.church." });
  const clerk = createClerkClient({ secretKey: env.CLERK_SECRET_KEY });
  if (path === "POST /v1/logout") {
    await clerk.oauthApplications.revokeToken({ oauthApplicationId: env.CLERK_APPLICATION_ID, token });
    return json(200, { revoked: true });
  }
  const account = await session(clerk, env, token);
  return account ? json(200, account) : json(401, { error: "Sign in to ems.church." });
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch {
      // Never emit SDK errors, request details or user identifiers.
      console.error({ event: "account_service_unavailable" });
      return json(503, { error: "Account service temporarily unavailable." });
    }
  },
};

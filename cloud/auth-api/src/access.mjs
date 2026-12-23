import { SignJWT, jwtVerify, errors } from "jose";

const issuer = "https://auth-api.ems.church";
const audiences = new Map([
  ["licensed_bible_translations", "https://bible-api.ems.church"],
  ["cloud_sync", "https://sync-api.ems.church"],
]);
const userId = /^user_[a-zA-Z0-9]+$/;
const lifetime = 300;

function signingKey(env) {
  if (typeof env.ACCESS_SECRET !== "string" || env.ACCESS_SECRET.length < 32) {
    throw new Error("Access signing is unavailable.");
  }
  return new TextEncoder().encode(env.ACCESS_SECRET);
}

// The private service binding returns the stable Clerk subject to the calling
// Worker. A grant for one service cannot be used to access another.
export async function authorize(env, token, feature) {
  const audience = audiences.get(feature);
  if (!audience || typeof token !== "string" || token.length > 2048) return null;
  const key = signingKey(env);
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer, audience, algorithms: ["HS256"], typ: "JWT",
      requiredClaims: ["sub", "exp", "iat"], maxTokenAge: lifetime,
    });
    return userId.test(payload.sub) ? { userId: payload.sub } : null;
  } catch (error) {
    if (error instanceof errors.JOSEError) return null;
    throw error;
  }
}

async function verify(clerk, env, token, now) {
  let access;
  try {
    access = await clerk.idPOAuthAccessToken.verify(token);
  } catch (error) {
    if ([400, 404, 422].includes(error.status)) return null;
    throw error;
  }
  // Require the dedicated desktop OAuth application. Some device grants
  // omit the optional OAuth resource claim. Never accept a different resource.
  if (access.clientId !== env.CLERK_CLIENT_ID || !userId.test(access.subject) ||
      access.revoked !== false || access.expired !== false || access.act ||
      !Number.isSafeInteger(access.expiration) || access.expiration <= now ||
      !Array.isArray(access.scopes) || !["openid", "email"].every(scope => access.scopes.includes(scope)) ||
      (access.aud?.length && !access.aud.includes(issuer))) return null;
  return access;
}

async function accountUser(clerk, subject) {
  try {
    return await clerk.users.getUser(subject);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function subscriptionItems(clerk, subject) {
  try {
    return (await clerk.billing.getUserBillingSubscription(subject)).subscriptionItems ?? [];
  } catch (error) {
    if (
      error.status === 404 ||
      (error.status === 403 &&
        Array.isArray(error.errors) &&
        error.errors.some(entry => entry?.code === "billing_not_enabled"))
    ) {
      return [];
    }
    throw error;
  }
}

export async function session(clerk, env, token) {
  const now = Math.floor(Date.now() / 1000);
  const access = await verify(clerk, env, token, now);
  if (!access) return null;
  const [user, items] = await Promise.all([
    accountUser(clerk, access.subject),
    subscriptionItems(clerk, access.subject),
  ]);
  if (!user || user.id !== access.subject || user.banned || user.locked || user.deprovisioned) return null;
  const grants = {};
  for (const [feature, audience] of audiences) {
    const ends = items.filter(item =>
      item.status === "active" && !item.endedAt && Number.isSafeInteger(item.periodStart) && item.periodStart <= Date.now() &&
      Number.isSafeInteger(item.periodEnd) && item.periodEnd > Date.now() &&
      item.plan?.isDefault === false && item.plan.forPayerType === "user" &&
      item.plan.features.some(entry => entry.slug === feature)
    ).map(item => item.periodEnd);
    if (!ends.length) continue;
    const exp = Math.min(access.expiration, now + lifetime, Math.floor(Math.max(...ends) / 1000));
    if (exp <= now) continue;
    const grant = await new SignJWT({}).setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(access.subject).setIssuer(issuer).setAudience(audience)
      .setIssuedAt(now).setExpirationTime(exp).sign(signingKey(env));
    grants[feature] = { token: grant, expiresAt: exp * 1000 };
  }
  return {
    userId: user.id,
    email: user.primaryEmailAddress?.emailAddress ?? "",
    expiresAt: Math.min(access.expiration, now + lifetime) * 1000,
    grants,
  };
}

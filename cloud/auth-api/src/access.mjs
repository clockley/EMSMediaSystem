import { SignJWT, jwtVerify, errors } from "jose";

const issuer = "https://auth-api.ems.church";
const audiences = new Map([
  ["licensed_bible_translations", "https://bible-api.ems.church"],
  ["cloud_sync", "https://sync-api.ems.church"],
]);
const userId = /^user_[a-zA-Z0-9]+$/;
const lifetime = 300;
const DEFAULT_SEATS = 3;
const MAX_SEATS = 100;
const SEAT_FEATURE = /^(?:bible_)?seats_([1-9]\d{0,2})$/;

function validSeatCount(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_SEATS;
}

function parseEnvInt(value) {
  return typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : value;
}

function defaultSeats(env) {
  if (env.DEFAULT_PLAN_SEATS === undefined) return DEFAULT_SEATS;
  const parsed = parseEnvInt(env.DEFAULT_PLAN_SEATS);
  if (!validSeatCount(parsed)) {
    throw new Error("Default plan seat limit is invalid.");
  }
  return parsed;
}

function planSeatsMap(env) {
  const map = new Map();
  if (env.PLAN_SEATS === undefined) return map;
  let parsed = env.PLAN_SEATS;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw new Error("Plan seat mapping is invalid.");
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Plan seat mapping is invalid.");
  }
  for (const [slug, value] of Object.entries(parsed)) {
    if (!slug.trim() || !validSeatCount(value)) {
      throw new Error("Plan seat mapping is invalid.");
    }
    map.set(slug, value);
  }
  return map;
}

function seatEntitlement(items, env) {
  const planSeats = planSeatsMap(env);
  const fallback = defaultSeats(env);
  let seats = 0;
  let periodEnd = 0;
  for (const item of items) {
    let count = planSeats.get(item.plan.slug) ?? 0;
    for (const entry of item.plan.features) {
      const match = typeof entry?.slug === "string" ? SEAT_FEATURE.exec(entry.slug) : null;
      if (match && validSeatCount(Number(match[1]))) count = Math.max(count, Number(match[1]));
    }
    const effective = count || fallback;
    // Only plans supplying the winning count can extend that entitlement.
    if (effective >= seats) {
      periodEnd = effective === seats ? Math.max(periodEnd, item.periodEnd) : item.periodEnd;
      seats = effective;
    }
  }
  return { seats, periodEnd };
}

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
    if (!userId.test(payload.sub)) return null;
    if (feature === "licensed_bible_translations" && payload.seats !== undefined) {
      return validSeatCount(payload.seats) ? { userId: payload.sub, seats: payload.seats } : null;
    }
    return { userId: payload.sub };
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
    const at = Date.now();
    const matching = items.filter(item =>
      item?.status === "active" && !item.endedAt && Number.isSafeInteger(item.periodStart) && item.periodStart <= at &&
      Number.isSafeInteger(item.periodEnd) && item.periodEnd > at &&
      item.plan?.isDefault === false && item.plan.forPayerType === "user" &&
      Array.isArray(item.plan.features) && item.plan.features.some(entry => entry?.slug === feature)
    );
    if (!matching.length) continue;
    const entitlement = feature === "licensed_bible_translations" ? seatEntitlement(matching, env) : null;
    const periodEnd = entitlement?.periodEnd ?? Math.max(...matching.map(item => item.periodEnd));
    const exp = Math.min(access.expiration, now + lifetime, Math.floor(periodEnd / 1000));
    if (exp <= now) continue;
    const claims = entitlement ? { seats: entitlement.seats } : {};
    const grant = await new SignJWT(claims).setProtectedHeader({ alg: "HS256", typ: "JWT" })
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

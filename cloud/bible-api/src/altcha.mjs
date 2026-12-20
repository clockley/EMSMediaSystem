import { createChallenge, verifySolution } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/web/pbkdf2";

const ALGORITHM = "PBKDF2/SHA-256";
const BASE = Object.freeze({ enroll: 4000, renew: 400, versions: 150, books: 150, chapter: 400, search: 800 });
const MAX_COST = 8000;
export const MAX_RECENT_PROOFS = 60;
const TTL = 120;
const encoder = new TextEncoder();

function hex(value, length) {
  return typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
}

export function workCost(scope, count) {
  const multiplier = count >= MAX_RECENT_PROOFS ? 8 : count >= 30 ? 4 : count >= 15 ? 2 : 1;
  return Math.min(MAX_COST, BASE[scope] * multiplier);
}

// The next probable operation can be prepared while the operator reads.
// An unexpected operation simply receives a fresh challenge on first use.
export function nextScope(scope) {
  if (scope === "enroll" || scope === "renew") return "versions";
  if (scope === "versions") return "books";
  if (scope === "books") return "chapter";
  return scope;
}

export async function challengeSecret(env) {
  const secret = env.ALTCHA_SECRET ?? env.DEVICE_TOKEN_SECRET;
  if (typeof secret !== "string" || secret.length < 32) throw new Error("Missing challenge secret");
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode("EMS:ems-bible-api:altcha:v2"));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export async function challengeHeader(secret, keyId, device, scope, count, { pressure = false, requestNonce } = {}) {
  // Omitting counter selects ALTCHA v2 probabilistic mode. All metadata is ASCII.
  const data = { scope, keyId, device };
  // Initial enrollment has no stored nonce yet. Sign it into the challenge
  // so the solution still has to arrive with a fresh request signature.
  if (scope === "enroll") data.requestNonce = requestNonce;
  const challenge = await createChallenge({
    algorithm: ALGORITHM, deriveKey, keyPrefix: "00", keyLength: 32,
    cost: pressure ? MAX_COST : workCost(scope, count),
    expiresAt: Math.floor(Date.now() / 1000) + TTL,
    data, hmacSignatureSecret: secret,
  });
  return { "X-EMS-Altcha-Challenge": btoa(JSON.stringify(challenge)) };
}

export async function verifyWork(encoded, secret, keyId, device, scope) {
  if (!encoded || encoded.length > 2048) return null;
  try {
    const { challenge, solution } = JSON.parse(atob(encoded));
    const p = challenge.parameters;
    if (p.algorithm !== ALGORITHM || p.keyPrefix !== "00" || p.keyLength !== 32 ||
        p.keySignature !== undefined || !Number.isInteger(p.cost) || p.cost < BASE[scope] || p.cost > MAX_COST ||
        !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= Date.now() / 1000 ||
        p.data?.scope !== scope || p.data.keyId !== keyId || p.data.device !== device ||
        !hex(p.nonce, 32) || !hex(p.salt, 32) ||
        !hex(challenge.signature, 64) || !hex(solution.derivedKey, 64) ||
        !Number.isSafeInteger(solution.counter) || solution.counter < 0 || solution.counter > 0xffffffff) return null;
    const result = await verifySolution({ challenge, solution, deriveKey, hmacSignatureSecret: secret });
    const expiresAt = p.expiresAt * 1000;
    if (!result.verified || expiresAt <= Date.now()) return null;
    return { id: p.nonce, cost: p.cost, expiresAt, requestNonce: p.data.requestNonce };
  } catch {
    return null;
  }
}

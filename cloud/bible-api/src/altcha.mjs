import { createChallenge, verifySolution } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/web/pbkdf2";

const ALGORITHM = "PBKDF2/SHA-256";
// One bounded derivation per verification. Only the signed prefix scales.
export const WORK_COST = 32;
const ENROLL_PREFIX = "00";
const NORMAL_PREFIX = "000";
const MAX_PREFIX = "0000";
const PREFIXES = new Set([ENROLL_PREFIX, NORMAL_PREFIX, MAX_PREFIX]);
export const ENROLLMENT_BURST = 15;
const TTL = 120;
const encoder = new TextEncoder();

function hex(value, length) {
  return typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
}

export function workPrefix(scope, count = 0) {
  if (scope === "enroll") return count < ENROLLMENT_BURST ? ENROLL_PREFIX : MAX_PREFIX;
  return NORMAL_PREFIX;
}

export function validWorkParameters({ cost, keyPrefix, extraWork = false }, scope, count = 0) {
  if (cost !== WORK_COST || !PREFIXES.has(keyPrefix)) return false;
  if (extraWork) return keyPrefix === MAX_PREFIX;
  return keyPrefix.length >= workPrefix(scope, count).length;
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

export async function challengeHeader(secret, keyId, device, scope, { count = 0, pressure = false, requestNonce, extraDigest } = {}) {
  // Omitting counter selects ALTCHA v2 probabilistic mode. All metadata is ASCII.
  const data = { scope, keyId, device };
  // Requests without device credentials have no stored nonce yet. Sign it into the challenge
  // so the solution still has to arrive with a fresh request signature.
  if (!device) data.requestNonce = requestNonce;
  // A second proof is issued only after the first was spent on a real miss.
  if (extraDigest) data.extraDigest = extraDigest;
  const challenge = await createChallenge({
    algorithm: ALGORITHM, deriveKey, keyLength: 32, cost: WORK_COST,
    keyPrefix: pressure || extraDigest ? MAX_PREFIX : workPrefix(scope, count),
    expiresAt: Math.floor(Date.now() / 1000) + TTL,
    data, hmacSignatureSecret: secret,
  });
  return { "X-EMS-Altcha-Challenge": btoa(JSON.stringify(challenge)) };
}

export async function verifyWork(encoded, secret, keyId, device, scope, digest) {
  if (!encoded || encoded.length > 2048) return null;
  try {
    const { challenge, solution } = JSON.parse(atob(encoded));
    const p = challenge.parameters;
    const extraWork = p.data?.extraDigest !== undefined;
    if (p.algorithm !== ALGORITHM || p.keyLength !== 32 || p.keySignature !== undefined ||
        !validWorkParameters({ cost: p.cost, keyPrefix: p.keyPrefix, extraWork }, scope) ||
        !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= Date.now() / 1000 ||
        p.data?.scope !== scope || p.data.keyId !== keyId || p.data.device !== device ||
        (extraWork && (!digest || p.data.extraDigest !== digest)) ||
        (!device && (typeof p.data.requestNonce !== "string" || !p.data.requestNonce)) ||
        !hex(p.nonce, 32) || !hex(p.salt, 32) ||
        !hex(challenge.signature, 64) || !hex(solution.derivedKey, 64) || !solution.derivedKey.startsWith(p.keyPrefix) ||
        !Number.isSafeInteger(solution.counter) || solution.counter < 0 || solution.counter > 0xffffffff) return null;
    const result = await verifySolution({ challenge, solution, deriveKey, hmacSignatureSecret: secret });
    const expiresAt = p.expiresAt * 1000;
    if (!result.verified || expiresAt <= Date.now()) return null;
    return { id: p.nonce, cost: p.cost, keyPrefix: p.keyPrefix, expiresAt,
      requestNonce: p.data.requestNonce, extraWork };
  } catch {
    return null;
  }
}

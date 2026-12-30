import { challengeHeader, challengeSecret, nextScope, verifyWork } from "./altcha.mjs";
import { b64urlEncode, json, safeEqual, sha256Hex } from "../../remote-api/src/util.js";
import { verifyRequestSignature } from "./request-signature.mjs";
import { availableBibles, bookMetadata, chapterRows, compactCatalog, searchRows } from "./content.mjs";
import { CATALOG_MAX_AGE, MAX_AGE, shareable } from "./shared-cache.mjs";

export const DEFAULT_ACCOUNT_SEATS = 3;
export const DEFAULT_DEVICE_REMOVALS_PER_30_DAYS = 2;

const API = "https://rest.api.bible/v1/bibles";
const DEVICE_TOKEN_TTL = 24 * 60 * 60; // Seconds; response expiry is Unix milliseconds.
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
const DEVICE_TOKEN_CONTEXT = "EMS:ems-bible-api:device:ems3:";
const pendingLoads = new Map();
const INTERNAL_IO_MS = 2000;
const MAX_QUEUE_MS = 10_000;
let pruneLoadsAt = 0;

class Failure extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// An installation's quota or extra proof must never apply to another caller
// waiting for the same cache fill.
class CallerLimit extends Failure {}

function upstreamFailure(error) {
  const timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
  return new Failure(timeout ? 504 : 502, timeout
    ? "API.Bible request timed out. Please try again."
    : "Could not reach API.Bible. Please try again.");
}

async function fetchUpstream(fetch, apiKey, path, maxBytes) {
  let res;
  try {
    res = await fetch(API + path, {
      headers: { "api-key": apiKey, Accept: "application/json" },
      cache: "no-store",
      // Manual mode works on older runtimes and never forwards the API key.
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    throw upstreamFailure(error);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    if ([301, 302, 303, 307, 308].includes(res.status)) throw new Failure(502, "API.Bible returned an unexpected redirect.");
    if (res.status === 429) throw new Failure(429, "API.Bible request limit reached.");
    if ([401, 403, 404].includes(res.status)) throw new Failure(403, "API.Bible content unavailable.");
    throw new Failure(502, "API.Bible request failed.");
  }
  try {
    return await readJson(res, maxBytes);
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") throw upstreamFailure(error);
    throw new Failure(502, "API.Bible returned an invalid or oversized response.");
  }
}

// Cache operations and Durable Object RPCs have no fetch abort signal. Bound
// the wait so a stalled operation can't keep a shared load alive indefinitely.
async function internalIO(task, cancellation, timeoutMs = INTERNAL_IO_MS) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Internal operation timed out"));
        cancellation?.abort();
      }, timeoutMs);
    });
    const pending = Promise.resolve().then(task);
    pending.catch(() => {});
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function optionalCache(operation, task, cancellation) {
  try {
    return await internalIO(task, cancellation);
  } catch {
    // Cache is an optimization, not an authorization or availability dependency.
    console.warn({ event: "bible_cache_failed", operation });
    return null;
  }
}

async function openRecord(storageKey, bytes, additionalData, maxAge, now) {
  const record = await decryptPayload(storageKey, bytes, additionalData);
  const age = now() - record.at;
  return Number.isSafeInteger(record.at) && age >= 0 && age < maxAge ? record : null;
}

async function readCachedRecord(cache, key, storageKey, additionalData, maxBytes, maxAge, now) {
  const read = new AbortController();
  const hit = await optionalCache("match", async () => {
    const response = await cache.match(key);
    if (!read.signal.aborted) return response;
    // A cache match can finish after its caller has already fallen back.
    await response?.body?.cancel().catch(() => {});
  }, read);
  if (!hit) return null;
  try {
    // 12-byte IV followed by AES-GCM ciphertext and a 16-byte tag.
    const bytes = await internalIO(() => readBytes(hit, maxBytes + 28, read.signal), read);
    const record = await openRecord(storageKey, bytes, additionalData, maxAge, now);
    if (record) return record;
  } catch {}
  if (!read.signal.aborted) await optionalCache("delete", () => cache.delete(key));
  return null;
}

function singleFlight(key, ctx, load) {
  const now = Date.now();
  // A cancelled invocation may never run its finally callback. Remove any
  // abandoned entries on subsequent traffic, even for unrelated cache keys.
  if (now >= pruneLoadsAt) {
    for (const [k, entry] of pendingLoads) if (entry.until <= now) pendingLoads.delete(k);
    pruneLoadsAt = now + MAX_QUEUE_MS;
  }
  const pending = pendingLoads.get(key);
  const join = pending && pending.until > now;
  const until = join ? pending.until : now + MAX_QUEUE_MS;
  // If a leader is refused before fetching, give the next waiter a turn.
  // Chaining avoids waking every waiter on each caller-specific denial.
  const fill = join ? pending.result.catch(error => {
    if (!(error instanceof CallerLimit)) throw error;
    if (Date.now() >= until) throw new Failure(503, "Bible service temporarily unavailable.");
    return load();
  }) : load();
  // Share only the parsed record. Streams belong to the initiating request,
  // and each caller still issues its own receipt and next challenge.
  const result = fill.finally(() => {
    if (pendingLoads.get(key)?.result === result) pendingLoads.delete(key);
  });
  pendingLoads.set(key, { result, until });
  // Let the fill finish for other callers if the first client disconnects.
  ctx?.waitUntil(result.catch(() => {}));
  return result;
}

async function reserveMiss(env, kind, installation, extraWork, challenge, slot) {
  let result;
  try {
    const breaker = env.UPSTREAM_BREAKER.getByName("api.bible");
    result = await internalIO(() => breaker.reserve(kind, installation, extraWork, slot, true));
    if (slot && result?.status === "pending") {
      // One bounded wait for another location's upstream request. The
      // follow-up RPC must return a hit or its own admission decision.
      result = await internalIO(() => breaker.waitForFill(kind, installation, extraWork, slot), null, MAX_QUEUE_MS);
    }
  } catch {
    throw new Failure(503, "Upstream throttling temporarily unavailable.");
  }
  if (result?.status === "ok") return result;
  if (result?.status === "hit" && slot && shareable(kind, result.bytes)) return result;
  if (result?.status === "challenge" && kind !== "catalog" && !extraWork) {
    const error = new CallerLimit(428, "A fresh EMS proof of work is required.");
    error.headers = await challenge();
    throw error;
  }
  if (result?.status === "limited" && Number.isSafeInteger(result.retryAfter) && result.retryAfter > 0) {
    const Limit = result.callerLimited || result.reason === "installation" || result.reason === "fairness" ? CallerLimit : Failure;
    throw new Limit(429, "API.Bible request limit reached.", result.retryAfter);
  }
  throw new Failure(503, "Upstream throttling temporarily unavailable.");
}

function searchQuery(value) {
  const query = typeof value === "string" ? value.trim() : "";
  if (!query || query.length > 200) throw new Failure(400, "Invalid search query.");
  // Ignore punctuation, spaces and combining marks when measuring short
  // Latin queries. A single character can be a word in other scripts.
  const chars = query.match(/[\p{L}\p{N}]/gu) ?? [];
  if (!chars.length || (chars.length < 3 && chars.some(c => /\p{Script=Latin}/u.test(c)))) {
    throw new Failure(400, "Invalid search query.");
  }
  return query;
}

async function* boundedBody(message, limit, signal) {
  if (!message.body) throw new Error();
  if (Number(message.headers.get("Content-Length")) > limit) {
    await message.body.cancel().catch(() => {});
    throw new Error();
  }
  const reader = message.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  let size = 0, finished = false;
  try {
    for (;;) {
      const { done, value: bytes } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      size += bytes.byteLength;
      if (size > limit) throw new Error();
      yield bytes;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    // A consumer can stop before EOF, for example on malformed UTF-8.
    if (!finished) {
      try { await reader.cancel(); } catch {}
    }
    reader.releaseLock();
  }
}

async function readJson(message, limit) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let value = "";
  for await (const bytes of boundedBody(message, limit)) {
    value += decoder.decode(bytes, { stream: true });
  }
  return JSON.parse(value + decoder.decode());
}

// Both signature verification and authenticated decryption need contiguous
// bytes. Reuse a single chunk, and grow only as more bytes actually arrive.
async function readBytes(message, limit, signal) {
  let body, size = 0;
  for await (const bytes of boundedBody(message, limit, signal)) {
    if (!body) {
      body = bytes;
    } else {
      if (size + bytes.length > body.length) {
        const capacity = Math.min(limit, Math.max(size * 2, size + bytes.length));
        const larger = new Uint8Array(capacity);
        larger.set(body.subarray(0, size));
        body = larger;
      }
      body.set(bytes, size);
    }
    size += bytes.length;
  }
  return body?.subarray(0, size) ?? new Uint8Array();
}

function base64ToBytes(encoded) {
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function deriveAesKey(purpose, secret) {
  const material = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`EMS:${purpose}:${secret}`),
  );
  return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptPayload(key, value, additionalData, limit) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = encoder.encode(JSON.stringify(value));
  if (data.byteLength > limit) throw new Error("Payload too large");
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, data));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return combined;
}

async function decryptPayload(key, bytes, additionalData) {
  if (bytes.byteLength <= 28) throw new Error("Ciphertext too short");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData },
    key,
    bytes.subarray(12),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

// A short-lived encrypted receipt lets any Cloudflare PoP report a FUMS view,
// even after cache eviction, without letting clients forge FUMS tokens or share
// receipts across devices.
const HEX_SHA256 = /^[a-f0-9]{64}$/;

async function receiptKey(env, device) {
  const secret = env.RECEIPT_SECRET || env.API_BIBLE_KEY;
  return deriveAesKey(`view:v1:${device.toLowerCase()}`, secret);
}

async function cacheEncryptionKey(env) {
  const revision = String(env.CACHE_REVISION || "1");
  return deriveAesKey(`cache:v2:${revision}`, env.API_BIBLE_KEY);
}

async function issueReceipt(key, token, expires, userId) {
  // Only small receipts go on the wire as Base64. Leave room for the
  // session ID and JSON framing inside the 8 KiB signed request limit.
  const uId = await sha256Hex(userId.trim());
  const bytes = await encryptPayload(key, { token, expires, uId }, undefined, 5900);
  return bytesToBase64(bytes);
}

async function acceptReceipt(key, value, now) {
  try {
    const record = await decryptPayload(key, base64ToBytes(value));
    if (
      record?.expires > now &&
      typeof record.token === "string" && record.token &&
      (record.uId === undefined || (typeof record.uId === "string" && HEX_SHA256.test(record.uId)))
    ) {
      return { token: record.token, ...(record.uId ? { uId: record.uId } : {}) };
    }
  } catch {}
  throw new Failure(400, "Invalid or expired view.");
}

function isCountryCode(value) {
  return typeof value === "string" && /^[A-Z]{2}$/.test(value);
}

function isPublicInfoUrl(value) {
  if (typeof value !== "string" || !/^https:\/\/[^\s]+$/i.test(value.trim())) return false;
  try {
    const url = new URL(value.trim());
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

function validPolicy(p) {
  return typeof p?.id === "string" && /^[a-f0-9]{16}-\d{2}$/.test(p.id) &&
    [p.notice, p.shortText].every(s => typeof s === "string" && s.trim()) &&
    isPublicInfoUrl(p.infoUrl) &&
    Array.isArray(p.countries) && p.countries.length > 0 &&
    p.countries.every(c => c === "*" || isCountryCode(c)) &&
    (p.excludedCountries === undefined ||
      (Array.isArray(p.excludedCountries) && p.excludedCountries.every(isCountryCode))) &&
    (p.publicDomain === undefined || typeof p.publicDomain === "boolean");
}

function parsePolicies(rawPolicies) {
  if (rawPolicies == null) return [];
  const policies = typeof rawPolicies === "string"
    ? (() => { try { return JSON.parse(rawPolicies); } catch { return null; } })()
    : rawPolicies;
  if (!Array.isArray(policies) || policies.length > 50 || !policies.every(validPolicy) ||
      new Set(policies.map(p => p.id)).size !== policies.length) {
    throw new Failure(503, "Invalid optional Worker translation policy.");
  }
  return policies;
}

// A removal overrides discovery and every allowlist. Only an explicit "*" stops
// the whole provider. The public revision contains neither credentials nor IDs.
async function removalPolicy(env) {
  const ids = env.REMOVED_BIBLES === undefined ? [] : env.REMOVED_BIBLES;
  const disabled = ids === "*";
  if (!disabled && (!Array.isArray(ids) ||
      !ids.every(id => typeof id === "string" && /^[a-f0-9]{16}-\d{2}$/.test(id)))) {
    throw new Failure(503, "Invalid Worker removal configuration.");
  }
  const revision = await sha256Hex(JSON.stringify([env.CACHE_REVISION || "1", ids]));
  return { disabled, removed: new Set(disabled ? [] : ids), revision };
}

// Desktop caches must also be invalidated when access or attribution changes.
// Keep the upstream catalog shared across operator policies and plans.
async function purgeRevision(env, removal) {
  const plan = env.PLAN_KIND || "commercial";
  if (plan === "commercial" && env.BIBLES == null) return removal.revision;
  return sha256Hex(JSON.stringify([removal.revision, plan, env.BIBLES]));
}

function resolveRequestCountry(request, env) {
  for (const value of [request.cf?.country, env.DEV_COUNTRY]) {
    const country = typeof value === "string" ? value.trim().toUpperCase() : "";
    if (isCountryCode(country) && country !== "XX") return country;
  }
  return "";
}

async function deviceSigningKey(env) {
  if (typeof env.DEVICE_TOKEN_SECRET !== "string" || env.DEVICE_TOKEN_SECRET.length < 32) {
    throw new Failure(503, "Configure the Worker device signing secret.");
  }
  return crypto.subtle.importKey(
    "raw", encoder.encode(env.DEVICE_TOKEN_SECRET), { name: "HMAC", hash: "SHA-256" },
    false, ["sign", "verify"],
  );
}

function deviceTokenMessage(payload, keyId, country) {
  // Reconstruct the key and country from each request to keep the token compact.
  const context = encoder.encode(`${DEVICE_TOKEN_CONTEXT}${keyId}:${country}`);
  const message = new Uint8Array(context.length + payload.length);
  message.set(context);
  message.set(payload, context.length);
  return message;
}

async function issueDeviceCredential(env, deviceId, keyId, country, now) {
  const key = await deviceSigningKey(env);
  const exp = Math.floor(now / 1000) + DEVICE_TOKEN_TTL;
  // 16 UUID bytes + 8-byte big-endian expiry + full 32-byte HMAC = 80 token characters.
  const record = new Uint8Array(56);
  const hex = deviceId.replace(/-/g, "");
  for (let i = 0; i < 16; i += 1) record[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  new DataView(record.buffer).setBigUint64(16, BigInt(exp));
  const signature = await crypto.subtle.sign("HMAC", key, deviceTokenMessage(record.subarray(0, 24), keyId, country));
  record.set(new Uint8Array(signature), 24);
  return { deviceId, accessToken: `ems3_${b64urlEncode(record)}`, tokenType: "Bearer", expiresAt: exp * 1000 };
}

async function verifyDeviceCredential(env, token, device, keyId, country, now) {
  if (!env.DEVICE_TOKEN_SECRET || !country) return false;
  const key = await deviceSigningKey(env);
  try {
    const parts = /^ems3_([A-Za-z0-9_-]{75})$/.exec(token);
    if (!parts) return false;
    const record = base64ToBytes(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
    if (record.length !== 56 || b64urlEncode(record) !== parts[1] || !await crypto.subtle.verify(
      "HMAC", key, record.subarray(24), deviceTokenMessage(record.subarray(0, 24), keyId, country),
    )) return false;
    const uuidHex = Array.from(record.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const expiry = new DataView(record.buffer).getBigUint64(16);
    if (expiry > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000))) return false;
    const exp = Number(expiry);
    const seconds = Math.floor(now / 1000);
    return uuidHex === device.replace(/-/g, "") && exp >= DEVICE_TOKEN_TTL &&
      exp - DEVICE_TOKEN_TTL <= seconds + 30 && exp > seconds;
  } catch {
    return false;
  }
}

const REMOVED_DEVICE_ERROR = "This computer was removed from your EMS account.";

function parseEnvInt(value) {
  return typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : value;
}

function resolveAccountSeats(account, env) {
  if (account?.seats !== undefined) {
    if (Number.isSafeInteger(account.seats) && account.seats >= 1 && account.seats <= 100) return account.seats;
    throw new Failure(503, "Invalid account seat limit.");
  }
  if (env.DEFAULT_ACCOUNT_SEATS === undefined) return DEFAULT_ACCOUNT_SEATS;
  const parsed = parseEnvInt(env.DEFAULT_ACCOUNT_SEATS);
  if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100) {
    return parsed;
  }
  throw new Failure(503, "Invalid account seat configuration.");
}

function resolveRemovalLimit(env) {
  if (env.DEVICE_REMOVALS_PER_30_DAYS === undefined) return DEFAULT_DEVICE_REMOVALS_PER_30_DAYS;
  const parsed = parseEnvInt(env.DEVICE_REMOVALS_PER_30_DAYS);
  if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 100) {
    return parsed;
  }
  throw new Failure(503, "Invalid device removal limit configuration.");
}

async function authenticateDevice(request, env, keyId, country, now) {
  const rawDevice = (request.headers.get("X-EMS-Device") || "").trim();
  const device = rawDevice.toLowerCase();
  const authorization = request.headers.get("Authorization") || "";
  const bearer = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(authorization);
  if (UUID.test(device) && bearer) {
    const token = bearer[1];
    // Signed credentials never fall back to the legacy registry on verification failure.
    if (token.startsWith("ems3_")) {
      if (await verifyDeviceCredential(env, token, device, keyId, country, now)) return { device, signed: true };
    } else if (!token.startsWith("ems2_") && env.EMS_DEVICES != null) {
      let devices;
      try {
        devices = typeof env.EMS_DEVICES === "string" ? JSON.parse(env.EMS_DEVICES) : env.EMS_DEVICES;
      } catch {
        throw new Failure(503, "Worker device registry is invalid.");
      }
      if (!devices || typeof devices !== "object" || Array.isArray(devices)) {
        throw new Failure(503, "Worker device registry is invalid.");
      }
      const entry = Object.hasOwn(devices, device) ? devices[device]
        : Object.hasOwn(devices, rawDevice) ? devices[rawDevice] : null;
      if (entry?.publicKey === keyId && safeEqual(await sha256Hex(token), entry.tokenHash)) return { device, signed: false };
    }
  }
  throw new Failure(401, "Check the EMS device ID and Worker access token.");
}

async function throttle(binding, key, message) {
  if (!binding) return; // Legacy-only deployments may not yet have limiter bindings.
  let result;
  try {
    result = await binding.limit({ key });
  } catch {
    throw new Failure(503, "Request throttling temporarily unavailable.");
  }
  if (result?.success !== true) throw new Failure(429, message, 60);
}

function ipBucket(headers) {
  let ip = headers.get("CF-Connecting-IP")?.trim();
  if (!ip || !/^[\da-f:.]+$/i.test(ip)) return "unknown";
  if (!ip.includes(":")) {
    const octets = ip.split(".");
    if (octets.length !== 4 || !octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return "unknown";
    if (Number(octets[0]) < 240) return octets.map(Number).join(".");
    // Only Cloudflare's Pseudo IPv4 overwrite mode uses Class E addresses.
    // Ignore this secondary header for ordinary IPv4 and IPv6 connections.
    ip = headers.get("CF-Connecting-IPv6")?.trim();
    if (!ip?.includes(":") || !/^[\da-f:.]+$/i.test(ip)) return "unknown";
  }

  // URL validates IPv6 and canonicalizes case, leading zeros and dotted tails.
  // Expand :: before taking the first four groups, even when it spans the /64.
  let host;
  try {
    host = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return "unknown";
  }
  const [left, right] = host.split("::");
  const groups = left ? left.split(":") : [];
  if (right !== undefined) {
    const tail = right ? right.split(":") : [];
    groups.push(...Array(8 - groups.length - tail.length).fill("0"), ...tail);
  }
  // IPv4-mapped addresses share their native IPv4 bucket.
  if (groups[5] === "ffff" && groups.slice(0, 5).every(group => group === "0")) {
    return groups.slice(6).flatMap(group => {
      const n = parseInt(group, 16);
      return [n >> 8, n & 255];
    }).join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

async function handle(request, env, { fetch, cache, openCache, now, signatureNow = now, ctx }) {
  const url = new URL(request.url);
  const route = url.pathname;

  if (request.method === "GET" && !url.search && route === "/v1/health") {
    const policy = await removalPolicy(env);
    return json(200, {
      ok: true,
      service: "ems-bible-api",
      domain: String(env.WORKER_DOMAIN || "bible-api.ems.church"),
      planKind: String(env.PLAN_KIND || "commercial"),
      protocol: 1,
      purgeRevision: await purgeRevision(env, policy),
      disabled: policy.disabled,
    });
  }

  if (
    request.method !== "POST" ||
    url.search ||
    !["/v1/enroll", "/v1/devices", "/v1/devices/remove", "/v1/versions", "/v1/books", "/v1/chapter", "/v1/search", "/v1/view"].includes(route)
  ) {
    throw new Failure(404, "Unknown Bible operation.");
  }
  const removal = await removalPolicy(env);
  if (removal.disabled) throw new Failure(403, "Bible service disabled.");
  if (!env.API_BIBLE_KEY || (!env.EMS_DEVICES && !env.DEVICE_TOKEN_SECRET) || !env.VIEWS) {
    throw new Failure(503, "Worker is not configured.");
  }
  if (env.DEVICE_TOKEN_SECRET && [env.IP_LIMITER, env.ENROLLMENT_LIMITER, env.LIMITER, env.SEARCH_LIMITER]
    .some((binding) => typeof binding?.limit !== "function")) {
    throw new Failure(503, "Configure the Worker rate limiters.");
  }
  if (route !== "/v1/view" && env.DEVICE_TOKEN_SECRET && typeof env.ACCOUNT_DEVICES?.getByName !== "function") {
    throw new Failure(503, "Configure the Worker account device registry.");
  }
  // Trust only Cloudflare's edge-provided address, never caller-supplied forwarding headers.
  // Missing addresses share a bucket rather than bypassing throttling in local/proxy setups.
  const ip = ipBucket(request.headers);
  const ipKey = `ip:${await sha256Hex(ip)}`;
  await throttle(env.IP_LIMITER, ipKey, "Too many requests from this IP.");

  const enrolling = route === "/v1/enroll";
  const deviceAdmin = route === "/v1/devices" || route === "/v1/devices/remove";
  if (enrolling) {
    if (!env.DEVICE_TOKEN_SECRET) throw new Failure(503, "Public enrollment is not configured.");
    if (typeof env.DEVICE_TOKEN_SECRET !== "string" || env.DEVICE_TOKEN_SECRET.length < 32) {
      throw new Failure(503, "Configure the Worker device signing secret.");
    }
    if (typeof env.ENROLLMENT_PRESSURE?.limit !== "function") throw new Failure(503, "Configure enrollment throttling.");
    await throttle(env.ENROLLMENT_LIMITER, ipKey, "Too many enrollment requests.");
  }

  let body, input;
  try {
    body = await readBytes(request, enrolling || deviceAdmin ? 1024 : 8192);
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new Failure(400, "Invalid request.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      ((enrolling || route === "/v1/devices") && Object.keys(input).length)) {
    throw new Failure(400, enrolling ? "Enrollment requires an empty JSON object." : "Invalid request.");
  }
  if (route === "/v1/devices/remove" &&
      (Object.keys(input).length !== 1 || typeof input.deviceId !== "string" || !UUID.test(input.deviceId.trim()))) {
    throw new Failure(400, "Invalid device ID.");
  }
  const hasCredentials = request.headers.has("Authorization");
  if (hasCredentials !== request.headers.has("X-EMS-Device") ||
      (!enrolling && !deviceAdmin && !hasCredentials) ||
      (deviceAdmin && hasCredentials) ||
      (hasCredentials && (request.headers.get("Authorization").length > 135 || request.headers.get("X-EMS-Device").length > 36))) {
    throw new Failure(401, "Incomplete EMS device credentials.");
  }
  const proof = await verifyRequestSignature(request, body, signatureNow());
  if (!proof) throw new Failure(403, "Invalid EMS request signature. Update EMS and check the system clock.");
  const country = resolveRequestCountry(request, env);
  const auth = hasCredentials ? await authenticateDevice(request, env, proof.keyId, country, now()) : { device: "", signed: false };
  const device = auth.device;
  if (enrolling && !country) throw new Failure(403, "Enrollment requires a known country.");
  if (hasCredentials) await throttle(env.LIMITER, device, "Too many requests.");
  if (route === "/v1/search") {
    await throttle(env.SEARCH_LIMITER, device, "Too many search requests.");
  }

  const operation = enrolling && hasCredentials ? "renew" : route.slice(4);
  const submission = request.headers.get("X-EMS-Altcha");
  let secret, claim, ticket;
  try {
    // View reporting still requires a valid signature, but never a puzzle.
    if (operation !== "view") secret = await challengeSecret(env);
    ticket = secret && submission
      ? await verifyWork(submission, secret, proof.keyId, device, operation, request.headers.get("Content-Digest")) : null;
    if (!hasCredentials && !ticket) {
      // Enrollment and account management accept previously unseen keys.
      // Require proof before allocating replay storage for any such key.
      claim = { status: "challenge", count: 0 };
    } else if (!hasCredentials && ticket.requestNonce === proof.nonce) {
      claim = { status: "replay" };
    } else {
      claim = await env.REQUEST_NONCES.getByName(proof.keyId)
        .claim(proof.nonce, proof.expiresAt, operation, ticket);
    }
    if (claim?.status === "challenge" && secret) {
      // Detect bursts of installations rotating keys behind one IP.
      const pressure = operation === "enroll" && !(await env.ENROLLMENT_PRESSURE.limit({ key: ipKey })).success;
      const headers = await challengeHeader(secret, proof.keyId, device, operation, {
        count: claim.count, pressure, requestNonce: proof.nonce,
      });
      return json(428, { error: "A fresh EMS proof of work is required." }, headers);
    }
  } catch {
    throw new Failure(503, "Request protection is unavailable.");
  }
  if (claim?.status === "replay") throw new Failure(409, "Duplicate or expired EMS request.");
  if (claim?.status !== "ok") throw new Failure(503, "Request protection is unavailable.");

  // Both static and automatically enrolled devices need a paid account.
  // Usage reporting can finish after expiration. It never returns content.
  let account;
  if (operation !== "view") {
    const grant = request.headers.get("X-EMS-Access");
    if (grant) {
      try {
        account = await internalIO(() => env.AUTH.authorize(grant, "licensed_bible_translations"));
      } catch {
        throw new Failure(503, "Account service unavailable.");
      }
    }
    if (typeof account?.userId !== "string" || !account.userId.trim()) {
      throw new Failure(402, "Web Bibles requires an active EMS subscription.");
    }
  }

  async function success(data, nextDevice = device) {
    return json(200, data, await challengeHeader(secret, proof.keyId, nextDevice, nextScope(operation), {
      requestNonce: proof.nonce,
    }));
  }
  if (deviceAdmin) {
    if (typeof env.ACCOUNT_DEVICES?.getByName !== "function") {
      throw new Failure(503, "Configure the Worker account device registry.");
    }
    await throttle(env.LIMITER, `acct:${await sha256Hex(account.userId)}`, "Too many requests.");
    const seats = resolveAccountSeats(account, env);
    const removalLimit = resolveRemovalLimit(env);
    const registry = env.ACCOUNT_DEVICES.getByName(account.userId);
    if (route === "/v1/devices") {
      let result;
      try {
        result = await internalIO(() => registry.list(proof.keyId, seats, removalLimit, now()));
      } catch {
        throw new Failure(503, "Account device registry unavailable.");
      }
      return success(result, "");
    }
    const targetId = input.deviceId.trim().toLowerCase();
    let result;
    try {
      result = await internalIO(() => registry.remove(targetId, proof.keyId, seats, removalLimit, now()));
    } catch {
      throw new Failure(503, "Account device registry unavailable.");
    }
    if (result?.status === "not_found") throw new Failure(404, "Device not found.");
    if (result?.status === "removal_limit") {
      const retryAfter = Number.isSafeInteger(result.nextRemovalAt)
        ? Math.max(1, Math.ceil((result.nextRemovalAt - now()) / 1000))
        : 3600;
      throw new Failure(429, "Device removal limit reached. Try again later.", retryAfter);
    }
    if (result?.status !== "ok") throw new Failure(503, "Account device registry unavailable.");
    const { status: _status, ...payload } = result;
    return success(payload, "");
  }
  if (enrolling) {
    let deviceId = device;
    if (typeof env.ACCOUNT_DEVICES?.getByName === "function") {
      const seats = resolveAccountSeats(account, env);
      const registry = env.ACCOUNT_DEVICES.getByName(account.userId);
      let enrolled;
      try {
        enrolled = await internalIO(() => registry.enroll(proof.keyId, country, seats, now(), device || null));
      } catch {
        throw new Failure(503, "Account device registry unavailable.");
      }
      if (enrolled?.status === "device_mismatch") {
        throw new Failure(401, "Check the EMS device ID and Worker access token.");
      }
      if (enrolled?.status === "removed") {
        throw new Failure(403, REMOVED_DEVICE_ERROR);
      }
      if (enrolled?.status === "limit_reached") {
        throw new Failure(403, "Your plan's device limit is full. Remove an unused computer in Preferences.");
      }
      if (enrolled?.status !== "ok" || !UUID.test(enrolled.deviceId || "")) {
        throw new Failure(503, "Account device registry unavailable.");
      }
      deviceId = enrolled.deviceId;
    } else if (!deviceId) {
      deviceId = crypto.randomUUID();
    }
    const credential = await issueDeviceCredential(env, deviceId, proof.keyId, country, now());
    return success(credential, credential.deviceId);
  }

  if (route === "/v1/view") {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim().toLowerCase() : "";
    if (!UUID.test(sessionId) || typeof input.receipt !== "string" || input.receipt.length > 8192) {
      throw new Failure(400, "Invalid view.");
    }
    const key = await receiptKey(env, device);
    const { token, uId } = await acceptReceipt(key, input.receipt, now());
    await env.VIEWS.send({ t: token, dId: device, sId: sessionId, ...(uId ? { uId } : {}) });
    return json(202, { accepted: true });
  }

  if (typeof env.ACCOUNT_DEVICES?.getByName === "function") {
    const seats = resolveAccountSeats(account, env);
    const registry = env.ACCOUNT_DEVICES.getByName(account.userId);
    let checked;
    try {
      checked = await internalIO(() => registry.verifyAndTouch(proof.keyId, device, country, seats, now(), !auth.signed));
    } catch {
      throw new Failure(503, "Account device registry unavailable.");
    }
    if (checked?.status === "removed") {
      throw new Failure(403, REMOVED_DEVICE_ERROR);
    }
    if (checked?.status === "limit_reached") {
      throw new Failure(403, "Your plan's device limit is full. Remove an unused computer in Preferences.");
    }
    if (checked?.status === "unregistered" || checked?.status === "device_mismatch") {
      throw new Failure(401, "Check the EMS device ID and Worker access token.");
    }
    if (checked?.status !== "ok") {
      throw new Failure(503, "Account device registry unavailable.");
    }
  }

  if (removal.removed.has(input.id)) throw new Failure(403, "Translation unavailable.");
  const query = route === "/v1/search" ? searchQuery(input.query) : null;
  const policies = parsePolicies(env.BIBLES);
  const planKind = String(env.PLAN_KIND || "commercial");
  if (route !== "/v1/versions" && (typeof input.id !== "string" || !/^[a-f0-9]{16}-\d{2}$/.test(input.id))) {
    throw new Failure(403, "Translation unavailable.");
  }
  if (route === "/v1/chapter" && (typeof input.chapter !== "string" || !/^[A-Z0-9]{3}\.[1-9]\d{0,2}$/.test(input.chapter))) {
    throw new Failure(400, "Invalid chapter.");
  }
  if (!country) {
    throw new Failure(403, route === "/v1/versions" ? "No translations enabled here." : "Translation unavailable.");
  }

  // Catalog entries are shared across users/countries; authorization is applied after retrieval.
  if (openCache) cache = await optionalCache("open", openCache);
  const catalogScope = await sha256Hex(
    JSON.stringify(["catalog:v4", env.API_BIBLE_KEY, removal.revision]),
  );
  const shared = env.SHARED_CACHE === true;
  const storageKey = (cache || shared) && await cacheEncryptionKey(env);

  let installation;
  async function load(path, normalize, updatedAt = "", {
    cacheScope, maxAge = MAX_AGE, maxBytes = 2 * 1024 * 1024, kind = operation,
  } = {}) {
    const hash = await sha256Hex(JSON.stringify([cacheScope, path, updatedAt]));
    // Authenticate the exact cache slot, including route, policy and revision.
    const additionalData = encoder.encode(hash);
    const key = new Request(`${url.origin}/_ems_bible/${hash}`);
    function writeEdge(bytes, at) {
      // Promotion between caches must never start a new freshness window.
      const seconds = Math.floor((at + maxAge - now()) / 1000);
      if (!cache || seconds <= 0) return;
      return optionalCache("put", () => cache.put(key, new Response(bytes, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": `public, max-age=${seconds}`,
          "Cache-Tag": "ems-bible",
        },
      })));
    }
    return singleFlight(key.url, ctx, async () => {
      // Share the parsed cache hit too. A burst should only buffer and
      // decrypt one copy of the catalog per isolate.
      if (cache) {
        const record = await readCachedRecord(cache, key, storageKey, additionalData, maxBytes, maxAge, now);
        if (record) return record;
      }
      // Use the verified signing key across countries, device IDs and renewals.
      installation ??= (await sha256Hex("EMS:upstream:" + proof.keyId)).slice(0, 32);
      const reserve = slot => reserveMiss(env, kind, installation, ticket?.extraWork === true, () =>
        challengeHeader(secret, proof.keyId, device, operation, { pressure: true, extraDigest: request.headers.get("Content-Digest") }), slot);
      let decision = await reserve(shared ? hash : null);
      if (decision.status === "hit") {
        const cached = decision.bytes;
        let record;
        try { record = await openRecord(storageKey, cached, additionalData, maxAge, now); } catch {}
        if (record) {
          await writeEdge(cached, record.at);
          if (now() < record.at + maxAge) return record;
        }
        // A bad or expired shared copy granted no upstream capacity.
        decision = await reserve(null);
      }
      let record, bytes;
      try {
        const at = now();
        const data = normalize(await fetchUpstream(fetch, env.API_BIBLE_KEY, path, maxBytes));
        record = { at, data };
        if (storageKey) {
          bytes = await optionalCache("encrypt", () => encryptPayload(storageKey, record, additionalData, maxBytes));
        }
      } finally {
        // Release waiters on errors and oversized fills too. Never send
        // plaintext, an upstream exception or a caller's credentials.
        const payload = shareable(kind, bytes) ? bytes : null;
        if (shared && (decision.fillId || payload)) {
          const write = optionalCache("share", () => env.UPSTREAM_BREAKER.getByName("api.bible")
            .remember(kind, hash, record?.at ?? null, payload, decision.fillId ?? null));
          if (ctx) ctx.waitUntil(write);
          else await write;
        }
      }
      if (bytes) await writeEdge(bytes, record.at);
      return record;
    });
  }

  const loadCatalog = () => load(
    "?include-full-details=true",
    (value) => {
      if (!Array.isArray(value?.data)) throw new Failure(502, "Invalid API.Bible catalog.");
      return compactCatalog(value.data).filter(bible => !removal.removed.has(bible.id));
    },
    "",
    { cacheScope: catalogScope, maxAge: CATALOG_MAX_AGE, maxBytes: 8 * 1024 * 1024, kind: "catalog" },
  );
  const catalog = await loadCatalog();
  if (route === "/v1/versions") {
    const versions = availableBibles(catalog.data, policies, country, planKind);
    if (!versions.length) throw new Failure(403, "No translations enabled here.");
    return success({ versions, planKind, purgeRevision: await purgeRevision(env, removal) });
  }

  // Re-check current catalog permissions before serving any cached Scripture.
  const authorizedBible = record => availableBibles(record.data, policies, country, planKind, input.id)[0];
  const bible = authorizedBible(catalog);
  if (!bible) throw new Failure(403, "Translation unavailable.");
  async function contentSuccess(data) {
    // An in-flight content fetch or shared fill can outlive the catalog
    // used to authorize it. Never release the old edition on a revision change.
    if (now() >= catalog.at + CATALOG_MAX_AGE) {
      const current = authorizedBible(await loadCatalog());
      if (!current) throw new Failure(403, "Translation unavailable.");
      if (current.updatedAt !== bible.updatedAt) throw new Failure(503, "Bible service temporarily unavailable.");
    }
    return success(data);
  }
  const scope = await sha256Hex(
    JSON.stringify(["content:v3", env.API_BIBLE_KEY, removal.revision, planKind, country, policies]),
  );
  const prefix = `/${bible.id}`;

  if (route === "/v1/books") {
    const books = await load(
      `${prefix}/books?include-chapters=true`,
      (value) => {
        try {
          return bookMetadata(value?.data);
        } catch {
          throw new Failure(502, "API.Bible returned invalid book metadata.");
        }
      },
      bible.updatedAt, { cacheScope: scope },
    );
    return contentSuccess({ books: books.data });
  }

  if (route === "/v1/search") {
    const limit = Number.isInteger(input.limit) ? Math.max(1, Math.min(50, input.limit)) : 25;
    const offset = Number.isInteger(input.offset) ? Math.max(0, Math.min(500, input.offset)) : 0;
    const searchParams = new URLSearchParams({
      query,
      limit: String(limit),
      offset: String(offset),
      fuzziness: "0",
    });
    const searchRecord = await load(
      `${prefix}/search?${searchParams.toString()}`,
      (value) => {
        const data = value?.data;
        const meta = value?.meta;
        const token = meta?.fumsToken;
        if (typeof token !== "string" || !token.trim() || token.length > 4096) {
          throw new Failure(502, "Invalid search response or missing FUMS token.");
        }
        const rawTotal = Number(data?.total);
        return {
          results: searchRows(data),
          total: Number.isSafeInteger(rawTotal) && rawTotal >= 0 ? rawTotal : 0,
          token,
        };
      },
      bible.updatedAt, { cacheScope: scope },
    );
    const key = await receiptKey(env, device);
    const receipt = await issueReceipt(key, searchRecord.data.token, searchRecord.at + 2 * MAX_AGE, account.userId);
    return contentSuccess({
      results: searchRecord.data.results,
      total: searchRecord.data.total,
      receipt,
      maxAgeMs: MAX_AGE,
    });
  }

  const path =
    `${prefix}/chapters/${input.chapter}` +
    "?content-type=json&include-notes=false&include-titles=false&include-chapter-numbers=false&include-verse-numbers=true";
  const chapter = await load(
    path,
    (value) => {
      const data = value?.data;
      const meta = value?.meta;
      const token = meta?.fumsToken;
      if (
        typeof token !== "string" ||
        !token.trim() ||
        token.length > 4096 ||
        data?.bibleId !== bible.id
      ) {
        throw new Failure(502, "Invalid Scripture response or missing FUMS token.");
      }
      let rows;
      try {
        rows = chapterRows(data, input.chapter);
      } catch {
        throw new Failure(502, "API.Bible returned invalid chapter content.");
      }
      return {
        rows,
        token,
        copyright: String(data.copyright || "").trim(),
      };
    },
    bible.updatedAt, { cacheScope: scope },
  );
  const { rows, token, copyright } = chapter.data;
  const key = await receiptKey(env, device);
  const receipt = await issueReceipt(key, token, chapter.at + 2 * MAX_AGE, account.userId);
  return contentSuccess({ rows, receipt, copyright, maxAgeMs: MAX_AGE });
}

export async function serve(request, env, runtime) {
  try {
    return await handle(request, env, runtime);
  } catch (error) {
    const route = new URL(request.url).pathname;
    const operation = ["/v1/health", "/v1/enroll", "/v1/devices", "/v1/devices/remove", "/v1/versions", "/v1/books", "/v1/chapter", "/v1/search", "/v1/view"]
      .includes(route) ? route.slice(4) : "unknown";
    if (!(error instanceof Failure) || error.status >= 500) {
      // Never log request bodies, credentials, Scripture, or subrequest URLs.
      console.error({ event: "bible_request_failed", operation,
        status: error instanceof Failure ? error.status : 502,
        category: error instanceof Failure ? error.message : "unexpected" });
    }
    if (error instanceof Failure) return json(error.status, { error: error.message },
      error.retryAfter ? { "Retry-After": String(error.retryAfter) } : error.headers);
    return json(502, { error: "Bible service temporarily unavailable." });
  }
}

export async function deliverViews(batch, send = fetch) {
  await Promise.all(
    batch.messages.map(async (message) => {
      try {
        const body = message.body;
        if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.t !== "string" || !body.t.trim()) {
          throw new Error();
        }
        const params = new URLSearchParams({ t: body.t });
        if (typeof body.dId === "string" && body.dId) params.set("dId", body.dId);
        if (typeof body.sId === "string" && body.sId) params.set("sId", body.sId);
        if (typeof body.uId === "string" && HEX_SHA256.test(body.uId)) params.set("uId", body.uId);
        const url = new URL("https://fums.api.bible/f3");
        url.search = params.toString();
        const res = await send(url.href, {
          cache: "no-store",
          redirect: "manual",
          signal: AbortSignal.timeout(8000),
        });
        await res.body?.cancel().catch(() => {});
        if (!res.ok) throw new Error();
        message.ack();
      } catch {
        console.warn({ event: "fums_retry", attempt: message.attempts });
        message.retry({ delaySeconds: Math.min(3600, 15 * 2 ** message.attempts) });
      }
    }),
  );
}

export default {
  async fetch(request, env, ctx) {
    const openCache = typeof caches !== "undefined" && caches?.open
      ? () => caches.open("ems-bible-v2") : null;
    return serve(request, env, { fetch, openCache, now: Date.now, ctx });
  },
  queue(batch) {
    return deliverViews(batch);
  },
};

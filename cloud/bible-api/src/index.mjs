import { b64urlEncode, json, safeEqual, sha256Hex } from "../../remote-api/src/util.js";
import { availableBibles, bookMetadata, chapterRows, searchRows } from "./content.mjs";

const API = "https://rest.api.bible/v1/bibles";
// 6 hours: well under API.Bible's 24-hour emergency takedown and 30-day recency limits.
const MAX_AGE = 6 * 60 * 60 * 1000;
const CATALOG_MAX_AGE = 30 * 60 * 1000;
const DEVICE_TOKEN_TTL = 24 * 60 * 60; // Seconds; response expiry is Unix milliseconds.
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
const DEVICE_TOKEN_CONTEXT = encoder.encode("EMS:ems-bible-api:device:ems2:");

class Failure extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function upstreamFailure(error) {
  const timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
  return new Failure(timeout ? 504 : 502, timeout
    ? "API.Bible request timed out. Please try again."
    : "Could not reach API.Bible. Please try again.");
}

async function optionalCache(operation, task) {
  try {
    return await task();
  } catch {
    // Cache is an optimization, not an authorization or availability dependency.
    console.warn({ event: "bible_cache_failed", operation });
    return null;
  }
}

async function readJson(message, limit) {
  if (!message.body) throw new Error();
  if (Number(message.headers.get("Content-Length")) > limit) {
    await message.body.cancel().catch(() => {});
    throw new Error();
  }
  const reader = message.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let value = "";
  for (;;) {
    const { done, value: bytes } = await reader.read();
    if (done) return JSON.parse(value + decoder.decode());
    size += bytes.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error();
    }
    value += decoder.decode(bytes, { stream: true });
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(encoded) {
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function deriveAesKey(purpose, secret) {
  const material = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`EMS:${purpose}:${secret}`),
  );
  return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptPayload(key, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = encoder.encode(JSON.stringify(value));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return bytesToBase64(combined);
}

async function decryptPayload(key, encoded) {
  const bytes = base64ToBytes(encoded);
  if (bytes.byteLength <= 12) throw new Error("Ciphertext too short");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, 12) },
    key,
    bytes.slice(12),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

// A short-lived encrypted receipt lets any Cloudflare PoP report a FUMS view,
// even after cache eviction, without letting clients forge FUMS tokens or share
// receipts across devices.
async function receiptKey(env, device) {
  const secret = env.RECEIPT_SECRET || env.API_BIBLE_KEY;
  return deriveAesKey(`view:v1:${device.toLowerCase()}`, secret);
}

async function cacheEncryptionKey(env) {
  const revision = String(env.CACHE_REVISION || "1");
  return deriveAesKey(`cache:v1:${revision}`, env.API_BIBLE_KEY);
}

async function issueReceipt(key, token, expires) {
  return encryptPayload(key, { token, expires });
}

async function acceptReceipt(key, value, now) {
  try {
    const record = await decryptPayload(key, value);
    if (record?.expires > now && typeof record.token === "string" && record.token) {
      return record.token;
    }
  } catch {}
  throw new Failure(400, "Invalid or expired view.");
}

function parsePolicies(rawPolicies) {
  if (rawPolicies == null) return [];
  const policies = typeof rawPolicies === "string"
    ? (() => { try { return JSON.parse(rawPolicies); } catch { return null; } })()
    : rawPolicies;
  if (!Array.isArray(policies) || policies.length > 50) {
    throw new Failure(503, "Invalid optional Worker translation policy.");
  }
  if (!policies.every((p) =>
    /^[a-f0-9]{16}-\d{2}$/.test(p?.id) &&
    [p.notice, p.shortText, p.infoUrl].every((s) => typeof s === "string" && s.trim()) &&
    /^https:\/\/[^\s]+$/i.test(p.infoUrl.trim()) &&
    Array.isArray(p.countries) &&
    p.countries.length > 0 &&
    p.countries.every((c) => c === "*" || /^[A-Z]{2}$/.test(c)))) {
    throw new Failure(503, "Invalid optional Worker translation policy.");
  }
  return policies;
}

function resolveRequestCountry(request, env) {
  const cfCountry = typeof request.cf?.country === "string" ? request.cf.country.trim().toUpperCase() : "";
  if (/^[A-Z]{2}$/.test(cfCountry) && cfCountry !== "XX" && cfCountry !== "T1") {
    return cfCountry;
  }
  const devFallback = typeof env.DEV_COUNTRY === "string" ? env.DEV_COUNTRY.trim().toUpperCase() : "";
  if (/^[A-Z]{2}$/.test(devFallback)) return devFallback;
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

function deviceTokenMessage(payload) {
  const message = new Uint8Array(DEVICE_TOKEN_CONTEXT.length + payload.length);
  message.set(DEVICE_TOKEN_CONTEXT);
  message.set(payload, DEVICE_TOKEN_CONTEXT.length);
  return message;
}

async function issueDeviceCredential(env, deviceId, now) {
  const key = await deviceSigningKey(env);
  const exp = Math.floor(now / 1000) + DEVICE_TOKEN_TTL;
  // 16 UUID bytes + 8-byte big-endian expiry + full 32-byte HMAC = 80 token characters.
  const record = new Uint8Array(56);
  const hex = deviceId.replace(/-/g, "");
  for (let i = 0; i < 16; i += 1) record[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  new DataView(record.buffer).setBigUint64(16, BigInt(exp));
  const signature = await crypto.subtle.sign("HMAC", key, deviceTokenMessage(record.subarray(0, 24)));
  record.set(new Uint8Array(signature), 24);
  return { deviceId, accessToken: `ems2_${b64urlEncode(record)}`, tokenType: "Bearer", expiresAt: exp * 1000 };
}

async function verifyDeviceCredential(env, token, device, now) {
  if (!env.DEVICE_TOKEN_SECRET) return false;
  const key = await deviceSigningKey(env);
  try {
    const parts = /^ems2_([A-Za-z0-9_-]{75})$/.exec(token);
    if (!parts) return false;
    const record = base64ToBytes(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
    if (record.length !== 56 || b64urlEncode(record) !== parts[1] || !await crypto.subtle.verify(
      "HMAC", key, record.subarray(24), deviceTokenMessage(record.subarray(0, 24)),
    )) return false;
    const uuidHex = Array.from(record.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const expiry = new DataView(record.buffer).getBigUint64(16);
    if (expiry > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000))) return false;
    const exp = Number(expiry);
    const seconds = Math.floor(now / 1000);
    return uuidHex === device.replace(/-/g, "") && exp >= DEVICE_TOKEN_TTL &&
      exp - DEVICE_TOKEN_TTL <= seconds && exp > seconds;
  } catch {
    return false;
  }
}

async function authenticateDevice(request, env, now) {
  const rawDevice = (request.headers.get("X-EMS-Device") || "").trim();
  const device = rawDevice.toLowerCase();
  const authorization = request.headers.get("Authorization") || "";
  const bearer = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(authorization);
  if (UUID.test(device) && bearer) {
    const token = bearer[1];
    // Signed credentials never fall back to the legacy registry on verification failure.
    if (token.startsWith("ems2_")) {
      if (await verifyDeviceCredential(env, token, device, now)) return device;
    } else if (/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
      let devices;
      try {
        devices = typeof env.EMS_DEVICES === "string" ? JSON.parse(env.EMS_DEVICES) : env.EMS_DEVICES;
      } catch {
        throw new Failure(503, "Worker device registry is invalid.");
      }
      const expectedHash = devices?.[device] || devices?.[rawDevice];
      if (safeEqual(await sha256Hex(token), expectedHash)) return device;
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

async function handle(request, env, { fetch, cache, now }) {
  const url = new URL(request.url);
  const route = url.pathname;

  if (request.method === "GET" && !url.search && route === "/v1/health") {
    return json(200, {
      ok: true,
      service: "ems-bible-api",
      domain: String(env.WORKER_DOMAIN || "bible-api.ems.church"),
      planKind: String(env.PLAN_KIND || "commercial"),
      protocol: 1,
    });
  }

  if (
    request.method !== "POST" ||
    url.search ||
    !["/v1/enroll", "/v1/versions", "/v1/books", "/v1/chapter", "/v1/search", "/v1/view"].includes(route)
  ) {
    throw new Failure(404, "Unknown Bible operation.");
  }
  if (!env.API_BIBLE_KEY || (!env.EMS_DEVICES && !env.DEVICE_TOKEN_SECRET) || !env.VIEWS) {
    throw new Failure(503, "Worker is not configured.");
  }
  if (env.DEVICE_TOKEN_SECRET && [env.IP_LIMITER, env.ENROLLMENT_LIMITER, env.LIMITER, env.SEARCH_LIMITER]
    .some((binding) => typeof binding?.limit !== "function")) {
    throw new Failure(503, "Configure the Worker rate limiters.");
  }
  // Trust only Cloudflare's edge-provided address, never caller-supplied forwarding headers.
  // Missing addresses share a bucket rather than bypassing throttling in local/proxy setups.
  const ip = request.headers.get("CF-Connecting-IP")?.trim().toLowerCase() || "unknown";
  const ipKey = `ip:${await sha256Hex(ip)}`;
  await throttle(env.IP_LIMITER, ipKey, "Too many requests from this IP.");

  if (route === "/v1/enroll") {
    if (!env.DEVICE_TOKEN_SECRET) throw new Failure(503, "Public enrollment is not configured.");
    await throttle(env.ENROLLMENT_LIMITER, ipKey, "Too many enrollment requests.");
    const input = await readJson(request, 1024).catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) {
      throw new Failure(400, "Enrollment requires an empty JSON object.");
    }
    const hasCredentials = request.headers.has("Authorization") || request.headers.has("X-EMS-Device");
    const device = hasCredentials ? await authenticateDevice(request, env, now()) : crypto.randomUUID();
    if (hasCredentials) await throttle(env.LIMITER, device, "Too many requests.");
    return json(200, await issueDeviceCredential(env, device, now()));
  }

  const device = await authenticateDevice(request, env, now());
  await throttle(env.LIMITER, device, "Too many requests.");
  if (route === "/v1/search") {
    await throttle(env.SEARCH_LIMITER, device, "Too many search requests.");
  }
  const input = await readJson(request, 8192).catch(() => null);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Failure(400, "Invalid request.");
  }

  if (route === "/v1/view") {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim().toLowerCase() : "";
    if (!UUID.test(sessionId) || typeof input.receipt !== "string" || input.receipt.length > 8192) {
      throw new Failure(400, "Invalid view.");
    }
    const key = await receiptKey(env, device);
    const token = await acceptReceipt(key, input.receipt, now());
    await env.VIEWS.send({ t: token, dId: device, sId: sessionId });
    return json(202, { accepted: true });
  }

  const country = resolveRequestCountry(request, env);
  const policies = parsePolicies(env.BIBLES);
  const planKind = String(env.PLAN_KIND || "commercial");

  // Catalog entries are shared across users/countries; authorization is applied after retrieval.
  const catalogScope = await sha256Hex(
    JSON.stringify(["catalog:v2", env.API_BIBLE_KEY, env.CACHE_REVISION]),
  );
  const scope = await sha256Hex(
    JSON.stringify(["content:v2", env.API_BIBLE_KEY, env.CACHE_REVISION, planKind, country, policies]),
  );
  const storageKey = await cacheEncryptionKey(env);

  async function load(path, normalize, updatedAt = "", {
    cacheScope = scope, maxAge = MAX_AGE, maxBytes = 2 * 1024 * 1024,
  } = {}) {
    const hash = await sha256Hex(JSON.stringify([cacheScope, path, updatedAt]));
    const key = new Request(`${url.origin}/_ems_bible/${hash}`);
    const hit = cache ? await optionalCache("match", () => cache.match(key)) : null;
    if (hit) {
      try {
        const envelope = await hit.json();
        const record = await decryptPayload(storageKey, envelope?.ciphertext || "");
        const age = now() - record.at;
        if (age >= 0 && age < maxAge) return record;
      } catch {}
      await optionalCache("delete", () => cache.delete(key));
    }
    const at = now();
    let res;
    try {
      res = await fetch(API + path, {
        headers: { "api-key": env.API_BIBLE_KEY, Accept: "application/json" },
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
    let value;
    try {
      value = await readJson(res, maxBytes);
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") throw upstreamFailure(error);
      throw new Failure(502, "API.Bible returned an invalid or oversized response.");
    }
    const record = { at, data: normalize(value) };
    if (cache) {
      await optionalCache("put", async () => {
        const ciphertext = await encryptPayload(storageKey, record);
        await cache.put(
          key,
          Response.json(
            { v: 1, ciphertext },
            {
              headers: {
                "Cache-Control": `public, max-age=${Math.floor(maxAge / 1000)}`,
                "Cache-Tag": "ems-bible",
              },
            },
          ),
        );
      });
    }
    return record;
  }

  const catalog = await load(
    "?include-full-details=true",
    (value) => {
      if (!Array.isArray(value?.data)) throw new Failure(502, "Invalid API.Bible catalog.");
      return value.data;
    },
    "",
    { cacheScope: catalogScope, maxAge: CATALOG_MAX_AGE, maxBytes: 8 * 1024 * 1024 },
  );
  const versions = availableBibles(catalog.data, policies, country, planKind);
  if (!versions.length) throw new Failure(403, "No translations enabled here.");
  if (route === "/v1/versions") {
    return json(200, { versions, planKind });
  }

  // Re-check current catalog permissions before serving any cached Scripture content.
  const bible = versions.find((v) => v.id === input.id);
  if (!bible) throw new Failure(403, "Translation unavailable.");
  const prefix = `/${bible.id}`;

  if (route === "/v1/books") {
    const books = await load(
      `${prefix}/books?include-chapters=true`,
      (value) => bookMetadata(value.data),
      bible.updatedAt,
    );
    return json(200, { books: books.data });
  }

  if (route === "/v1/search") {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query || query.length > 200) throw new Failure(400, "Invalid search query.");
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
      ({ data, meta }) => {
        const token = meta?.fumsToken;
        if (typeof token !== "string" || !token.trim() || token.length > 4096) {
          throw new Failure(502, "Invalid search response or missing FUMS token.");
        }
        return {
          results: searchRows(data),
          total: Number(data?.total) || 0,
          token,
        };
      },
      bible.updatedAt,
    );
    const key = await receiptKey(env, device);
    const receipt = await issueReceipt(key, searchRecord.data.token, searchRecord.at + 2 * MAX_AGE);
    return json(200, {
      results: searchRecord.data.results,
      total: searchRecord.data.total,
      receipt,
      maxAgeMs: MAX_AGE,
    });
  }

  if (typeof input.chapter !== "string" || !/^[A-Z0-9]{3}\.[1-9]\d{0,2}$/.test(input.chapter)) {
    throw new Failure(400, "Invalid chapter.");
  }
  const path =
    `${prefix}/chapters/${input.chapter}` +
    "?content-type=json&include-notes=false&include-titles=false&include-chapter-numbers=false&include-verse-numbers=true";
  const chapter = await load(
    path,
    ({ data, meta }) => {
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
    bible.updatedAt,
  );
  const { rows, token, copyright } = chapter.data;
  const key = await receiptKey(env, device);
  const receipt = await issueReceipt(key, token, chapter.at + 2 * MAX_AGE);
  return json(200, { rows, receipt, copyright, maxAgeMs: MAX_AGE });
}

export async function serve(request, env, runtime) {
  try {
    return await handle(request, env, runtime);
  } catch (error) {
    const route = new URL(request.url).pathname;
    const operation = ["/v1/enroll", "/v1/versions", "/v1/books", "/v1/chapter", "/v1/search", "/v1/view"]
      .includes(route) ? route.slice(4) : "unknown";
    if (!(error instanceof Failure) || error.status >= 500) {
      // Never log request bodies, credentials, Scripture, or subrequest URLs.
      console.error({ event: "bible_request_failed", operation,
        status: error instanceof Failure ? error.status : 502,
        category: error instanceof Failure ? error.message : "unexpected" });
    }
    if (error instanceof Failure) return json(error.status, { error: error.message },
      error.retryAfter ? { "Retry-After": String(error.retryAfter) } : {});
    return json(502, { error: "Bible service temporarily unavailable." });
  }
}

export async function deliverViews(batch, send = fetch) {
  await Promise.all(
    batch.messages.map(async (message) => {
      try {
        const url = new URL("https://fums.api.bible/f3");
        url.search = new URLSearchParams(message.body).toString();
        const res = await send(url.href, {
          cache: "no-store",
          redirect: "manual",
          signal: AbortSignal.timeout(8000),
        });
        await res.body?.cancel();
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
  async fetch(request, env) {
    const cache = typeof caches !== "undefined" && caches?.open
      ? await optionalCache("open", () => caches.open("ems-bible-v1"))
      : null;
    return serve(request, env, { fetch, cache, now: Date.now });
  },
  queue(batch) {
    return deliverViews(batch);
  },
};

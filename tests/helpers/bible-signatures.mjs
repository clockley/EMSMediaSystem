import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";

export function newInstallation() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const keyId = Buffer.concat([Buffer.from([4]), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]).toString("base64url");
  return { privateKey, keyId };
}

// Independent Node signer for Worker fixtures. The integration suite uses the
// real C# signer and only substitutes the keyring and Cloudflare bindings.
export async function signRequest(request, installation, now = Date.now(), nonce = randomUUID()) {
  const body = Buffer.from(await request.clone().arrayBuffer());
  const { headers } = request;
  headers.set("content-digest", "sha-256=:" + createHash("sha256").update(body).digest("base64") + ":");
  const fields = new Map([["@method", request.method], ["@target-uri", request.url], ["content-digest", headers.get("content-digest")]]);
  for (const name of ["x-ems-device", "authorization", "x-ems-access", "x-ems-altcha"]) {
    if (headers.has(name)) fields.set(name, headers.get(name));
  }
  const components = [...fields.keys()].map(name => JSON.stringify(name)).join(" ");
  const params = '(' + components + ');created=' + Math.floor(now / 1000) +
    ';nonce="' + nonce + '";keyid="' + installation.keyId + '";alg="ecdsa-p256-sha256"';
  fields.set("@signature-params", params);
  const message = [...fields].map(([name, value]) => JSON.stringify(name) + ": " + value).join("\n");
  const signature = sign("sha256", Buffer.from(message), { key: installation.privateKey, dsaEncoding: "ieee-p1363" });
  headers.set("signature-input", "ems=" + params);
  headers.set("signature", "ems=:" + signature.toString("base64") + ":");
  return request;
}

export function nonceStore() {
  const used = new Set();
  return {
    getByName(key) {
      return {
        async claim(nonce, expiresAt, scope, ticket) {
          const name = key + ":" + nonce;
          if (used.has(name)) return { status: "replay" };
          used.add(name);
          if (scope === "view") return { status: "ok" };
          if (!ticket) return { status: "challenge", count: 0 };
          const proof = key + ":work:" + ticket.id;
          if (used.has(proof)) return { status: "replay" };
          used.add(proof);
          return { status: "ok", count: 1 };
        },
      };
    },
  };
}

const REMOVAL_WINDOW_DAYS = 30;
const REMOVAL_WINDOW_MS = REMOVAL_WINDOW_DAYS * 24 * 60 * 60_000;

export function accountDevicesStore() {
  const accounts = new Map();
  function bucket(userId) {
    if (!accounts.has(userId)) accounts.set(userId, { devices: new Map(), removals: [] });
    return accounts.get(userId);
  }
  function prune(state, now) {
    const cutoff = now - REMOVAL_WINDOW_MS;
    state.removals = state.removals.filter(r => r.removedAt > cutoff);
  }
  function withinSeats(state, keyId, seats) {
    const ranked = [...state.devices.values()].sort((a, b) => {
      if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
      if (a.firstSeen !== b.firstSeen) return a.firstSeen - b.firstSeen;
      return a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0;
    });
    return ranked.slice(0, seats).some(d => d.keyId === keyId);
  }
  function payload(state, currentKeyId, seats, removalLimit, now) {
    prune(state, now);
    const counted = state.removals.filter(r => r.countsTowardLimit);
    const removalsUsed = counted.length;
    const blocking = counted.sort((a, b) => b.removedAt - a.removedAt)[removalLimit - 1];
    const nextRemovalAt = blocking ? blocking.removedAt + REMOVAL_WINDOW_MS : null;
    const devices = [...state.devices.values()].map(d => ({
      deviceId: d.deviceId,
      firstSeen: d.firstSeen,
      lastSeen: d.lastSeen,
      country: d.country,
      current: Boolean(currentKeyId && d.keyId === currentKeyId),
    }));
    devices.sort((a, b) => (a.current !== b.current ? (a.current ? -1 : 1) : b.lastSeen - a.lastSeen || a.firstSeen - b.firstSeen));
    return { seats, removalsUsed, removalsLimit: removalLimit, removalWindowDays: REMOVAL_WINDOW_DAYS, nextRemovalAt, devices };
  }
  return {
    getByName(userId) {
      return {
        async enroll(keyId, country, seats, now = Date.now(), preferredDeviceId = null) {
          const state = bucket(userId);
          prune(state, now);
          const preferred = preferredDeviceId ? preferredDeviceId.trim().toLowerCase() : null;
          const existing = state.devices.get(keyId);
          if (existing) {
            if (preferred && existing.deviceId !== preferred) return { status: "device_mismatch" };
            if (state.devices.size > seats && !withinSeats(state, keyId, seats)) return { status: "limit_reached" };
            if (now >= existing.lastSeen) Object.assign(existing, { lastSeen: now, country: country || existing.country });
            return { status: "ok", deviceId: existing.deviceId, reused: true };
          }
          if (state.removals.some(r => r.keyId === keyId)) return { status: "removed" };
          if (preferred && [...state.devices.values()].some(d => d.deviceId === preferred)) {
            return { status: "device_mismatch" };
          }
          if (state.devices.size >= seats) return { status: "limit_reached" };
          const deviceId = preferred || randomUUID();
          state.devices.set(keyId, { keyId, deviceId, firstSeen: now, lastSeen: now, country });
          return { status: "ok", deviceId, reused: false };
        },
        async verifyAndTouch(keyId, deviceId, country, seats, now = Date.now(), allowRegister = false) {
          const state = bucket(userId);
          prune(state, now);
          const normalized = deviceId.trim().toLowerCase();
          const existing = state.devices.get(keyId);
          if (existing) {
            if (existing.deviceId !== normalized) return { status: "device_mismatch" };
            if (state.devices.size > seats && !withinSeats(state, keyId, seats)) return { status: "limit_reached" };
            if (now >= existing.lastSeen) Object.assign(existing, { lastSeen: now, country: country || existing.country });
            return { status: "ok", deviceId: existing.deviceId };
          }
          if (state.removals.some(r => r.keyId === keyId)) return { status: "removed" };
          if (!allowRegister) return { status: "unregistered" };
          if ([...state.devices.values()].some(d => d.deviceId === normalized)) return { status: "device_mismatch" };
          if (state.devices.size >= seats) return { status: "limit_reached" };
          state.devices.set(keyId, { keyId, deviceId: normalized, firstSeen: now, lastSeen: now, country });
          return { status: "ok", deviceId: normalized };
        },
        async list(currentKeyId, seats, removalLimit, now = Date.now()) {
          return payload(bucket(userId), currentKeyId, seats, removalLimit, now);
        },
        async remove(targetDeviceId, currentKeyId, seats, removalLimit, now = Date.now()) {
          const state = bucket(userId);
          prune(state, now);
          const target = String(targetDeviceId || "").trim().toLowerCase();
          const entry = [...state.devices.values()].find(d => d.deviceId === target);
          if (!entry) return { status: "not_found", ...payload(state, currentKeyId, seats, removalLimit, now) };
          const overCap = state.devices.size > seats;
          const removalsUsed = state.removals.filter(r => r.countsTowardLimit).length;
          if (!overCap && removalsUsed >= removalLimit) {
            return { status: "removal_limit", ...payload(state, currentKeyId, seats, removalLimit, now) };
          }
          state.devices.delete(entry.keyId);
          state.removals.push({ keyId: entry.keyId, removedAt: now, countsTowardLimit: !overCap });
          return {
            status: "ok", removed: true, removedCurrent: Boolean(currentKeyId && entry.keyId === currentKeyId),
            ...payload(state, currentKeyId, seats, removalLimit, now),
          };
        },
      };
    },
  };
}

import { b64urlEncode } from "../../remote-api/src/util.js";

const encoder = new TextEncoder();
const SKEW_SECONDS = 120;
const COMPONENTS = '"@method" "@target-uri" "content-digest"';
const CREDENTIALS = ' "x-ems-device" "authorization"';
const PARAMETERS = /^;created=(0|[1-9][0-9]{0,11});nonce="([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})";keyid="([A-Za-z0-9_-]{87})";alg="ecdsa-p256-sha256"$/;

function decode(input) {
  return Uint8Array.from(atob(input), c => c.charCodeAt(0));
}

// Accept one RFC 9421 profile. The caller cannot choose the algorithm, omit
// covered fields or turn an authenticated renewal into an initial enrollment.
export async function verifyRequestSignature(request, body, now) {
  const headers = request.headers;
  const withCredentials = headers.has("authorization") || headers.has("x-ems-device");
  const input = headers.get("signature-input") || "";
  if (input.length > 512) return null;
  const access = headers.get("x-ems-access");
  if (access !== null && (!access || access.length > 2048)) return null;
  const work = headers.get("x-ems-altcha");
  if (work !== null && (!work || work.length > 2048)) return null;
  const prefix = "ems=(" + COMPONENTS + (withCredentials ? CREDENTIALS : "") +
    (access ? ' "x-ems-access"' : "") + (work ? ' "x-ems-altcha"' : "") + ")";
  if (!input.startsWith(prefix)) return null;
  const params = PARAMETERS.exec(input.slice(prefix.length));
  const sig = /^ems=:([A-Za-z0-9+/]{86}==):$/.exec(headers.get("signature") || "");
  if (!params || !sig) return null;

  const [, created, nonce, keyId] = params;
  if (Math.abs(Math.floor(now / 1000) - Number(created)) > SKEW_SECONDS) return null;
  const digest = "sha-256=:" + btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", body)))) + ":";
  if (headers.get("content-digest") !== digest) return null;

  const lines = [
    '"@method": ' + request.method,
    '"@target-uri": ' + request.url,
    '"content-digest": ' + digest,
  ];
  if (withCredentials) {
    lines.push('"x-ems-device": ' + headers.get("x-ems-device"), '"authorization": ' + headers.get("authorization"));
  }
  if (access) lines.push('"x-ems-access": ' + access);
  if (work) lines.push('"x-ems-altcha": ' + work);
  lines.push('"@signature-params": ' + input.slice(4));
  try {
    const point = decode(keyId.replace(/-/g, "+").replace(/_/g, "/"));
    const signature = decode(sig[1]);
    if (point[0] !== 4 || b64urlEncode(point) !== keyId || btoa(String.fromCharCode(...signature)) !== sig[1]) return null;
    const key = await crypto.subtle.importKey("raw", point, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, encoder.encode(lines.join("\n")))) return null;
  } catch {
    return null;
  }
  return { keyId, nonce, expiresAt: (Number(created) + SKEW_SECONDS + 1) * 1000 };
}

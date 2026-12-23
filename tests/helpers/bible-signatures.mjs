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

import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { solveChallenge } from "altcha-lib";

// Use Node's native PBKDF2 in the test client to avoid a WebCrypto key import
// on every trial. The Worker independently verifies each proof with WebCrypto.
function deriveKey({ algorithm, cost, keyLength }, salt, password) {
  assert.equal(algorithm, "PBKDF2/SHA-256");
  return { parameters: {}, derivedKey: pbkdf2Sync(password, salt, cost, keyLength, "sha256") };
}

export function challengeFrom(response) {
  const encoded = response.headers.get("X-EMS-Altcha-Challenge");
  assert.ok(encoded);
  return JSON.parse(Buffer.from(encoded, "base64").toString());
}

export async function solve(response) {
  const challenge = challengeFrom(response);
  const solution = await solveChallenge({ challenge, deriveKey });
  assert.ok(solution);
  return Buffer.from(JSON.stringify({ challenge, solution })).toString("base64");
}

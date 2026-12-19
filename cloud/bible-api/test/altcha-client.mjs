import assert from "node:assert/strict";
import { solveChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/web/pbkdf2";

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

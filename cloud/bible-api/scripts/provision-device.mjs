#!/usr/bin/env node
// Mint a random Worker access token for an EMS device ID and print the
// hashed EMS_DEVICES JSON entry without storing raw tokens on disk.
import { createHash, randomBytes, randomUUID } from "node:crypto";

const deviceId = (process.argv[2] || randomUUID()).trim().toLowerCase();
if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(deviceId)) {
  console.error("Usage: node scripts/provision-device.mjs [device-uuid]");
  process.exit(1);
}

const token = randomBytes(32).toString("base64url");
const tokenSha256 = createHash("sha256").update(token, "utf8").digest("hex");

console.log("EMS Device ID:", deviceId);
console.log("Worker Access Token (enter once in EMS Preferences -> Web Bible):", token);
console.log("\nEMS_DEVICES secret JSON entry (upload via `npx wrangler secret put EMS_DEVICES`):");
console.log(JSON.stringify({ [deviceId]: tokenSha256 }));

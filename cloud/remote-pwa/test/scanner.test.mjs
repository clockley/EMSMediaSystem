import test from "node:test";
import assert from "node:assert/strict";
import { scannedPairingCode } from "../public/scanner.mjs";

test("the scanner recognizes only the pairing URL for this remote", () => {
  const origin = "https://remote.ems.church";
  const code = "abcdefgh.ijklmnop";
  assert.equal(scannedPairingCode(origin + "/#pair=" + code, origin), code);
  for (const text of [code, "plain text", "https://other.example/#pair=" + code,
    origin + "/other#pair=" + code, origin + "/?pair=" + code, origin + "/#pair=expired"]) {
    assert.equal(scannedPairingCode(text, origin), null);
  }
});

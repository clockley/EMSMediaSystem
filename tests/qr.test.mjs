import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { QR_MAX_BYTES, encodeQr } from "../src/shared/qr.mjs";

const PAIR_URL =
  "https://remote.ems.church/#pair=9a8d50f36354b12d84ae8b4c1eba4db27cfea98d5eccefdabecc95dcab8da380.9OVuiwbKP-T4BARtfEmjQ2LwteoOGoE4rajDb08_urk";

const fingerprint = (qr) =>
  createHash("sha256").update(qr.modules.map((r) => r.map((b) => (b ? 1 : 0)).join("")).join("\n")).digest("hex");

test("a pairing link encodes to a stable version 8 symbol", () => {
  const qr = encodeQr(PAIR_URL);
  assert.equal(qr.version, 8);
  assert.equal(qr.size, 49);
  // This exact matrix was decoded back to PAIR_URL with OpenCV's QR detector.
  assert.equal(fingerprint(qr), "b9f4399632a042bfa114974cf87c61f96bdff59777cf92e6d4220d39e28323d2");
  assert.equal(fingerprint(encodeQr(PAIR_URL)), fingerprint(qr), "encoding is deterministic");
});

test("every symbol has the three finder patterns, timing lines and the dark module", () => {
  for (const text of ["a", "x".repeat(40), PAIR_URL, "é".repeat(90)]) {
    const { size, modules } = encodeQr(text);
    assert.equal(size % 4, 1);
    for (const [ox, oy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
      for (let d = 0; d < 7; d++) {
        for (const [x, y] of [[ox + d, oy], [ox + d, oy + 6], [ox, oy + d], [ox + 6, oy + d]]) {
          assert.equal(modules[y][x], true, "finder ring");
        }
      }
      assert.equal(modules[oy + 3][ox + 3], true, "finder core");
      assert.equal(modules[oy + 1][ox + 1], false, "finder gap");
    }
    for (let i = 8; i < size - 8; i++) assert.equal(modules[6][i], i % 2 === 0, "timing row");
    for (let i = 8; i < size - 8; i++) assert.equal(modules[i][6], i % 2 === 0, "timing column");
    assert.equal(modules[size - 8][8], true, "dark module");
  }
});

test("capacity grows with the version and text beyond it is refused", () => {
  assert.equal(encodeQr("x".repeat(14)).version, 1);
  assert.equal(encodeQr("x".repeat(15)).version, 2);
  assert.equal(encodeQr("x".repeat(QR_MAX_BYTES)).version, 10);
  assert.throws(() => encodeQr("x".repeat(QR_MAX_BYTES + 1)), RangeError);
});

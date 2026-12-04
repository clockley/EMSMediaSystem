import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { deflateSync } from "fflate";
import { readSelectedEntry } from "../src/shared/pptx-selected-entry.mjs";
import { PptxHandler } from "../node_modules/.store/ooxml-ui-virtual-5aff7ee3c6/node_modules/ooxml-core/dist/pptx/index.mjs";

const limits = {
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  fail: (message, limit, kind) => Object.assign(new Error(message), { limit, kind }),
};

function entry(magic, compressedContent, uncompressedSize) {
  return { name: "part", _data: { compression: { magic }, compressedContent,
    compressedSize: compressedContent.length, uncompressedSize } };
}

test("stored part reads have independent, exact-sized buffers", () => {
  const original = Buffer.from([1, 2, 3, 4]);
  const member = entry("\x00\x00", original.subarray(1, 3), 2);
  const first = readSelectedEntry(member, 0, limits);
  first.bytes[0] = 42;
  const next = readSelectedEntry(member, 0, limits);
  assert.deepEqual([...next.bytes], [2, 3]);
  assert.equal(next.bytes.buffer.byteLength, 2);
  assert.equal(next.owned, true);
});

test("deflate checks actual output length and preserves the guarded streaming fallback", () => {
  const expected = Uint8Array.from({ length: 30000 }, (_, i) => (i * i >>> 5) & 255);
  const compressed = deflateSync(expected);
  assert.ok(compressed.length > 1024);
  const part = entry("\x08\x00", compressed, expected.length);
  assert.deepEqual(readSelectedEntry(part, 0, limits).bytes, expected);
  assert.equal(readSelectedEntry(part, limits.maxTotalBytes, limits), undefined);
  part._data.uncompressedSize--;
  assert.throws(() => readSelectedEntry(part, 0, limits), { kind: "declaredSize" });
  part._data.uncompressedSize += 2;
  assert.throws(() => readSelectedEntry(part, 0, limits), /incorrect uncompressed size/);
  part._data.uncompressedSize = 2 * 1024 * 1024;
  assert.equal(readSelectedEntry(part, 0, limits), undefined);
});

test("the installed PPTX handler reads the selected slide through the hook", async () => {
  const file = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  const data = Uint8Array.from(file).buffer;
  const fast = new PptxHandler();
  const stock = new PptxHandler();
  const parts = new Set();
  try {
    const options = { slideIndices: [1] };
    const expected = await stock.load(data, options);
    const result = await fast.load(data, { ...options, readSelectedEntry(entry, ...args) {
      const value = readSelectedEntry(entry, ...args);
      if (value) parts.add(entry.name);
      return value;
    } });
    assert.deepEqual(result.slides, expected.slides);
    assert.equal(result.totalSlideCount, expected.totalSlideCount);
    assert.ok(parts.has("ppt/slides/slide2.xml"));
    assert.ok(!parts.has("ppt/slides/slide1.xml"));
  } finally {
    fast.dispose();
    stock.dispose();
  }
});

test("opening a typed ZIP leaves its input untouched and ordinary arrays still normalize", async () => {
  const require = createRequire(import.meta.url);
  const core = require.resolve("ooxml-core/pptx", { paths: [require.resolve("ooxml-ui/pptx/dom")] });
  const JSZip = createRequire(core)("jszip");
  const zip = new JSZip();
  zip.file("slide.xml", "slide");
  const bytes = await zip.generateAsync({ type: "uint8array" });
  const readOnly = new Proxy(bytes, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set() { throw new Error("JSZip rewrote its input"); },
  });
  for (const input of [readOnly, Array.from(bytes, value => value + 256)]) {
    const loaded = await JSZip.loadAsync(input);
    assert.equal(await loaded.file("slide.xml").async("string"), "slide");
  }
});

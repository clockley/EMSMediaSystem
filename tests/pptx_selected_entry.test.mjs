import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { deflateSync, strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { readSelectedEntry } from "../src/shared/pptx-selected-entry.mjs";
import { PptxHandler } from "ooxml-core/pptx";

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

test("thumbnail parsing reads the OLE preview and skips nonvisual slide parts", async () => {
  const parts = unzipSync(await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url)));
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const targets = [
    ["notes", rel + "/notesSlide", "../notesSlides/notesSlide1.xml", "<p:notes/>"],
    ["legacy", rel + "/comments", "../comments/comment1.xml", "<p:cmLst/>"],
    ["modern", "http://schemas.microsoft.com/office/2018/10/relationships/comments", "../comments/modern.xml", "<p188:cmLst/>"],
    ["custom", rel + "/customXml", "../customXml/item.xml", "<data/>"],
    ["embed", rel + "/oleObject", "../embeddings/document.bin", "payload"],
    ["preview", rel + "/image", "../media/preview.png", "preview"],
  ];
  const rels = "ppt/slides/_rels/slide1.xml.rels";
  const slide = "ppt/slides/slide1.xml";
  parts[rels] = strToU8(strFromU8(parts[rels]).replace("</Relationships>", targets.map(
    ([id, type, path]) => `<Relationship Id="${id}" Type="${type}" Target="${path}"/>`
  ).join("") + "</Relationships>"));
  for (const [, , path, content] of targets) parts[path.replace("../", "ppt/")] = strToU8(content);
  parts[slide] = strToU8(strFromU8(parts[slide]).replace("</p:spTree>", `<p:graphicFrame>
    <p:nvGraphicFramePr><p:cNvPr id="77" name="Object"/></p:nvGraphicFramePr>
    <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole">
    <p:oleObj r:id="embed"><p:embed/><p:pic><p:blipFill><a:blip r:embed="preview"/></p:blipFill></p:pic></p:oleObj>
    </a:graphicData></a:graphic></p:graphicFrame></p:spTree>
    <p:custDataLst><p:custData r:id="custom"/></p:custDataLst>`));
  const bytes = zipSync(parts);
  for (const thumbnailOnly of [false, true]) {
    const handler = new PptxHandler();
    const reads = new Set();
    try {
      await handler.load(bytes, { slideIndices: [], thumbnailOnly, readSelectedEntry(entry, ...args) {
        reads.add(entry.name);
        return readSelectedEntry(entry, ...args);
      } });
      reads.clear();
      const [loaded] = await handler.loadAdditionalSlides([0]);
      const ole = loaded.elements.find(element => element.type === "ole");
      assert.ok(ole);
      for (const [, , path] of targets.slice(0, -1)) {
        assert.equal(reads.has(path.replace("../", "ppt/")), !thumbnailOnly, path);
      }
      if (thumbnailOnly) {
        assert.ok(ole.previewImageData);
        assert.ok(reads.has("ppt/media/preview.png"));
        assert.equal(ole.oleEmbeddedData, undefined);
      }
    } finally {
      handler.dispose();
    }
  }
});

test("raw XML fallback preserves sibling and nested group drawing order", async () => {
  const shape = id => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="shape-${id}"/></p:nvSpPr><p:spPr>
    <a:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr></p:sp>`;
  const group = (id, children) => `<p:grpSp><p:nvGrpSpPr><p:cNvPr id='${id}' name="group-${id}"/></p:nvGrpSpPr>
    <p:grpSpPr/>${children}</p:grpSp>`;
  const xml = `<p:sld><p:cSld><p:spTree>${group(1, shape(2) + group(3, shape(4)) + shape(5))}
    ${group(6, group(7, shape(8)) + shape(9))}</p:spTree></p:cSld></p:sld>`;
  const handler = new PptxHandler();
  try {
    const runtime = handler.runtime;
    const parsed = runtime.parser.parse(xml);
    const indexed = await runtime.parseSlide(parsed, "ppt/slides/slide1.xml", xml);
    // A copied XML tree lacks the parser's WeakMap child-order records.
    const fallback = await runtime.parseSlide(structuredClone(parsed), "ppt/slides/slide1.xml", xml);
    const order = elements => elements.map(el => el.children ? order(el.children) : el.rawXml["p:nvSpPr"]["p:cNvPr"]["@_id"]);
    assert.deepEqual(order(indexed), [["2", ["4"], "5"], [["8"], "9"]]);
    assert.deepEqual(order(fallback), order(indexed));
  } finally {
    handler.dispose();
  }
});

test("metafile sizing is scoped to the preview handler", async () => {
  const parts = unzipSync(await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url)));
  parts["ppt/media/test.emf"] = Uint8Array.of(1);
  const bytes = zipSync(parts);
  for (const metafilePreviewSize of [{width: 1920, height: 1080}, undefined]) {
    const handler = new PptxHandler();
    try {
      const calls = [];
      await handler.load(bytes, {
        slideIndices: [], metafilePreviewSize,
        renderPicture(buffer, mime, width, height) {
          calls.push([mime, width, height]);
          return "data:image/png;base64,AQ==";
        },
      });
      await handler.getImageData("ppt/media/test.emf");
      assert.deepEqual(calls.at(-1), ["metafile", metafilePreviewSize?.width, metafilePreviewSize?.height]);
    } finally {
      handler.dispose();
    }
  }
});

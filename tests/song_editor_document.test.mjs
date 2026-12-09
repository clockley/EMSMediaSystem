import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import {
  parseSongEditorArrangement,
  parseSongEditorDocument,
  serializeSongEditorDocument,
  validateSongEditorArrangement,
} from "../src/shared/song-editor-document.mjs";
import { chunkSongSection } from "../src/shared/song-chunking.mjs";

const line = (id, text, extra = {}) => ({
  id, type: "lyricLine", primary: { lang: "en", segments: [{ type: "text", text }] }, ...extra,
});
const section = (id, label, blocks = [line(`${id}_line`, `${label} lyrics`)]) => ({
  id, label, kind: label.toLowerCase().split(" ")[0], blocks,
});
const song = (sections, extra = {}) => ({ schema: "ems.song.v1", id: "song", title: "Test", sections, ...extra });
const textOf = (block) => block.primary.segments.map((run) => run.text).join("");
const freeze = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

test("spec sample parses into canonical blocks and its arrangement produces eight slide occurrences", () => {
  const text = [
    "VERSE 1", "Morning light across the hills", "Hope awakens with the day", "",
    "We lift our voices together", "CHORUS", "Let our song rise high", "Let our hearts be glad",
    "VERSE 2", "Through the night we kept our hope", "Now we greet the dawn", "{Response}", "Together we sing",
  ].join("\n");
  const document = parseSongEditorDocument(text);
  assert.equal(document.valid, true);
  assert.deepEqual(document.diagnostics, []);
  assert.deepEqual(document.song.sections.map((item) => item.kind), ["verse", "chorus", "verse", "custom"]);
  const order = parseSongEditorArrangement("V1, C, V2, C, {Response}, BLANK, C", document.song);
  assert.equal(order.valid, true);
  const slides = order.entries.flatMap((entry) => entry.target ? [entry.target.kind] : chunkSongSection(
    document.song, document.song.sections.find((item) => item.id === entry.sectionId),
    { chunking: { mode: "blocksPerSlide", maxBlocks: 20 }, measure: () => ({ fits: true }) },
  ));
  assert.equal(slides.length, 8);
  assert.equal(slides[6], "blank");
  assert.equal(new Set(order.entries.map((entry) => entry.id)).size, order.entries.length);
});

test("all standard headings are whole-line, case-insensitive and optionally numbered", () => {
  const labels = ["verse 1", "ChOrUs", "Pre-Chorus 2", "Bridge", "Tag 3", "Intro", "Outro", "Interlude"];
  const result = parseSongEditorDocument(labels.map((label) => `${label}\nSome lyrics`).join("\n"));
  assert.deepEqual(result.song.sections.map((item) => item.kind), ["verse", "chorus", "pre-chorus", "bridge", "tag", "intro", "outro", "interlude"]);
  assert.equal(result.song.sections[2].number, 2);
  const literal = parseSongEditorDocument("Chorus of angels\nVerse 0\nblank\nTITLE\n<script>alert(1)</script>");
  assert.equal(literal.song.sections.length, 1);
  assert.equal(literal.song.sections[0].kind, "unlabeled");
  assert.equal(literal.song.sections[0].blocks.length, 5);
  assert.equal(textOf(literal.song.sections[0].blocks[4]), "<script>alert(1)</script>");
});

test("CRLF/CR and Unicode preserve original source offsets, escapes and meaningful whitespace", () => {
  const input = "  \u05e9\u05dc\u05d5\u05dd \ud83d\ude00  \r\nVerse 1\r\\CHORUS\n\\--\r\n\\{Literal}\r\n\\\\path\r\n  words  ";
  const document = parseSongEditorDocument(input);
  const normalized = parseSongEditorDocument(input.replace(/\r\n?/g, "\n"));
  assert.deepEqual(document.song, normalized.song);
  assert.equal(document.text, input);
  assert.deepEqual(document.song.sections.flatMap((item) => item.blocks.map(textOf)), [
    "  \u05e9\u05dc\u05d5\u05dd \ud83d\ude00  ", "CHORUS", "--", "{Literal}", "\\path", "  words  ",
  ]);
  for (const range of document.sourceMap) {
    const raw = input.slice(range.start, range.end);
    assert.equal(raw.includes("\r"), false);
    assert.equal(raw.includes("\n"), false);
    assert.equal(input.slice(range.contentStart, range.end), raw.startsWith("\\") ? raw.slice(1) : raw);
  }
  const heading = document.sourceMap.find((item) => item.type === "heading");
  assert.equal(heading.start, input.indexOf("Verse 1"));
  assert.equal(heading.line, 2);
  const restored = serializeSongEditorDocument(document.song, { previousDocument: document });
  assert.equal(restored.text, input);
});

test("hard spacers and explicit breaks split slides but soft blanks and soft newlines do not", () => {
  const document = parseSongEditorDocument("Verse 1\nFirst\n \t\n\nSecond\n--\n--\nThird\n\\\nFourth\u2028continued\n");
  const blocks = document.song.sections[0].blocks;
  assert.deepEqual(blocks.map((block) => block.type), ["lyricLine", "spacer", "spacer", "lyricLine", "lyricLine", "lyricLine", "lyricLine"]);
  assert.equal(blocks[3].manualBreakAfter, true);
  assert.equal(textOf(blocks[5]), "");
  assert.equal(textOf(blocks[6]), "Fourth\ncontinued");
  const chunks = chunkSongSection(document.song, document.song.sections[0], {
    chunking: { mode: "blocksPerSlide", maxBlocks: 30 }, measure: () => ({ fits: true }),
  });
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((chunk) => chunk.bodyText), ["First", "Second", "Third\n\nFourth\ncontinued"]);
  const serialized = serializeSongEditorDocument(document.song);
  assert.deepEqual(parseSongEditorDocument(serialized.text, { previousDocument: serialized }).song, document.song);
});

test("serialization and unchanged parse preserve complete existing AST, IDs and rich runs", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/songs/praise-ast.input.json", import.meta.url), "utf8"));
  fixture.sections[0].blocks[0] = line("b1", "", {
    type: "speaker", align: "right", paragraphStyle: { beforePt: 4, leftPt: 8 },
    primary: { lang: "de", extra: "keep", segments: [
      { type: "text", text: "Praise ", style: { bold: true, color: "#aabbcc" } },
      { type: "text", text: "to the Lord,", style: { italic: true, fontSizePt: 32 } },
    ] },
    translations: [{ lang: "fr", segments: [{ type: "text", text: "Louange" }] }],
    annotations: [{ type: "chord", value: "D", offset: 0 }], custom: { retained: true },
  });
  fixture.presentation.manualBreaks = [{ sectionId: "sec_v1", afterBlockId: "b1", custom: 1 }];
  freeze(fixture);
  const document = serializeSongEditorDocument(fixture);
  assert.ok(document.text.includes("\n--\n"));
  assert.ok(document.diagnostics.some((item) => item.code === "plain-text-lossy"));
  const parsed = parseSongEditorDocument(document.text, { previousDocument: document });
  assert.deepEqual(parsed.song, fixture);
  parsed.song.sections[0].blocks[0].primary.segments[0].style.bold = false;
  assert.equal(fixture.sections[0].blocks[0].primary.segments[0].style.bold, true);
});

test("edits preserve styles on unchanged ranges and inherit the affected run style", () => {
  const original = song([section("v", "Verse 1", [line("a", "", {
    primary: { lang: "en", segments: [
      { type: "text", text: "Hello ", style: { bold: true } },
      { type: "text", text: "world", style: { italic: true } },
    ] },
  })])]);
  const document = parseSongEditorDocument("Verse 1\nHello bright world", { song: freeze(original) });
  const block = document.song.sections[0].blocks[0];
  assert.equal(block.id, "a");
  assert.deepEqual(block.primary.segments, [
    { type: "text", text: "Hello ", style: { bold: true } },
    { type: "text", text: "bright ", style: { italic: true } },
    { type: "text", text: "world", style: { italic: true } },
  ]);
  const emoji = song([section("v", "Verse", [line("a", "\ud83d\ude00", { primary: { lang: "en", segments: [
    { type: "text", text: "\ud83d\ude00", style: { bold: true } },
  ] } })])]);
  assert.deepEqual(parseSongEditorDocument("Verse\n\ud83d\ude01", { song: emoji }).song.sections[0].blocks[0].primary.segments,
    [{ type: "text", text: "\ud83d\ude01", style: { bold: true } }]);
});

test("insertions, reordering and renaming retain identities without mutating arrangements", () => {
  const original = freeze(song([
    section("v", "Verse 1", [line("a", "Alpha"), line("b", "Beta")]),
    section("c", "Chorus", [line("c_line", "Sing")]),
  ], { playOrder: [{ id: "occurrence", sectionId: "v" }, { id: "repeat", sectionId: "v" }] }));
  const updated = parseSongEditorDocument("Chorus\nSing\nVerse 1\nInserted\nAlpha\nBeta\nBridge\nNew", { song: original });
  assert.deepEqual(updated.song.sections.map((item) => item.id).slice(0, 2), ["c", "v"]);
  assert.deepEqual(updated.song.sections[1].blocks.slice(1).map((block) => block.id), ["a", "b"]);
  assert.ok(!["a", "b", "c_line"].includes(updated.song.sections[1].blocks[0].id));
  const renamed = parseSongEditorDocument("Verse 2\nAlpha\nBeta\nChorus\nSing", { song: original });
  assert.equal(renamed.song.sections[0].id, "v");
  assert.equal(renamed.song.sections[0].number, 2);
  assert.deepEqual(renamed.song.playOrder, original.playOrder);
  const deleted = parseSongEditorDocument("Chorus\nSing", { song: original });
  assert.equal(deleted.song.sections[0].id, "c");
  assert.equal(deleted.valid, false);
  assert.equal(deleted.diagnostics.filter((item) => item.code === "unresolved-reference").length, 2);
});

test("removing a break removes stale global, section and block-level break representations", () => {
  for (const setup of [
    (value) => { value.presentation = { manualBreaks: [{ sectionId: "v", afterBlockId: "a" }], custom: "keep" }; },
    (value) => { value.sections[0].manualBreaks = ["a"]; },
    (value) => { value.sections[0].blocks[0].manualBreakAfter = true; },
    (value) => { value.sections[0].blocks[1].manualBreakBefore = true; },
  ]) {
    const original = song([section("v", "Verse", [line("a", "Alpha"), line("b", "Beta")])]);
    setup(original);
    const serialized = serializeSongEditorDocument(original);
    assert.deepEqual(parseSongEditorDocument(serialized.text, { previousDocument: serialized }).song, original);
    const updated = parseSongEditorDocument("Verse\nAlpha\nBeta", { song: original });
    assert.equal(serializeSongEditorDocument(updated.song).text.includes("--"), false);
    if (original.presentation) assert.equal(updated.song.presentation.custom, "keep");
  }
});

test("empty and malformed drafts yield usable ASTs and located diagnostics", () => {
  for (const input of ["", "\r\n \t\n", "--"]) assert.deepEqual(parseSongEditorDocument(input).song.sections, []);
  const document = parseSongEditorDocument("--\nChorus\nSing\nCHORUS\nAgain\n{Unclosed\nIntro");
  assert.deepEqual(document.diagnostics.map((item) => item.code), ["orphan-break", "malformed-heading", "duplicate-label"]);
  assert.ok(document.diagnostics.every((item) => Number.isInteger(item.start) && Number.isInteger(item.end)));
  assert.equal(document.valid, true);
  assert.notEqual(document.song.sections[0].id, document.song.sections[1].id);
  assert.equal(textOf(document.song.sections[1].blocks[1]), "{Unclosed");
  assert.deepEqual(document.song.sections[2].blocks, []);
});

test("empty/unlabeled sections, terminal spacers and nonstandard section roles round-trip", () => {
  for (const sections of [
    [{ id: "empty", kind: "unlabeled", blocks: [] }],
    [{ id: "spacer", kind: "unlabeled", blocks: [{ ...line("space", ""), type: "spacer" }] }],
    [{ id: "unknown", kind: "instrumental", blocks: [] }],
    [section("verse", "Verse", [line("a", "Alpha"), { ...line("space", ""), type: "spacer" }])],
    [{ id: "unlabeled", kind: "unlabeled", blocks: [line("literal", "CHORUS")] },
      { id: "second", kind: "unlabeled", blocks: [line("break_lyric", "--")] }],
  ]) {
    const original = song(sections);
    const document = serializeSongEditorDocument(original);
    assert.deepEqual(parseSongEditorDocument(document.text, { previousDocument: document }).song, original);
    const mapped = document.sourceMap.filter((record) => record.type === "block").map((record) => record.blockId);
    assert.deepEqual(mapped, sections.flatMap((item) => item.blocks.map((block) => block.id)));
  }
});

test("break-before flags stay at the edited boundary when adjacent lines move", () => {
  const original = song([section("v", "Verse", [line("a", "Alpha"), line("b", "Beta", { manualBreakBefore: true })])]);
  const document = parseSongEditorDocument("Verse\nAlpha\n--\nInserted\nBeta", { song: original });
  assert.equal(document.song.sections[0].blocks[0].manualBreakAfter, true);
  assert.equal(document.song.sections[0].blocks[2].manualBreakBefore, undefined);
  assert.equal(serializeSongEditorDocument(document.song).text, document.text);
});

test("deleted section break references are removed, while arrangement references are diagnosed", () => {
  const original = song([section("v", "Verse"), section("c", "Chorus")], {
    presentation: { manualBreaks: [{ sectionId: "v", afterBlockId: "v_line" }] },
    arrangements: [{ id: "main", sequence: ["v", { sectionId: "c", id: "chorus" }] }],
  });
  const document = parseSongEditorDocument("Chorus\nChorus lyrics", { song: original });
  assert.deepEqual(document.song.presentation.manualBreaks, []);
  assert.equal(document.valid, false);
  assert.equal(document.diagnostics[0].path, "arrangements.main");
  assert.deepEqual(document.song.arrangements, original.arrangements);
});

test("new IDs avoid all existing IDs and new lines use the song's default language", () => {
  const original = song([section("section", "Verse", [line("block", "Old")])], {
    languages: [{ id: "en" }, { id: "de", default: true }],
  });
  const document = parseSongEditorDocument("Verse\nNew\nOld\nBridge\nMore", { song: original });
  assert.equal(document.song.sections[1].id, "section_2");
  assert.equal(document.song.sections[0].blocks[0].id, "block_2");
  assert.equal(document.song.sections[0].blocks[0].primary.lang, "de");
  assert.equal(document.song.sections[0].blocks[1].primary.lang, "en");
});

test("arrangement aliases resolve standard/custom labels and reserve TITLE/BLANK", () => {
  const value = song([
    section("v", "Verse 1"), section("c", "Chorus"), section("p", "Pre-Chorus 1"),
    section("b", "Bridge"), section("t", "Tag"), section("i", "Intro"),
    section("r", "Response, all"), section("literal_blank", "Blank"),
  ]);
  value.sections[6].kind = value.sections[7].kind = "custom";
  const result = parseSongEditorArrangement("v1, 1, c, C1, P1, B, T, I, {Response, all}, TITLE, blank, {Blank}, v", value);
  assert.equal(result.valid, true);
  assert.deepEqual(result.entries.map((entry) => entry.sectionId || entry.target.kind), [
    "v", "v", "c", "c", "p", "b", "t", "i", "r", "title", "blank", "literal_blank", "v",
  ]);
  assert.equal(validateSongEditorArrangement(result.entries, value).valid, true);
  assert.deepEqual(parseSongEditorArrangement(" \n", value).entries, []);
});

test("ambiguous/missing aliases and empty tokens block publishing without disappearing", () => {
  const value = song([section("c1", "Chorus"), section("c2", "CHORUS"), section("other", "C")]);
  const input = "C, C1, missing, , c2";
  const result = parseSongEditorArrangement(input, value);
  assert.equal(result.valid, false);
  assert.equal(result.entries.length, 5);
  assert.deepEqual(result.diagnostics.map((item) => item.code), ["ambiguous-reference", "ambiguous-reference", "unresolved-reference", "unresolved-reference"]);
  assert.deepEqual(result.diagnostics[0].candidates, ["c1", "c2", "other"]);
  for (const item of result.diagnostics) assert.equal(input.slice(item.start, item.end).trim(), item.reference);
  assert.equal(result.entries[4].sectionId, "c2");
  assert.equal(parseSongEditorArrangement("{unclosed", value).valid, false);
});

test("arrangement occurrence IDs/extensions survive reorder and repeats remain unique", () => {
  const value = song([section("v", "Verse 1"), section("c", "Chorus")]);
  const previousEntries = freeze([
    { id: "first", sectionId: "v", enabled: false, custom: { keep: true } },
    { id: "chorus", sectionId: "c", enabled: true },
    { id: "repeat", sectionId: "v", enabled: true },
  ]);
  const result = parseSongEditorArrangement("C, V1, V1, V1", value, { previousEntries });
  assert.deepEqual(result.entries.slice(0, 3).map((item) => item.id), ["chorus", "first", "repeat"]);
  assert.equal(new Set(result.entries.map((item) => item.id)).size, 4);
  assert.equal(result.entries[1].enabled, false);
  result.entries[1].custom.keep = false;
  assert.equal(previousEntries[0].custom.keep, true);
  const invalid = validateSongEditorArrangement([
    "v", { id: "same", sectionId: "c" }, { id: "same", sectionId: "gone", enabled: false }, "V1",
  ], value);
  assert.equal(invalid.valid, false);
  assert.deepEqual(invalid.diagnostics.map((item) => item.code), ["unresolved-reference", "duplicate-entry-id", "unresolved-reference"]);
});

test("legacy bracket headings and triple-dash breaks coexist with spec forms", () => {
  const input = " [Verse 1] \r\nAlpha\r\n---\r\nBeta\r\nCHORUS\r\nSing\r\n--\r\nAgain\r\n[Pre-Chorus 2]\r\nWait\r\n[Response]\r\nTogether\r\n{Tag custom}\r\nEnd";
  const document = parseSongEditorDocument(input);
  assert.equal(document.valid, true);
  assert.deepEqual(document.diagnostics, []);
  assert.deepEqual(document.song.sections.map(({ kind, label, number }) => [kind, label, number]), [
    ["verse", "Verse 1", 1], ["chorus", "CHORUS", undefined],
    ["pre-chorus", "Pre-Chorus 2", 2], ["custom", "Response", undefined],
    ["custom", "Tag custom", undefined],
  ]);
  assert.deepEqual(document.sourceMap.filter((record) => record.type === "break").map((record) => input.slice(record.start, record.end)), ["---", "--"]);
  assert.equal(document.song.sections[0].blocks[0].manualBreakAfter, true);
  const chunks = chunkSongSection(document.song, document.song.sections[0], {
    chunking: { mode: "blocksPerSlide", maxBlocks: 30 }, measure: () => ({ fits: true }),
  });
  assert.deepEqual(chunks.map((chunk) => chunk.bodyText), ["Alpha", "Beta"]);
  const restored = serializeSongEditorDocument(document.song, { previousDocument: document });
  assert.equal(restored.text, input);
  assert.deepEqual(parseSongEditorDocument(restored.text, { previousDocument: restored }).song, document.song);
  assert.equal(parseSongEditorArrangement("V1, C, P2, {Response}", document.song).valid, true);
});

test("legacy markers are whole-line only and can be escaped as literal lyrics", () => {
  const lyrics = ["[Verse 1]", "---", " [Chorus] ", "\t---\t", "\\[Verse 2]", "[Verse 1] forever", "----", "We --- sing", "[D]our song"];
  const original = song([section("v", "Verse", lyrics.map((text, index) => line(`l${index}`, text)))]);
  const document = serializeSongEditorDocument(original);
  assert.ok(document.text.includes("\\[Verse 1]"));
  assert.ok(document.text.includes("\\---"));
  const parsed = parseSongEditorDocument(document.text, { previousDocument: document });
  assert.deepEqual(parsed.song, original);
  assert.deepEqual(parsed.song.sections[0].blocks.map(textOf), lyrics);
  const raw = parseSongEditorDocument("Verse\n\\[Verse 1]\n\\---\n[Verse 1] forever\n----\nWe --- sing\n[D]our song");
  assert.equal(raw.song.sections.length, 1);
  assert.deepEqual(raw.song.sections[0].blocks.map(textOf), ["[Verse 1]", "---", "[Verse 1] forever", "----", "We --- sing", "[D]our song"]);
  assert.equal(parseSongEditorDocument("---").diagnostics[0].code, "orphan-break");
});

test("changing only legacy/spec notation retains section IDs, styles and arrangements", () => {
  const original = freeze(song([
    section("v", "Verse 1", [line("a", "Alpha", { align: "right" })]),
    section("c", "Chorus", [line("b", "Sing")]),
  ], { playOrder: [{ id: "first", sectionId: "v" }] }));
  const document = parseSongEditorDocument("[Chorus]\nUpdated chorus\n[Verse 1]\nUpdated verse", { song: original });
  assert.deepEqual(document.song.sections.map((item) => item.id), ["c", "v"]);
  assert.equal(document.song.sections[1].blocks[0].id, "a");
  assert.equal(document.song.sections[1].blocks[0].align, "right");
  assert.deepEqual(document.song.playOrder, original.playOrder);
  const duplicate = parseSongEditorDocument("[Verse 1]\nAlpha\nVerse 1\nBeta");
  assert.equal(duplicate.diagnostics[0].code, "duplicate-label");
  assert.equal(parseSongEditorArrangement("V1", duplicate.song).valid, false);
});

test("an empty AST serializes to empty text, never a spurious lyric", () => {
  const original = song([]);
  const document = serializeSongEditorDocument(original);
  assert.equal(document.text, "");
  assert.deepEqual(document.sourceMap, []);
  assert.deepEqual(parseSongEditorDocument(document.text, { previousDocument: document }).song, original);
});

test("reordered duplicate labels preserve the IDs and formatting of their content", () => {
  const original = song([
    section("first", "Chorus", [line("a", "Alpha", { align: "right" })]),
    section("second", "Chorus", [line("b", "Beta", { align: "left" })]),
  ], { playOrder: [{ sectionId: "first" }, { sectionId: "second" }] });
  const document = parseSongEditorDocument("[Chorus]\nBeta\nCHORUS\nAlpha", { song: freeze(original) });
  assert.deepEqual(document.song.sections.map((item) => item.id), ["second", "first"]);
  assert.deepEqual(document.song.sections.map((item) => item.blocks[0].id), ["b", "a"]);
  assert.deepEqual(document.song.sections.map((item) => item.blocks[0].align), ["left", "right"]);
  assert.deepEqual(document.song.playOrder, original.playOrder);
});

test("no-op parsing preserves spacer payloads and original embedded newline runs", () => {
  const original = freeze(song([section("v", "Verse", [
    line("multiline", "", { primary: { lang: "en", segments: [
      { type: "text", text: "Alpha\r", style: { bold: true } },
      { type: "text", text: "\nBeta\rGamma\u2028Delta", style: { italic: true } },
    ] } }),
    line("space", " \t", { type: "spacer", paragraphStyle: { afterPt: 12 } }),
    line("last", "End"),
  ])]));
  const document = serializeSongEditorDocument(original);
  const parsed = parseSongEditorDocument(document.text, { previousDocument: document });
  assert.deepEqual(parsed.song, original);
  assert.deepEqual(parsed.sourceMap.filter((record) => record.type === "block").map((record) => record.blockId), ["multiline", "space", "last"]);
  const edited = parseSongEditorDocument(document.text.replace("End", "Ending"), { previousDocument: document });
  assert.deepEqual(edited.song.sections[0].blocks.slice(0, 2), original.sections[0].blocks.slice(0, 2));
  const inlineEdit = parseSongEditorDocument(document.text.replace("Delta", "Delta!"), { previousDocument: document });
  assert.deepEqual(inlineEdit.song.sections[0].blocks[0].primary.segments, [
    ...original.sections[0].blocks[0].primary.segments,
    { type: "text", text: "!", style: { italic: true } },
  ]);
});

test("custom labels containing structural characters survive text and document round-trips", () => {
  const labels = ["Response {all}", "A\\B", "Line\nTwo", "Other\rLine", "Soft\u2028line", "[Verse 1]"];
  const original = song(labels.map((label, index) => ({ ...section(`s${index}`, label, [line(`b${index}`, "Sing")]), kind: "custom" })));
  const document = serializeSongEditorDocument(freeze(original));
  const fresh = parseSongEditorDocument(document.text);
  assert.deepEqual(fresh.song.sections.map((item) => item.label), labels);
  assert.equal(fresh.diagnostics.length, 0);
  assert.deepEqual(parseSongEditorDocument(document.text, { previousDocument: document }).song, original);
  assert.deepEqual(document.sourceMap.filter((record) => record.type === "heading").map((record) => record.sectionId), original.sections.map((item) => item.id));
});

test("moving the initial unlabeled section does not reset its hidden metadata", () => {
  const original = song([
    { id: "unlabeled", kind: "unlabeled", blocks: [line("a", "Alpha")] },
    section("c", "Chorus", [line("b", "Beta")]),
  ]);
  const document = parseSongEditorDocument("Chorus\nBeta\n{}\nAlpha", { song: original });
  assert.deepEqual(document.song.sections, [original.sections[1], original.sections[0]]);
});

test("all compiler-supported manual break references survive no-op parsing and can be removed", () => {
  for (const reference of ["a", { afterBlockId: "a" }, { sectionId: "v", blockId: "a" }, { sectionId: "v", after: "a" }]) {
    const original = song([section("v", "Verse", [line("a", "Alpha"), line("b", "Beta")])], {
      presentation: { manualBreaks: [reference] },
    });
    const document = serializeSongEditorDocument(original);
    assert.deepEqual(parseSongEditorDocument(document.text, { previousDocument: document }).song, original);
    const removed = parseSongEditorDocument(document.text.replace("\n--", ""), { previousDocument: document });
    assert.deepEqual(removed.song.presentation.manualBreaks, []);
    assert.equal(serializeSongEditorDocument(removed.song).text.includes("--"), false);
  }
  const original = song([section("v", "Verse", [line("a", "Alpha", { manualBreakAfter: true })])], {
    presentation: { manualBreaks: [{ sectionId: "v", custom: "section-only" }] },
  });
  const document = serializeSongEditorDocument(original);
  assert.deepEqual(parseSongEditorDocument(document.text, { previousDocument: document }).song, original);
});

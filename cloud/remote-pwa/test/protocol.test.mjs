import assert from "node:assert/strict";
import test from "node:test";
import {
  action, hello, bibleRequest, emptyView, isDisplayableKind, thumbnailGet, parseHost, parsePairing, parseSignalData, reduce, sanitizeDeviceName,
  signalingUrl, slidesRequest, validateWelcome, newRequestId, nextShowable,
} from "../public/protocol.mjs";

const SID = "9a8d50f36354b12d84ae8b4c1eba4db27cfea98d5eccefdabecc95dcab8da380";
const TOK = "9OVuiwbKP-T4BARtfEmjQ2LwteoOGoE4rajDb08_urk";

test("pairing codes are accepted from a URL, fragment or bare code and nothing else", () => {
  const code = `${SID}.${TOK}`;
  assert.equal(parsePairing(`https://remote.ems.church/#pair=${code}`), code);
  assert.equal(parsePairing(`#pair=${code}`), code);
  assert.equal(parsePairing(code), code);
  for (const bad of ["", "#pair=", "#pair=a.b", `#pair=${SID}`, `#pair=${code}<script>`, "x".repeat(600), null, 7]) {
    assert.equal(parsePairing(bad), null, String(bad));
  }
});

test("device names are cleaned and bounded", () => {
  assert.equal(sanitizeDeviceName("  Pastor\u202e's phone\u0000 "), "Pastor's phone");
  assert.equal([...sanitizeDeviceName("x".repeat(100))].length, 40);
  assert.equal(sanitizeDeviceName("   ", "Phone"), "Phone");
});

test("outbound actions are validated and match the host's strict schema", () => {
  const msg = JSON.parse(action("schedule.select", "r1-abc", "item_1", 4));
  assert.deepEqual(msg, { v: 1, type: "schedule.select", requestId: "r1-abc", itemId: "item_1", scheduleRevision: 4 });
  assert.equal(JSON.parse(action("presentation.stop", "r2", "i", 1)).type, "presentation.stop");
  assert.throws(() => action("presentation.delete", "r1", "i", 1));
  assert.throws(() => action("schedule.select", "bad id", "i", 1));
  assert.throws(() => action("schedule.select", "r1", "i/../x", 1));
  assert.throws(() => action("schedule.select", "r1", "i", -1));
  assert.throws(() => action("schedule.select", "r1", "i", 1.5));
  assert.ok(newRequestId(1234).length <= 64);
  assert.ok(/^[A-Za-z0-9_.:-]+$/.test(newRequestId(99)));
});

test("host messages are validated, normalized and bounded", () => {
  const snap = parseHost(JSON.stringify({
    v: 1, type: "schedule.snapshot", revision: 3,
    items: [
      { id: "a", kind: "song", name: "Amazing\u0007 Grace", displayable: true },
      { id: "b", kind: "section", name: "Worship", displayable: true }, // sections can never be shown
    ],
  }));
  assert.equal(snap.items[0].name, "Amazing Grace");
  assert.equal(snap.items[0].displayable, true);
  assert.equal(snap.items[1].displayable, false);

  const bad = [
    "not json", "{}", JSON.stringify({ v: 2, type: "hello" }),
    JSON.stringify({ v: 1, type: "schedule.snapshot", revision: -1, items: [] }),
    JSON.stringify({ v: 1, type: "schedule.snapshot", revision: 1, items: [{ id: "a", kind: "song" }, { id: "a", kind: "song" }] }),
    JSON.stringify({ v: 1, type: "schedule.snapshot", revision: 1, items: [{ id: "a", kind: "evil" }] }),
    JSON.stringify({ v: 1, type: "schedule.snapshot", revision: 1, items: [{ id: "<img>", kind: "song" }] }),
    JSON.stringify({ v: 1, type: "presentation.state", revision: 1, scheduleRevision: 1, selectedItemId: "x y", liveItemId: "" }),
    JSON.stringify({ v: 1, type: "who" }),
    "x".repeat(300000),
  ];
  for (const text of bad) assert.equal(parseHost(text), null);

  const state = parseHost(JSON.stringify({ v: 1, type: "presentation.state", revision: 5, scheduleRevision: 3, selectedItemId: "a", liveItemId: "" }));
  assert.deepEqual(state, { type: "state", revision: 5, scheduleRevision: 3, selectedId: "a", liveId: "", scripture: null, slides: null });
  assert.deepEqual(parseHost(JSON.stringify({ v: 1, type: "ack", requestId: "r1", ok: true })), { type: "ack", requestId: "r1", ok: true });
  const err = parseHost(JSON.stringify({ v: 1, type: "error", requestId: "r1", code: "stale_schedule", message: "x" }));
  assert.equal(err.code, "stale_schedule");
});

test("heartbeat replies retain the probe ID when supplied by the desktop", () => {
  const pong = (requestId) => parseHost(JSON.stringify({ v: 1, type: "pong", requestId }));
  assert.deepEqual(pong("r2-test"), { type: "pong", requestId: "r2-test" });
  assert.deepEqual(pong(), { type: "pong" });
  assert.equal(pong("bad id"), null);
  assert.equal(pong("x".repeat(65)), null);
});

test("stale snapshots and states never overwrite newer ones", () => {
  let v = emptyView();
  v = reduce(v, { type: "snapshot", revision: 5, items: [{ id: "a", kind: "song", name: "A", displayable: true }], truncated: false });
  v = reduce(v, { type: "state", revision: 9, scheduleRevision: 5, selectedId: "a", liveId: "a" });
  const same = reduce(v, { type: "snapshot", revision: 4, items: [], truncated: false });
  assert.equal(same, v);
  const same2 = reduce(v, { type: "state", revision: 8, scheduleRevision: 5, selectedId: "", liveId: "" });
  assert.equal(same2, v);
  assert.equal(reduce(v, { type: "state", revision: 10, scheduleRevision: 5, selectedId: "", liveId: "" }).liveId, "");
});

test("signaling urls and welcomes are checked", () => {
  const jwt = "aaa.bbb.ccc";
  assert.equal(signalingUrl(jwt), "wss://rms.metered.ca/v1?token=aaa.bbb.ccc");
  assert.throws(() => signalingUrl("not-a-jwt"));
  const welcome = { type: "welcome", peerId: "d-1", serverTime: 100, expiresAt: 400, maxMessageSize: 65536,
    metadata: { iceServers: [{ urls: ["stun:s.example:3478"] }, { urls: "turns:t.example:443", username: "u", credential: "c" }] } };
  assert.equal(validateWelcome(welcome, "d-1").iceServers.length, 2);
  assert.throws(() => validateWelcome(welcome, "d-2"));
  assert.throws(() => validateWelcome({ ...welcome, expiresAt: 50 }, "d-1"));
  assert.throws(() => validateWelcome({ ...welcome, maxMessageSize: 999999 }, "d-1"));
  assert.throws(() => validateWelcome({ ...welcome, metadata: { iceServers: [{ urls: ["http://evil"] }] } }, "d-1"));
});

test("signal payloads from the host are limited to an answer or ICE", () => {
  assert.deepEqual(parseSignalData({ kind: "answer", sdp: "v=0" }), { kind: "answer", sdp: "v=0" });
  assert.equal(parseSignalData({ kind: "offer", sdp: "v=0" }), null);
  assert.equal(parseSignalData({ kind: "answer", sdp: "x".repeat(40000) }), null);
  assert.deepEqual(parseSignalData({ kind: "ice", candidate: null }), { kind: "ice", candidate: null });
  assert.equal(parseSignalData({ kind: "ice", candidate: { candidate: 5 } }), null);
});

test("every playable kind is displayable, headings never are", () => {
  for (const k of ["song", "scripture", "audio", "video", "image", "slides"]) assert.equal(isDisplayableKind(k), true, k);
  for (const k of ["section", "other", "evil"]) assert.equal(isDisplayableKind(k), false, k);
  const snap = parseHost(JSON.stringify({
    v: 1, type: "schedule.snapshot", revision: 1,
    items: [
      { id: "a", kind: "video", name: "Clip", displayable: true, thumb: "0123456789abcdef" },
      { id: "b", kind: "audio", name: "Track", displayable: true, thumb: "0123456789abcdef" },
      { id: "c", kind: "image", name: "Pic", displayable: true, thumb: "NOT-HEX" },
      { id: "d", kind: "scripture", name: "John 3:16", displayable: true, text: "For God\u0007 so loved" },
      { id: "e", kind: "other", name: "Thing", displayable: true },
      { id: "f", kind: "slides", name: "Deck", displayable: true, thumb: "fedcba9876543210", text: "Opening cue" },
    ],
  }));
  assert.deepEqual(snap.items.map((i) => [i.displayable, i.thumb, i.text]), [
    [true, "0123456789abcdef", ""], [true, "", ""], [true, "", ""], [true, "", ""], [false, "", ""], [true, "fedcba9876543210", "Opening cue"],
  ]);
});

test("a purge clears live and scheduled Scripture without discarding songs or revision checks", () => {
  const view = {
    ...emptyView(), liveId: "verse", scheduleRevision: 4, stateRevision: 5,
    items: [{ id: "verse", kind: "scripture", text: "removed" }, { id: "song", kind: "song", text: "kept" }],
    scripture: { text: "removed" }, slides: { kind: "scripture", text: "removed" },
  };
  const next = reduce(view, parseHost(JSON.stringify({ v: 1, type: "bible.purge" })));
  assert.equal(next.liveId, "");
  assert.equal(next.scripture, null);
  assert.equal(next.slides, null);
  assert.equal(next.items[0].text, "");
  assert.equal(next.items[1].text, "kept");
  assert.equal(reduce(next, { type: "snapshot", revision: 3, items: view.items }), next);
  assert.equal(reduce(next, { type: "state", revision: 4, scripture: view.scripture }), next);
});

test("the live scripture is validated and clamped", () => {
  const state = parseHost(JSON.stringify({
    v: 1, type: "presentation.state", revision: 1, scheduleRevision: 1, selectedItemId: "a", liveItemId: "a",
    scripture: { source: "schedule", itemId: "a", reference: "John 3:17", version: "KJV", text: "line1\nline2", index: 9, count: 3, canPrev: true, canNext: false },
  }));
  assert.deepEqual(state.scripture, {
    source: "schedule", itemId: "a", reference: "John 3:17", version: "KJV", text: "line1\nline2", index: 2, count: 3, canPrev: true, canNext: false,
  });
  for (const bad of [{ source: "evil" }, "x", 4]) {
    const m = parseHost(JSON.stringify({ v: 1, type: "presentation.state", revision: 1, scheduleRevision: 1, selectedItemId: "", liveItemId: "", scripture: bad }));
    assert.equal(m.scripture, null);
  }
  let v = reduce(emptyView(), state);
  assert.equal(v.scripture.reference, "John 3:17");
  v = reduce(v, { type: "state", revision: 2, scheduleRevision: 1, selectedId: "", liveId: "", scripture: null });
  assert.equal(v.scripture, null);
});

test("thumbnail requests carry only item and page, and text replies are rejected", () => {
  const text = { v: 1, type: "thumbnail", requestId: "r1", itemId: "a", thumb: "0123456789abcdef", mime: "image/jpeg", data: "/9j/4AAQ" };
  assert.equal(parseHost(JSON.stringify(text)), null);
  assert.equal(parseHost(JSON.stringify({ ...text, mime: "image/webp" })), null);
  assert.deepEqual(JSON.parse(thumbnailGet("r1", "item_1")), { v: 1, type: "thumbnail.get", requestId: "r1", itemId: "item_1" });
  assert.equal(JSON.parse(thumbnailGet("r1", "deck", 12)).index, 12);
  for (const index of [-1, 0.5, 200]) assert.throws(() => thumbnailGet("r1", "deck", index));
  assert.throws(() => thumbnailGet("r 1", "a"));
  assert.throws(() => thumbnailGet("r1", "../a"));
});

test("binary thumbnails carry one bounded WebP after the JSON header", () => {
  assert.deepEqual(JSON.parse(thumbnailGet("r1", "deck", 12)), {
    v: 1, type: "thumbnail.get", requestId: "r1", itemId: "deck", index: 12,
  });
  const meta = { v: 1, type: "thumbnail", requestId: "r".repeat(64), itemId: "i".repeat(64),
    thumb: "0123456789abcdef", mime: "image/webp" };
  const webp = Buffer.from("52494646220000005745425056503820160000001001009d012a0100010001c0280000142000fefc9d00", "hex");
  function frame(patch = {}, data = webp, separator = "\n") {
    const header = new TextEncoder().encode(JSON.stringify({ ...meta, ...patch }) + separator);
    const bytes = new Uint8Array(header.length + data.length);
    bytes.set(header);
    bytes.set(data, header.length);
    return bytes.buffer;
  }
  const valid = frame();
  const parsed = parseHost(valid);
  assert.deepEqual(parsed, { type: "thumbnail", requestId: meta.requestId, itemId: meta.itemId, thumb: meta.thumb, data: new Uint8Array(webp) });
  assert.equal(parsed.data.buffer, valid);
  for (const patch of [{ v: 2 }, { type: "ack" }, { mime: "image/jpeg" }, { thumb: "invalid" }, { data: "/9j/" },
    { requestId: "r".repeat(65) }, { itemId: "../a" }, { itemId: "i".repeat(65) }, { extra: "a".repeat(256) }]) {
    assert.equal(parseHost(frame(patch)), null);
  }
  const oversized = Buffer.alloc(24 * 1024 + 2);
  webp.copy(oversized);
  oversized.writeUInt32LE(oversized.length - 8, 4);
  oversized.writeUInt32LE(oversized.length - 20, 16);
  const tooWide = Buffer.from(webp);
  tooWide.writeUInt16LE(385, 26);
  for (const bad of [new ArrayBuffer(0), frame({}, []), frame({}, [255, 216, 255]), frame({}, tooWide),
    frame({}, oversized), frame({}, webp, ""), frame({}, webp.subarray(0, 40))]) {
    assert.equal(parseHost(bad), null);
  }
});

test("Bible requests carry only the fields their operation uses", () => {
  const parse = (...args) => JSON.parse(bibleRequest(...args));
  assert.deepEqual(parse("r1", "versions"), { v: 1, type: "bible", requestId: "r1", op: "versions" });
  assert.deepEqual(parse("r1", "books", { version: "KJV", book: "ignored" }), { v: 1, type: "bible", requestId: "r1", op: "books", version: "KJV" });
  assert.deepEqual(parse("r1", "chapter", { version: "KJV", book: " 1 John ", chapter: 3 }).book, "1 John");
  assert.deepEqual(parse("r1", "present", { version: "NIV 2011", book: "John", chapter: 3, verses: [18, 16, 16, 17] }).verses, [16, 17, 18]);
  assert.deepEqual(parse("r1", "step", { direction: -1, itemId: "i1" }), { v: 1, type: "bible", requestId: "r1", op: "step", direction: -1, itemId: "i1" });
  assert.deepEqual(parse("r1", "step", { direction: 1 }), { v: 1, type: "bible", requestId: "r1", op: "step", direction: 1 });
  assert.deepEqual(parse("r1", "stop"), { v: 1, type: "bible", requestId: "r1", op: "stop" });
  const bad = [
    ["r1", "drop"], ["r 1", "versions"], ["r1", "books", {}], ["r1", "books", { version: "../x" }],
    ["r1", "chapter", { version: "KJV", book: "", chapter: 1 }], ["r1", "chapter", { version: "KJV", book: "John", chapter: 0 }],
    ["r1", "chapter", { version: "KJV", book: "John", chapter: 201 }], ["r1", "chapter", { version: "KJV", book: "John", chapter: 1.5 }],
    ["r1", "present", { version: "KJV", book: "John", chapter: 3, verses: [] }],
    ["r1", "present", { version: "KJV", book: "John", chapter: 3, verses: [0] }],
    ["r1", "present", { version: "KJV", book: "John", chapter: 3, verses: Array.from({ length: 25 }, (_, i) => i + 1) }],
    ["r1", "step", {}], ["r1", "step", { direction: 2 }], ["r1", "step", { direction: 1, itemId: "../x" }],
  ];
  for (const args of bad) assert.throws(() => bibleRequest(...args), TypeError, JSON.stringify(args));
});

test("Bible answers are validated per operation", () => {
  const wrap = (op, data) => parseHost(JSON.stringify({ v: 1, type: "bible.result", requestId: "r1", op, data }));
  assert.deepEqual(wrap("versions", { versions: [{ id: "KJV", name: "King James" }, { id: "../x", name: "bad" }] }).data.versions, [{ id: "KJV", name: "King James" }]);
  assert.equal(wrap("books", { version: "KJV", books: [{ name: "John", abbreviation: "Jn", chapters: 21 }, { name: "Bad", chapters: 0 }] }).data.books.length, 1);
  const chapter = wrap("chapter", { version: "KJV", book: "John", chapter: 3, credit: "Public domain", verses: [{ n: 16, text: "For God\u0007 so loved" }, { n: 0, text: "x" }, { n: 17, text: 5 }] });
  assert.equal(chapter, null, "one invalid row rejects the whole chapter");
  assert.equal(wrap("present", {}), null);
  assert.equal(wrap("chapter", null), null);
  assert.equal(wrap("books", { version: "KJV", books: "x" }), null);
  assert.equal(parseHost(JSON.stringify({ v: 1, type: "bible.result", requestId: "r 1", op: "versions", data: { versions: [] } })), null);
});

test("slides requests, live slide state, and slides.result are validated", () => {
  const parse = (...args) => JSON.parse(slidesRequest(...args));
  assert.deepEqual(parse("r1", "list"), { v: 1, type: "slides", requestId: "r1", op: "list" });
  assert.deepEqual(parse("r1", "list", { itemId: "s1" }), { v: 1, type: "slides", requestId: "r1", op: "list", itemId: "s1" });
  assert.deepEqual(parse("r1", "step", { direction: 1, itemId: "s1" }), { v: 1, type: "slides", requestId: "r1", op: "step", direction: 1, itemId: "s1" });
  assert.deepEqual(parse("r1", "select", { index: 0, itemId: "s1", scheduleRevision: 2 }), {
    v: 1, type: "slides", requestId: "r1", op: "select", itemId: "s1", index: 0, scheduleRevision: 2,
  });
  for (const args of [
    ["r1", "drop"], ["r 1", "list"], ["r1", "list", { itemId: "../x" }],
    ["r1", "step", { direction: 0 }], ["r1", "select", { index: -1 }],
    ["r1", "select", { index: 200 }], ["r1", "select", { index: 1, scheduleRevision: -1 }],
  ]) {
    assert.throws(() => slidesRequest(...args), TypeError, JSON.stringify(args));
  }

  const state = parseHost(JSON.stringify({
    v: 1, type: "presentation.state", revision: 2, scheduleRevision: 1, selectedItemId: "s1", liveItemId: "s1",
    slides: { source: "schedule", itemId: "s1", kind: "song", title: "Grace", label: "Chorus", text: "Line 1\nLine 2", index: 5, count: 3, canPrev: true, canNext: false },
  }));
  assert.deepEqual(state.slides, {
    source: "schedule", itemId: "s1", kind: "song", title: "Grace", label: "Chorus", text: "Line 1\nLine 2", index: 2, count: 3, canPrev: true, canNext: false,
  });

  const list = parseHost(JSON.stringify({
    v: 1, type: "slides.result", requestId: "r1", op: "list",
    data: { itemId: "s1", kind: "song", title: "Grace\u0007", activeIndex: 1, count: 2, unloaded: false, slides: [{ index: 0, label: "Verse 1", kind: "VERSE", text: "Amazing grace" }] },
  }));
  assert.equal(list.data.title, "Grace");
  assert.deepEqual(list.data.slides, [{ index: 0, label: "Verse 1", kind: "verse", text: "Amazing grace" }]);
});

test("a reconnect reuses only the schedule the host confirms", () => {
  const token = "a".repeat(32);
  const cached = parseHost(JSON.stringify({ v: 1, type: "schedule.snapshot", revision: 3,
    snapshotToken: token, items: [], truncated: true }));
  assert.equal(JSON.parse(hello("r1", cached.snapshotToken)).snapshotToken, token);
  assert.equal(Object.hasOwn(JSON.parse(hello("r2")), "snapshotToken"), false);
  const current = JSON.stringify({ v: 1, type: "schedule.current", snapshotToken: token });
  assert.equal(parseHost(current, cached), cached);
  assert.equal(parseHost(current), null);
  assert.equal(parseHost(current, { ...cached, snapshotToken: "b".repeat(32) }), null);
});

test("up next is the following item that can be shown", () => {
  const items = [
    { id: "sec-1", kind: "section", displayable: false },
    { id: "song", kind: "song", displayable: true },
    { id: "sec-2", kind: "section", displayable: false },
    { id: "timer", kind: "other", displayable: false },
    { id: "verse", kind: "scripture", displayable: true },
    { id: "missing", kind: "video", displayable: false },
    { id: "deck", kind: "slides", displayable: true },
    { id: "sec-3", kind: "section", displayable: false },
  ];
  // Nothing shown yet: the service starts with the first item, not a heading.
  assert.equal(nextShowable(items).id, "song");
  assert.equal(nextShowable(items, "").id, "song");
  // Headings and items that cannot be shown are stepped over.
  assert.equal(nextShowable(items, "song").id, "verse");
  assert.equal(nextShowable(items, "verse").id, "deck");
  // Counting from an item that cannot itself be shown still works.
  assert.equal(nextShowable(items, "sec-2").id, "verse");
  // The last item has nothing after it, even with a heading below.
  assert.equal(nextShowable(items, "deck"), null);
  // An item the operator removed gives no guess.
  assert.equal(nextShowable(items, "gone"), null);
  assert.equal(nextShowable([]), null);
  assert.equal(nextShowable([{ id: "sec", kind: "section", displayable: false }]), null);
});

const scriptureCredit = "© Publisher  \r\n".repeat(40);
const scriptureText = "A\u200d  語 🌏\r\n".repeat(180);
const chapter = {
  book: "Psalms", version: "apibible.abcdef0123456789-01", chapter: 119, credit: scriptureCredit,
  verses: Array.from({ length: 176 }, (_, i) => ({ n: i + 1, text: i ? "語".repeat(350) + i : scriptureText })),
};

test("Scripture survives the phone parser in chapters, live state and slide cards", () => {
  const parse = (type, fields) => parseHost(JSON.stringify({ v: 1, requestId: "q", type, ...fields }));
  const data = { ...chapter, verses: chapter.verses.slice(0, 2) };
  assert.deepEqual(parse("bible.result", { op: "chapter", data }).data, data);
  const scripture = { source: "schedule", itemId: "a", text: scriptureText, credit: scriptureCredit, count: 1, index: 0 };
  const slides = { ...scripture, kind: "scripture" };
  const state = parse("presentation.state", { revision: 1, scheduleRevision: 1, selectedItemId: "", liveItemId: "a", scripture, slides });
  for (const field of [state.scripture, state.slides]) {
    assert.equal(field.text, scriptureText);
    assert.equal(field.credit, scriptureCredit);
  }
  const list = { kind: "scripture", itemId: "a", credit: scriptureCredit, count: 1, slides: [{ index: 0, text: scriptureText }] };
  const result = parse("slides.result", { op: "list", data: list });
  assert.equal(result.data.credit, scriptureCredit);
  assert.equal(result.data.slides[0].text, scriptureText);
  assert.equal(parse("slides.result", { op: "list", data: { ...list, count: 2 } }), null);
  assert.equal(parse("bible.result", { op: "chapter", data: { ...data, credit: "bad\u0000" } }), null);
});

function scriptureFrames(op, data) {
  const bytes = Buffer.from(JSON.stringify(data));
  const size = 48 * 1024;
  const count = Math.ceil(bytes.length / size);
  return Array.from({ length: count }, (_, index) => ({
    v: 1, type: "scripture.part", op, requestId: "q", index, count,
    data: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
  }));
}

test("only a complete ordered reply for a pending request reaches the phone", () => {
  const queries = new Map();
  const read = (m) => parseHost(JSON.stringify(m), null, queries);
  const frames = scriptureFrames("chapter", chapter);
  assert.ok(frames.length > 2);
  const single = { v: 1, type: "bible.result", op: "chapter", requestId: "q",
    data: { ...chapter, verses: chapter.verses.slice(0, 1) } };
  assert.equal(read(single), null);
  queries.set("q", { replyType: "bible.result", op: "books" });
  assert.equal(read(single), null);
  queries.clear();
  assert.equal(read(frames[0]), null);
  queries.set("q", { replyType: "bible.result", op: "chapter" });
  for (const frame of frames.slice(0, -1)) assert.equal(read(frame), null);
  assert.deepEqual(read(frames.at(-1)).data, chapter);
  queries.set("q", { replyType: "bible.result", op: "chapter" });
  assert.equal(read(frames[0]), null);
  assert.equal(read(single).code, "scripture_unavailable");
  queries.clear(); // purge, disconnect or timeout
  for (const frame of frames.slice(1)) assert.equal(read(frame), null);
  for (const invalid of [frames[1], { ...frames[0], count: 7 }, { ...frames[0], op: "list" },
    { ...frames[0], data: "AA==" }, { ...frames[0], data: "bad!" }]) {
    queries.set("q", { replyType: "bible.result", op: "chapter" });
    assert.equal(read(invalid).code, "scripture_unavailable");
  }
  queries.set("q", { replyType: "bible.result", op: "chapter" });
  assert.equal(read(frames[0]), null);
  assert.equal(read(frames[0]).code, "scripture_unavailable");
  queries.set("q", { replyType: "slides.result", op: "list" });
  const slides = chapter.verses.map(({ text }, index) => ({ index, text, kind: "scripture", label: String(index + 1) }));
  const parts = scriptureFrames("list", { kind: "scripture", credit: scriptureCredit, count: slides.length, slides });
  for (const part of parts.slice(0, -1)) assert.equal(read(part), null);
  assert.deepEqual(read(parts.at(-1)).data.slides, slides);
});

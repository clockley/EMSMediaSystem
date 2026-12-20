import assert from "node:assert/strict";
import test from "node:test";
import {
  RemoteStateTracker,
  buildRemoteSnapshot,
  createRemoteItemIds,
  isValidRemoteId,
  sanitizeRemoteName,
  sanitizeRemoteScripture,
  sanitizeRemoteSnapshot,
  thumbToken,
} from "../src/shared/remote-schedule.mjs";

const classify = (item) => item.kind;
const base = { classify, isPlayable: (item) => !item.missing, displayName: (item) => item.name };

test("item ids are stable across reordering and unique per object", () => {
  const ids = createRemoteItemIds(() => 0.5);
  const a = { name: "A", kind: "song" };
  const b = { name: "B", kind: "song" };
  const idA = ids.idFor(a);
  const idB = ids.idFor(b);
  assert.notEqual(idA, idB);
  assert.equal(ids.idFor(a), idA);
  assert.ok(isValidRemoteId(idA));
  assert.equal(ids.indexOf([b, a], idA), 1);
  assert.equal(ids.indexOf([b], idA), -1, "a removed item stops resolving");
  assert.equal(ids.indexOf([a], "../x"), -1);
  assert.equal(ids.peek({}), "");
});

test("only songs and scripture can be displayable, and only when playable", () => {
  const ids = createRemoteItemIds();
  const queue = [
    { kind: "section", name: "Worship" },
    { kind: "song", name: "Amazing Grace" },
    { kind: "scripture", name: "John 3:16" },
    { kind: "other", name: "Video" },
    { kind: "song", name: "Missing", missing: true },
    { kind: "mystery", name: "Odd" },
  ];
  const snap = buildRemoteSnapshot({ queue, ids, ...base, selectedIndex: 1, liveIndex: 2 });
  assert.deepEqual(
    snap.items.map((i) => [i.kind, i.displayable]),
    [["section", false], ["song", true], ["scripture", true], ["other", false], ["song", false], ["other", false]],
  );
  assert.equal(snap.selectedItemId, snap.items[1].id);
  assert.equal(snap.liveItemId, snap.items[2].id);
});

test("snapshot is bounded and names are sanitized", () => {
  const ids = createRemoteItemIds();
  const queue = Array.from({ length: 400 }, (_, i) => ({ kind: "song", name: `Song ${i}\u0000` }));
  const snap = buildRemoteSnapshot({ queue, ids, ...base });
  assert.equal(snap.items.length, 300);
  assert.equal(snap.items[0].name, "Song 0");
  assert.equal(sanitizeRemoteName("x".repeat(500)).length, 80);
  assert.equal(sanitizeRemoteName("\u202e\u0007  hi  "), "hi");
});

test("main rejects malformed or unsafe renderer snapshots", () => {
  const ok = { items: [{ id: "a1", kind: "song", name: "S", displayable: true }], selectedItemId: "a1", liveItemId: "" };
  assert.equal(sanitizeRemoteSnapshot(ok).items[0].displayable, true);
  const bad = (mutate) => {
    const copy = structuredClone(ok);
    mutate(copy);
    assert.throws(() => sanitizeRemoteSnapshot(copy));
  };
  bad((s) => { s.items[0].id = "../etc"; });
  bad((s) => { s.items[0].kind = "exec"; });
  bad((s) => { s.items.push({ ...s.items[0] }); });
  bad((s) => { s.selectedItemId = "ghost"; });
  bad((s) => { s.items = new Array(301).fill(0).map((_, i) => ({ id: `x${i}`, kind: "song", name: "n" })); });
  assert.throws(() => sanitizeRemoteSnapshot(null));
  assert.throws(() => sanitizeRemoteSnapshot({ items: "no" }));
  // Displayability cannot be forced on for non song/scripture items.
  const forced = sanitizeRemoteSnapshot({ items: [{ id: "v1", kind: "other", name: "Vid", displayable: true }] });
  assert.equal(forced.items[0].displayable, false);
});

test("revisions advance only when something observable changes", () => {
  const t = new RemoteStateTracker();
  const items = [{ id: "a", kind: "song", name: "A", displayable: true }];
  assert.equal(t.update({ items, selectedItemId: "", liveItemId: "" }), true);
  assert.deepEqual([t.scheduleRevision, t.stateRevision], [1, 1]);
  assert.equal(t.update({ items, selectedItemId: "", liveItemId: "" }), false);
  assert.equal(t.update({ items, selectedItemId: "a", liveItemId: "" }), true);
  assert.deepEqual([t.scheduleRevision, t.stateRevision], [1, 2], "selection change keeps the schedule revision");
  const renamed = [{ ...items[0], name: "A2" }];
  assert.equal(t.update({ items: renamed, selectedItemId: "a", liveItemId: "" }), true);
  assert.deepEqual([t.scheduleRevision, t.stateRevision], [2, 3]);
  assert.equal(t.item("a").name, "A2");
  assert.equal(t.item("nope"), null);
  assert.equal(t.toRpc().scheduleRevision, 2);
});

test("every playable item except sections and unknown types is displayable", () => {
  const ids = createRemoteItemIds();
  const queue = ["song", "scripture", "audio", "video", "image", "slides", "section", "other"].map((kind) => ({
    kind,
    name: kind,
  }));
  const snap = buildRemoteSnapshot({ queue, ids, ...base });
  assert.deepEqual(
    snap.items.map((i) => [i.kind, i.displayable]),
    [
      ["song", true],
      ["scripture", true],
      ["audio", true],
      ["video", true],
      ["image", true],
      ["slides", true],
      ["section", false],
      ["other", false],
    ],
  );
});

test("schedule carries Scripture references only and keeps media paths private", () => {
  const ids = createRemoteItemIds();
  const queue = [
    { kind: "scripture", name: "John 3:16", text: "For God so loved\n\nthe world\u0000 " + "x".repeat(400) },
    { kind: "video", name: "Welcome", path: "/media/welcome.mp4" },
    { kind: "image", name: "Slide", path: "/media/a.png" },
    { kind: "song", name: "Hymn", path: "/songs/x", text: "Opening lyric" },
  ];
  const snap = buildRemoteSnapshot({
    queue,
    ids,
    ...base,
    previewText: (item) => item.text,
    mediaSource: (item) => item.path,
  });
  assert.equal(snap.items[0].name, "John 3:16");
  assert.equal(snap.items[0].text, undefined);
  snap.items[0].text = "untrusted preview";
  assert.equal(sanitizeRemoteSnapshot(snap).items[0].text, undefined);
  assert.equal(snap.items[1].source, "/media/welcome.mp4");
  assert.equal(snap.items[3].source, undefined, "songs never carry a source");

  const clean = sanitizeRemoteSnapshot(snap);
  const json = JSON.stringify(clean.items);
  assert.ok(!json.includes("/media"), "no local path is left on the phone-visible items");
  assert.match(clean.items[1].thumb, /^[0-9a-f]{16}$/);
  assert.equal(clean.items[3].thumb, undefined);
  assert.equal(clean.items[3].text, "Opening lyric");
  assert.deepEqual(clean.sources.get(clean.items[1].id), { kind: "video", path: "/media/welcome.mp4" });
});

test("thumbnail tokens are stable per file and change with the file or kind", () => {
  assert.equal(thumbToken("image", "/a.png"), thumbToken("image", "/a.png"));
  assert.notEqual(thumbToken("image", "/a.png"), thumbToken("image", "/b.png"));
  assert.notEqual(thumbToken("image", "/a.png"), thumbToken("video", "/a.png"));
});

test("live scripture keeps the complete body and credit or falls back to the reference", () => {
  assert.equal(sanitizeRemoteScripture(null), null);
  assert.equal(sanitizeRemoteScripture({ source: "evil", reference: "x" }), null);
  assert.equal(sanitizeRemoteScripture({ source: "bible" }), null);
  const credit = "Publisher ".repeat(40);
  const out = sanitizeRemoteScripture({
    credit,
    source: "schedule",
    itemId: "a1",
    reference: "John 3:16\u202e",
    version: "KJV",
    text: "For God\r\n\r\n\r\n\r\nso loved" + "y".repeat(5000),
    index: 9,
    count: 3,
    canPrev: true,
    canNext: "yes",
  });
  assert.equal(out.reference, "John 3:16");
  assert.equal(out.index, 2, "index is clamped into the count");
  assert.equal(out.canNext, false, "only a real boolean enables a button");
  assert.equal(out.text, "For God\r\n\r\n\r\n\r\nso loved" + "y".repeat(5000));
  assert.equal(out.credit, credit);
  for (const text of ["bad\u0000", "語".repeat(20000)]) {
    const fallback = sanitizeRemoteScripture({ ...out, text });
    assert.equal(fallback.text, "");
    assert.equal(fallback.textUnavailable, true);
    assert.equal(fallback.reference, out.reference);
    assert.equal(fallback.credit, undefined);
    assert.equal(fallback.canPrev, true);
  }
  const snap = sanitizeRemoteSnapshot({
    items: [{ id: "a1", kind: "scripture", name: "J", displayable: true }],
    selectedItemId: "",
    liveItemId: "a1",
    scripture: { source: "schedule", itemId: "zzz", reference: "J", text: "t", index: 0, count: 1 },
  });
  assert.equal(snap.scripture.itemId, "", "an unknown item id is dropped");
});

test("the tracker revises state when only the live scripture changes", () => {
  const tracker = new RemoteStateTracker();
  const make = (index) =>
    sanitizeRemoteSnapshot({
      items: [{ id: "a1", kind: "scripture", name: "J", displayable: true }],
      selectedItemId: "a1",
      liveItemId: "a1",
      scripture: { source: "schedule", itemId: "a1", reference: "John 3:16", text: "t", index, count: 3, canPrev: index > 0, canNext: index < 2 },
    });
  assert.ok(tracker.update(make(0)));
  const first = tracker.toRpc();
  assert.ok(tracker.update(make(1)));
  const second = tracker.toRpc();
  assert.equal(second.scheduleRevision, first.scheduleRevision, "the schedule did not change");
  assert.equal(second.stateRevision, first.stateRevision + 1);
  assert.equal(second.scripture.index, 1);
  assert.equal(tracker.update(make(1)), false);
});

test("the tracker revises state when only live slides change and drops unknown item ids", () => {
  const tracker = new RemoteStateTracker();
  const make = (index, itemId = "s1") =>
    sanitizeRemoteSnapshot({
      items: [{ id: "s1", kind: "song", name: "Grace", displayable: true }],
      selectedItemId: "s1",
      liveItemId: "s1",
      slides: {
        source: "schedule",
        itemId,
        kind: "song",
        title: "Grace",
        label: `Verse ${index + 1}`,
        text: "Amazing grace",
        index,
        count: 3,
        canPrev: index > 0,
        canNext: index < 2,
      },
    });
  assert.equal(make(0, "ghost").slides.itemId, "");
  assert.ok(tracker.update(make(0)));
  const first = tracker.toRpc();
  assert.ok(tracker.update(make(2)));
  const second = tracker.toRpc();
  assert.equal(second.scheduleRevision, first.scheduleRevision);
  assert.equal(second.stateRevision, first.stateRevision + 1);
  assert.equal(second.slides.index, 2);
  assert.equal(tracker.update(make(2)), false);
});

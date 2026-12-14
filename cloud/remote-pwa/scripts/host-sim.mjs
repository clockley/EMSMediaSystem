// Stand-in for the EMS desktop app, for testing the phone page against the real
// remote-rpc sidecar, Worker and Metered without running Electron.
//
//   node scripts/host-sim.mjs [path-to-remote-rpc-binary]
//
// It starts remote access, prints the pairing link, auto-approves the first
// phone that asks, publishes a sample schedule, and answers select/display/slides.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const bin = process.argv[2] || fileURLToPath(new URL("../../../derived/bin/remote-rpc-linux-x64", import.meta.url));
// RELAY_ONLY=1 forces TURN relay candidates, to test networks where direct paths fail.
const child = spawn(bin, process.env.RELAY_ONLY ? ["-relay-only"] : [], { stdio: ["pipe", "pipe", "inherit"] });
let nextId = 1;
const pending = new Map();
const write = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const call = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  write({ id, method, params });
});

const THUMBS = [
  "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",
];
const JOHN = {
  14: "And as Moses lifted up the serpent in the wilderness, even so must the Son of man be lifted up:",
  15: "That whosoever believeth in him should not perish, but have eternal life.",
  16: "For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.",
  17: "For God sent not his Son into the world to condemn the world; but that the world through him might be saved.",
  18: "He that believeth on him is not condemned: but he that believeth not is condemned already.",
  19: "And this is the condemnation, that light is come into the world, and men loved darkness rather than light.",
};
const BIBLE = {
  versions: [{ id: "KJV", name: "King James Version" }, { id: "WEB", name: "World English Bible" }],
  books: [
    { name: "Genesis", abbreviation: "Gen", chapters: 50 },
    { name: "Psalms", abbreviation: "Ps", chapters: 150 },
    { name: "John", abbreviation: "Jn", chapters: 21 },
  ],
  chapter(version, book, chapter) {
    if (book === "John" && chapter === 3) return Object.entries(JOHN).map(([n, text]) => ({ n: Number(n), text }));
    return Array.from({ length: 8 }, (_, i) => ({ n: i + 1, text: `${book} ${chapter}:${i + 1} sample text (${version}).` }));
  },
};

const SONG_SLIDES = {
  "song-1": [
    { index: 0, label: "Verse 1", kind: "verse", text: "Amazing grace! How sweet the sound\nThat saved a wretch like me" },
    { index: 1, label: "Chorus", kind: "chorus", text: "My chains are gone, I've been set free\nMy God, my Savior has ransomed me" },
    { index: 2, label: "Verse 2", kind: "verse", text: "'Twas grace that taught my heart to fear\nAnd grace my fears relieved" },
    { index: 3, label: "Bridge", kind: "bridge", text: "The earth shall soon dissolve like snow\nThe sun forbear to shine" },
  ],
  "song-2": [
    { index: 0, label: "Verse 1", kind: "verse", text: "O Lord my God, when I in awesome wonder\nConsider all the worlds Thy hands have made" },
    { index: 1, label: "Chorus", kind: "chorus", text: "Then sings my soul, my Savior God, to Thee\nHow great Thou art, how great Thou art" },
  ],
  "slides-1": Array.from({ length: 6 }, (_, index) => ({
    index,
    label: `Slide ${index + 1}`,
    kind: "slide",
    text: "",
  })),
};
const activeSlideByItem = new Map();

const items = [
  { id: "sec-1", kind: "section", name: "Worship", displayable: false },
  { id: "song-1", kind: "song", name: "Amazing Grace", displayable: true },
  { id: "song-2", kind: "song", name: "How Great Thou Art", displayable: true },
  { id: "audio-1", kind: "audio", name: "Prelude (mp3)", displayable: true },
  { id: "sec-2", kind: "section", name: "Message", displayable: false },
  { id: "verse-1", kind: "scripture", name: "John 3:16-18", displayable: true, text: JOHN[16] },
  { id: "image-1", kind: "image", name: "Welcome slide", displayable: true, thumb: "0123456789abcdef" },
  { id: "video-1", kind: "video", name: "Announcements video", displayable: true, thumb: "fedcba9876543210" },
  { id: "slides-1", kind: "slides", name: "Sermon deck", displayable: true },
  { id: "other-1", kind: "other", name: "Unsupported thing", displayable: false },
];
const state = { scheduleRevision: 1, stateRevision: 1, selectedItemId: "song-1", liveItemId: "", scripture: null, slides: null };
const publish = () => write({ method: "remote.updateState", params: { ...state, items } });
const result = () => ({ stateRevision: state.stateRevision, selectedItemId: state.selectedItemId, liveItemId: state.liveItemId });

// Live scripture / slides state modelled on the desktop.
let scriptureSlides = [];
let scriptureAt = 0;
let scriptureMeta = null;

function setScripture(source, itemId, reference, version, list, index = 0) {
  scriptureSlides = list;
  scriptureAt = Math.max(0, Math.min(list.length - 1, index));
  scriptureMeta = { source, itemId, reference, version };
  syncScripture();
}

function syncScripture() {
  if (!scriptureMeta) {
    state.scripture = null;
    return;
  }
  state.scripture = {
    ...scriptureMeta,
    text: scriptureSlides[scriptureAt],
    index: scriptureAt,
    count: scriptureSlides.length,
    canPrev: scriptureAt > 0 || scriptureMeta.source === "bible",
    canNext: scriptureAt < scriptureSlides.length - 1 || scriptureMeta.source === "bible",
  };
  state.slides = {
    source: scriptureMeta.source,
    itemId: scriptureMeta.itemId,
    kind: "scripture",
    title: `${scriptureMeta.reference} (${scriptureMeta.version})`,
    label: `Verse ${scriptureAt + 1}`,
    text: scriptureSlides[scriptureAt],
    index: scriptureAt,
    count: scriptureSlides.length,
    canPrev: state.scripture.canPrev,
    canNext: state.scripture.canNext,
  };
}

function syncItemSlides(item) {
  const list = SONG_SLIDES[item.id];
  if (!list || list.length === 0) {
    state.slides = null;
    return;
  }
  const index = Math.max(0, Math.min(list.length - 1, activeSlideByItem.get(item.id) ?? 0));
  activeSlideByItem.set(item.id, index);
  const s = list[index];
  state.slides = {
    source: "schedule",
    itemId: item.id,
    kind: item.kind,
    title: item.name,
    label: s.label,
    text: s.text,
    index,
    count: list.length,
    canPrev: index > 0,
    canNext: index < list.length - 1,
  };
}

function clearLive() {
  state.liveItemId = "";
  scriptureMeta = null;
  state.scripture = null;
  state.slides = null;
}

function slidesListFor(itemId) {
  const targetId = itemId || state.liveItemId;
  if (!targetId && scriptureMeta?.source === "bible") {
    return {
      itemId: "",
      kind: "scripture",
      title: `${scriptureMeta.reference} (${scriptureMeta.version})`,
      activeIndex: scriptureAt,
      count: scriptureSlides.length,
      unloaded: false,
      slides: scriptureSlides.map((text, index) => ({
        index,
        label: `Verse ${index + 1}`,
        kind: "scripture",
        text,
      })),
    };
  }
  const item = items.find((i) => i.id === targetId);
  if (!item) return null;
  if (item.id === "verse-1") {
    const list = [JOHN[16], JOHN[17], JOHN[18]];
    const idx = Math.max(0, Math.min(list.length - 1, activeSlideByItem.get(item.id) ?? 0));
    return {
      itemId: item.id,
      kind: "scripture",
      title: item.name,
      activeIndex: state.liveItemId === item.id ? scriptureAt : idx,
      count: list.length,
      unloaded: false,
      slides: list.map((text, index) => ({
        index,
        label: `John 3:${16 + index}`,
        kind: "scripture",
        text,
      })),
    };
  }
  const list = SONG_SLIDES[item.id];
  if (!list) return null;
  return {
    itemId: item.id,
    kind: item.kind,
    title: item.name,
    activeIndex: activeSlideByItem.get(item.id) ?? 0,
    count: list.length,
    unloaded: false,
    slides: list,
  };
}

createInterface({ input: child.stdout }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method && m.id !== undefined) {
    const p = m.params || {};
    console.log(`request ${m.method} item=${p.itemId ?? ""} op=${p.op ?? ""} device=${p.deviceId}`);
    if (m.method === "schedule.thumbnail") {
      const item = items.find((i) => i.id === p.itemId && i.thumb);
      if (!item) return write({ id: m.id, error: { code: -32000, message: "no thumbnail", data: { code: "not_found" } } });
      await new Promise((r) => setTimeout(r, 150));
      return write({ id: m.id, result: { thumb: item.thumb, mime: "image/jpeg", data: THUMBS[item.id === "image-1" ? 0 : 1] } });
    }
    if (m.method === "bible.query") {
      if (p.op === "versions") return write({ id: m.id, result: { op: p.op, data: { versions: BIBLE.versions } } });
      if (p.op === "books") return write({ id: m.id, result: { op: p.op, data: { version: p.version, books: BIBLE.books } } });
      if (p.op === "chapter") {
        return write({ id: m.id, result: { op: p.op, data: { version: p.version, book: p.book, chapter: p.chapter, credit: "Sample text for testing only", verses: BIBLE.chapter(p.version, p.book, p.chapter) } } });
      }
    }
    if (m.method === "bible.act") {
      if (p.op === "present") {
        const verses = BIBLE.chapter(p.version, p.book, p.chapter).filter((v) => p.verses.includes(v.n));
        state.liveItemId = "";
        setScripture("bible", "", `${p.book} ${p.chapter}:${p.verses.join(",")}`, p.version, verses.map((v) => v.text));
      } else if (p.op === "step") {
        scriptureAt = Math.max(0, Math.min(scriptureSlides.length - 1, scriptureAt + p.direction));
        syncScripture();
      } else if (p.op === "stop") {
        clearLive();
      }
      state.stateRevision++;
      publish();
      return write({ id: m.id, result: result() });
    }
    if (m.method === "slides.query") {
      const data = slidesListFor(p.itemId);
      if (!data) return write({ id: m.id, error: { code: -32000, message: "no slides", data: { code: "not_found" } } });
      return write({ id: m.id, result: { op: p.op, data } });
    }
    if (m.method === "slides.act") {
      if (p.op === "step") {
        if (state.slides?.kind === "scripture") {
          const next = scriptureAt + p.direction;
          if (next < 0 || next >= scriptureSlides.length) {
            return write({ id: m.id, error: { code: -32000, message: "no more", data: { code: "no_more" } } });
          }
          scriptureAt = next;
          syncScripture();
        } else {
          const item = items.find((i) => i.id === state.liveItemId);
          const list = item && SONG_SLIDES[item.id];
          if (!item || !list) {
            return write({ id: m.id, error: { code: -32000, message: "not live", data: { code: "not_live" } } });
          }
          const next = (activeSlideByItem.get(item.id) ?? 0) + p.direction;
          if (next < 0 || next >= list.length) {
            return write({ id: m.id, error: { code: -32000, message: "no more", data: { code: "no_more" } } });
          }
          activeSlideByItem.set(item.id, next);
          syncItemSlides(item);
        }
      } else if (p.op === "select") {
        const targetId = p.itemId || state.liveItemId;
        if (!targetId && scriptureMeta?.source === "bible") {
          if (p.index < 0 || p.index >= scriptureSlides.length) {
            return write({ id: m.id, error: { code: -32000, message: "no more", data: { code: "no_more" } } });
          }
          scriptureAt = p.index;
          syncScripture();
        } else {
          const item = items.find((i) => i.id === targetId);
          if (!item) return write({ id: m.id, error: { code: -32000, message: "not found", data: { code: "not_found" } } });
          if (item.id === "verse-1") {
            const list = [JOHN[16], JOHN[17], JOHN[18]];
            if (p.index < 0 || p.index >= list.length) {
              return write({ id: m.id, error: { code: -32000, message: "no more", data: { code: "no_more" } } });
            }
            state.selectedItemId = item.id;
            state.liveItemId = item.id;
            activeSlideByItem.set(item.id, p.index);
            setScripture("schedule", "verse-1", "John 3:16-18", "KJV", list, p.index);
          } else {
            const list = SONG_SLIDES[item.id];
            if (!list || p.index < 0 || p.index >= list.length) {
              return write({ id: m.id, error: { code: -32000, message: "no more", data: { code: "no_more" } } });
            }
            scriptureMeta = null;
            state.scripture = null;
            state.selectedItemId = item.id;
            state.liveItemId = item.id;
            activeSlideByItem.set(item.id, p.index);
            syncItemSlides(item);
          }
        }
      }
      state.stateRevision++;
      publish();
      return write({ id: m.id, result: result() });
    }
    if (m.method === "schedule.selectItem") {
      state.selectedItemId = p.itemId; state.stateRevision++;
    } else if (m.method === "presentation.stopItem") {
      clearLive(); state.stateRevision++;
    } else if (m.method === "presentation.displayItem") {
      const item = items.find((i) => i.id === p.itemId);
      state.selectedItemId = p.itemId; state.liveItemId = p.itemId; state.stateRevision++;
      if (p.itemId === "verse-1") {
        setScripture("schedule", "verse-1", "John 3:16-18", "KJV", [JOHN[16], JOHN[17], JOHN[18]], activeSlideByItem.get("verse-1") ?? 0);
      } else {
        scriptureMeta = null;
        state.scripture = null;
        if (item) syncItemSlides(item);
      }
    }
    publish();
    write({ id: m.id, result: result() });
  } else if (m.method) {
    console.log(`notify ${m.method} ${JSON.stringify(m.params)}`);
    if (m.method === "remote.pairingRequested") {
      console.log(`approving ${m.params.name}`);
      await call("remote.approveDevice", { deviceId: m.params.deviceId }).catch((e) => console.error("approve failed", e));
    }
    if (m.method === "remote.deviceConnected") publish();
  } else if (pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
});

const started = await call("remote.start", {});
publish();
console.log(`\nPairing link (single use, expires ${new Date(started.pairingExpiresAt).toLocaleTimeString()}):\n${started.pairUrl}\n`);
process.on("SIGINT", () => { child.stdin.end(); setTimeout(() => process.exit(0), 3000); });
child.on("exit", (code) => { console.log(`sidecar exited (${code})`); process.exit(code ?? 0); });

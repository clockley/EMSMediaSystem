// Demo stand-in for public/connection.mjs (see scripts/serve.mjs --demo).
// It plays the EMS desktop inside the page, speaking the same protocol v1
// messages as the real one, so the remote can be tried on localhost without
// pairing. Nothing here is deployed.
//
// ?latency=400 sets the round-trip delay in milliseconds (default 120).

const params = new URLSearchParams(location.search);
const LATENCY_MS = Number(params.get("latency")) || 120;
const CAPABILITIES = ["schedule.select", "presentation.display", "presentation.stop", "thumbnails", "slideThumbnails", "bible", "slides"];

const BOOKS = [
  ["Genesis", 50], ["Exodus", 40], ["Leviticus", 27], ["Numbers", 36], ["Deuteronomy", 34], ["Joshua", 24], ["Judges", 21],
  ["Ruth", 4], ["1 Samuel", 31], ["2 Samuel", 24], ["1 Kings", 22], ["2 Kings", 25], ["1 Chronicles", 29], ["2 Chronicles", 36],
  ["Ezra", 10], ["Nehemiah", 13], ["Esther", 10], ["Job", 42], ["Psalms", 150], ["Proverbs", 31], ["Ecclesiastes", 12],
  ["Song of Solomon", 8], ["Isaiah", 66], ["Jeremiah", 52], ["Lamentations", 5], ["Ezekiel", 48], ["Daniel", 12], ["Hosea", 14],
  ["Joel", 3], ["Amos", 9], ["Obadiah", 1], ["Jonah", 4], ["Micah", 7], ["Nahum", 3], ["Habakkuk", 3], ["Zephaniah", 3],
  ["Haggai", 2], ["Zechariah", 14], ["Malachi", 4], ["Matthew", 28], ["Mark", 16], ["Luke", 24], ["John", 21], ["Acts", 28],
  ["Romans", 16], ["1 Corinthians", 16], ["2 Corinthians", 13], ["Galatians", 6], ["Ephesians", 6], ["Philippians", 4],
  ["Colossians", 4], ["1 Thessalonians", 5], ["2 Thessalonians", 3], ["1 Timothy", 6], ["2 Timothy", 4], ["Titus", 3],
  ["Philemon", 1], ["Hebrews", 13], ["James", 5], ["1 Peter", 5], ["2 Peter", 3], ["1 John", 5], ["2 John", 1], ["3 John", 1],
  ["Jude", 1], ["Revelation", 22],
].map(([name, chapters]) => ({ name, abbreviation: name, chapters }));

// King James Version (public domain). Every other verse is placeholder text.
const TEXT = {
  "John 3": {
    14: "And as Moses lifted up the serpent in the wilderness, even so must the Son of man be lifted up:",
    15: "That whosoever believeth in him should not perish, but have eternal life.",
    16: "For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.",
    17: "For God sent not his Son into the world to condemn the world; but that the world through him might be saved.",
    18: "He that believeth on him is not condemned: but he that believeth not is condemned already, because he hath not believed in the name of the only begotten Son of God.",
    19: "And this is the condemnation, that light is come into the world, and men loved darkness rather than light, because their deeds were evil.",
  },
  "Romans 8": {
    28: "And we know that all things work together for good to them that love God, to them who are the called according to his purpose.",
    31: "What shall we then say to these things? If God be for us, who can be against us?",
  },
  "Psalms 23": {
    1: "The LORD is my shepherd; I shall not want.",
    2: "He maketh me to lie down in green pastures: he leadeth me beside the still waters.",
    3: "He restoreth my soul: he leadeth me in the paths of righteousness for his name's sake.",
    4: "Yea, though I walk through the valley of the shadow of death, I will fear no evil: for thou art with me; thy rod and thy staff they comfort me.",
    5: "Thou preparest a table before me in the presence of mine enemies: thou anointest my head with oil; my cup runneth over.",
    6: "Surely goodness and mercy shall follow me all the days of my life: and I will dwell in the house of the LORD for ever.",
  },
};
const VERSE_COUNT = { "John 3": 36, "Romans 8": 39, "Psalms 23": 6 };

function chapterVerses(book, chapter) {
  const key = `${book} ${chapter}`;
  return Array.from({ length: VERSE_COUNT[key] || 12 }, (_, i) => ({
    n: i + 1,
    text: TEXT[key]?.[i + 1] || `Placeholder text for ${book} ${chapter}:${i + 1}, to try the remote with.`,
  }));
}

function passageSlides(book, chapter, numbers) {
  const verses = chapterVerses(book, chapter);
  return numbers
    .map((n) => verses.find((v) => v.n === n))
    .filter(Boolean)
    .map((v) => ({ n: v.n, label: `${book} ${chapter}:${v.n}`, kind: "scripture", text: v.text }));
}

const SLIDES = {
  "song-1": [
    { label: "Verse 1", kind: "verse", text: "Amazing grace! How sweet the sound\nThat saved a wretch like me" },
    { label: "Chorus", kind: "chorus", text: "My chains are gone, I've been set free\nMy God, my Savior has ransomed me" },
    { label: "Verse 2", kind: "verse", text: "'Twas grace that taught my heart to fear\nAnd grace my fears relieved" },
    { label: "Bridge", kind: "bridge", text: "The earth shall soon dissolve like snow\nThe sun forbear to shine" },
  ],
  "verse-1": passageSlides("John", 3, [16, 17, 18]),
  "verse-2": passageSlides("Romans", 8, [28]),
  "verse-3": passageSlides("Psalms", 23, [1, 2, 3, 4, 5, 6]),
  "slides-1": Array.from({ length: 8 }, (_, i) => ({ label: `Slide ${i + 1}`, kind: "slide", text: "" })),
};

const items = [
  { id: "sec-1", kind: "section", name: "Worship", displayable: false },
  { id: "song-1", kind: "song", name: "Amazing Grace", displayable: true, text: "Amazing grace! How sweet the sound" },
  { id: "video-1", kind: "video", name: "Announcements.mp4", displayable: true, thumb: "00000000000000a1" },
  { id: "sec-2", kind: "section", name: "Message", displayable: false },
  { id: "verse-1", kind: "scripture", name: "John 3:16-18 KJV", displayable: true, text: TEXT["John 3"][16] },
  { id: "slides-1", kind: "slides", name: "Sermon slides.pptx", displayable: true, thumb: "00000000000000b2" },
  { id: "verse-2", kind: "scripture", name: "Romans 8:28 KJV", displayable: true, text: TEXT["Romans 8"][28] },
  { id: "verse-3", kind: "scripture", name: "Psalms 23:1-6 KJV", displayable: true, text: TEXT["Psalms 23"][1] },
  { id: "image-1", kind: "image", name: "Closing slide.jpg", displayable: true, thumb: "00000000000000c3" },
  { id: "other-1", kind: "other", name: "Countdown timer", displayable: false },
];

const state = { scheduleRevision: 1, stateRevision: 1, selectedItemId: "", liveItemId: "" };
// What is on screen slide by slide: { source, itemId, kind, title, version, slides, index, passage? }
let live = null;
const lastIndex = new Map(); // itemId -> the slide it was left on, like the desktop remembers
const opened = new Set(); // PowerPoint files list their slides only once they have been shown

// Simulate reopening the phone while the desktop is already presenting.
const initialItem = items.find((item) => item.id === params.get("live"));
if (initialItem?.displayable) showItem(initialItem, (Number.parseInt(params.get("slide"), 10) || 1) - 1);

function stateMessage() {
  let slides = null;
  let scripture = null;
  if (live) {
    const s = live.slides[live.index];
    const unscheduled = live.source === "bible";
    const position = {
      index: live.index,
      count: live.slides.length,
      canPrev: live.index > 0 || unscheduled,
      canNext: live.index < live.slides.length - 1 || unscheduled,
    };
    const scriptural = live.kind === "scripture";
    slides = {
      source: live.source, itemId: live.itemId, kind: live.kind,
      title: scriptural ? `${s.label} (${live.version})` : live.title,
      label: s.label, text: s.text, ...position,
    };
    if (scriptural) scripture = { source: live.source, itemId: live.itemId, reference: s.label, version: live.version, text: s.text, ...position };
  }
  return {
    v: 1, type: "presentation.state", revision: state.stateRevision, scheduleRevision: state.scheduleRevision,
    selectedItemId: state.selectedItemId, liveItemId: state.liveItemId, scripture, slides,
  };
}

function showItem(item, index) {
  state.selectedItemId = item.id;
  state.liveItemId = item.id;
  const slides = SLIDES[item.id];
  if (!slides) {
    live = null;
    return;
  }
  opened.add(item.id);
  const at = Math.max(0, Math.min(slides.length - 1, index ?? lastIndex.get(item.id) ?? 0));
  lastIndex.set(item.id, at);
  live = { source: "schedule", itemId: item.id, kind: item.kind, title: item.name, version: "KJV", slides, index: at };
}

function showPassage(version, book, chapter, numbers) {
  const slides = passageSlides(book, chapter, numbers);
  if (slides.length === 0) return false;
  state.liveItemId = "";
  live = { source: "bible", itemId: "", kind: "scripture", title: "", version, slides, index: 0, passage: { book, chapter } };
  return true;
}

/** Back or Next. A Bible-tab passage carries on into the neighbouring verse of its chapter. */
function step(direction) {
  const next = live.index + direction;
  if (next >= 0 && next < live.slides.length) {
    live.index = next;
    if (live.itemId) lastIndex.set(live.itemId, next);
    return true;
  }
  if (live.source !== "bible") return false;
  const edge = live.slides[direction > 0 ? live.slides.length - 1 : 0].n + direction;
  return showPassage(live.version, live.passage.book, live.passage.chapter, [edge]);
}

function slideList(itemId) {
  const item = items.find((i) => i.id === itemId);
  const slides = item && SLIDES[item.id];
  if (!slides) return null;
  const unloaded = item.thumb !== undefined && !opened.has(item.id);
  return {
    itemId: item.id,
    kind: item.kind,
    title: item.name,
    activeIndex: live?.itemId === item.id ? live.index : lastIndex.get(item.id) ?? 0,
    count: slides.length,
    unloaded,
    slides: unloaded ? [] : slides.map((s, index) => ({ index, label: s.label, kind: s.kind, text: s.text })),
  };
}

/** A small WebP that says what it stands for, in place of the desktop's real thumbnails. */
function thumbnail(item, index) {
  const canvas = document.createElement("canvas");
  canvas.width = 192;
  canvas.height = 108;
  const g = canvas.getContext("2d");
  const hue = { video: 265, slides: 28, image: 160 }[item.kind] ?? 210;
  const fill = g.createLinearGradient(0, 0, 192, 108);
  fill.addColorStop(0, `hsl(${(hue + index * 24) % 360} 55% 38%)`);
  fill.addColorStop(1, `hsl(${(hue + index * 24 + 40) % 360} 60% 20%)`);
  g.fillStyle = fill;
  g.fillRect(0, 0, 192, 108);
  g.fillStyle = "#fff";
  g.textAlign = "center";
  g.font = "600 20px system-ui, sans-serif";
  g.fillText(item.kind === "slides" ? `Slide ${index + 1}` : item.kind === "video" ? "Video" : "Picture", 96, 60);
  return new Promise(resolve => canvas.toBlob(resolve, "image/webp", 0.75));
}

/** Answers one message from the page, the way the desktop would. */
async function answer(m) {
  const ok = { v: 1, type: "ack", requestId: m.requestId, ok: true };
  const error = (code) => [{ v: 1, type: "error", requestId: m.requestId, code, message: "" }];
  const changed = () => {
    state.stateRevision += 1;
    return [ok, stateMessage()];
  };
  const item = items.find((i) => i.id === m.itemId);
  switch (m.type) {
    case "hello":
      return [
        { v: 1, type: "hello", capabilities: CAPABILITIES },
        { v: 1, type: "schedule.snapshot", revision: state.scheduleRevision, items },
        stateMessage(),
      ];
    case "ping":
      return [{ v: 1, type: "pong", requestId: m.requestId }];
    case "schedule.select":
      if (!item) return error("not_found");
      state.selectedItemId = item.id;
      return changed();
    case "presentation.display":
      if (!item) return error("not_found");
      if (!item.displayable) return error("not_displayable");
      showItem(item);
      return changed();
    case "presentation.stop":
      if (state.liveItemId !== m.itemId) return error("not_live");
      state.liveItemId = "";
      live = null;
      return changed();
    case "thumbnail.get": {
      if (!item?.thumb) return error("not_found");
      const meta = { v: 1, type: "thumbnail", requestId: m.requestId, itemId: item.id, thumb: item.thumb, mime: "image/webp" };
      const data = await thumbnail(item, m.index || 0);
      if (data?.type !== meta.mime) return error("unavailable");
      return [await new Blob([JSON.stringify(meta), "\n", data]).arrayBuffer()];
    }
    case "slides":
      if (m.op === "list") {
        const data = slideList(m.itemId);
        return data ? [{ v: 1, type: "slides.result", requestId: m.requestId, op: "list", data }] : error("not_found");
      }
      if (m.op === "step") {
        if (!live || (live.itemId || "") !== (m.itemId || "")) return error("not_live");
        return step(m.direction) ? changed() : error("no_more");
      }
      if (m.op === "select") {
        if (live && (live.itemId || "") === (m.itemId || "")) {
          if (m.index >= live.slides.length) return error("no_more");
          live.index = m.index;
          if (live.itemId) lastIndex.set(live.itemId, m.index);
          return changed();
        }
        if (!item) return error(m.itemId ? "not_found" : "not_live");
        if (!item.displayable || !SLIDES[item.id]) return error("not_displayable");
        if (m.index >= SLIDES[item.id].length) return error("no_more");
        showItem(item, m.index);
        return changed();
      }
      return error("bad_request");
    case "bible": {
      const result = (data) => [{ v: 1, type: "bible.result", requestId: m.requestId, op: m.op, data }];
      if (m.op === "versions") return result({ versions: [{ id: "KJV", name: "King James Version" }, { id: "WEB", name: "World English Bible" }] });
      if (m.op === "books") return result({ version: m.version, books: BOOKS });
      if (m.op === "chapter") {
        return result({ version: m.version, book: m.book, chapter: m.chapter, credit: "Demo text. King James Version where real.", verses: chapterVerses(m.book, m.chapter) });
      }
      if (m.op === "present") return showPassage(m.version, m.book, m.chapter, m.verses) ? changed() : error("unavailable");
      if (m.op === "step") {
        if (!live || live.kind !== "scripture" || (live.itemId || "") !== (m.itemId || "")) return error("not_live");
        return step(m.direction) ? changed() : error("no_more");
      }
      if (m.op === "stop") {
        if (live?.source !== "bible") return error("not_live");
        live = null;
        return changed();
      }
      return error("bad_request");
    }
    default:
      return error("bad_request");
  }
}

export class RemoteConnection {
  constructor({ onOpen = () => {}, onMessage = () => {}, onClose = () => {}, relayOnly = false }) {
    Object.assign(this, { onOpen, onMessage, onClose, relayOnly });
    this.opened = false;
    this.closed = false;
  }

  start() {
    setTimeout(() => {
      if (this.closed) return;
      this.opened = true;
      this.onOpen();
    }, LATENCY_MS);
  }

  send(text) {
    if (this.closed || !this.opened) return false;
    setTimeout(async () => {
      if (this.closed) return;
      for (const reply of await answer(JSON.parse(text))) {
        if (this.closed) return;
        this.onMessage(reply instanceof ArrayBuffer ? reply : JSON.stringify(reply));
      }
    }, LATENCY_MS);
    return true;
  }

  shouldSwitchRoute() {
    return false;
  }

  setBackgrounded(hidden) {
    this.backgrounded = hidden;
  }

  fail(reason) {
    if (this.closed) return;
    this.close();
    this.onClose(reason, null);
  }

  close() {
    this.closed = true;
    this.opened = false;
  }
}

// The Bible tab: go to a passage by typing a reference or tapping a book and a
// chapter, tap a verse to choose it, and reuse passages shown earlier. Showing
// the choice is the page's job (the Show button in app.mjs). Only the host's
// validated answers reach this file (see parseHost), and everything is rendered
// with textContent.

const STORE_KEY = "ems-remote.bible.v1";
const RECENT_KEY = "ems-remote.bible.recent.v1";
const RECENT_MAX = 8;
const MAX_VERSE_NUMBER = 200;

/** "16", "16-18", "16-18, 20" for a set of verse numbers. */
export function describeVerses(numbers) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    parts.push(j > i ? `${sorted[i]}\u2013${sorted[j]}` : String(sorted[i]));
    i = j + 1;
  }
  return parts.join(", ");
}

// Lower case, no accents, letters and digits only: "1 John" and "1jn." compare equal.
const fold = (value) => String(value ?? "")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, "");

// Short forms that would otherwise find an earlier book first (the desktop
// reads them the same way).
const SHORT_FORMS = { jo: "john", jn: "john" };

function isSubsequence(needle, haystack) {
  let at = 0;
  for (const ch of haystack) if (ch === needle[at]) at += 1;
  return at === needle.length;
}

/**
 * Books a typed name could mean, best first: the exact name, then names that
 * start with it, then a later word that starts with it ("cor" finds both
 * Corinthians), then a consonant-style short form ("rm", "php", "1sm").
 * Ties keep the order of the Bible.
 */
export function matchBooks(query, books) {
  const typed = fold(query);
  if (!typed) return [];
  const lead = /^\d*/.exec(typed)[0];
  const rest = typed.slice(lead.length);
  const word = SHORT_FORMS[rest] || rest;
  const wanted = lead + word;
  const tiers = [[], [], [], []];
  for (const book of books) {
    const name = fold(book.name);
    const nameLead = /^\d*/.exec(name)[0];
    const nameRest = name.slice(nameLead.length);
    const laterWords = String(book.name).split(/[^\p{L}\p{N}]+/u).map(fold).filter(Boolean).slice(1);
    if (name === wanted || name === typed || (book.abbreviation && fold(book.abbreviation) === typed)) tiers[0].push(book);
    else if (name.startsWith(wanted) || name.startsWith(typed)) tiers[1].push(book);
    else if (word && (!lead || lead === nameLead) && laterWords.some((w) => w.startsWith(word))) tiers[2].push(book);
    else if (rest.length >= 2 && lead === nameLead && nameRest[0] === rest[0] && isSubsequence(rest, nameRest)) tiers[3].push(book);
  }
  return tiers.flat();
}

/**
 * Reads what a speaker types: "jn 3 16", "John 3:16", "1 cor 13 4",
 * "ps 23", "jude 5", or just "3 16" for the book that is open.
 * Returns null for nothing usable, otherwise
 * { named, book, matches, chapter, verses, problem }. `named` is false when
 * only numbers were typed, `chapter` is 0 until a valid chapter is typed, and
 * `problem` says why a typed chapter was not accepted.
 */
export function parseReference(input, books, currentBook = "") {
  const text = String(input ?? "").trim().replace(/\s+/g, " ");
  if (!text) return null;
  // The book is everything before the first number that is not the "1" of "1 John".
  const parts = /^((?:\d\s*)?[^\d\s][^\d]*?)\s*(\d.*)?$/u.exec(text);
  const typedBook = parts ? parts[1] : "";
  const numbers = parts ? parts[2] || "" : text;
  const matches = typedBook
    ? matchBooks(typedBook, books)
    : books.filter((candidate) => candidate.name === currentBook);
  const book = matches[0] || null;
  const result = { named: Boolean(typedBook), book, matches, chapter: 0, verses: [], problem: "" };
  if (!book) return typedBook ? result : null;

  const groups = numbers.match(/\d+/g)?.map(Number) || [];
  if (groups.length === 0) return result;
  // "Jude 5" means verse 5 of its only chapter.
  const implicitChapter = book.chapters === 1 && groups.length === 1;
  const chapter = implicitChapter ? 1 : groups[0];
  const verseGroups = implicitChapter ? groups : groups.slice(1);
  if (verseGroups.length > 1 || /[-,;\u2013\u2014]/.test(numbers)) {
    result.problem = "Choose one verse at a time.";
    return result;
  }
  if (chapter < 1 || chapter > book.chapters) {
    result.problem = book.chapters === 1 ? `${book.name} has one chapter.` : `${book.name} has ${book.chapters} chapters.`;
    return result;
  }
  const verse = verseGroups[0];
  if (verse !== undefined && (verse < 1 || verse > MAX_VERSE_NUMBER)) {
    result.problem = "Enter a valid verse number.";
    return result;
  }
  result.chapter = chapter;
  result.verses = verse ? [verse] : [];
  return result;
}

/** "John 3:16-18", or "John 3" when no verses are named. */
export function referenceLabel(book, chapter, verses = []) {
  return `${book} ${chapter}${verses.length ? `:${describeVerses(verses)}` : ""}`;
}

const samePassage = (a, b) => a.version === b.version && a.book === b.book && a.chapter === b.chapter &&
  a.verses.length === b.verses.length && a.verses.every((n, i) => n === b.verses[i]);

const tidy = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/**
 * @param {object} deps
 * @param {object} deps.els            DOM elements (see index.html)
 * @param {(op:string, params:object) => Promise<object>} deps.query  asks the host, resolves with the answer data
 * @param {() => void} [deps.onChange] the chosen verses changed
 * @param {Storage|null} [deps.storage]
 */
export function createBibleTab({ els, query, onChange = () => {}, storage = null }) {
  let versions = null;
  let books = [];
  let chapter = null; // { version, book, chapter, credit, verses }
  let selected = null;
  let wanted = null; // verse to choose once the chapter being loaded arrives
  let pick = loadPick();
  let recents = loadRecents();
  let seq = 0; // newest request wins
  let enabled = false;
  let started = false;
  let liveText = "";
  let pickerBook = null; // the book whose chapters the picker is showing

  function loadPick() {
    try {
      const v = JSON.parse(storage?.getItem(STORE_KEY) || "null");
      if (v && typeof v.version === "string" && typeof v.book === "string" && Number.isSafeInteger(v.chapter)) return v;
    } catch { /* ignore */ }
    return { version: "", book: "", chapter: 1 };
  }
  function savePick() {
    try { storage?.setItem(STORE_KEY, JSON.stringify(pick)); } catch { /* ignore */ }
  }
  function loadRecents() {
    try {
      const list = JSON.parse(storage?.getItem(RECENT_KEY) || "[]");
      if (!Array.isArray(list)) return [];
      return list.filter((p) => p && typeof p.version === "string" && typeof p.book === "string" &&
        Number.isSafeInteger(p.chapter) && Array.isArray(p.verses) && p.verses.length === 1 &&
        p.verses.every((n) => Number.isSafeInteger(n) && n >= 1 && n <= MAX_VERSE_NUMBER)).slice(0, RECENT_MAX);
    } catch {
      return [];
    }
  }

  function status(text) {
    els.status.hidden = !text;
    els.status.textContent = text || "";
  }

  function fill(select, options, value) {
    const frag = document.createDocumentFragment();
    for (const { value: v, label } of options) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = label;
      frag.append(o);
    }
    select.replaceChildren(frag);
    if (value !== undefined && options.some((o) => o.value === value)) select.value = value;
    select.disabled = options.length === 0;
  }

  function versionLabel(id) {
    return versions?.find((v) => v.id === id)?.abbreviation || id;
  }

  function sync() {
    if (els.versionText) els.versionText.textContent = versionLabel(els.version.value);
    const book = books.find((b) => b.name === pick.book);
    const at = book ? books.indexOf(book) : -1;
    els.where.disabled = !enabled || books.length === 0;
    els.whereText.textContent = book ? referenceLabel(pick.book, pick.chapter) : "Go to a passage";
    els.prev.disabled = !enabled || !book || (pick.chapter <= 1 && at === 0);
    els.next.disabled = !enabled || !book || (pick.chapter >= book.chapters && at === books.length - 1);
    for (const b of els.verses.querySelectorAll("button")) b.disabled = !enabled;
    for (const b of els.recents.querySelectorAll("button")) b.disabled = !enabled || books.length === 0;
  }

  function changed() {
    sync();
    onChange();
  }

  // The verse on screen is found by its text, so it works in any language and
  // for passages the desktop operator put up.
  function markLive(scroll) {
    const live = new Set(liveText && chapter
      ? chapter.verses.filter((v) => tidy(v.text) === liveText).map((v) => String(v.n))
      : []);
    let first = null;
    for (const b of els.verses.querySelectorAll("button.verse")) {
      if (live.has(b.dataset.n)) {
        b.setAttribute("aria-current", "true");
        first ||= b;
      } else {
        b.removeAttribute("aria-current");
      }
    }
    // Follow along while the speaker steps through the chapter.
    if (scroll && first && els.verses.getClientRects().length > 0) first.scrollIntoView({ block: "nearest" });
  }

  function renderVerses() {
    const frag = document.createDocumentFragment();
    for (const v of chapter?.verses || []) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.className = "verse";
      b.dataset.n = String(v.n);
      b.setAttribute("aria-pressed", selected === v.n ? "true" : "false");
      const n = document.createElement("span");
      n.className = "vn";
      n.textContent = String(v.n);
      const t = document.createElement("span");
      t.className = "vt";
      t.textContent = v.text;
      b.append(n, t);
      li.append(b);
      frag.append(li);
    }
    els.verses.replaceChildren(frag);
    els.credit.hidden = !chapter?.credit;
    els.credit.textContent = chapter?.credit || "";
    markLive(false);
    changed();
  }

  function renderRecents() {
    const frag = document.createDocumentFragment();
    if (recents.length > 0) {
      const label = document.createElement("span");
      label.className = "recents-label";
      label.textContent = "Recent";
      frag.append(label);
    }
    recents.forEach((passage, index) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.dataset.index = String(index);
      const other = passage.version !== pick.version ? ` \u00b7 ${versionLabel(passage.version)}` : "";
      b.textContent = referenceLabel(passage.book, passage.chapter, passage.verses) + other;
      frag.append(b);
    });
    els.recents.replaceChildren(frag);
    els.recents.hidden = recents.length === 0;
    sync();
  }

  function fail(error, what) {
    if (error?.code === "scripture_unavailable") {
      status("Could not load the complete chapter and credit. Please use the computer.");
      return;
    }
    status(error?.code === "rate_limited" ? "Slow down a little." : error?.message === "offline" ? "Not connected to EMS." : `Could not load ${what}.`);
  }

  async function loadVersions() {
    const mine = ++seq;
    status("Loading translations…");
    try {
      const data = await query("versions", {});
      if (mine !== seq) return;
      versions = data.versions;
      if (versions.length === 0) {
        status("This computer has no Bible translations installed.");
        return;
      }
      const version = versions.some((v) => v.id === pick.version) ? pick.version : versions[0].id;
      fill(els.version, versions.map((v) => {
        const label = v.abbreviation || v.id;
        return { value: v.id, label: label === v.name ? label : `${label} – ${v.name}` };
      }), version);
      pick.version = version;
      await loadBooks(true);
    } catch (error) {
      if (mine === seq) {
        started = false;
        fail(error, "translations");
      }
    }
  }

  async function loadBooks(keepPick) {
    const mine = ++seq;
    books = [];
    chapter = null;
    selected = null;
    renderVerses();
    renderRecents();
    status("Loading books…");
    try {
      const data = await query("books", { version: pick.version });
      if (mine !== seq) return;
      books = data.books;
      if (books.length === 0) {
        wanted = null;
        status("That translation has no books.");
        sync();
        return;
      }
      if (!keepPick || !books.some((b) => b.name === pick.book)) {
        pick.book = books[0].name;
        pick.chapter = 1;
        wanted = null;
      }
      await loadChapter();
    } catch (error) {
      if (mine === seq) {
        if (books.length === 0) started = false;
        fail(error, "books");
      }
    }
  }

  async function loadChapter() {
    const mine = ++seq;
    const book = books.find((b) => b.name === pick.book);
    if (pick.chapter < 1 || pick.chapter > (book ? book.chapters : 0)) pick.chapter = 1;
    const choose = wanted;
    wanted = null;
    selected = null;
    chapter = null;
    renderVerses();
    status("Loading chapter…");
    try {
      const data = await query("chapter", { version: pick.version, book: pick.book, chapter: pick.chapter });
      if (mine !== seq) return;
      if (data.version !== pick.version || data.book !== pick.book || data.chapter !== pick.chapter) {
        throw new Error("Unexpected Bible chapter");
      }
      chapter = data;
      savePick();
      selected = data.verses.some((v) => v.n === choose) ? choose : null;
      status(data.verses.length === 0 ? "That chapter has no verses."
        : choose && !selected ? `${referenceLabel(data.book, data.chapter)} has no verse ${choose}.` : "");
      renderVerses();
      const target = selected ? els.verses.querySelector(`button.verse[data-n="${selected}"]`) : null;
      if (target) target.scrollIntoView({ block: "center" });
      else els.verses.parentElement.scrollTop = 0;
    } catch (error) {
      if (mine === seq) fail(error, "that chapter");
    }
  }

  /** Open a chapter, optionally with verses already chosen. */
  function go({ version, book, chapter: number, verses = [] }) {
    if (!enabled) return;
    const otherVersion = Boolean(version) && version !== pick.version && Boolean(versions?.some((v) => v.id === version));
    if (!otherVersion && !books.some((b) => b.name === book)) return;
    wanted = verses[0] ?? null;
    pick.book = book;
    pick.chapter = number;
    if (otherVersion) {
      pick.version = version;
      els.version.value = version;
      void loadBooks(true);
    } else {
      void loadChapter();
    }
  }

  els.version.addEventListener("change", () => {
    sync();
    pick = { version: els.version.value, book: pick.book, chapter: pick.chapter };
    // The same verse stays chosen, ready to show in the other translation.
    wanted = selected;
    void loadBooks(true);
  });

  function stepChapter(direction) {
    const at = books.findIndex((b) => b.name === pick.book);
    if (at < 0) return;
    let chap = pick.chapter + direction;
    let bookAt = at;
    if (chap < 1) {
      if (at === 0) return;
      bookAt = at - 1;
      chap = books[bookAt].chapters;
    } else if (chap > books[at].chapters) {
      if (at === books.length - 1) return;
      bookAt = at + 1;
      chap = 1;
    }
    pick.book = books[bookAt].name;
    pick.chapter = chap;
    void loadChapter();
  }
  els.prev.addEventListener("click", () => stepChapter(-1));
  els.next.addEventListener("click", () => stepChapter(1));

  els.verses.addEventListener("click", (event) => {
    const b = event.target.closest("button.verse");
    if (!b || b.disabled) return;
    const n = Number.parseInt(b.dataset.n, 10);
    els.verses.querySelector('button[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
    selected = n;
    b.setAttribute("aria-pressed", "true");
    changed();
  });

  els.recents.addEventListener("click", (event) => {
    const b = event.target.closest("button.chip");
    const passage = b && !b.disabled ? recents[Number.parseInt(b.dataset.index, 10)] : null;
    if (passage) go(passage);
  });

  // ---- Go to a passage ------------------------------------------------------

  function pickButton(label, data, current) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pick";
    b.textContent = label;
    Object.assign(b.dataset, data);
    if (current) b.setAttribute("aria-current", "true");
    return b;
  }

  function showBooks(list = books, best = null) {
    pickerBook = null;
    els.title.textContent = "Go to a passage";
    els.back.hidden = true;
    els.chapters.hidden = true;
    els.books.hidden = false;
    const frag = document.createDocumentFragment();
    for (const book of list) {
      const b = pickButton(book.name, { book: String(books.indexOf(book)) }, book.name === pick.book);
      b.classList.toggle("best", book === best);
      frag.append(b);
    }
    els.books.replaceChildren(frag);
  }

  function showChapters(book) {
    pickerBook = book;
    els.title.textContent = book.name;
    els.back.hidden = false;
    els.books.hidden = true;
    els.chapters.hidden = false;
    const frag = document.createDocumentFragment();
    for (let n = 1; n <= book.chapters; n += 1) {
      frag.append(pickButton(String(n), { chapter: String(n) }, book.name === pick.book && n === pick.chapter));
    }
    els.chapters.replaceChildren(frag);
    els.chapters.parentElement.scrollTop = 0;
  }

  function typedReference() {
    return parseReference(els.input.value, books, pickerBook?.name || pick.book);
  }

  function syncTyped() {
    const ref = typedReference();
    els.go.hidden = !ref?.book || Boolean(ref.problem);
    els.hint.textContent = ref?.problem || "";
    if (ref?.book) {
      els.go.textContent = `Go to ${ref.chapter ? referenceLabel(ref.book.name, ref.chapter, ref.verses) : ref.book.name}`;
    }
    // Numbers alone ("3 16") mean the book that is open, so the grid stays as it is.
    if (!ref) {
      if (!pickerBook) showBooks();
    } else if (ref.named) {
      if (!ref.book) els.hint.textContent = "No book matches that.";
      showBooks(ref.matches, ref.book);
    }
  }

  function closePicker() {
    if (els.dialog.open) els.dialog.close();
  }

  function allBooks() {
    els.input.value = "";
    els.go.hidden = true;
    els.hint.textContent = "";
    showBooks();
  }

  function openPicker() {
    if (!enabled || books.length === 0 || els.dialog.open) return;
    allBooks();
    els.dialog.showModal();
    // A keyboard that opens by itself would cover the books; people with a real keyboard can type at once.
    if (window.matchMedia?.("(pointer: fine)").matches) els.input.focus();
    else els.close.focus({ preventScroll: true });
    els.books.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" });
  }

  els.where.addEventListener("click", openPicker);
  els.close.addEventListener("click", closePicker);
  els.back.addEventListener("click", allBooks);
  els.input.addEventListener("input", syncTyped);
  els.form.addEventListener("submit", (event) => {
    event.preventDefault();
    const ref = typedReference();
    if (!ref?.book || ref.problem) return;
    if (ref.chapter) {
      closePicker();
      go({ book: ref.book.name, chapter: ref.chapter, verses: ref.verses });
    } else if (ref.book.chapters === 1) {
      closePicker();
      go({ book: ref.book.name, chapter: 1 });
    } else {
      els.input.value = "";
      els.go.hidden = true;
      els.hint.textContent = ref.problem;
      showChapters(ref.book);
    }
  });
  els.books.addEventListener("click", (event) => {
    const b = event.target.closest("button.pick");
    const book = b ? books[Number.parseInt(b.dataset.book, 10)] : null;
    if (!book) return;
    els.input.value = "";
    els.go.hidden = true;
    els.hint.textContent = "";
    if (book.chapters === 1) {
      closePicker();
      go({ book: book.name, chapter: 1 });
    } else {
      showChapters(book);
    }
  });
  els.chapters.addEventListener("click", (event) => {
    const b = event.target.closest("button.pick");
    if (!b || !pickerBook) return;
    const book = pickerBook;
    closePicker();
    go({ book: book.name, chapter: Number.parseInt(b.dataset.chapter, 10) });
  });

  renderRecents();

  return {
    /** Called when the tab is opened. Loads data on first use. */
    activate() {
      if (!enabled) return;
      if (!started) {
        started = true;
        void loadVersions();
      }
    },
    /** Called when the connection drops or the host changes: forget everything loaded. */
    reset() {
      seq += 1;
      liveText = "";
      pickerBook = null;
      els.books.replaceChildren();
      els.chapters.replaceChildren();
      started = false;
      versions = null;
      fill(els.version, []);
      books = [];
      chapter = null;
      selected = null;
      wanted = null;
      closePicker();
      status("");
      renderVerses();
    },
    setEnabled(value) {
      enabled = Boolean(value);
      if (!enabled) closePicker();
      sync();
    },
    /** The verses chosen to show next, or null. */
    selection() {
      if (!enabled || !chapter || selected === null) return null;
      const verses = [selected];
      return {
        label: `${referenceLabel(chapter.book, chapter.chapter, verses)} (${versionLabel(chapter.version)})`,
        passage: { version: chapter.version, book: chapter.book, chapter: chapter.chapter, verses },
      };
    },
    clearSelection() {
      if (selected === null) return;
      selected = null;
      for (const b of els.verses.querySelectorAll('button.verse[aria-pressed="true"]')) b.setAttribute("aria-pressed", "false");
      changed();
    },
    /** The host put this passage on screen: remember it and let go of the choice. */
    shown(passage) {
      recents = [passage, ...recents.filter((p) => !samePassage(p, passage))].slice(0, RECENT_MAX);
      try { storage?.setItem(RECENT_KEY, JSON.stringify(recents)); } catch { /* ignore */ }
      renderRecents();
      const now = this.selection();
      if (now && samePassage(now.passage, passage)) this.clearSelection();
    },
    /** The scripture text on screen now ("" for none), so its verse can be marked in the list. */
    setLive(text) {
      const next = tidy(text);
      if (next === liveText) return;
      liveText = next;
      markLive(true);
    },
  };
}

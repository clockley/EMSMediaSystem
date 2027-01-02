// EMS Remote: pair with an EMS computer and run its screen from a phone.
//
// The page is built for a speaker on stage. It always shows what is on screen,
// lets them pick the next thing from the service order or from the Bible, and
// changes the screen only through three controls: Show, Back and Next (plus
// Stop). Browsing never changes what the audience sees. All host-supplied
// text is rendered with textContent.

import { setupScanner } from "./scanner.mjs";
import { ApiError, createApi } from "./api.mjs";
import { createBibleTab } from "./bible.mjs";
import { RemoteConnection } from "./connection.mjs";
import { LinkTiming } from "./link-timing.mjs";
import {
  KIND_LABELS,
  action,
  bibleRequest,
  emptyView,
  friendlyCode,
  hello,
  newRequestId,
  nextShowable,
  parseHost,
  parsePairing,
  ping,
  reduce,
  sanitizeDeviceName,
  slidesRequest,
  thumbnailGet,
} from "./protocol.mjs";

// The remote can display licensed Scripture on any tab.
Object.defineProperty(window, "print", { value: () => {}, writable: false, configurable: false });
window.addEventListener("keydown", (event) => {
  const p = event.code === "KeyP" || event.key?.toLowerCase() === "p";
  if (event.key === "Print" || (p && (event.ctrlKey || event.metaKey))) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);

const STORE_KEY = "ems-remote.device.v1";
const NAME_KEY = "ems-remote.name";
const BACKGROUND_PING_MS = 20_000;
const PROBE_TIMEOUT_MS = 1_500;
const PREPARE_INTERVAL_MS = 15_000;
const ACTION_TIMEOUT_MS = 25_000;
const RETRY_MS = [1500, 3000, 6000, 12000, 20000];
const QUERY_TIMEOUT_MS = 15_000;
const THUMB_CONCURRENCY = 4;
const PREVIEW_RETRY_MS = [500, 1500, 3500];
const SLIDE_KINDS = new Set(["song", "slides", "scripture"]);

const $ = (id) => document.getElementById(id);
const el = {
  connBtn: $("conn-btn"), connText: $("conn-text"),
  welcome: $("screen-welcome"), pair: $("screen-pair"), wait: $("screen-wait"), remote: $("screen-remote"),
  form: $("pair-form"), name: $("device-name"), submit: $("pair-submit"), waitName: $("wait-name"),
  banner: $("banner"),
  now: $("now"), nowStateText: $("now-state-text"), nowPos: $("now-pos"), nowClear: $("now-clear"),
  nowBody: $("now-body"), nowTitle: $("now-title"), nowLabel: $("now-label"), nowText: $("now-text"), nowCredit: $("now-credit"),
  nowMedia: $("now-media"), nowHint: $("now-hint"), nowReturn: $("now-return"), nowReturnText: $("now-return-text"),
  tabs: $("tabs"), tabSchedule: $("tab-schedule"), tabBible: $("tab-bible"),
  panelSchedule: $("panel-schedule"), list: $("schedule"), empty: $("empty"), truncated: $("truncated"),
  browsePage: $("browse-page"), itemPage: $("item-page"), itemTitle: $("item-title"), itemMeta: $("item-meta"),
  itemPreview: $("item-preview"), itemStop: $("item-stop"), itemBack: $("item-back"),
  slidesWrap: $("slides-wrap"), slidesStatus: $("slides-status"), slidesCredit: $("slides-credit"), slideList: $("slide-list"),
  panelBible: $("panel-bible"),
  upNext: $("up-next"), upNextName: $("up-next-name"),
  arm: $("arm"), armCancel: $("arm-cancel"), armShow: $("arm-show"),
  transport: $("transport"), stepPrev: $("step-prev"), stepNext: $("step-next"),
  toast: $("toast"),
  settingsDialog: $("settings-dialog"), settingsDevice: $("settings-device"), settingsStatus: $("settings-status"),
  diag: $("diag"), diagText: $("diag-text"),
  forgetWrap: $("forget-wrap"), forgetTrigger: $("forget-trigger"), forgetConfirm: $("forget-confirm"),
  forgetCancel: $("forget-cancel"), forgetYes: $("forget-yes"),
};
const bibleEls = {
  version: $("bible-version"), versionText: $("bible-version-text"), where: $("bible-where"), whereText: $("bible-where-text"),
  prev: $("bible-chapter-prev"), next: $("bible-chapter-next"), status: $("bible-status"),
  verses: $("bible-verses"), credit: $("bible-credit"), recents: $("bible-recents"),
  dialog: $("goto"), title: $("goto-title"), back: $("goto-back"), close: $("goto-close"),
  form: $("goto-form"), input: $("goto-input"), go: $("goto-go"), hint: $("goto-hint"),
  books: $("goto-books"), chapters: $("goto-chapters"),
};

const api = createApi();
let device = loadDevice();
let pairingCode = null;
let view = emptyView();
let cachedSnapshot = null;
let connection = null;
let helloed = false;
let capabilities = new Set();
let attempt = 0;
let relayOnly = false;
let counter = 0;
let inflight = null; // { id, itemId, soft, done, timer }
let queued = null; // { soft, run }: one request waiting for the one in flight
let timers = { retry: 0, ping: 0, recheck: 0, silence: 0, poll: 0, toast: 0 };
let checkingLink = false;
const probeIds = new Set();
let preparedCredentials = null;
let lastPreparation = -Infinity;
let unansweredSince = null;
let probeStartedAt = 0;
const linkTiming = new LinkTiming();
let wakeLock = null;
let generation = 0;
let sessionAbort = new AbortController();
let finishPoll = null;
let fetchingCredentialsFor = null;
let requestingWake = false;
let lastDiag = null;

const queries = new Map(); // requestId -> { replyType, op, resolve, reject, timer, parts? }
const thumbs = new Map(); // thumb token (":n" for a later PowerPoint page) -> object URL
const thumbPending = new Set();
const thumbFailures = new Map(); // wanted key -> { attempts, retryAt }
const visibleThumbs = new Set();
const thumbObserver = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const box = entry.target;
    if (!box.isConnected) continue;
    if (entry.isIntersecting) visibleThumbs.add(box.dataset.id);
    else visibleThumbs.delete(box.dataset.id);
  }
  queueThumbs();
}, { rootMargin: "180px" }) : null;
// PowerPoint pages are fetched for two decks at most: the one on screen (its
// current page, for the On screen card) and the one that is open in the list.
let nowFrame = null; // { item, index }
let openDeck = null; // schedule item
const visibleSlideCards = new Set();
const slideObserver = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (entry.isIntersecting && entry.target.isConnected) visibleSlideCards.add(entry.target);
    else visibleSlideCards.delete(entry.target);
  }
  queueThumbs();
}, { rootMargin: "120px" }) : null;
let thumbPausedUntil = 0;
let thumbTimer = 0;

let tab = "schedule";
let bibleTab = null;
let pickedId = ""; // the service item that is open on this phone
let pickedSlide = -1; // a slide chosen inside it, or -1 for the item as a whole
let openLiveOnLaunch = false;
let lastScheduled = null; // { itemId, index }: where the service order was left for an unscheduled passage
let anchorId = ""; // the scheduled item that was on screen last: "Up next" is the one after it
const slideCache = new Map(); // itemId -> { data, pending, error, scheduleRev, liveSig }
let openSlideId = "";
let slideRetryTimer = 0;
let lastScrolledKey = "";
let lastLiveRow = "";
let scheduleScrollTop = 0;

// ---- Storage ----------------------------------------------------------------

function loadDevice() {
  try {
    const d = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    return d && ["sessionId", "deviceId", "deviceSecret", "peerId", "name"].every((k) => typeof d[k] === "string") ? d : null;
  } catch {
    return null;
  }
}
function saveDevice(d) {
  if (device?.sessionId !== d.sessionId || device?.deviceId !== d.deviceId) {
    cachedSnapshot = null;
    clearThumbs();
    lastScheduled = null;
    anchorId = "";
  }
  device = d;
  try { localStorage.setItem(STORE_KEY, JSON.stringify(d)); } catch { /* private mode */ }
}
function forgetDevice() {
  cachedSnapshot = null;
  clearThumbs();
  lastScheduled = null;
  anchorId = "";
  openLiveOnLaunch = false;
  if (history.state?.emsItem || history.state?.emsSchedule) history.replaceState(null, "");
  device = null;
  try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
}

// ---- Icons (safe static SVG, never user data) -------------------------------

const SVG_NS = "http://www.w3.org/2000/svg";
const KIND_ICON_PATHS = {
  song: ["M9 18V5l12-2v13", "M6 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0", "M18 16a3 3 0 1 0 6 0 3 3 0 1 0-6 0"],
  scripture: ["M4 19.5A2.5 2.5 0 0 1 6.5 17H20", "M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"],
  audio: ["M3 18v-6a9 9 0 0 1 18 0v6", "M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"],
  video: ["M5 3l14 9-14 9V3z"],
  image: ["M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z", "M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z", "M21 15l-5-5L5 21"],
  slides: ["M3 4h18v12H3z", "M8 20h8M12 16v4"],
  other: ["M12 2L2 7l10 5 10-5-10-5z", "M2 17l10 5 10-5M2 12l10 5 10-5"],
  chevron: ["M6 9l6 6 6-6"],
};

function makeIcon(name, size = 20) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of KIND_ICON_PATHS[name] || KIND_ICON_PATHS.other) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

function liveChip() {
  const chip = document.createElement("span");
  chip.className = "live-chip";
  const dot = document.createElement("span");
  dot.className = "pulse-dot";
  dot.setAttribute("aria-hidden", "true");
  const text = document.createElement("span");
  text.textContent = "On screen";
  chip.append(dot, text);
  return chip;
}

// ---- UI helpers -------------------------------------------------------------

function show(screen) {
  if (screen !== el.remote && !el.itemPage.hidden) leaveItem();
  for (const s of [el.welcome, el.pair, el.wait, el.remote]) s.hidden = s !== screen;
  el.forgetWrap.hidden = !device;
  if (screen === el.remote) showTab(tab);
  syncSettingsDialogState();
}

function setConn(state, text) {
  el.connBtn.dataset.state = state;
  el.connText.textContent = text;
  syncSettingsDialogState();
}

function syncSettingsDialogState() {
  el.settingsDevice.textContent = device?.name || "Not paired";
  el.settingsStatus.textContent = el.connText.textContent || "Not connected";
}

function say(text, isError = false) {
  clearTimeout(timers.toast);
  el.toast.hidden = !text;
  el.toast.textContent = text || "";
  el.toast.classList.toggle("error", isError);
  if (text) {
    timers.toast = setTimeout(() => {
      el.toast.hidden = true;
      el.toast.textContent = "";
    }, isError ? 5000 : 2800);
  }
}

function banner(text) {
  el.banner.hidden = !text;
  el.banner.textContent = text || "";
}

/** The slide or verse on screen, from either shape a desktop may send. */
function activeLiveSlides() {
  if (view.slides) return view.slides;
  if (view.scripture) {
    const sc = view.scripture;
    return {
      source: sc.source,
      itemId: sc.itemId,
      kind: "scripture",
      title: sc.reference ? `${sc.reference}${sc.version ? ` (${sc.version})` : ""}` : "Scripture",
      label: sc.reference || `Verse ${sc.index + 1}`,
      text: sc.text,
      credit: sc.credit,
      textUnavailable: sc.textUnavailable,
      index: sc.index,
      count: sc.count,
      canPrev: sc.canPrev,
      canNext: sc.canNext,
    };
  }
  return null;
}

const findItem = (id) => (id ? view.items.find((i) => i.id === id) || null : null);
const liveItem = () => findItem(view.liveId);
const pickedItem = () => findItem(pickedId);

/** True while Show, Back, Next and Stop cannot be sent. Opening a row does not count. */
function isBusy() {
  return checkingLink || Boolean(inflight && !inflight.soft) || Boolean(queued && !queued.soft) || !connection || !helloed;
}

function render() {
  // A fresh launch can have a saved pairing but no browser history. Use the
  // desktop's live item once, after both the schedule and state have arrived.
  const synced = view.scheduleRevision >= 0 && view.stateRevision >= 0;
  const savedId = history.state?.emsItem;
  if (synced) {
    if (!pickedId && el.itemPage.hidden && (openLiveOnLaunch || savedId === view.liveId)) {
      pickedId = view.liveId;
    }
    openLiveOnLaunch = false;
  }
  if (pickedId && (!pickedItem()?.displayable || tab !== "schedule" || el.remote.hidden)) {
    pickedId = "";
    pickedSlide = -1;
  }
  if (synced && savedId && !pickedId) history.replaceState(null, "");
  renderSchedule();
  renderNow();
  renderDock();
  queueThumbs();
}

// ---- Service order ----------------------------------------------------------

let paintedItems;
let rowState;
const scheduleRows = new Map(); // itemId -> { li, pick, chip }

function buildSchedule() {
  paintedItems = view.items;
  rowState = null;
  scheduleRows.clear();
  thumbObserver?.disconnect();
  visibleThumbs.clear();
  const frag = document.createDocumentFragment();
  for (const item of view.items) {
    const li = document.createElement("li");
    if (item.kind === "section") {
      li.className = "row section";
      li.textContent = item.name || "";
      frag.append(li);
      continue;
    }
    li.className = `row${item.displayable ? "" : " unavailable"}`;
    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "item";
    pick.dataset.id = item.id;

    const thumb = document.createElement("span");
    thumb.className = "thumb";
    thumb.dataset.kind = item.kind;
    thumb.setAttribute("aria-hidden", "true");
    if (item.thumb) {
      thumb.dataset.thumb = item.thumb;
      thumb.dataset.id = item.id;
      thumbObserver?.observe(thumb);
    }
    fillThumb(thumb, item);

    const body = document.createElement("span");
    body.className = "body";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = item.name || "(untitled)";
    const meta = document.createElement("span");
    meta.className = "meta";
    const kind = document.createElement("span");
    kind.textContent = `${KIND_LABELS[item.kind] || "Item"}${item.displayable ? "" : " \u00b7 Cannot be shown from here"}`;
    const chip = liveChip();
    chip.hidden = true;
    meta.append(kind, chip);
    body.append(name, meta);
    if (item.text) {
      const text = document.createElement("span");
      text.className = "preview";
      text.textContent = item.text;
      body.append(text);
    }
    pick.append(thumb, body);
    if (item.displayable) {
      pick.setAttribute("aria-controls", "item-page");
      pick.append(makeIcon("chevron", 18));
    }
    li.append(pick);
    scheduleRows.set(item.id, { li, pick, chip });
    frag.append(li);
  }
  el.list.replaceChildren(frag);
  el.empty.hidden = view.items.length > 0;
  el.truncated.hidden = !view.truncated;
}

function updateScheduleRows() {
  const pendingId = inflight && !inflight.soft ? inflight.itemId : "";
  const next = [view.liveId, pickedId, pendingId];
  if (rowState && next.every((value, index) => value === rowState[index])) return;
  for (const id of new Set([...next, ...(rowState || [])])) {
    const row = scheduleRows.get(id);
    if (!row) continue;
    row.li.classList.toggle("live", id === view.liveId);
    row.li.classList.toggle("open", id === pickedId);
    row.li.classList.toggle("pending", id === pendingId);
    row.chip.hidden = id !== view.liveId;
  }
  rowState = next;
}

function renderSchedule() {
  if (paintedItems !== view.items) buildSchedule();
  updateScheduleRows();
  renderItemPage();
  if (view.liveId !== lastLiveRow) {
    lastLiveRow = view.liveId;
    if (!pickedId && !el.panelSchedule.hidden) scheduleRows.get(view.liveId)?.li.scrollIntoView?.({ block: "nearest" });
  }
}

// ---- Slides of the open item ------------------------------------------------

function hasSlideThumbnails(item) {
  return item?.kind === "slides" && Boolean(item.thumb) && capabilities.has("slideThumbnails");
}

function canRetryPreview(item, error) {
  // The desktop can also return not_found when a slide render produced no image.
  return (item.kind === "slides" && error?.code === "not_found") ||
    error?.code === "unavailable" || error?.message === "timeout";
}

function ensureSlidesLoaded(item) {
  if (!capabilities.has("slides") || !connection || !helloed) return null;
  const liveSlides = activeLiveSlides();
  const liveSig = liveSlides && liveSlides.itemId === item.id ? String(liveSlides.count) : "";
  // Before loading, the desktop can report a provisional count ending at the
  // current page with Next enabled. Even the final count can be the same.
  const hasLiveCount = hasSlideThumbnails(item) && item.id === view.liveId && liveSlides?.source === "schedule" &&
    liveSlides.itemId === item.id && liveSlides.kind === "slides" &&
    (liveSlides.index + 1 < liveSlides.count || !liveSlides.canNext);
  const existing = slideCache.get(item.id);
  if (existing?.liveSig === liveSig && existing.scheduleRev === view.scheduleRevision) {
    const complete = !existing.pending && !existing.error && !existing.data?.unloaded;
    if (!hasLiveCount || (complete && existing.data?.slides.length === liveSlides.count)) return existing;
  }
  clearTimeout(slideRetryTimer);
  const record = {
    data: item.kind === "scripture" ? null : existing?.data || null,
    pending: true,
    error: "",
    scheduleRev: view.scheduleRevision,
    liveSig,
  };
  slideCache.set(item.id, record);
  if (hasLiveCount) {
    record.pending = false;
    record.data = {
      slides: Array.from({ length: liveSlides.count }, (_, index) =>
        ({ index, kind: "slide", label: `Slide ${index + 1}`, text: "" })),
    };
    return record;
  }
  void loadSlideList(item, record);
  return record;
}

async function loadSlideList(item, record, attempt = 0) {
  if (pickedId !== item.id || slideCache.get(item.id) !== record) return;
  let delay = PREVIEW_RETRY_MS[attempt];
  try {
    const data = await ask("slides.result", (id) => slidesRequest(id, "list", { itemId: item.id }), "list");
    if (slideCache.get(item.id) !== record) return;
    if (data.itemId !== item.id) throw new Error("Unexpected slide list");
    record.data = data;
    record.error = "";
    // An unopened deck is expected to stay unloaded until Show.
    if (!data.unloaded || item.id !== view.liveId) delay = undefined;
  } catch (err) {
    if (slideCache.get(item.id) !== record) return;
    record.error = err?.code ? friendlyCode(err.code) : "Could not load its slides.";
    if (err?.code === "rate_limited" && delay !== undefined) delay = Math.max(2000, delay);
    else if (err?.code !== "busy" && !canRetryPreview(item, err)) delay = undefined;
  }
  record.pending = delay !== undefined && hasSlideThumbnails(item) && pickedId === item.id;
  if (record.pending) {
    slideRetryTimer = setTimeout(() => void loadSlideList(item, record, attempt + 1), delay);
  }
  render();
}

let paintedSlides = null;
const slideButtons = new Map();
let paintedLiveIndex = -1;
let paintedPickedIndex = -1;

function updateSlideSelection(liveIndex) {
  if (!slideButtons.has(pickedSlide)) pickedSlide = -1;
  if (liveIndex === paintedLiveIndex && pickedSlide === paintedPickedIndex) return;
  for (const index of new Set([liveIndex, paintedLiveIndex, pickedSlide, paintedPickedIndex])) {
    const btn = slideButtons.get(index);
    if (!btn) continue;
    if (index === liveIndex) btn.setAttribute("aria-current", "true");
    else btn.removeAttribute("aria-current");
    btn.setAttribute("aria-pressed", String(index === pickedSlide && index !== liveIndex));
  }
  paintedLiveIndex = liveIndex;
  paintedPickedIndex = pickedSlide;
}

function renderItemPage() {
  const item = pickedItem();
  if (openSlideId && openSlideId !== item?.id) {
    // Only the open passage owns a full Scripture list or a pending reply.
    const previous = slideCache.get(openSlideId);
    if (previous?.pending || previous?.data?.kind === "scripture") slideCache.delete(openSlideId);
    clearTimeout(slideRetryTimer);
    dropQueries({ replyType: "slides.result" });
  }
  openSlideId = item?.id || "";
  if (!item) {
    el.itemPreview.textContent = "";
    if (!el.itemPage.hidden) {
      el.itemPage.hidden = true;
      el.browsePage.hidden = false;
      el.list.parentElement.scrollTop = scheduleScrollTop;
      lastScrolledKey = "";
    }
    clearSlideCards();
    return;
  }
  const isLive = item.id === view.liveId;
  const liveSlides = isLive ? activeLiveSlides() : null;
  el.itemTitle.textContent = item.name || "(untitled)";
  el.itemMeta.textContent = [KIND_LABELS[item.kind] || "Item", isLive && "On screen",
    liveSlides && `${liveSlides.index + 1} of ${liveSlides.count}`].filter(Boolean).join(" · ");
  const preview = item.kind === "scripture" ? "" : liveSlides?.text || item.text || "";
  el.itemPreview.textContent = preview;
  el.itemPreview.hidden = !preview;
  el.itemStop.hidden = !isLive || !capabilities.has("presentation.stop");
  el.itemStop.disabled = isBusy();
  if (el.itemPage.hidden) {
    const cached = slideCache.get(item.id);
    if (cached?.error || cached?.data?.unloaded) slideCache.delete(item.id);
    scheduleScrollTop = el.list.parentElement.scrollTop;
    el.browsePage.hidden = true;
    el.itemPage.hidden = false;
    if (history.state?.emsItem !== item.id) history.pushState({ emsItem: item.id }, "");
    el.itemBack.focus({ preventScroll: true });
    el.itemTitle.parentElement.scrollTop = 0;
  }
  const record = SLIDE_KINDS.has(item.kind) ? ensureSlidesLoaded(item) : null;
  if (!record) {
    el.slidesWrap.hidden = true;
    clearSlideCards();
    return;
  }
  el.slidesWrap.hidden = false;

  const data = record.data;
  el.slidesCredit.textContent = data?.credit || "";
  el.slidesCredit.hidden = !data?.credit;
  const liveIndex = isLive && liveSlides?.itemId === item.id ? liveSlides.index : -1;
  let note = "";
  if (!data) note = record.pending ? "Loading…" : record.error;
  else if (data.unloaded) note = isLive ? "Use Previous slide and Next slide to move through the presentation." : "Show the presentation to browse its slides.";
  else if (data.slides.length === 0) note = "This item has no slides.";
  el.slidesStatus.hidden = !note;
  el.slidesStatus.textContent = note;

  const slides = data && !data.unloaded ? data.slides : [];
  if (slides.length === 0) {
    clearSlideCards();
    return;
  }
  const deck = hasSlideThumbnails(item) ? item : null;
  if (paintedSlides !== slides || openDeck?.thumb !== deck?.thumb || !el.slideList.firstChild) {
    paintedSlides = slides;
    buildSlideCards(slides, deck);
  }
  openDeck = deck;
  updateSlideSelection(liveIndex);

  // Keep the slide on screen in view while the speaker steps through the item.
  const key = `${item.id}:${liveIndex}`;
  if (liveIndex >= 0 && key !== lastScrolledKey && !el.panelSchedule.hidden) {
    lastScrolledKey = key;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    slideButtons.get(liveIndex)
      ?.scrollIntoView?.({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
  }
}

function clearSlideCards() {
  el.slidesCredit.textContent = "";
  el.slidesCredit.hidden = true;
  slideButtons.clear();
  paintedLiveIndex = paintedPickedIndex = -1;
  slideObserver?.disconnect();
  visibleSlideCards.clear();
  el.slideList.replaceChildren();
  paintedSlides = null;
  openDeck = null;
}

function buildSlideCards(slides, deck) {
  slideButtons.clear();
  paintedLiveIndex = paintedPickedIndex = -1;
  slideObserver?.disconnect();
  visibleSlideCards.clear();
  el.slideList.classList.toggle("compact-grid", Boolean(deck) || slides.every((s) => !s.text));

  const frag = document.createDocumentFragment();
  for (const s of slides) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "slide-card";
    btn.dataset.index = String(s.index);
    btn.setAttribute("aria-pressed", "false");
    slideButtons.set(s.index, btn);
    if (deck) {
      const box = document.createElement("span");
      box.className = "slide-thumbnail";
      box.dataset.slideThumb = thumbKey(deck.thumb, s.index);
      // The cover and live frame can stay wanted even after leaving the grid.
      if (thumbFailures.get(box.dataset.slideThumb)?.retryAt === Infinity) thumbFailures.delete(box.dataset.slideThumb);
      box.dataset.index = String(s.index);
      box.dataset.itemId = deck.id;
      paintSlideThumb(box);
      btn.append(box);
      if (slideObserver) slideObserver.observe(box);
      else visibleSlideCards.add(box);
    }
    const head = document.createElement("span");
    head.className = "slide-card-head";
    const tag = document.createElement("span");
    tag.className = "slide-tag";
    tag.dataset.kind = s.kind;
    tag.textContent = s.label;
    head.append(tag, liveChip());
    btn.append(head);
    if (s.text) {
      const txt = document.createElement("span");
      txt.className = s.kind === "scripture" ? "scripture-card-text" : "slide-card-text";
      txt.textContent = s.text;
      btn.append(txt);
    }
    li.append(btn);
    frag.append(li);
  }
  el.slideList.replaceChildren(frag);
}

// ---- On screen ---------------------------------------------------------------

/** The scheduled item to go back to while an unscheduled passage is on screen. */
function returnTarget() {
  if (!lastScheduled || activeLiveSlides()?.source !== "bible") return null;
  const item = findItem(lastScheduled.itemId);
  return item?.displayable ? { item, index: lastScheduled.index } : null;
}

/** Remembers the slide-by-slide item that is on screen, so an unscheduled detour can return to it. */
function rememberScheduled() {
  if (view.liveId) anchorId = view.liveId;
  const liveSlides = activeLiveSlides();
  // Nothing on screen, or the detour itself: keep what was remembered.
  if (!view.liveId || liveSlides?.source === "bible") return;
  const item = liveItem();
  lastScheduled = item && item.displayable
    ? { itemId: item.id, index: SLIDE_KINDS.has(item.kind) && liveSlides?.itemId === item.id ? liveSlides.index : -1 }
    : null;
}

function renderNow() {
  const liveSlides = activeLiveSlides();
  const item = liveItem();
  const has = Boolean(item || liveSlides);
  const busy = isBusy();
  el.now.dataset.state = has ? "live" : "idle";
  el.nowStateText.textContent = has ? "On screen" : "Nothing on screen";
  el.nowBody.hidden = !has;
  el.nowHint.hidden = has;
  nowFrame = null;
  bibleTab?.setLive(liveSlides?.kind === "scripture" ? liveSlides.text : "");

  const back = returnTarget();
  el.nowReturn.hidden = !back;
  el.nowReturn.disabled = busy;
  if (back) {
    const verb = ["audio", "video"].includes(back.item.kind) ? "Restart from cue · " : "Return to ";
    el.nowReturnText.textContent = verb + (back.item.name || "the service order");
  }

  const stoppable = liveSlides?.source === "bible"
    ? capabilities.has("bible")
    : Boolean(item?.displayable && capabilities.has("presentation.stop"));
  el.nowClear.hidden = !has || !stoppable;
  el.nowClear.disabled = busy;

  el.nowPos.hidden = !liveSlides || liveSlides.count < 2;
  const credit = liveSlides?.credit || "";
  el.nowCredit.hidden = !credit;
  if (el.nowCredit.textContent !== credit) {
    el.nowCredit.textContent = credit;
    el.nowCredit.scrollTop = 0;
  }
  if (!has) {
    el.nowTitle.textContent = el.nowLabel.textContent = el.nowText.textContent = "";
    return;
  }

  const title = liveSlides?.title || item?.name || "On screen";
  const label = liveSlides?.label || "";
  el.nowTitle.textContent = title;
  el.nowLabel.hidden = !label || title.includes(label);
  el.nowLabel.textContent = label;
  if (liveSlides) {
    el.nowPos.textContent = `${liveSlides.index + 1} of ${liveSlides.count}`;
    const listed = slideCache.get(liveSlides.itemId)?.data?.slides.find((s) => s.index === liveSlides.index);
    el.nowLabel.dataset.kind = liveSlides.kind === "scripture" ? "scripture" : listed?.kind || liveSlides.kind;
  }

  // A PowerPoint page, a picture or video poster, or the words themselves.
  let image = "";
  if (liveSlides && hasSlideThumbnails(item)) {
    nowFrame = { item, index: liveSlides.index };
    image = thumbs.get(thumbKey(item.thumb, liveSlides.index)) || "";
  } else if (!liveSlides && item?.thumb) {
    image = thumbs.get(item.thumb) || "";
  }
  const text = liveSlides?.textUnavailable ? friendlyCode("scripture_unavailable") : liveSlides?.text || "";
  el.nowText.hidden = Boolean(image) || !text;
  if (el.nowText.textContent !== text) {
    el.nowText.textContent = text;
    el.nowText.scrollTop = 0;
  }
  el.nowMedia.hidden = !image && Boolean(liveSlides);
  if (image) {
    let img = el.nowMedia.querySelector("img");
    if (!img) {
      img = document.createElement("img");
      el.nowMedia.replaceChildren(img);
    }
    img.alt = liveSlides ? `${title}, slide ${liveSlides.index + 1}` : title;
    if (img.getAttribute("src") !== image) img.src = image;
  } else if (!liveSlides && item) {
    const kind = document.createElement("span");
    kind.textContent = KIND_LABELS[item.kind] || "Item";
    el.nowMedia.replaceChildren(makeIcon(item.kind, 26), kind);
  }
}

// ---- Dock: Show, Back and Next ----------------------------------------------

/** What the Show button would put on screen: the choice in the tab that is open. */
function armedTarget() {
  if (tab === "bible") {
    const chosen = bibleTab?.selection();
    if (!chosen) return null;
    return {
      verb: "Show",
      label: chosen.label,
      buttonText: `Show ${chosen.label}`,
      cancel: () => bibleTab.clearSelection(),
      run: () => perform((id) => bibleRequest(id, "present", chosen.passage), "", {
        done: (ok) => { if (ok) bibleTab.shown(chosen.passage); },
      }),
    };
  }
  const item = pickedItem();
  if (!item || !item.displayable) return null;
  const liveSlides = activeLiveSlides();
  const isLive = item.id === view.liveId;
  const slide = pickedSlide >= 0 && capabilities.has("slides")
    ? slideCache.get(item.id)?.data?.slides.find((s) => s.index === pickedSlide) || null
    : null;
  // The item on screen has nothing more to show unless another of its slides is chosen.
  if (isLive && (!slide || (liveSlides?.itemId === item.id && liveSlides.index === slide.index))) return null;
  const done = (ok) => {
    if (!ok) return;
    if (pickedId === item.id && pickedSlide === (slide?.index ?? -1)) {
      pickedSlide = -1;
    }
  };
  const cancel = () => {
    pickedSlide = -1;
    if (!isLive) pickedId = "";
  };
  const verb = item.kind === "audio" || item.kind === "video" ? "Play" : "Show";
  if (!slide) {
    return { verb, label: item.name || "(untitled)", cancel, run: () => request("presentation.display", item.id, { done }) };
  }
  return {
    verb,
    buttonText: `Show ${slide.label}`,
    label: isLive || item.kind === "scripture" ? slide.label : `${item.name} \u00b7 ${slide.label}`,
    cancel,
    run: () => perform((id) => slidesRequest(id, "select", {
      itemId: item.id,
      index: slide.index,
      scheduleRevision: view.scheduleRevision,
    }), item.id, { done }),
  };
}

function renderDock() {
  const busy = isBusy();
  const liveSlides = activeLiveSlides();
  el.transport.hidden = Boolean(pickedId && liveSlides?.itemId !== pickedId) || !(liveSlides && (liveSlides.count > 1 || liveSlides.canPrev || liveSlides.canNext));
  el.stepPrev.disabled = busy || !liveSlides?.canPrev;
  el.stepNext.disabled = busy || !liveSlides?.canNext;
  const unit = liveSlides?.kind === "scripture" ? "verse" : liveSlides?.kind === "song" ? "section" : "slide";
  el.stepPrev.querySelector("span").textContent = `Previous ${unit}`;
  el.stepNext.querySelector("span").textContent = `Next ${unit}`;
  const target = armedTarget();
  el.armCancel.hidden = Boolean(pickedId);
  el.arm.hidden = !target;
  el.armShow.disabled = busy;
  if (target) {
    el.armShow.textContent = target.buttonText || target.verb;
    el.armShow.setAttribute("aria-label", `${target.verb} ${target.label}`);
  } else {
    el.armShow.textContent = "";
    el.armShow.removeAttribute("aria-label");
  }
  // A choice made in the list comes first; otherwise the service order carries on.
  const next = target || pickedId ? null : upNext();
  el.upNext.hidden = !next;
  el.upNext.disabled = busy;
  if (next) {
    const name = next.name || "(untitled)";
    el.upNextName.textContent = name;
    const verb = next.kind === "audio" || next.kind === "video" ? "Play" : "Show";
    el.upNext.setAttribute("aria-label", `Show Next. ${verb} ${name}`);
  }
}

/** The item after the one that was on screen last, in service order. */
function upNext() {
  return helloed ? nextShowable(view.items, anchorId) : null;
}

const confirmNext = $("confirm-next");
confirmNext.checked = localStorage.getItem("ems.confirmNext") === "true";
confirmNext.onchange = () => localStorage.setItem("ems.confirmNext", String(confirmNext.checked));

function showUpNext() {
  const item = upNext();
  if (!item || isBusy() || armedTarget()) return;
  if (confirmNext.checked && !window.confirm("Take " + (item.name || "the next item") + " live?")) return;
  if (isBusy() || armedTarget() || upNext()?.id !== item.id) return;
  request("presentation.display", item.id, {
    done: (ok) => {
      if (!ok || pickedId) return;
      // Back in the service order, with the new item open on its slides.
      pickedId = SLIDE_KINDS.has(item.kind) ? item.id : "";
      pickedSlide = -1;
      showTab("schedule");
    },
  });
}

// ---- Actions ------------------------------------------------------------------

function updateBusyControls() {
  const busy = isBusy();
  const slides = activeLiveSlides();
  el.itemStop.disabled = busy;
  el.nowReturn.disabled = busy;
  el.nowClear.disabled = busy;
  el.armShow.disabled = busy;
  el.upNext.disabled = busy;
  el.stepPrev.disabled = busy || !slides?.canPrev;
  el.stepNext.disabled = busy || !slides?.canNext;
  updateScheduleRows();
}

function clearInflight(ok = false) {
  const done = inflight?.done;
  if (inflight) clearTimeout(inflight.timer);
  inflight = null;
  done?.(ok);
  const next = queued;
  queued = null;
  updateBusyControls();
  if (ok && done) {
    updateSlideSelection(paintedLiveIndex);
    renderDock();
  }
  // After a failure the speaker decides again; only the list's selection follows on its own.
  if (next && (ok || next.soft)) next.run();
}

/**
 * Sends one request that changes the desktop. The desktop runs one at a time,
 * so a second one waits: opening a row (`soft`) never blocks the controls, and
 * a Show pressed while that is still on its way is sent as soon as it lands.
 */
function perform(build, itemId = "", { soft = false, done = null } = {}) {
  if (!connection || !helloed || checkingLink) return;
  if (inflight) {
    if (!soft && !inflight.soft) return;
    if (soft && queued && !queued.soft) return;
    queued = { soft, run: () => perform(build, itemId, { soft, done }) };
    updateBusyControls();
    return;
  }
  const id = nextId();
  let text;
  try {
    text = build(id);
  } catch {
    return;
  }
  if (!sendRequest(text)) {
    say("Not connected to EMS.", true);
    return;
  }
  inflight = {
    id,
    sentAt: performance.now(),
    itemId,
    soft,
    done,
    timer: setTimeout(() => {
      clearInflight();
      say("No answer from EMS.", true);
    }, ACTION_TIMEOUT_MS),
  };
  updateBusyControls();
}

function request(type, itemId, options) {
  perform((id) => action(type, id, itemId, view.scheduleRevision), itemId, options);
}

function stepLive(direction) {
  const liveSlides = activeLiveSlides();
  if (!liveSlides) return;
  if (capabilities.has("slides") && view.slides) {
    perform((id) => slidesRequest(id, "step", { direction, itemId: liveSlides.itemId || "" }), liveSlides.itemId);
    return;
  }
  if (view.scripture && capabilities.has("bible")) {
    perform((id) => bibleRequest(id, "step", { direction, itemId: view.scripture.source === "schedule" ? view.scripture.itemId : "" }), view.scripture.itemId);
  }
}

function stopLive() {
  const liveSlides = activeLiveSlides();
  if (liveSlides?.source === "bible") {
    perform((id) => bibleRequest(id, "stop"));
    return;
  }
  const liveId = view.liveId || liveSlides?.itemId || "";
  if (liveId) request("presentation.stop", liveId);
}

function returnToScheduled() {
  const back = returnTarget();
  if (!back) return;
  // Back in the service order, with the item open at the slide it was left on.
  const done = (ok) => {
    if (!ok || pickedId) return;
    pickedId = SLIDE_KINDS.has(back.item.kind) ? back.item.id : "";
    pickedSlide = -1;
    showTab("schedule");
  };
  if (back.index >= 0 && capabilities.has("slides")) {
    perform((id) => slidesRequest(id, "select", {
      itemId: back.item.id,
      index: back.index,
      scheduleRevision: view.scheduleRevision,
    }), back.item.id, { done });
  } else {
    request("presentation.display", back.item.id, { done });
  }
}

el.stepPrev.addEventListener("click", () => stepLive(-1));
el.stepNext.addEventListener("click", () => stepLive(1));
el.nowClear.addEventListener("click", stopLive);
el.nowReturn.addEventListener("click", returnToScheduled);
el.upNext.addEventListener("click", showUpNext);
el.armShow.addEventListener("click", () => {
  if (!isBusy()) armedTarget()?.run();
});
el.armCancel.addEventListener("click", () => {
  armedTarget()?.cancel();
  render();
});

function leaveItem() {
  const previous = pickedId;
  pickedId = "";
  pickedSlide = -1;
  openLiveOnLaunch = false;
  history.replaceState({ emsSchedule: true }, "");
  render();
  scheduleRows.get(previous)?.pick.focus({ preventScroll: true });
}

el.itemBack.addEventListener("click", () => {
  if (history.state?.emsItem) history.back();
  else leaveItem();
});
window.addEventListener("popstate", (event) => {
  const item = findItem(event.state?.emsItem);
  if (item?.displayable && !el.remote.hidden) {
    pickedId = item.id;
    pickedSlide = -1;
    showTab("schedule");
  } else {
    leaveItem();
  }
});
el.itemStop.addEventListener("click", () => {
  if (pickedId && pickedId === view.liveId && !isBusy()) stopLive();
});
el.slideList.addEventListener("click", (event) => {
  const card = event.target.closest("button.slide-card");
  if (card) {
    // Choose a slide of the open item. The one on screen has nothing to choose.
    const index = Number.parseInt(card.dataset.index, 10);
    const onScreen = card.getAttribute("aria-current") === "true";
    pickedSlide = onScreen ? -1 : index;
    render();
  }
});

el.list.addEventListener("click", (event) => {
  const item = findItem(event.target.closest("button.item")?.dataset.id);
  if (!item) return;
  if (!item.displayable) {
    say(friendlyCode("not_displayable"));
    return;
  }
  pickedSlide = -1;
  pickedId = item.id;
  // The operator sees the same item selected on the desktop.
  request("schedule.select", item.id, { soft: true });
  render();
});

// Swipe the On screen card sideways for Back and Next.
let swipeStart = null;
el.now.addEventListener("touchstart", (event) => {
  if (event.touches.length !== 1) { swipeStart = null; return; }
  swipeStart = { x: event.touches[0].clientX, y: event.touches[0].clientY };
}, { passive: true });
el.now.addEventListener("touchend", (event) => {
  if (!swipeStart || event.changedTouches.length !== 1) return;
  const dx = event.changedTouches[0].clientX - swipeStart.x;
  const dy = event.changedTouches[0].clientY - swipeStart.y;
  swipeStart = null;
  if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3 && !isBusy()) {
    const liveSlides = activeLiveSlides();
    if (!liveSlides) return;
    if (dx < 0 && liveSlides.canNext) stepLive(1);
    else if (dx > 0 && liveSlides.canPrev) stepLive(-1);
  }
}, { passive: true });

// Arrow keys and presenter clickers.
document.addEventListener("keydown", (event) => {
  if (el.remote.hidden || document.querySelector("dialog[open]") || isBusy()) return;
  if (pickedId && pickedId !== activeLiveSlides()?.itemId) return;
  const tag = event.target?.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || event.target?.getAttribute?.("role") === "tab") return;
  const liveSlides = activeLiveSlides();
  if (!liveSlides) return;
  if ((event.key === "ArrowLeft" || event.key === "PageUp") && liveSlides.canPrev) {
    event.preventDefault();
    stepLive(-1);
  } else if ((event.key === "ArrowRight" || event.key === "PageDown") && liveSlides.canNext) {
    event.preventDefault();
    stepLive(1);
  }
});

// ---- Tabs -------------------------------------------------------------------

function showTab(name) {
  tab = name === "bible" && !el.tabs.hidden ? "bible" : "schedule";
  const isBible = tab === "bible";
  el.tabSchedule.setAttribute("aria-selected", String(!isBible));
  el.tabBible.setAttribute("aria-selected", String(isBible));
  el.tabSchedule.tabIndex = isBible ? -1 : 0;
  el.tabBible.tabIndex = isBible ? 0 : -1;
  el.panelSchedule.hidden = isBible;
  el.panelBible.hidden = !isBible;
  if (isBible) bibleTab.activate();
  else lastLiveRow = ""; // bring the item on screen back into view
  render();
}

el.tabSchedule.addEventListener("click", () => showTab("schedule"));
el.tabBible.addEventListener("click", () => showTab("bible"));
for (const btn of [el.tabSchedule, el.tabBible]) {
  btn.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const other = btn === el.tabSchedule ? el.tabBible : el.tabSchedule;
    other.focus();
    other.click();
  });
}

// iOS shrinks only the visual viewport when the keyboard opens, so the page is
// sized to it while a field is in use.
function fitKeyboard() {
  const viewport = window.visualViewport;
  if (viewport && viewport.scale === 1 && document.activeElement === bibleEls.input) {
    document.documentElement.style.setProperty("--viewport-height", `${viewport.height}px`);
  } else {
    document.documentElement.style.removeProperty("--viewport-height");
  }
}
window.visualViewport?.addEventListener("resize", fitKeyboard);
bibleEls.input.addEventListener("focus", fitKeyboard);
bibleEls.input.addEventListener("blur", () => document.documentElement.style.removeProperty("--viewport-height"));

function syncCapabilities() {
  const bible = capabilities.has("bible");
  bibleTab.setEnabled(bible && Boolean(connection) && helloed);
  // A dropped connection leaves the speaker on the tab they were using. Only a
  // desktop that says it has no Bible takes the tab away: one source needs no tabs.
  if (helloed) el.tabs.hidden = !bible;
  if (el.tabs.hidden && tab === "bible") showTab("schedule");
  else render();
}

// ---- Thumbnails -------------------------------------------------------------

function dropThumb(key) {
  const url = thumbs.get(key);
  if (url) URL.revokeObjectURL(url);
  thumbs.delete(key);
}

function clearThumbs() {
  for (const key of thumbs.keys()) dropThumb(key);
}

function fillThumb(box, item) {
  const url = item.thumb && thumbs.get(item.thumb);
  if (url) {
    const img = document.createElement("img");
    img.alt = "";
    img.decoding = "async";
    img.src = url;
    box.replaceChildren(img);
    box.classList.add("has-image");
  } else {
    box.replaceChildren(makeIcon(item.kind, 22));
    box.classList.remove("has-image");
  }
}

function wantsThumb(item) {
  return !thumbObserver || visibleThumbs.has(item.id) || item.id === view.liveId;
}

function thumbKey(token, index) {
  return index ? `${token}:${index}` : token;
}

function paintSlideThumb(box) {
  const url = thumbs.get(box.dataset.slideThumb);
  if (!url) return;
  const img = document.createElement("img");
  img.src = url;
  img.alt = "";
  box.replaceChildren(img);
}

const wantsPagesOf = (token) => token === nowFrame?.item.thumb || token === openDeck?.thumb;

function wantedThumbJobs() {
  const jobs = new Map();
  function add(item, index) {
    if (!item?.thumb) return;
    const key = thumbKey(item.thumb, index);
    if (!jobs.has(key)) jobs.set(key, { key, token: item.thumb, itemId: item.id, index });
  }
  if (nowFrame) add(nowFrame.item, nowFrame.index);
  if (openDeck) {
    for (const box of visibleSlideCards) {
      if (box.dataset.itemId === openDeck.id) add(openDeck, Number(box.dataset.index));
    }
  }
  for (const item of view.items) if (wantsThumb(item)) add(item, 0);
  return jobs;
}

function queueThumbs() {
  clearTimeout(thumbTimer);
  if (!connection || !helloed || !capabilities.has("thumbnails") || view.scheduleRevision < 0 || view.stateRevision < 0) return;
  // Pages of decks that are neither on screen nor open are let go.
  for (const key of thumbs.keys()) {
    const at = key.indexOf(":");
    if (at > 0 && !wantsPagesOf(key.slice(0, at))) dropThumb(key);
  }
  const wanted = wantedThumbJobs();
  for (const key of thumbFailures.keys()) if (!wanted.has(key)) thumbFailures.delete(key);

  // Always consider the live frame first. A missing page waits independently
  // so the remaining visible pages can load while the desktop prepares it.
  const now = performance.now();
  let wakeAt = Infinity;
  for (const job of wanted.values()) {
    if (thumbPending.size >= THUMB_CONCURRENCY) break; // completion runs the queue again
    if (thumbs.has(job.key) || thumbPending.has(job.key)) continue;
    const retryAt = Math.max(thumbPausedUntil, thumbFailures.get(job.key)?.retryAt ?? 0);
    if (retryAt > now) {
      wakeAt = Math.min(wakeAt, retryAt);
      continue;
    }
    const item = findItem(job.itemId);
    if (item?.thumb !== job.token) continue;
    thumbPending.add(job.key);
    const owner = connection;
    const stillCurrent = () => connection === owner && findItem(job.itemId)?.thumb === job.token &&
      (!job.index || wantsPagesOf(job.token));
    ask("thumbnail", (id) => thumbnailGet(id, item.id, job.index))
      .then((msg) => {
        if (!stillCurrent()) return;
        if (msg.itemId !== item.id || msg.thumb !== job.token) throw new Error("mismatch");
        thumbFailures.delete(job.key);
        const url = URL.createObjectURL(new Blob([msg.data], { type: "image/webp" }));
        dropThumb(job.key);
        thumbs.set(job.key, url);
        if (!job.index) {
          for (const box of el.list.querySelectorAll(`.thumb[data-thumb="${job.token}"]`)) fillThumb(box, item);
        }
        for (const box of el.slideList.querySelectorAll(`[data-slide-thumb="${job.key}"]`)) paintSlideThumb(box);
        if (item.id === view.liveId) renderNow();
      })
      .catch((error) => {
        if (!stillCurrent()) return;
        if (error?.code === "rate_limited" || error?.code === "busy" || error?.message === "offline") {
          thumbPausedUntil = performance.now() + 2000;
          return;
        }
        const attempts = thumbFailures.get(job.key)?.attempts ?? 0;
        const delay = canRetryPreview(item, error) ? PREVIEW_RETRY_MS[attempts] : undefined;
        const retryAt = delay === undefined ? Infinity : performance.now() + delay;
        thumbFailures.set(job.key, { attempts: attempts + 1, retryAt });
      })
      .finally(() => {
        if (connection !== owner) return;
        thumbPending.delete(job.key);
        queueThumbs();
      });
  }
  if (wakeAt !== Infinity) thumbTimer = setTimeout(queueThumbs, wakeAt - now);
}

function resetThumbRequests() {
  thumbPausedUntil = 0;
  thumbPending.clear();
  thumbFailures.clear();
  clearTimeout(thumbTimer);
}

// ---- Queries (thumbnails, Bible lookups, slide lists) -----------------------

function ask(replyType, build, op) {
  return new Promise((resolve, reject) => {
    if (!connection || !helloed) return reject(new Error("offline"));
    const id = nextId();
    let text;
    try {
      text = build(id);
    } catch (error) {
      return reject(error);
    }
    // There is one Bible browser and one open item. Drop superseded
    // requests immediately, including any partially assembled Scripture.
    if (replyType !== "thumbnail") dropQueries({ replyType });
    const timer = setTimeout(() => {
      queries.delete(id);
      reject(new Error("timeout"));
    }, QUERY_TIMEOUT_MS);
    queries.set(id, { replyType, op, resolve, reject, timer });
    if (!sendRequest(text)) {
      clearTimeout(timer);
      queries.delete(id);
      reject(new Error("offline"));
    }
  });
}

function settleQuery(msg) {
  const q = queries.get(msg.requestId);
  if (!q || (msg.type !== "error" && msg.type !== q.replyType)) return false;
  clearTimeout(q.timer);
  queries.delete(msg.requestId);
  if (msg.type === "error") q.reject(Object.assign(new Error(msg.code), { code: msg.code }));
  else q.resolve(msg.type === "thumbnail" ? msg : msg.data);
  return true;
}

function dropQueries({ keepThumbnails = false, replyType } = {}) {
  for (const [id, q] of queries) {
    if (replyType && q.replyType !== replyType) continue;
    if (keepThumbnails && q.replyType === "thumbnail") continue;
    clearTimeout(q.timer);
    q.reject(new Error("closed"));
    queries.delete(id);
  }
}

// ---- Boot and pairing -------------------------------------------------------

function showPairingForm(code) {
  endSession();
  pairingCode = code;
  el.name.value = localStorage.getItem(NAME_KEY) || defaultName();
  el.submit.disabled = false;
  $("scan-again").disabled = false;
  say("");
  setConn("off", "Not connected");
  show(el.pair);
}

setupScanner(showPairingForm);

async function boot() {
  const code = parsePairing(location.hash);
  if (location.hash || (!device && history.state?.emsItem)) history.replaceState(null, "", location.pathname + location.search);
  if (code) {
    showPairingForm(code);
    return;
  }
  if (!device) {
    setConn("off", "Not paired");
    show(el.welcome);
    return;
  }
  openLiveOnLaunch = device.previouslyConnected && !history.state?.emsItem && !history.state?.emsSchedule;
  await resume();
}

function defaultName() {
  const ua = navigator.userAgent || "";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  return "Phone";
}

el.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!pairingCode || el.submit.disabled) return;
  const gen = generation;
  const name = sanitizeDeviceName(el.name.value, defaultName());
  try { localStorage.setItem(NAME_KEY, name); } catch { /* ignore */ }
  el.submit.disabled = true;
  $("scan-again").disabled = true;
  say("");
  try {
    const res = await api.pair(pairingCode, name, sessionAbort.signal);
    if (gen !== generation) return;
    pairingCode = null;
    saveDevice({ sessionId: res.sessionId, deviceId: res.deviceId, deviceSecret: res.deviceSecret, peerId: res.peerId, name });
  } catch (error) {
    if (gen !== generation) return;
    el.submit.disabled = false;
    $("scan-again").disabled = false;
    say(pairErrorText(error), true);
    return;
  }
  await resume();
});

function pairErrorText(error) {
  if (error instanceof ApiError) {
    if (error.status === 404) return "This pairing link has expired or was already used. Make a new link in EMS.";
    if (error.code === "too_many_devices" || error.code === "device_limit" || error.status === 409) return "EMS has too many phones waiting. Ask the operator to clear some.";
    if (error.status === 429) return "Too many tries. Wait a minute and try again.";
    if (error.status === 0) return "Cannot reach the remote service. Check your connection.";
  }
  return "Could not start pairing. Try again.";
}

async function resume(checkStatus = false) {
  endSession();
  const gen = generation;
  if (device.previouslyConnected && !checkStatus) return connect(gen);
  show(el.wait);
  el.waitName.textContent = device.name;
  setConn("busy", "Waiting");
  for (;;) {
    let response;
    try {
      response = await api.status(device, sessionAbort.signal, { wait: true });
    } catch (error) {
      if (gen !== generation) return;
      if (error instanceof ApiError && (error.status === 401 || error.status === 404)) return lost("This phone is no longer paired. Open a new pairing link from EMS.");
      setConn("bad", "Offline");
      banner("");
      show(el.wait);
      say(error instanceof ApiError && error.status === 429 ? "The remote service is busy. Retrying…" : "Cannot reach the remote service. Retrying…");
      await sleep(3000);
      if (gen !== generation) return;
      continue;
    }
    if (gen !== generation) return;
    const { status, credentials, longPoll } = response;
    if (status === "approved") {
      say("");
      return connect(gen, credentials);
    }
    if (status === "pending") {
      show(el.wait);
      setConn("busy", "Waiting");
      say("");
      // Older Workers ignore the wait flag and return immediately.
      if (!longPoll) await sleep(500);
      if (gen !== generation) return;
      continue;
    }
    const text = {
      rejected: "The operator declined this phone.",
      revoked: "The operator disconnected this phone.",
      expired: "The pairing request expired. Open a new pairing link from EMS.",
    }[status] || "This phone is no longer paired.";
    return lost(text);
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    finishPoll = () => {
      clearTimeout(timers.poll);
      finishPoll = null;
      resolve();
    };
    timers.poll = setTimeout(finishPoll, ms);
  });
}

function lost(text) {
  endSession();
  forgetDevice();
  setConn("off", "Not paired");
  show(el.welcome);
  say(text, true);
}

// ---- Connection -----------------------------------------------------------

async function connect(gen, pendingCredentials = null) {
  if (gen !== generation || connection || fetchingCredentialsFor === gen) return;
  show(el.remote);
  if (!navigator.onLine) return showOffline();
  fetchingCredentialsFor = gen;
  render();
  setConn("busy", attempt ? "Reconnecting…" : "Connecting…");
  let creds;
  try {
    creds = await (pendingCredentials || api.credentials(device, sessionAbort.signal));
  } catch (error) {
    if (gen !== generation) return;
    if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      return resume(true);
    }
    return scheduleRetry(gen);
  } finally {
    if (fetchingCredentialsFor === gen) fetchingCredentialsFor = null;
  }
  if (gen !== generation) return;
  helloed = false;
  capabilities = new Set();
  lastDiag = null;
  let offeredSnapshot = cachedSnapshot;
  const conn = new RemoteConnection({
    creds,
    relayOnly,
    onDiag: (d) => {
      if (conn !== connection) return;
      lastDiag = d;
      renderDiag();
    },
    onStatus: (code) => {
      if (conn !== connection) return;
      if (code === "waiting_host") {
        banner("Waiting for EMS. Make sure Mobile Remote is on and the computer is online.");
        setConn("busy", "Waiting for EMS");
      } else if (code === "connecting") {
        banner("");
      } else if (code === "disconnected") {
        checkLink();
      }
    },
    onOpen: () => {
      if (conn !== connection) return;
      linkTiming.reset();
      probeStartedAt = performance.now();
      if (!sendRequest(hello(nextId(), offeredSnapshot?.snapshotToken))) return conn.fail("connection_lost");
      void keepAwake();
    },
    onMessage: (frame) => {
      if (conn !== connection) return;
      const msg = parseHost(frame, offeredSnapshot, queries);
      // A desktop downgraded between connections may reject the extended hello.
      if (!helloed && offeredSnapshot && msg?.type === "error" && msg.code === "bad_request") {
        offeredSnapshot = null;
        if (!sendRequest(hello(nextId()))) conn.fail("connection_lost");
        return;
      }
      if (msg) onHost(msg);
      if (msg?.type === "snapshot") offeredSnapshot = null;
    },
    onClose: (reason, diag) => {
      if (conn !== connection) return;
      const helloedBeforeClose = helloed;
      // Transfer ownership only to an immediate reconnect. All other exits
      // abort the speculative fetch in stopKeepalive().
      const pending = helloedBeforeClose && navigator.onLine ? preparedCredentials?.request : null;
      if (pending) preparedCredentials = null;
      if (conn.shouldSwitchRoute(reason)) relayOnly = !conn.relayOnly;
      stopKeepalive();
      releaseWake();
      connection = null;
      sessionReset();
      clearInflight();
      render();
      lastDiag = diag || lastDiag;
      renderDiag();
      setConn("bad", "Disconnected");
      banner(`${failureText(reason, diag)} Reconnecting…`);
      scheduleRetry(gen, helloedBeforeClose, pending);
    },
  });
  connection = conn;
  conn.setBackgrounded(document.visibilityState !== "visible");
  conn.start();
}

function failureText(reason, diag) {
  if (reason === "connection_lost") return "Connection lost.";
  if (diag?.host === "present" && diag.gathered && diag.gathered.relay === 0 && diag.relayOnly) {
    return "This network is blocking the relay servers.";
  }
  if (diag?.host !== "present" && (reason === "setup_timeout" || reason === "signaling_closed")) {
    return "EMS did not answer. Make sure Mobile Remote is on and the computer is online.";
  }
  if (reason === "setup_timeout" || reason === "connection_failed") {
    return "Could not open a path to the computer on this network.";
  }
  return "Could not connect.";
}

function renderDiag() {
  const d = lastDiag;
  el.diag.hidden = !d;
  if (!d) return;
  const g = d.gathered;
  el.diagText.textContent = [
    `Attempt ${attempt + 1}${d.relayOnly ? " (relay only)" : ""}`,
    `Signaling: ${d.signaling}`,
    `EMS: ${d.host}`,
    `Network check: ${d.ice}`,
    `Routes found: direct ${g.host}, discovered ${g.srflx}, relay ${g.relay}`,
    d.path ? `Path: ${d.path}` : "",
  ].filter(Boolean).join("\n");
}

function scheduleRetry(gen, wasConnected = false, pendingCredentials = null) {
  clearTimeout(timers.retry);
  if (!navigator.onLine) return showOffline();
  // A confirmed drop gets one immediate attempt. Failed setups still back off.
  if (wasConnected) return void connect(gen, pendingCredentials);
  const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)];
  attempt += 1;
  timers.retry = setTimeout(() => {
    if (gen === generation && !connection) void connect(gen);
  }, delay);
}

function endSession() {
  generation += 1;
  sessionAbort.abort();
  sessionAbort = new AbortController();
  finishPoll?.();
  clearTimeout(timers.retry);
  clearTimeout(timers.poll);
  stopKeepalive();
  connection?.close();
  connection = null;
  sessionReset();
  clearInflight();
  render();
  attempt = 0;
  relayOnly = false;
  releaseWake();
}

// Bound local display time even if the host goes silent while the browser
// is suspended. Navigation and subsequent frames do not extend this window.
let scriptureDeadline = 0;
let scriptureTimer;
function forgetScripture() {
  clearTimeout(scriptureTimer);
  scriptureDeadline = 0;
  cachedSnapshot = null;
  const scriptureOpen = pickedItem()?.kind === "scripture";
  view = reduce(view, { type: "bible.purge" });
  if (scriptureOpen) {
    pickedId = "";
    pickedSlide = -1;
  }
  queued = null;
  if (inflight && (!inflight.itemId || findItem(inflight.itemId)?.kind === "scripture")) clearInflight();
  dropQueries({ keepThumbnails: true });
  clearTimeout(slideRetryTimer);
  slideCache.clear();
  clearSlideCards();
  bibleTab.reset();
  if (tab === "bible") showTab("schedule");
  render();
}

function sessionReset() {
  clearTimeout(scriptureTimer);
  scriptureDeadline = 0;
  // A reconnect token must never retain Scripture in a disconnected tab.
  if (cachedSnapshot?.items.some(item => item.kind === "scripture" && item.text)) cachedSnapshot = null;
  view = emptyView();
  pickedId = "";
  pickedSlide = -1;
  queued = null;
  // Keep successful images in memory only until this same desktop confirms
  // the cached snapshot. A full replacement snapshot discards them below.
  if (!cachedSnapshot) clearThumbs();
  dropQueries();
  resetThumbRequests();
  clearTimeout(slideRetryTimer);
  slideRetryTimer = 0;
  slideCache.clear();
  clearSlideCards();
  nowFrame = null;
  lastScrolledKey = "";
  capabilities = new Set();
  helloed = false;
  bibleTab?.reset();
  syncCapabilities();
}

function nextId() {
  counter += 1;
  return newRequestId(counter);
}

function onHost(msg) {
  // A late reply to a previous check must not cancel the current one.
  if (msg.type === "pong" && msg.requestId && timers.silence && !probeIds.has(msg.requestId)) return;
  // Only matched replies measure latency. Unsolicited updates still prove liveness.
  if (msg.type === "hello" || (msg.type === "pong" && timers.recheck)) {
    linkTiming.observe(performance.now() - probeStartedAt);
  } else if (timers.silence && !timers.recheck) {
    // A late reply cannot be attributed to one of the two pings.
    linkTiming.reset();
  } else if (msg.type === "ack" && inflight?.id === msg.requestId) {
    linkTiming.observe(performance.now() - inflight.sentAt);
  }
  clearProbe();
  unansweredSince = null;
  scheduleKeepalive();
  if (checkingLink) {
    checkingLink = false;
    setConn("on", "Connected");
    banner("");
    updateBusyControls();
  }
  if (!scriptureDeadline && (msg.scripture || msg.slides?.kind === "scripture" ||
      msg.items?.some(item => item.kind === "scripture" && item.text) ||
      (msg.type === "bible.result" && msg.op === "chapter") ||
      msg.data?.kind === "scripture")) {
    const lifetime = 6 * 60 * 60_000;
    scriptureDeadline = Date.now() + lifetime;
    scriptureTimer = setTimeout(forgetScripture, lifetime);
  }
  switch (msg.type) {
    case "bible.purge":
      forgetScripture();
      return;
    case "hello":
      attempt = 0;
      helloed = true;
      if (device && !device.previouslyConnected) saveDevice({ ...device, previouslyConnected: true });
      capabilities = new Set(msg.capabilities);
      syncCapabilities();
      render();
      banner("");
      setConn("on", "Connected");
      if (tab === "bible") bibleTab.activate();
      return;
    case "snapshot": {
      if (msg.revision < view.scheduleRevision) return;
      if (msg.revision === view.scheduleRevision && msg.snapshotToken === cachedSnapshot?.snapshotToken) return;
      // Only schedule.current reuses the exact snapshot object in parseHost.
      if (view.scheduleRevision < 0 && msg !== cachedSnapshot) clearThumbs();
      cachedSnapshot = msg.snapshotToken ? msg : null;
      view = reduce(view, msg);
      const currentThumbs = new Set(view.items.map((item) => item.thumb));
      for (const token of thumbs.keys()) if (!currentThumbs.has(token.split(":")[0])) dropThumb(token);
      // Only non-Scripture previews may stay visible during a refresh.
      dropQueries({ replyType: "slides.result" });
      for (const [itemId, record] of slideCache) {
        if (record.data?.kind !== "scripture" && view.items.some((item) => item.id === itemId)) record.scheduleRev = -1;
        else slideCache.delete(itemId);
      }
      pickedSlide = -1;
      rememberScheduled();
      render();
      return;
    }
    case "state":
      if (msg.revision < view.stateRevision) return;
      view = reduce(view, msg);
      rememberScheduled();
      render();
      return;
    case "thumbnail":
    case "bible.result":
    case "slides.result":
      settleQuery(msg);
      return;
    case "ack":
      if (inflight && inflight.id === msg.requestId) {
        say("");
        clearInflight(true);
      }
      return;
    case "error":
      if (settleQuery(msg)) {
        if (msg.code === "unauthorized") void resume(true);
        return;
      }
      if (helloed && msg.requestId && inflight?.id !== msg.requestId && msg.code !== "unauthorized") return;
      if (inflight && (!msg.requestId || inflight.id === msg.requestId)) clearInflight();
      say(friendlyCode(msg.code, msg.message || undefined), true);
      if (msg.code === "unauthorized") void resume(true);
      return;
    default:
  }
}

function pauseCommands() {
  if (!helloed || checkingLink) return;
  checkingLink = true;
  queued = null;
  setConn("busy", "Checking…");
  updateBusyControls();
}

function clearProbe() {
  clearTimeout(timers.recheck);
  clearTimeout(timers.silence);
  timers.recheck = timers.silence = 0;
  probeIds.clear();
  preparedCredentials?.controller.abort();
  preparedCredentials = null;
}

// Losing internet access need not interrupt a local phone-to-desktop path.
function checkLink() {
  pauseCommands();
  probeConnection();
}

// A data channel can still accept writes after the network underneath it is gone.
function probeConnection({ timeoutMs = PROBE_TIMEOUT_MS, recheckMs = timeoutMs / 2 } = {}) {
  const owner = connection;
  if (!owner?.opened || timers.silence || document.visibilityState !== "visible") return;
  clearTimeout(timers.ping);
  const sendProbe = () => {
    const id = nextId();
    probeIds.add(id);
    return owner.send(ping(id));
  };
  probeStartedAt = performance.now();
  if (!sendProbe()) return owner.fail("connection_lost");
  const recheck = setTimeout(() => {
    if (timers.recheck !== recheck) return;
    timers.recheck = 0;
    if (owner !== connection || document.visibilityState !== "visible") return;
    pauseCommands();
    if (!sendProbe()) return owner.fail("connection_lost");
    // Overlap authorization with the second check. Only start a replacement
    // peer if the existing link actually fails. Limit requests on slow links.
    if (helloed && navigator.onLine && linkTiming.wakeMs < PROBE_TIMEOUT_MS &&
        performance.now() - lastPreparation >= PREPARE_INTERVAL_MS) {
      lastPreparation = performance.now();
      const controller = new AbortController();
      const request = api.credentials(device, sessionAbort.signal, controller.signal);
      request.catch(() => {}); // connect handles failures if needed
      preparedCredentials = { controller, request };
    }
  }, recheckMs);
  timers.recheck = recheck;
  const silence = setTimeout(() => {
    if (timers.silence !== silence) return;
    timers.silence = 0;
    if (owner === connection && document.visibilityState === "visible") owner.fail("connection_lost");
  }, timeoutMs);
  timers.silence = silence;
}

// A successful send gives EMS time to answer. Only incoming traffic can
// satisfy an outstanding probe or reset the limit on unanswered requests.
function sendRequest(text) {
  if (!connection?.send(text)) return false;
  if (!timers.silence) {
    unansweredSince ??= performance.now();
    scheduleKeepalive();
  }
  return true;
}

function scheduleKeepalive() {
  clearTimeout(timers.ping);
  const owner = connection;
  if (!owner?.opened || timers.silence) return;
  let delay = linkTiming.idleMs;
  if (document.visibilityState !== "visible") {
    delay = BACKGROUND_PING_MS;
  } else if (unansweredSince !== null) {
    const remaining = linkTiming.idleMs - (performance.now() - unansweredSince);
    delay = Math.max(0, Math.min(linkTiming.requestMs, remaining));
  }
  timers.ping = setTimeout(() => {
    if (owner !== connection || !owner.opened) return;
    if (document.visibilityState !== "visible") {
      owner.send(ping(nextId()));
      scheduleKeepalive();
    } else {
      probeConnection();
    }
  }, delay);
}

function stopKeepalive() {
  clearTimeout(timers.ping);
  unansweredSince = null;
  clearProbe();
  checkingLink = false;
}

// ---- Connection & Settings Dialog (light dismiss + inline 2-step forget) ----

function resetForgetConfirm() {
  el.forgetTrigger.hidden = false;
  el.forgetConfirm.hidden = true;
}

el.connBtn.addEventListener("click", () => {
  if (el.settingsDialog.open) return;
  syncSettingsDialogState();
  resetForgetConfirm();
  el.settingsDialog.showModal();
});

el.settingsDialog.addEventListener("close", () => {
  el.settingsDialog.returnValue = "";
  resetForgetConfirm();
});

// Safari fallback for <dialog closedby="any">
if (!("closedBy" in HTMLDialogElement.prototype)) {
  const outside = (e) => {
    const r = el.settingsDialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  el.settingsDialog.addEventListener("pointerdown", (e) => { pressedOutside = outside(e); });
  el.settingsDialog.addEventListener("pointerup", (e) => {
    if (pressedOutside && outside(e)) el.settingsDialog.close();
  });
}

el.forgetTrigger.addEventListener("click", () => {
  el.forgetTrigger.hidden = true;
  el.forgetConfirm.hidden = false;
  el.forgetCancel.focus();
});

el.forgetCancel.addEventListener("click", () => {
  resetForgetConfirm();
  el.forgetTrigger.focus();
});

el.forgetYes.addEventListener("click", () => {
  el.settingsDialog.close();
  lost("This phone was forgotten.");
});

// ---- Lifecycle --------------------------------------------------------------

async function keepAwake() {
  const owner = connection;
  if (!owner?.opened || !("wakeLock" in navigator) || requestingWake || wakeLock || document.visibilityState !== "visible") return;
  requestingWake = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (owner !== connection) {
      await lock.release();
      return;
    }
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock !== lock) return;
      wakeLock = null;
      // If the OS released the lock while presenting, try again on the
      // next interaction. Returning from the background is handled below.
      if (document.visibilityState === "visible") {
        document.addEventListener("pointerdown", keepAwake, { once: true, passive: true });
      }
    });
  } catch { /* optional */ }
  finally {
    requestingWake = false;
    if (owner !== connection && connection?.opened) void keepAwake();
  }
}
function releaseWake() {
  document.removeEventListener("pointerdown", keepAwake);
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

let hiddenAt = null;
document.addEventListener("visibilitychange", () => {
  if (scriptureDeadline && Date.now() >= scriptureDeadline) forgetScripture();
  const hidden = document.visibilityState !== "visible";
  connection?.setBackgrounded(hidden);
  if (hidden) {
    hiddenAt = Date.now();
    clearProbe();
    scheduleKeepalive();
    return;
  }
  const briefSwitch = hiddenAt !== null && Date.now() - hiddenAt < BACKGROUND_PING_MS;
  hiddenAt = null;
  if (!device) return;
  if (connection?.opened) {
    void keepAwake();
    // Before the first background ping, allow a full foreground timeout for
    // the phone's network to resume. Keep the early second ping either way.
    probeConnection({
      timeoutMs: briefSwitch ? PROBE_TIMEOUT_MS : linkTiming.wakeMs,
      recheckMs: linkTiming.wakeMs / 2,
    });
  } else if (!connection && el.remote.hidden === false) {
    clearTimeout(timers.retry);
    attempt = 0;
    void connect(generation);
  }
});
window.addEventListener("pagehide", endSession);
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  if (pairingCode) showPairingForm(pairingCode);
  else if (device) void resume();
});
function showOffline() {
  setConn("off", "Offline");
  banner("Waiting for a network. EMS Remote will reconnect automatically.");
}

function networkChanged() {
  if (!device || el.remote.hidden || !navigator.onLine) return;
  if (connection?.opened) {
    clearProbe();
    checkLink();
  } else {
    // Credentials and signaling may still be waiting on the previous interface.
    endSession();
    void connect(generation);
  }
}

window.addEventListener("offline", () => {
  if (!device || el.remote.hidden) return;
  if (connection?.opened && helloed) {
    clearProbe();
    checkLink();
    return;
  }
  endSession();
  showOffline();
});
window.addEventListener("online", networkChanged);
const networkInfo = navigator.connection;
let networkType = networkInfo?.type;
networkInfo?.addEventListener("change", () => {
  // Bandwidth estimates also emit change events. They say nothing about
  // whether our existing connection is working.
  const changedType = networkInfo.type && networkInfo.type !== networkType;
  networkType = networkInfo.type;
  if (!changedType) return;
  relayOnly = false;
  networkChanged();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js", { scope: "/" }).catch(() => {});
}
bibleTab = createBibleTab({
  els: bibleEls,
  storage: (() => { try { return localStorage; } catch { return null; } })(),
  query: (op, params) => ask("bible.result", (id) => bibleRequest(id, op, params), op),
  onChange: () => renderDock(),
});
boot();

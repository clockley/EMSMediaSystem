import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createLatestRequestGate } from "../src/shared/async-operation-ownership.mjs";

const [songs, media] = await Promise.all([
  readFile(new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-media-library-workspace.mjs", import.meta.url), "utf8"),
]);

function functionSource(source, name) {
  const match = source.match(new RegExp(`^(?:export )?(?:async )?function ${name}\\([^]*?^\\}$`, "m"));
  assert.ok(match, `missing ${name}`);
  return match[0].replace(/^export /, "");
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function deckHarness() {
  const lookup = deferred();
  const confirmation = deferred();
  const loads = [];
  let confirmations = 0;
  let lookups = 0;
  const context = vm.createContext({
    currentDeck: { id: "a", title: "Deck A" }, deckDirty: false, deckEditRevision: 0,
    deckLibraryActivationGate: createLatestRequestGate(),
    deckMutationGate: createLatestRequestGate(),
    currentDeckPageId: "first", SONG_DECK_DOCUMENT_TYPE: "song",
    document: { getElementById: () => null },
    refreshSlidesList: async () => {}, renderSlideEditorState() {},
    setDeckDirty(value) { context.deckDirty = value; },
    clearSlideUndoHistory() { context.undoCleared = true; },
    slidesAPI: { get() { lookups++; return lookup.promise; } },
    showRendererConfirm() { confirmations++; return confirmation.promise; },
    normalizeSlideDeck: (deck) => deck,
    loadDeckIntoWorkspace: (deck) => loads.push(deck),
    console, showGnomeToast() {},
  });
  for (const name of [
    "activateDeckFromLibrary", "duplicateCurrentDeck",
    "confirmDeckDeletion", "deleteCurrentDeck", "deleteLibraryDeck",
  ]) {
    vm.runInContext(functionSource(songs, name), context);
  }
  return { context, lookup, confirmation, loads,
    get confirmations() { return confirmations; }, get lookups() { return lookups; } };
}

test("duplicating a library deck requires permission to replace unsaved work", async () => {
  const h = deckHarness();
  h.context.deckDirty = true;
  let copies = 0;
  h.context.slidesAPI.duplicate = async () => { copies++; return { id: "copy" }; };
  const pending = h.context.duplicateCurrentDeck("b");
  assert.equal(h.confirmations, 1);
  h.confirmation.resolve(false);
  await pending;
  assert.equal(copies, 0);
  assert.deepEqual(h.loads, []);
});

test("duplicating the current draft uses the ID assigned by save", async () => {
  const h = deckHarness();
  h.context.deckDirty = true;
  h.context.saveCurrentDeck = async () => {
    h.context.currentDeck.id = "saved";
    h.context.deckDirty = false;
    return true;
  };
  h.context.slidesAPI.duplicate = async (id) => ({ id: id + "-copy" });
  const pending = h.context.duplicateCurrentDeck();
  h.confirmation.resolve(true);
  await pending;
  assert.deepEqual(h.loads, [{ id: "saved-copy" }]);
});

test("a late duplicate cannot replace edits, a reopened deck, or a newer library request", async () => {
  for (const change of ["edit", "reopen", "activate"]) {
    const h = deckHarness();
    const copy = deferred();
    let refreshed = false;
    h.context.slidesAPI.duplicate = () => copy.promise;
    h.context.refreshSlidesList = async () => { refreshed = true; };
    const pending = h.context.duplicateCurrentDeck("b");
    if (change === "edit") h.context.deckEditRevision++;
    if (change === "reopen") h.context.currentDeck = { id: "a" };
    if (change === "activate") h.context.deckLibraryActivationGate.begin("c");
    copy.resolve({ id: "copy" });
    await pending;
    assert.deepEqual(h.loads, [], change);
    assert.equal(refreshed, true);
  }
});

test("library deletion only clears an unchanged editor after a successful delete", async () => {
  for (const outcome of ["failed", "edit", "reopen", "activate", "success"]) {
    const h = deckHarness();
    const deletion = deferred();
    h.context.console = { error() {} };
    h.context.slidesAPI.delete = () => deletion.promise;
    const pending = h.context.deleteLibraryDeck({ id: "a" });
    h.confirmation.resolve(true);
    await new Promise(setImmediate);
    if (outcome === "reopen") h.context.currentDeck = { id: "a" };
    if (outcome === "edit") h.context.deckEditRevision++;
    if (outcome === "activate") h.context.deckLibraryActivationGate.begin("b");
    const owner = h.context.currentDeck;
    deletion.resolve(outcome !== "failed");
    await pending;
    assert.equal(h.context.currentDeck, outcome === "success" ? null : owner, outcome);
    assert.equal(Boolean(h.context.undoCleared), outcome === "success", outcome);
  }
});

test("deleting a different row never clears a deck opened while deletion is pending", async () => {
  const h = deckHarness();
  const deletion = deferred();
  h.context.slidesAPI.delete = () => deletion.promise;
  const pending = h.context.deleteLibraryDeck({ id: "b" });
  h.confirmation.resolve(true);
  await new Promise(setImmediate);
  const reopened = { id: "b" };
  h.context.currentDeck = reopened;
  h.context.deckDirty = true;
  deletion.resolve(true);
  await pending;
  assert.equal(h.context.currentDeck, reopened);
  assert.equal(h.context.deckDirty, true);
  assert.ok(!h.context.undoCleared);
});

test("media insertion and replacement belong to the original page and object", async () => {
  const picks = [];
  const changes = [];
  const context = vm.createContext({
    currentDeck: { id: "a" },
    page: { image: { id: "image" } },
    currentPage: () => context.page,
    slideObjectById: (page) => page.image,
    slideObjectMediaGate: createLatestRequestGate(),
    openMediaLibraryPicker() {
      const request = deferred();
      picks.push(request);
      return request.promise;
    },
    addSlideImageObject: (path) => changes.push(path),
    replaceSlideImageObject: (id, path) => changes.push([id, path]),
    showGnomeToast: assert.fail,
  });
  vm.runInContext(functionSource(songs, "chooseSlideObjectImage"), context);
  const choose = (targetId) => context.chooseSlideObjectImage({ fromLibrary: true, targetId });
  const first = choose();
  context.page = { image: { id: "image" } };
  picks[0].resolve({ localPath: "/old.jpg" });
  await first;
  const second = choose("image");
  context.page.image = { id: "image" };
  picks[1].resolve({ localPath: "/stale.jpg" });
  await second;
  const superseded = choose();
  const latest = choose("image");
  picks[3].resolve({ localPath: "/latest.jpg" });
  picks[2].resolve({ localPath: "/superseded.jpg" });
  await Promise.all([superseded, latest]);
  assert.deepEqual(changes, [["image", "/latest.jpg"]]);
});

test("deck activation preserves edits made while loading a library deck", async () => {
  const h = deckHarness();
  const owner = h.context.currentDeck;
  const pending = h.context.activateDeckFromLibrary("b");
  owner.title = "Unsaved edit";
  h.context.deckDirty = true;
  h.context.deckEditRevision++;
  h.lookup.resolve({ id: "b" });
  await pending;
  assert.deepEqual(h.loads, []);
  assert.equal(h.context.currentDeck, owner);
  assert.equal(h.context.deckDirty, true);
  assert.equal(h.confirmations, 0);
});

test("discard confirmation authorizes only the deck revision it opened for", async () => {
  const h = deckHarness();
  h.context.deckDirty = true;
  const pending = h.context.activateDeckFromLibrary("b");
  h.context.deckEditRevision++;
  h.confirmation.resolve(true);
  await pending;
  assert.equal(h.lookups, 0);
  assert.deepEqual(h.loads, []);
});

test("library activation cannot replace a different editor owner", async () => {
  const h = deckHarness();
  const pending = h.context.activateDeckFromLibrary("b");
  h.context.currentDeck = { id: "c" };
  h.lookup.resolve({ id: "b" });
  await pending;
  assert.deepEqual(h.loads, []);
  assert.equal(h.context.currentDeck.id, "c");
});

test("an unchanged dirty deck still loads after accepting discard", async () => {
  const h = deckHarness();
  h.context.deckDirty = true;
  const pending = h.context.activateDeckFromLibrary("b");
  h.confirmation.resolve(true);
  await new Promise(setImmediate);
  const deck = { id: "b" };
  h.lookup.resolve(deck);
  await pending;
  assert.deepEqual(h.loads, [deck]);
});

function mediaHarness() {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      hidden: true, textContent: "", disabled: false, dataset: {},
      classList: { remove() {}, add() {}, toggle() {} },
      removeAttribute() {}, replaceChildren() {}, focus() {},
      querySelectorAll: () => [],
    });
    return elements.get(id);
  };
  const calls = [];
  const scheduled = [];
  const errors = [];
  const context = vm.createContext({
    state: { items: [], selectedId: "", previewItem: null },
    runtimeMetadataJobs: new Map(),
    pickerRequest: null, previewDropRequest: 0, mediaLibraryDragItemId: "",
    detailsAvailability: "", MEDIA_AVAILABILITY: { available: "available" },
    element, console: { error: (...args) => errors.push(args) },
    bridge: {
      invoke(channel, args) {
        const result = deferred();
        calls.push({ channel, args, ...result });
        return result.promise;
      },
      addToSchedule: (paths) => scheduled.push(paths), showToast() {},
      getPathForFile: (file) => file.name,
    },
    captureMediaScrollAnchor: () => null, previewNode: () => ({}), itemMeta: () => "",
    shouldUseFullPreview: () => false,
  });
  for (const name of [
    "hideMediaLibraryContextMenu", "disposePresentationPreview", "syncItemHighlights",
    "restoreMediaScrollAnchorAfterLayout", "resetDetailsScroll", "recordPreviewActivity",
    "enterInspect", "ensureRuntimeMetadata", "syncItemMetadata", "syncScheduleSelectionForLibraryMode",
  ]) context[name] = () => {};
  vm.runInContext([
    "selectedItem", "disposeLibraryPreview", "cancelMetadataJobs", "showDetails", "closeDetails", "finishPicker", "hideMediaLibraryWorkspace",
    "addItemToSchedule", "handlePreviewDrop",
  ].map((name) => functionSource(media, name)).join("\n"), context);
  function openPicker() {
    const completion = deferred();
    context.pickerRequest = { resolve: completion.resolve, kinds: ["image"] };
    element("mediaLibraryWorkspace").hidden = false;
    element("mediaLibraryTitle").textContent = "Choose Background";
    return completion.promise;
  }
  return { context, element, calls, scheduled, errors, openPicker };
}

const image = { id: "image", localPath: "/image.png", displayName: "Image", kind: "image", availability: "available" };

test("library scrubbers release outside the slider without retaining discarded players on window", () => {
  const controls = new Map();
  let captured;
  function node() {
    return Object.assign(new EventTarget(), {
      appendChild() {}, setAttribute() {},
      querySelector(selector) {
        if (!controls.has(selector)) controls.set(selector, node());
        return controls.get(selector);
      },
      setPointerCapture(id) { captured = id; },
    });
  }
  const h = mediaHarness();
  const window = new EventTarget();
  Object.assign(h.context, {
    window, document: { createElement: node },
    LIBRARY_PREVIEW_PLAY_ICON: "", LIBRARY_PREVIEW_PAUSE_ICON: "",
    LIBRARY_PREVIEW_MUTE_ICON: "", LIBRARY_PREVIEW_VOLUME_ICON: "",
    applyDefaultLibraryPreviewAudibility() {}, bindTransportTimeDisplay() {}, paintTransportTimeDisplay() {},
  });
  vm.runInContext(functionSource(media, "bindLibraryPreviewTransport"), h.context);
  const player = Object.assign(node(), { volume: 1, duration: 100, currentTime: 25 });
  h.context.bindLibraryPreviewTransport(player);
  const timeline = controls.get("[data-library-preview-timeline]");
  timeline.dispatchEvent(Object.assign(new Event("pointerdown"), { pointerId: 17 }));
  assert.equal(captured, 17);
  player.currentTime = 50;
  player.dispatchEvent(new Event("timeupdate"));
  assert.equal(timeline.value, "25");
  timeline.dispatchEvent(new Event("lostpointercapture"));
  assert.equal(timeline.value, "50");
  assert.equal(getEventListeners(window, "pointerup").length, 0);
  assert.equal(getEventListeners(window, "pointercancel").length, 0);
});

test("replacing or closing a preview unloads its media, including a switch to the schedule", () => {
  const h = mediaHarness();
  const preview = h.element("mediaLibraryPreview");
  const actions = [];
  const video = {
    pause() { actions.push("pause"); },
    removeAttribute(name) { actions.push(name); },
    load() { actions.push("load"); },
  };
  preview.querySelectorAll = () => [video];
  h.context.showDetails(image);
  h.context.closeDetails();
  h.context.bridge.revealSchedulePreviewForLibraryPath = () => true;
  h.context.showDetails(image);
  assert.deepEqual(actions, Array(3).fill(["pause", "src", "load"]).flat());
});

test("metadata probes detach listeners, ignore obsolete events and bound the file-version cache", () => {
  const h = mediaHarness();
  const probes = [];
  const timers = new Set();
  const painted = [];
  class Probe extends EventTarget {
    constructor() { super(); this.naturalWidth = 100; this.naturalHeight = 50; probes.push(this); }
    removeAttribute() { this.src = ""; }
  }
  Object.assign(h.context, {
    runtimeMetadata: new Map(), MAX_RUNTIME_METADATA: 2,
    Image: Probe, HTMLImageElement: Probe, syncItemMetadata: item => painted.push(item.contentIdentity),
    window: { setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); } },
  });
  h.context.bridge.pathToMediaUrl = path => path;
  vm.runInContext(["metadataKey", "rememberRuntimeMetadata", "ensureRuntimeMetadata"]
    .map(name => functionSource(media, name)).join("\n"), h.context);
  const probe = version => {
    const item = { ...image, contentIdentity: version };
    h.context.state.items = [item];
    h.context.ensureRuntimeMetadata(item);
    return probes.at(-1);
  };
  const first = probe("old");
  const [stale] = getEventListeners(first, "load");
  const second = probe("new");
  assert.notEqual(first, second);
  assert.equal(first.src, "");
  assert.equal(getEventListeners(first, "load").length + getEventListeners(first, "error").length, 0);
  stale();
  assert.equal(h.context.runtimeMetadataJobs.size, 1);
  second.dispatchEvent(new Event("load"));
  assert.equal(getEventListeners(second, "error").length, 0);
  for (const version of ["v3", "v4"]) probe(version).dispatchEvent(new Event("load"));
  assert.deepEqual(painted, ["new", "v3", "v4"]);
  assert.equal(h.context.runtimeMetadata.size, 2);
  const last = probe("v5");
  h.context.cancelMetadataJobs();
  assert.equal(last.src, "");
  assert.equal(timers.size, 0);
  assert.equal(h.context.runtimeMetadataJobs.size, 0);
});

test("repeated Choose stays in the picker and records only one activity", async () => {
  const h = mediaHarness();
  const completion = h.openPicker();
  const pending = h.context.addItemToSchedule(image);
  await h.context.addItemToSchedule(image);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.scheduled, []);
  assert.ok(h.context.pickerRequest);
  h.calls[0].resolve({});
  await pending;
  assert.equal(await completion, image);
  assert.equal(h.context.pickerRequest, null);
  assert.equal(h.element("mediaLibraryWorkspace").hidden, true);
});

for (const outcome of ["success", "failure"]) {
  test(`cancelled Choose ${outcome} cannot hide or settle a replacement picker`, async () => {
    const h = mediaHarness();
    const original = h.openPicker();
    const pending = h.context.addItemToSchedule(image);
    h.context.finishPicker(null);
    assert.equal(await original, null);
    const replacement = h.openPicker();
    const owner = h.context.pickerRequest;
    if (outcome === "success") h.calls[0].resolve({});
    else h.calls[0].reject(new Error("sidecar stopped"));
    await pending;
    assert.equal(h.context.pickerRequest, owner);
    assert.equal(h.element("mediaLibraryWorkspace").hidden, false);
    assert.equal(h.element("mediaLibraryTitle").textContent, "Choose Background");
    assert.deepEqual(h.errors, []);
    h.context.finishPicker(null);
    assert.equal(await replacement, null);
  });
}

test("failed Choose is handled and the same picker can retry", async () => {
  const h = mediaHarness();
  const completion = h.openPicker();
  const owner = h.context.pickerRequest;
  const first = h.context.addItemToSchedule(image);
  h.calls[0].reject(new Error("activity timeout"));
  await first;
  assert.equal(h.context.pickerRequest, owner);
  assert.equal(owner.selecting, false);
  assert.equal(h.errors.length, 1);
  const retry = h.context.addItemToSchedule(image);
  h.calls[1].resolve({});
  await retry;
  assert.equal(await completion, image);
});

test("leaving the media workspace cancels an in-flight Choose", async () => {
  const h = mediaHarness();
  const completion = h.openPicker();
  const pending = h.context.addItemToSchedule(image);
  h.context.hideMediaLibraryWorkspace();
  assert.equal(await completion, null);
  h.calls[0].resolve({});
  await pending;
  assert.equal(h.context.pickerRequest, null);
});

test("a preview drop outside query results remains actionable without changing the grid", async () => {
  const h = mediaHarness();
  const gridItems = [{ id: "other" }];
  h.context.state.items = gridItems;
  const pending = h.context.handlePreviewDrop({ files: [{ name: image.localPath }] });
  h.calls[0].resolve({ itemId: image.id });
  await new Promise(setImmediate);
  h.calls[1].resolve(image);
  await pending;
  assert.equal(h.context.selectedItem(), image);
  assert.equal(h.context.state.items, gridItems);
  const add = h.context.addItemToSchedule();
  assert.deepEqual(Array.from(h.scheduled[0]), [image.localPath]);
  h.calls[2].resolve({});
  await add;
  h.context.closeDetails();
  assert.equal(h.context.selectedItem(), null);
  assert.equal(h.context.state.previewItem, null);
});

test("preview actions prefer refreshed query metadata and cannot reuse a previous selection", () => {
  const h = mediaHarness();
  h.context.showDetails(image);
  const refreshed = { ...image, availability: "missing" };
  h.context.state.items = [refreshed];
  assert.equal(h.context.selectedItem(), refreshed);
  h.context.state.selectedId = "other";
  assert.equal(h.context.selectedItem(), null);
  h.context.showDetails({ ...image, id: "replacement" });
  assert.equal(h.context.selectedItem().id, "replacement");
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createLatestRequestGate } from "../src/shared/async-operation-ownership.mjs";

const [songs, media] = await Promise.all([
  readFile(new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-media-library-workspace.mjs", import.meta.url), "utf8"),
]);

function functionSource(source, name) {
  const match = source.match(new RegExp(`^(?:export )?(?:async )?function ${name}\\([^]*?^\\}`, "m"));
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
    slidesAPI: { get() { lookups++; return lookup.promise; } },
    showRendererConfirm() { confirmations++; return confirmation.promise; },
    normalizeSlideDeck: (deck) => deck,
    loadDeckIntoWorkspace: (deck) => loads.push(deck),
    console, showGnomeToast() {},
  });
  vm.runInContext(functionSource(songs, "activateDeckFromLibrary"), context);
  return { context, lookup, confirmation, loads,
    get confirmations() { return confirmations; }, get lookups() { return lookups; } };
}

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
    "selectedItem", "showDetails", "closeDetails", "finishPicker", "hideMediaLibraryWorkspace",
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

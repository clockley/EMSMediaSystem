/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Mobile remote: control-window side.
 *
 * Two jobs, both deliberately narrow:
 *  1. Publish a read-only snapshot of the schedule (stable item IDs, kind,
 *     name, a one-line content preview, the local file for supported media so
 *     main can make a thumbnail), which item is selected/live, and the
 *     scripture that is on the audience screen right now.
 *  2. Execute the few requests main may forward: select an item, show or stop
 *     a playable item through the same code paths as the operator's own
 *     double-click and Stop button, read Bible text, present a passage from the
 *     Bible tab, and step the live scripture back or forward.
 *
 * No clicks are simulated and no renderer methods are exposed. The renderer
 * remains the single owner of presentation state.
 */

import { blocksToText } from "../shared/app-slide-utils.mjs";
import { showGnomeToast } from "../shared/app-toasts.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { drawQr, encodeQr } from "../shared/qr.mjs";
import {
  buildRemoteSnapshot, createRemoteItemIds, REMOTE_MAX_ITEMS,
} from "../shared/remote-schedule.mjs";
import { scriptureViewFromAudienceMessage } from "../shared/remote-scripture-view.mjs";
import {
  isBiblePresentationActive, remoteBibleBooks, remoteBibleChapter, remoteBiblePresent,
  remoteBibleVersions, remoteScriptureListSlides, remoteScriptureSelectSlide,
  remoteScriptureStep,
} from "./app-bible-workspace.mjs";
import { playMedia } from "./app-media-runtime.mjs";
import {
  remoteCurrentLivePptxSlides, remotePptxListSlides, remotePptxSelectSlide,
  remotePptxStepSlide,
} from "./app-preview-controller.mjs";
import {
  isQueueItemAudio, isQueueItemBible, isQueueItemDeck, isQueueItemImage, isQueueItemPptx,
  isQueueItemSection, isQueueItemSong, isQueueItemVideo, isScheduleItemCurrentlyPlayable,
  queueIndexInRange,
} from "./app-queue-items.mjs";
import {
  queueIndexIsLiveForDisplay, queueItemStageLabel, setSelectedQueueAnchor, switchQueueItemLive,
} from "./app-queue-playback.mjs";
import { bibleShowNowModeActive, lastAudienceBibleTextMessage } from "./app-renderer-state.mjs";
import { isPlaying } from "./app-playback-state.mjs";
import {
  currentQueueIndex, mediaQueue, pendingQueueSwitchIndex,
} from "./app-schedule-state.mjs";
import { selectedQueueIndexForDisplay, updateQueueSelectionVisual } from "./app-schedule-controller.mjs";
import {
  remoteCurrentLiveSongOrDeckSlides, remoteSongOrDeckListSlides, remoteSongOrDeckSelectSlide,
  remoteSongOrDeckStepSlide,
} from "./app-song-slides-workspace.mjs";
import { waitForPresentation } from "./remote-stop.mjs";

const SCHEDULE_RECHECK_MS = 5000;
const PRESENTATION_WAIT_MS = 4000;
const READ_ONLY_REQUESTS = new Set(["bible.versions", "bible.books", "bible.chapter", "slides.list"]);

export const remoteItemIds = createRemoteItemIds();

function classifyRemoteItem(item) {
  if (isQueueItemSection(item)) return "section";
  if (isQueueItemBible(item)) return "scripture";
  if (isQueueItemDeck(item)) return "slides";
  if (isQueueItemSong(item)) return "song";
  if (isQueueItemAudio(item)) return "audio";
  if (isQueueItemVideo(item)) return "video";
  if (isQueueItemImage(item)) return "image";
  if (isQueueItemPptx(item)) return "slides";
  return "other";
}

/** Anything the operator could take live, except section headings and unknown types. */
function isRemoteDisplayable(item) {
  const kind = classifyRemoteItem(item);
  return kind !== "section" && kind !== "other" && isScheduleItemCurrentlyPlayable(item);
}

/**
 * The scripture on the audience screen right now, whether it came from the
 * schedule or from the phone's Bible tab. Taken from the audience message
 * itself so the phone always matches the screen.
 */
export function currentRemoteScripture() {
  const message = lastAudienceBibleTextMessage;
  if (!message) return null;
  let source = "";
  let itemId = "";
  const item = queueIndexInRange(currentQueueIndex) ? mediaQueue[currentQueueIndex] : null;
  if (item && isQueueItemBible(item) && queueIndexIsLiveForDisplay(currentQueueIndex)) {
    source = "schedule";
    itemId = remoteItemIds.idFor(item);
  } else if (bibleShowNowModeActive && isBiblePresentationActive()) {
    source = "bible";
  } else {
    return null;
  }
  const view = scriptureViewFromAudienceMessage(message);
  if (!view) return null;
  // Passages from the Bible tab continue into the neighbouring verse of the Bible.
  return {
    source,
    itemId,
    ...view,
    canPrev: source === "bible" || view.index > 0,
    canNext: source === "bible" || view.index < view.count - 1,
    ...(message?.attribution?.viewId && view.text?.trim()
      ? {
          usage: {
            version: String(message.version || ""),
            viewId: String(message.attribution.viewId),
            reference: String(view.reference || message.reference || "").trim(),
          },
        }
      : {}),
  };
}

export function currentRemoteSlides(sc = currentRemoteScripture()) {
  if (sc) {
    return {
      source: sc.source,
      itemId: sc.itemId,
      kind: "scripture",
      title: sc.reference ? `${sc.reference}${sc.version ? ` (${sc.version})` : ""}` : "Scripture",
      label: sc.reference || `Verse ${sc.index + 1}`,
      text: sc.text,
      credit: sc.credit,
      requiresAttribution: sc.requiresAttribution,
      index: sc.index,
      count: sc.count,
      canPrev: sc.canPrev,
      canNext: sc.canNext,
    };
  }
  if (queueIndexInRange(currentQueueIndex) && queueIndexIsLiveForDisplay(currentQueueIndex)) {
    const item = mediaQueue[currentQueueIndex];
    const itemId = remoteItemIds.idFor(item);
    if (isQueueItemDeck(item) || isQueueItemSong(item)) {
      return remoteCurrentLiveSongOrDeckSlides(item, itemId);
    }
    if (isQueueItemPptx(item)) {
      return remoteCurrentLivePptxSlides(item, itemId);
    }
  }
  return null;
}

function remoteItemIdAt(index) {
  return queueIndexInRange(index) && index < REMOTE_MAX_ITEMS ? remoteItemIds.idFor(mediaQueue[index]) : "";
}

function currentPresentation() {
  const scripture = currentRemoteScripture();
  return {
    selectedItemId: remoteItemIdAt(selectedQueueIndexForDisplay()),
    liveItemId: queueIndexIsLiveForDisplay(currentQueueIndex) ? remoteItemIdAt(currentQueueIndex) : "",
    slides: currentRemoteSlides(scripture),
    scripture,
  };
}

function currentScheduleItems() {
  return buildRemoteSnapshot({
    queue: mediaQueue,
    ids: remoteItemIds,
    classify: classifyRemoteItem,
    isPlayable: isScheduleItemCurrentlyPlayable,
    displayName: (item) => queueItemStageLabel(item),
    previewText: (item, kind) => {
      if (kind === "song") return blocksToText(item?.songSnapshot?.sections?.[0]?.blocks);
      const page = item?.deckSnapshot?.pages?.[0];
      return blocksToText(page?.objects?.find((object) => object?.kind === "text")?.blocks);
    },
    // Only main sees this path, to make a thumbnail. It is removed before the phone sees anything.
    mediaSource: (item) => (item && !item.missing && !isQueueItemDeck(item) && typeof item.path === "string" ? item.path : null),
  }).items;
}

export function currentRemoteSnapshot() {
  return { items: currentScheduleItems(), ...currentPresentation() };
}

/**
 * Wire the renderer to the main-process remote service and the operator dialog.
 * `api` is the preload ipc surface: { invoke, on, send }.
 */
export function installMobileRemote({ invoke, on, send }) {
  const dialog = document.getElementById("mobileRemote");
  const toggle = document.getElementById("mobileRemoteToggle");
  const statusLine = document.getElementById("mobileRemoteStatus");
  const pairing = document.getElementById("mobileRemotePairing");
  const linkInput = document.getElementById("mobileRemoteLink");
  const copyButton = document.getElementById("mobileRemoteCopy");
  const newLinkButton = document.getElementById("mobileRemoteNewLink");
  const pairingNote = document.getElementById("mobileRemotePairingNote");
  const qrCanvas = document.getElementById("mobileRemoteQr");
  let drawnQrFor = "";
  let pairingTimer = null;
  let checkingPairing = false;
  const pendingList = document.getElementById("mobileRemotePending");
  const deviceList = document.getElementById("mobileRemoteDevices");
  if (!dialog || !toggle || !statusLine || !pairing || !linkInput || !pendingList || !deviceList) return;

  // A fresh identifier for each enable cycle keeps a disabled session from
  // being resumed even if the desktop was offline when it was turned off.
  const preferenceKey = "ems.mobileRemote.enabled";
  let resumeSlot = localStorage.getItem(preferenceKey) || "";
  let restoreTimer = null;
  let status = { state: "off", enabled: false, message: "", pairUrl: "", pairingExpiresAt: 0, devices: [] };
  let publishTimer = null;
  let queuedPublish = null;
  let cachedItems = null;
  let itemsKey = "";
  let scheduleDirty = true;
  let lastSlideState = "";
  let lastSelection = "";
  let announcedPending = new Set();

  function publish(force = false) {
    try {
      let scheduleChanged = false;
      if (scheduleDirty || force) {
        const items = currentScheduleItems();
        const key = JSON.stringify(items);
        scheduleChanged = !cachedItems || key !== itemsKey;
        if (scheduleChanged) cachedItems = items;
        itemsKey = key;
        scheduleDirty = false;
      }
      const state = currentPresentation();
      const selection = JSON.stringify([state.selectedItemId, state.liveItemId]);
      const slideKey = JSON.stringify({ slides: state.slides, scripture: state.scripture });
      if (!force && !scheduleChanged && selection === lastSelection && slideKey === lastSlideState) return;
      if (force || scheduleChanged) send("remote:publish-state", { items: cachedItems, ...state });
      else send("remote:publish-state", { stateOnly: true, ...state });
      lastSelection = selection;
      lastSlideState = slideKey;
    } catch (error) {
      cachedItems = null;
      scheduleDirty = true;
      console.error("Could not publish the remote state:", error);
    }
  }

  function refreshSchedule() {
    scheduleDirty = true;
    queuePublish();
  }

  window.addEventListener("ems-bible-purged", () => {
    cachedItems = null;
    itemsKey = lastSlideState = "";
    scheduleDirty = true;
    if (publishTimer) publish(true);
  });

  function startPublishing() {
    if (publishTimer) return;
    window.addEventListener("ems-schedule-selection-changed", queuePublish);
    window.addEventListener("ems-schedule-rendered", refreshSchedule);
    window.addEventListener("ems-presentation-changed", queuePublish);
    publishTimer = setInterval(refreshSchedule, SCHEDULE_RECHECK_MS);
    publish(true);
  }

  function stopPublishing() {
    window.removeEventListener("ems-schedule-selection-changed", queuePublish);
    window.removeEventListener("ems-schedule-rendered", refreshSchedule);
    window.removeEventListener("ems-presentation-changed", queuePublish);
    clearTimeout(queuedPublish);
    queuedPublish = null;
    if (publishTimer) clearInterval(publishTimer);
    publishTimer = null;
    cachedItems = null;
    itemsKey = "";
    lastSlideState = "";
    lastSelection = "";
    scheduleDirty = true;
  }

  function queuePublish() {
    if (queuedPublish !== null) return;
    queuedPublish = setTimeout(() => {
      queuedPublish = null;
      publish();
    }, 0);
  }

  let actionRunning = false;

  async function waitForScheduledItemLive(item) {
    const isLive = () => {
      const nowIndex = mediaQueue.indexOf(item);
      return nowIndex >= 0 && queueIndexIsLiveForDisplay(nowIndex);
    };
    const isPending = () =>
      pendingQueueSwitchIndex !== null || audiencePlaybackCoordinator.isTransitioningItem(item);
    if (!isPending()) return isLive();
    await waitForPresentation(() => !isPending(), PRESENTATION_WAIT_MS);
    return isLive();
  }

  async function handleRequest(payload) {
    const requestId = payload?.requestId;
    if (!Number.isSafeInteger(requestId)) return;
    const readOnly = READ_ONLY_REQUESTS.has(payload.action);
    const scheduleBefore = cachedItems;
    const reply = (result) => {
      let snapshot = null;
      try {
        if (!readOnly) {
          const state = currentPresentation();
          const { liveItemId, selectedItemId, ...slideState } = state;
          const step = payload.action === "slides.step" || payload.action === "bible.step";
          const stable = result.ok && cachedItems && cachedItems === scheduleBefore && publishTimer;
          // A queue render during any action (including a step) requires a
          // comparison, even if it only repainted the live indicator.
          const known = (id) => !id || cachedItems.some((item) => item.id === id);
          let reuse = stable && known(selectedItemId) && known(liveItemId) &&
            known(state.slides?.itemId) && known(state.scripture?.itemId);
          if (!reuse || scheduleDirty) {
            const items = currentScheduleItems();
            const unchanged = cachedItems && JSON.stringify(items) === itemsKey;
            reuse = reuse && unchanged;
            if (!reuse) snapshot = { items, ...state };
            if (!unchanged) cachedItems = null;
            scheduleDirty = !unchanged;
          }
          if (reuse && step && liveItemId === payload.liveItemId && selectedItemId === payload.selectedItemId &&
              slideState.slides && slideState.slides.itemId === payload.itemId) {
            lastSlideState = "";
            queuePublish();
            send("remote:response", { requestId, slideState, ...result });
            return;
          }
          if (reuse) snapshot = { stateOnly: true, ...state };
          // Reconcile independently in case main has already expired this request.
          if (publishTimer) {
            lastSelection = "";
            queuePublish();
          }
        }
      } catch {
        // Recover the publisher even if the command snapshot could not be built.
        if (publishTimer) refreshSchedule();
      }
      send("remote:response", { requestId, snapshot, ...result });
    };
    if (!readOnly && actionRunning) return reply({ ok: false, code: "busy" });
    if (!readOnly) actionRunning = true;
    try {
      if (typeof payload.action === "string" && payload.action.startsWith("bible.")) {
        return reply(await handleBibleRequest(payload));
      }
      if (typeof payload.action === "string" && payload.action.startsWith("slides.")) {
        return reply(await handleSlidesRequest(payload));
      }
      const index = remoteItemIds.indexOf(mediaQueue, payload.itemId);
      if (index < 0) return reply({ ok: false, code: "not_found" });
      const item = mediaQueue[index];
      if (payload.action === "select") {
        setSelectedQueueAnchor(index, { explicit: true });
        updateQueueSelectionVisual();
        return reply({ ok: true });
      }
      if (payload.action === "stop") {
        if (!isRemoteDisplayable(item)) return reply({ ok: false, code: "not_displayable" });
        if (!queueIndexIsLiveForDisplay(index)) return reply({ ok: false, code: "not_live" });
        // The header button reads "Stop" exactly while isPlaying; pressing it
        // when idle would start a presentation.
        if (!isPlaying) return reply({ ok: false, code: "unavailable" });
        await playMedia(); // the operator's own Stop path
        const ended = await waitForPresentation(() => {
          const now = mediaQueue.indexOf(item);
          return now < 0 || !queueIndexIsLiveForDisplay(now);
        }, PRESENTATION_WAIT_MS);
        return reply(ended ? { ok: true } : { ok: false, code: "unavailable" });
      }
      if (payload.action === "display") {
        if (!isRemoteDisplayable(item)) return reply({ ok: false, code: "not_displayable" });
        // The phone controls confirmation for Show Next.
        await switchQueueItemLive(index);
        const live = await waitForScheduledItemLive(item);
        return reply(live ? { ok: true } : { ok: false, code: "unavailable" });
      }
      return reply({ ok: false, code: "unavailable" });
    } catch (error) {
      console.error("Remote request failed:", error);
      return reply({ ok: false, code: "unavailable" });
    } finally {
      if (!readOnly) actionRunning = false;
    }
  }

  /** Bible tab lookups, presenting a passage, and stepping the live scripture. */
  async function handleBibleRequest(payload) {
    switch (payload.action) {
      case "bible.versions":
        return { ok: true, data: await remoteBibleVersions() };
      case "bible.books":
        return { ok: true, data: await remoteBibleBooks(payload.version) };
      case "bible.chapter":
        return { ok: true, data: await remoteBibleChapter(payload.version, payload.book, payload.chapter) };
      case "bible.present": {
        // The phone already confirmed, so the desktop does not ask again.
        const previousMessage = lastAudienceBibleTextMessage;
        const shown = await remoteBiblePresent(payload);
        if (!shown) return { ok: false, code: "unavailable" };
        const live = await waitForPresentation(
          () => lastAudienceBibleTextMessage !== previousMessage && currentRemoteScripture()?.source === "bible",
          PRESENTATION_WAIT_MS,
        );
        return live ? { ok: true } : { ok: false, code: "unavailable" };
      }
      case "bible.step": {
        const before = currentRemoteScripture();
        if (!before) return { ok: false, code: "not_live" };
        if ((before.itemId || "") !== (payload.itemId || "")) return { ok: false, code: "not_live" };
        const moved = await remoteScriptureStep(payload.direction);
        if (!moved) return { ok: false, code: "no_more" };
        const changed = await waitForPresentation(() => {
          const now = currentRemoteScripture();
          return now?.source === before.source && now.itemId === before.itemId &&
            (now.text !== before.text || now.reference !== before.reference || now.index !== before.index);
        }, PRESENTATION_WAIT_MS);
        return changed ? { ok: true } : { ok: false, code: "unavailable" };
      }
      case "bible.stop": {
        const live = currentRemoteScripture();
        if (!live || live.source !== "bible") return { ok: false, code: "not_live" };
        if (!isPlaying) return { ok: false, code: "unavailable" };
        await playMedia();
        const ended = await waitForPresentation(() => currentRemoteScripture() === null, PRESENTATION_WAIT_MS);
        return ended ? { ok: true } : { ok: false, code: "unavailable" };
      }
      default:
        return { ok: false, code: "unavailable" };
    }
  }

  /** Slide listing, stepping, and direct slide selection for songs, decks, PPTX, and scripture. */
  async function handleSlidesRequest(payload) {
    switch (payload.action) {
      case "slides.list": {
        if (payload.itemId) {
          const index = remoteItemIds.indexOf(mediaQueue, payload.itemId);
          if (index < 0) return { ok: false, code: "not_found" };
          const item = mediaQueue[index];
          const isLive =
            queueIndexInRange(currentQueueIndex) &&
            currentQueueIndex === index &&
            queueIndexIsLiveForDisplay(index);
          let data = null;
          if (isQueueItemBible(item)) data = await remoteScriptureListSlides(item);
          else if (isQueueItemPptx(item)) data = remotePptxListSlides(item);
          else if (isQueueItemDeck(item) || isQueueItemSong(item)) {
            data = remoteSongOrDeckListSlides(item, { isLive });
          }
          if (!data) return { ok: false, code: "not_found" };
          return { ok: true, data: { ...data, itemId: payload.itemId } };
        }
        if (bibleShowNowModeActive && isBiblePresentationActive()) {
          const data = await remoteScriptureListSlides(null);
          return data ? { ok: true, data: { ...data, itemId: "" } } : { ok: false, code: "not_live" };
        }
        if (queueIndexInRange(currentQueueIndex) && queueIndexIsLiveForDisplay(currentQueueIndex)) {
          const item = mediaQueue[currentQueueIndex];
          const itemId = remoteItemIds.idFor(item);
          let data = null;
          if (isQueueItemBible(item)) data = await remoteScriptureListSlides(item);
          else if (isQueueItemPptx(item)) data = remotePptxListSlides(item);
          else if (isQueueItemDeck(item) || isQueueItemSong(item)) {
            data = remoteSongOrDeckListSlides(item, { isLive: true });
          }
          if (!data) return { ok: false, code: "not_live" };
          return { ok: true, data: { ...data, itemId } };
        }
        return { ok: false, code: "not_live" };
      }
      case "slides.step": {
        const before = currentRemoteSlides();
        if (!before || (before.itemId || "") !== (payload.itemId || "")) {
          return { ok: false, code: "not_live" };
        }
        if (before.kind === "scripture") {
          const moved = await remoteScriptureStep(payload.direction);
          if (!moved) return { ok: false, code: "no_more" };
          const changed = await waitForPresentation(() => {
            const now = currentRemoteSlides();
            return now?.source === before.source && now.itemId === before.itemId &&
              (now.text !== before.text || now.label !== before.label || now.index !== before.index);
          }, PRESENTATION_WAIT_MS);
          return changed ? { ok: true } : { ok: false, code: "unavailable" };
        }
        if (queueIndexInRange(currentQueueIndex) && queueIndexIsLiveForDisplay(currentQueueIndex)) {
          const item = mediaQueue[currentQueueIndex];
          if (isQueueItemPptx(item)) {
            return remotePptxStepSlide(item, currentQueueIndex, payload.direction);
          }
          if (isQueueItemDeck(item) || isQueueItemSong(item)) {
            return remoteSongOrDeckStepSlide(item, payload.direction);
          }
        }
        return { ok: false, code: "not_live" };
      }
      case "slides.select": {
        if (payload.isLive) {
          const before = currentRemoteSlides();
          if (!before || (before.itemId || "") !== (payload.itemId || "")) {
            return { ok: false, code: "not_live" };
          }
          if (before.kind === "scripture") {
            return remoteScriptureSelectSlide(payload.index, { isLive: true });
          }
          if (queueIndexInRange(currentQueueIndex) && queueIndexIsLiveForDisplay(currentQueueIndex)) {
            const item = mediaQueue[currentQueueIndex];
            if (isQueueItemPptx(item)) {
              return remotePptxSelectSlide(item, currentQueueIndex, payload.index, { isLive: true });
            }
            if (isQueueItemDeck(item) || isQueueItemSong(item)) {
              return remoteSongOrDeckSelectSlide(item, payload.index, { isLive: true });
            }
          }
          return { ok: false, code: "not_live" };
        }
        const index = remoteItemIds.indexOf(mediaQueue, payload.itemId);
        if (index < 0) return { ok: false, code: "not_found" };
        const item = mediaQueue[index];
        if (!isRemoteDisplayable(item)) return { ok: false, code: "not_displayable" };
        let prep = { ok: false, code: "not_displayable" };
        if (isQueueItemBible(item)) {
          prep = await remoteScriptureSelectSlide(payload.index, { item, isLive: false });
        } else if (isQueueItemPptx(item)) {
          prep = await remotePptxSelectSlide(item, index, payload.index, { isLive: false });
        } else if (isQueueItemDeck(item) || isQueueItemSong(item)) {
          prep = await remoteSongOrDeckSelectSlide(item, payload.index, { isLive: false });
        }
        if (!prep.ok) return prep;
        const preparedIndex = mediaQueue.indexOf(item);
        if (preparedIndex < 0) return { ok: false, code: "not_found" };
        await switchQueueItemLive(preparedIndex);
        const live = await waitForScheduledItemLive(item);
        return live ? { ok: true } : { ok: false, code: "unavailable" };
      }
      default:
        return { ok: false, code: "unavailable" };
    }
  }

  // ---- Operator dialog ----------------------------------------------------

  function text(tag, value, className) {
    const element = document.createElement(tag);
    element.textContent = value;
    if (className) element.className = className;
    return element;
  }

  function actionButton(label, handler, className = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (className) button.className = className;
    button.addEventListener("click", async () => {
      const rowButtons = button.parentElement
        ? [...button.parentElement.querySelectorAll("button")]
        : [button];
      for (const control of rowButtons) control.disabled = true;
      try {
        await handler();
      } catch (error) {
        const message = friendlyError(error);
        statusLine.textContent = message;
        if (!dialog.open) showGnomeToast(message);
      } finally {
        for (const control of rowButtons) control.disabled = false;
      }
    });
    return button;
  }

  function friendlyError(error) {
    const message = String(error?.message || "");
    const match = /Error: (.*)$/.exec(message);
    return (match ? match[1] : message) || "Something went wrong.";
  }

  function renderDevices() {
    pendingList.replaceChildren();
    deviceList.replaceChildren();
    const pending = status.devices.filter((d) => d.status === "pending");
    const active = status.devices.filter((d) => d.status === "approved" || d.status === "revoking");
    for (const device of pending) {
      const row = document.createElement("li");
      row.className = "mobile-remote__row";
      row.append(
        text("span", `${device.name} wants to control this schedule`, "mobile-remote__name"),
        actionButton("Decline", () => invoke("remote:reject", device.deviceId)),
        actionButton("Approve", () => invoke("remote:approve", device.deviceId), "suggested-action"),
      );
      pendingList.append(row);
    }
    for (const device of active) {
      const row = document.createElement("li");
      row.className = "mobile-remote__row";
      if (device.status === "revoking") {
        row.append(
          text("span", device.name, "mobile-remote__name"),
          text("span", "Blocked on this computer · Waiting for server confirmation", "mobile-remote__meta"),
        );
        deviceList.append(row);
        continue;
      }
      row.append(
        text("span", device.name, "mobile-remote__name"),
        text("span", device.connected ? "Connected" : "Waiting to reconnect", "mobile-remote__meta"),
        actionButton("Disconnect", () => invoke("remote:revoke", device.deviceId), "destructive-action"),
      );
      deviceList.append(row);
    }
    pendingList.hidden = pending.length === 0;
    deviceList.hidden = active.length === 0;
  }

  // The QR carries the same single-use link as the text field.
  function renderQr(url) {
    if (!qrCanvas || url === drawnQrFor) return;
    drawnQrFor = "";
    qrCanvas.hidden = true;
    if (!url) return;
    try {
      drawQr(qrCanvas, encodeQr(url), { scale: 4 });
      drawnQrFor = url;
      qrCanvas.hidden = false;
    } catch (error) {
      console.error("Could not draw the pairing QR code:", error);
    }
  }

  // Go owns rotation. The dialog also enforces the expiry locally so an
  // interrupted notification cannot leave an expired code on screen.
  function renderPairing() {
    clearTimeout(pairingTimer);
    const on = status.state === "on";
    const remaining = status.pairingExpiresAt - Date.now();
    const url = on && remaining > 0 ? status.pairUrl : "";
    pairing.hidden = !on;
    renderQr(url);
    linkInput.value = url;
    if (copyButton) copyButton.disabled = !url;
    if (!on) return;
    pairingNote.textContent = url
      ? `Open this link on the phone. It works once and expires at ${new Date(status.pairingExpiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}.`
      : "Refreshing the pairing link…";
    if (dialog.open) {
      const retryDraw = qrCanvas && !drawnQrFor;
      const delay = !url ? 2000 : retryDraw ? Math.min(2000, remaining) : remaining;
      pairingTimer = setTimeout(checkPairing, delay);
    }
  }

  async function invokeStatus(method, ...args) {
    const before = status;
    const current = await invoke(method, ...args);
    // A notification can overtake an older IPC response.
    if (status === before) applyStatus(current);
  }

  async function checkPairing() {
    if (!dialog.open || status.state !== "on") return;
    renderPairing();
    if (linkInput.value || checkingPairing) return;
    checkingPairing = true;
    try {
      // Re-read the desktop's latest link without requesting another token.
      await invokeStatus("remote:get-status");
    } catch {
      // The open dialog will retry while the link is missing.
    } finally {
      checkingPairing = false;
    }
  }

  function showRemoteDialog() {
    if (!dialog.open) dialog.showModal();
    const requests = document.getElementById("remoteRequests");
    if (requests) requests.hidden = true;
    renderPairing();
  }

  function renderStatus() {
    const on = status.state === "on";
    const busy = status.state === "starting" || status.state === "stopping";
    toggle.textContent = resumeSlot || on || status.state === "starting" ? "Turn off" : "Turn on";
    toggle.disabled = busy;
    toggle.classList.toggle("suggested-action", !on && !busy);
    const labels = {
      off: "Remote access is off.",
      starting: "Starting…",
      stopping: "Stopping…",
      on: "Remote access is on. Phones need your approval before they can connect.",
      error: "Remote access is not running.",
    };
    statusLine.textContent = status.message || labels[status.state] || "";
    renderPairing();
    renderDevices();
  }

  function applyStatus(next) {
    status = next;
    clearTimeout(restoreTimer);
    if (resumeSlot && next.state === "error") {
      restoreTimer = setTimeout(() => {
        if (resumeSlot && status.state === "error") void restoreRemote();
      }, 15000);
    }
    renderStatus();
    if (next.state === "on") startPublishing();
    else stopPublishing();
    // Bring a new approval request to the operator's attention.
    const pending = next.devices.filter((d) => d.status === "pending");
    const fresh = pending.filter((d) => !announcedPending.has(d.deviceId));
    announcedPending = new Set(pending.map((d) => d.deviceId));
    const requests = document.getElementById("remoteRequests");
    if (requests) {
      requests.hidden = !pending.length || dialog.open;
      requests.replaceChildren();
      for (const device of pending) {
        const row = document.createElement("div");
        row.append(text("span", device.name + " requests remote control", "mobile-remote__name"),
          actionButton("Decline", () => invokeStatus("remote:reject", device.deviceId)),
          actionButton("Approve", () => invokeStatus("remote:approve", device.deviceId), "suggested-action"));
        requests.append(row);
      }
    }
    if (fresh.length > 0 && !dialog.open && !isPlaying) showRemoteDialog();
  }

  toggle.addEventListener("click", async () => {
    toggle.disabled = true;
    let toggleError = "";
    const previousResumeSlot = resumeSlot;
    const enabling = !(resumeSlot || status.state === "on");
    try {
      if (!enabling) {
        localStorage.removeItem(preferenceKey);
        resumeSlot = "";
        clearTimeout(restoreTimer);
        await invokeStatus("remote:disable");
      } else {
        const slot = crypto.randomUUID();
        localStorage.setItem(preferenceKey, slot);
        resumeSlot = slot;
        await invokeStatus("remote:enable", slot);
      }
    } catch (error) {
      if (enabling) {
        resumeSlot = previousResumeSlot;
        if (previousResumeSlot) localStorage.setItem(preferenceKey, previousResumeSlot);
        else localStorage.removeItem(preferenceKey);
      }
      toggleError = friendlyError(error);
    } finally {
      renderStatus();
      if (toggleError) statusLine.textContent = toggleError;
    }
  });
  copyButton?.addEventListener("click", async () => {
    renderPairing();
    if (!linkInput.value) return;
    try {
      await navigator.clipboard.writeText(linkInput.value);
      showGnomeToast("Link copied");
    } catch {
      linkInput.select();
    }
  });
  newLinkButton?.addEventListener("click", async () => {
    newLinkButton.disabled = true;
    try {
      await invokeStatus("remote:new-pairing");
    } catch (error) {
      statusLine.textContent = friendlyError(error);
    } finally {
      newLinkButton.disabled = false;
    }
  });
  linkInput.addEventListener("focus", () => linkInput.select());
  dialog.addEventListener("close", () => {
    if (!dialog.open) clearTimeout(pairingTimer);
    const requests = document.getElementById("remoteRequests");
    if (requests) requests.hidden = dialog.open || !requests.childElementCount;
  });
  window.addEventListener("focus", checkPairing);
  document.addEventListener("visibilitychange", checkPairing);
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  document.getElementById("mobileRemoteClose")?.addEventListener("click", () => dialog.close());
  document.getElementById("menuMobileRemote")?.addEventListener("click", async () => {
    try {
      await invokeStatus("remote:get-status");
    } catch (error) {
      console.error("Could not read remote status:", error);
    }
    showRemoteDialog();
  });

  on("remote:status", (_event, next) => applyStatus(next));
  on("remote:request", (_event, payload) => {
    void handleRequest(payload);
  });
  // A reloaded control window may find remote access already on.
  async function restoreRemote() {
    try {
      const before = status;
      const current = await invoke("remote:get-status");
      if (status !== before) return;
      if (resumeSlot && (current.state === "off" || current.state === "error")) {
        await invokeStatus("remote:enable", resumeSlot);
      } else {
        applyStatus(current);
      }
    } catch (error) {
      statusLine.textContent = friendlyError(error);
    }
  }
  void restoreRemote();
}

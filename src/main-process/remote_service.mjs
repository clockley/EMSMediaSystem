/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import {
  RPC_REJECTED,
  RemoteRpcError,
} from "./remote_rpc_client.mjs";
import { createBibleUsageReporter } from "../shared/bible-usage.mjs";
import {
  RemoteStateTracker,
  isValidRemoteId,
  sanitizeRemoteName,
  sanitizeRemoteSnapshot,
  sanitizeRemotePresentation,
} from "../shared/remote-schedule.mjs";
import {
  BIBLE_ACTION_OPS,
  BIBLE_OP_BOOKS,
  BIBLE_OP_CHAPTER,
  BIBLE_OP_STEP,
  BIBLE_OP_STOP,
  BIBLE_OP_VERSIONS,
  BIBLE_QUERY_OPS,
  sanitizeBibleBooks,
  sanitizeBibleChapter,
  sanitizeBibleVersions,
  validateBibleRequest,
} from "../shared/remote-bible.mjs";
import {
  SLIDES_ACTION_OPS,
  SLIDES_MAX_COUNT,
  SLIDES_OP_SELECT,
  SLIDES_OP_STEP,
  SLIDES_QUERY_OPS,
  sanitizeSlidesListResult,
  validateSlidesRequest,
} from "../shared/remote-slides.mjs";

/*
 * Main-process owner of the mobile remote. It is the trust boundary: the
 * sidecar (and through it, a phone) can only ask for a few narrow things:
 * select a schedule item, show or stop a playable item, fetch a thumbnail for
 * an item, read Bible text, and present or step a Bible passage. Every request
 * is validated here against the authorized device registry, the current
 * schedule revision and the latest snapshot before the control renderer is
 * asked to act. The renderer remains the only place presentation state changes.
 */

export const REMOTE_REQUEST_CHANNEL = "remote:request";
export const REMOTE_STATUS_CHANNEL = "remote:status";

const ACTION_TIMEOUT_MS = 8000;
const THUMBNAIL_TIMEOUT_MS = 8000;
const THUMBNAIL_PENDING = Symbol("thumbnail pending");
const THUMBNAIL_MAX_CONCURRENT = 4;
// Leave room for both bounded HTTP attempts and sidecar IPC.
const MANAGEMENT_TIMEOUT_MS = 30000;
const START_TIMEOUT_MS = 20000;
const MAX_RESTARTS = 3;
const RESTART_BASE_MS = 1000;
const HEALTHY_UPTIME_MS = 60000;

function remoteError(remoteCode, message) {
  return new RemoteRpcError(RPC_REJECTED, message, { remoteCode });
}

function extractBibleUsage(raw) {
  const u = raw?.usage;
  if (!u || typeof u !== "object") return null;
  const version = typeof u.version === "string" ? u.version.trim() : "";
  const viewId = typeof u.viewId === "string" ? u.viewId.trim() : "";
  const reference = typeof u.reference === "string" ? u.reference.trim() : "";
  return version && viewId ? { version, viewId, reference } : null;
}

function sanitizeDevice(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.deviceId !== "string" || !raw.deviceId || raw.deviceId.length > 128) {
    return null;
  }
  return {
    deviceId: raw.deviceId,
    name: sanitizeRemoteName(raw.name) || "Phone",
    status: typeof raw.status === "string" ? raw.status.slice(0, 16) : "pending",
    connected: raw.connected === true,
    ready: raw.connected === true && raw.ready !== false,
  };
}

export class RemoteService {
  constructor({
    client,
    sendToRenderer,
    getApiUrl = () => "",
    thumbnails = null,
    onBibleUsage = null,
    actionTimeoutMs = ACTION_TIMEOUT_MS,
    startTimeoutMs = START_TIMEOUT_MS,
    maxRestarts = MAX_RESTARTS,
    restartBaseMs = RESTART_BASE_MS,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }) {
    this.client = client;
    this.sendToRenderer = sendToRenderer;
    this.getApiUrl = getApiUrl;
    this.thumbnails = thumbnails;
    this.bibleUsage = createBibleUsageReporter(onBibleUsage);
    this.liveScriptureUsage = null;
    this.stateSent = false;
    this.thumbnailsRunning = 0;
    this.actionTimeoutMs = actionTimeoutMs;
    this.startTimeoutMs = startTimeoutMs;
    this.maxRestarts = maxRestarts;
    this.restartBaseMs = restartBaseMs;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;

    this.state = "off"; // off | starting | on | stopping | error
    this.message = "";
    this.baseMessage = "";
    this.degraded = false;
    this.pairing = { url: "", expiresAt: 0 };
    this.devices = new Map();
    this.locallyRevoked = new Set();
    this.tracker = new RemoteStateTracker();
    this.operation = Promise.resolve();
    this.actionInFlight = false;
    this.requestId = 0;
    this.rendererRequests = new Map();
    this.lookupGeneration = 0;
    this.restartAttempts = 0;
    this.restartTimer = null;
    this.startedAt = 0;
    this.closed = false;

    this.registerHandlers();
    this.client.onExit((event) => this.handleSidecarExit(event));
  }

  registerHandlers() {
    const c = this.client;
    c.setRequestHandler("schedule.selectItem", (params) => this.runAction("select", params));
    c.setRequestHandler("presentation.displayItem", (params) => this.runAction("display", params));
    c.setRequestHandler("presentation.stopItem", (params) => this.runAction("stop", params));
    c.setRequestHandler("schedule.thumbnail", (params) => this.getThumbnail(params));
    c.setRequestHandler("bible.query", (params) => this.runBibleQuery(params));
    c.setRequestHandler("bible.act", (params) => this.runBibleAction(params));
    c.setRequestHandler("slides.query", (params) => this.runSlidesQuery(params));
    c.setRequestHandler("slides.act", (params) => this.runSlidesAction(params));
    const sessionEvent = (method, handle) => c.setNotificationHandler(method, (params) => {
      if (this.startupEvents) this.startupEvents.push(() => handle(params));
      else handle(params);
    });
    sessionEvent("remote.pairingChanged", (params) => this.onPairingChanged(params));
    sessionEvent("remote.pairingRequested", (params) => this.onPairingRequested(params));
    sessionEvent("remote.devicesChanged", (params) => this.onDevicesChanged(params));
    sessionEvent("remote.deviceConnected", (params) => this.onConnection(params, true));
    sessionEvent("remote.deviceDisconnected", (params) => this.onConnection(params, false));
    sessionEvent("remote.statusChanged", (params) => this.onStatusChanged(params));
  }

  /** Snapshot for the operator UI. Contains the single-use pairing link. */
  status() {
    const hasLink = this.state === "on" && this.pairing.url && this.pairing.expiresAt > this.now();
    const devices = [...this.devices.values()].map((d) => ({ ...d }));
    return {
      state: this.state,
      enabled: this.state === "on" || this.state === "starting",
      message: this.message,
      pairUrl: hasLink ? this.pairing.url : "",
      pairingExpiresAt: hasLink ? this.pairing.expiresAt : 0,
      devices,
    };
  }

  emitStatus() {
    if (this.closed) return;
    try {
      this.sendToRenderer(REMOTE_STATUS_CHANNEL, this.status());
    } catch (error) {
      console.error("[remote] Could not update the control window:", error);
    }
  }

  serialize(task) {
    const run = this.operation.then(async () => {
      // A broken pipe can end RPC before the old process releases its session.
      if (this.sidecarExit) await this.sidecarExit;
      return task();
    });
    this.operation = run.catch(() => {});
    return run;
  }

  enable(slot = "") {
    if (typeof slot !== "string" || (slot && !/^[a-f0-9-]{36}$/i.test(slot))) throw new Error("Invalid Mobile Remote setting.");
    return this.serialize(() => {
      if (this.state !== "on") this.resumeSlot = slot;
      if (this.state === "error") this.restartAttempts = 0;
      return this.enableNow();
    });
  }

  disable() {
    return this.serialize(() => this.disableNow());
  }

  async enableNow() {
    if (this.closed || this.state === "on") return this.status();
    this.cancelRestart();
    this.state = "starting";
    this.message = "";
    this.baseMessage = "";
    this.degraded = false;
    this.emitStatus();
    try {
      await this.startSession();
    } catch (error) {
      this.state = "error";
      this.message = friendlyMessage(error, "Could not start remote access.");
      await this.client.stop().catch(() => {});
    }
    this.emitStatus();
    return this.status();
  }

  async startSession() {
    const apiUrl = String(this.getApiUrl() || "").trim();
    // The host captures its initial roster before starting its polling and signaling loops.
    // Notifications from those loops can reach Electron ahead of the start reply.
    const events = [];
    this.startupEvents = events;
    let result;
    try {
      result = await this.client.call(
        "remote.start",
        { ...(apiUrl && { apiUrl }), ...(this.resumeSlot && { resumeSlot: this.resumeSlot }) },
        { timeoutMs: this.startTimeoutMs },
      );
      if (this.startupEvents !== events) return;
    } catch (error) {
      if (this.startupEvents !== events) return;
      throw error;
    } finally {
      if (this.startupEvents === events) this.startupEvents = null;
    }
    if (!result || typeof result.pairUrl !== "string") throw new Error("The remote service returned an invalid response.");
    this.pairing = {
      url: result.pairUrl,
      expiresAt: Number.isFinite(result.pairingExpiresAt) ? result.pairingExpiresAt : 0,
    };
    this.devices.clear();
    this.locallyRevoked.clear();
    this.stateSent = false;
    this.state = "on";
    for (const raw of result.devices || []) {
      const device = sanitizeDevice(raw);
      if (device) this.devices.set(device.deviceId, device);
    }
    this.baseMessage = this.resumeSlot && result.remembered === false
      ? "Remote access is on. Secure storage is unavailable. Phones will need to pair again after restart."
      : "";
    this.degraded = false;
    this.message = this.baseMessage;
    for (const deliver of events) deliver();
    if (this.state !== "on" || this.closed) return;
    this.startedAt = this.now();
    this.pushState();
    return result.resumed === true;
  }

  async disableNow() {
    this.cancelRestart();
    this.restartAttempts = 0;
    if (this.state === "off") return this.status();
    this.state = "stopping";
    this.emitStatus();
    this.failRendererRequests();
    try {
      const apiUrl = String(this.getApiUrl() || "").trim();
      const params = this.resumeSlot ? { resumeSlot: this.resumeSlot, ...(apiUrl && { apiUrl }) } : {};
      await this.client.call("remote.stop", params, { timeoutMs: 8000 });
    } catch {
      // The sidecar is stopped below regardless.
    }
    await this.client.stop().catch(() => {});
    this.state = "off";
    this.tracker = new RemoteStateTracker();
    this.liveScriptureUsage = null;
    this.bibleUsage.clear();
    this.thumbnails?.clear?.();
    this.locallyRevoked.clear();
    this.message = "";
    this.baseMessage = "";
    this.degraded = false;
    this.pairing = { url: "", expiresAt: 0 };
    this.devices.clear();
    this.emitStatus();
    return this.status();
  }

  onPairingChanged(result) {
    if (this.closed || this.state !== "on") return;
    if (typeof result?.pairUrl !== "string" || !Number.isFinite(result.pairingExpiresAt)) return;
    this.pairing = { url: result.pairUrl, expiresAt: result.pairingExpiresAt };
    this.emitStatus();
  }

  async newPairing() {
    this.requireOn();
    const previous = this.pairing;
    const result = await this.client.call("remote.createPairing", {
      pairingExpiresAt: previous.expiresAt,
    }, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
    // A notification or a session restart may have superseded this reply.
    if (this.pairing === previous) this.onPairingChanged(result);
    return this.status();
  }

  async approve(deviceId) {
    this.requireDevice(deviceId, "pending");
    await this.client.call("remote.approveDevice", { deviceId }, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
    return this.status();
  }

  async reject(deviceId) {
    this.requireDevice(deviceId, "pending");
    await this.client.call("remote.rejectDevice", { deviceId }, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
    return this.status();
  }

  async revoke(deviceId) {
    this.requireDevice(deviceId);
    const device = this.devices.get(deviceId);
    // Local state first: the device loses control the moment it is revoked.
    this.locallyRevoked.add(deviceId);
    device.status = "revoking";
    device.connected = false;
    this.emitStatus();
    await this.client.call("remote.revokeDevice", { deviceId }, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
    return this.status();
  }

  requireOn() {
    if (this.state !== "on") throw new Error("Remote access is not on.");
  }

  requireDevice(deviceId, expectedStatus) {
    this.requireOn();
    if (typeof deviceId !== "string" || !this.devices.has(deviceId)) throw new Error("Unknown device.");
    if (expectedStatus && this.devices.get(deviceId).status !== expectedStatus) {
      throw new Error("That device is no longer waiting for approval.");
    }
  }

  // ---- Renderer state --------------------------------------------------

  /** Receive the control renderer's schedule snapshot. Invalid input is dropped. */
  publishState(raw) {
    if (this.state !== "on") return false;
    try {
      return this.applySnapshot(raw);
    } catch (error) {
      console.warn("[remote] Ignored an invalid schedule snapshot:", error.message);
      return false;
    }
  }

  // Invalid command replies fail the RPC. Valid duplicates succeed silently.
  applySnapshot(raw, { command = false } = {}) {
    const stateOnly = raw?.stateOnly === true;
    let snapshot;
    if (stateOnly) {
      if (!this.tracker.hasState) throw new TypeError("Missing remote schedule");
      const state = sanitizeRemotePresentation(raw, (id) => Boolean(this.tracker.item(id)));
      if (command) {
        if (raw.selectedItemId !== state.selectedItemId || raw.liveItemId !== state.liveItemId ||
            Object.hasOwn(raw, "items")) throw new TypeError("Invalid compact remote selection");
        for (const key of ["slides", "scripture"]) {
          if (raw[key] !== null && (!state[key] || (raw[key]?.itemId && raw[key].itemId !== state[key].itemId))) {
            throw new TypeError("Invalid compact remote presentation");
          }
        }
      }
      snapshot = { items: this.tracker.items, sources: this.tracker.sources, ...state };
    } else {
      snapshot = sanitizeRemoteSnapshot(raw);
    }
    const changed = this.tracker.update(snapshot, { stateOnly });
    return this.publishTrackedState(raw.scripture, changed, stateOnly);
  }

  publishTrackedState(scripture, changed, stateOnly) {
    // Private metadata is excluded from the tracker's comparison. Even a
    // duplicate presentation can replace or remove a receipt for late joiners.
    this.liveScriptureUsage = this.tracker.scripture?.text?.trim() ? extractBibleUsage(scripture) : null;
    if (changed || !this.stateSent) this.pushState(stateOnly);
    else this.reportLiveScriptureUsage();
    return changed;
  }

  reportBibleUsage(usage, displayKind, deviceId) {
    if (!usage) return;
    void this.bibleUsage.report({ ...usage, displayKind, reference: `${deviceId}:${usage.reference}` });
  }

  reportLiveScriptureUsage(devices = this.devices.values()) {
    if (this.state !== "on" || !this.stateSent || !this.liveScriptureUsage) return;
    for (const device of devices) {
      if (device.status !== "approved" || !device.connected || !device.ready) continue;
      this.reportBibleUsage(this.liveScriptureUsage, "remote-live", device.deviceId);
    }
  }

  pushState(stateOnly = false) {
    if (this.state !== "on" || !this.tracker.hasState) return;
    // A dropped update needs a full schedule on the next publish. Until then
    // the sidecar cannot show this snapshot, even to a newly connected phone.
    const snapshot = this.tracker.toRpc({ stateOnly: stateOnly && this.stateSent });
    this.stateSent = this.client.notify("remote.updateState", snapshot);
    this.reportLiveScriptureUsage();
  }

  purgeBible() {
    // A previously requested slide list or command reply can also carry text.
    this.failRendererRequests();
    this.liveScriptureUsage = null;
    this.bibleUsage.clear();
    const tracker = this.tracker;
    const items = tracker.items.map(item => {
      if (item.kind !== "scripture") return item;
      const { text, ...reference } = item;
      return reference;
    });
    tracker.update({
      items, sources: tracker.sources, selectedItemId: tracker.selectedItemId,
      liveItemId: tracker.item(tracker.liveItemId)?.kind === "scripture" ? "" : tracker.liveItemId,
      slides: tracker.slides?.kind === "scripture" ? null : tracker.slides,
      scripture: null,
    });
    // Send even when the schedule is unchanged. A phone can be browsing an
    // unrelated chapter without any Scripture on the live display.
    if (this.state === "on") {
      this.stateSent = this.client.notify("remote.updateState", { ...tracker.toRpc(), purgeBible: true });
      if (!this.stateSent) throw new Error("Could not send remote Bible purge.");
    }
  }

  // ---- Phone actions (requested by the sidecar) --------------------------

  /** The approved, currently connected device behind a request, or a rejection. */
  authorize(params, generation = this.lookupGeneration, connection = null) {
    if (this.state !== "on" || generation !== this.lookupGeneration) {
      throw remoteError("unavailable", "Remote access is unavailable.");
    }
    const deviceId = params?.deviceId;
    const device = typeof deviceId === "string" ? this.devices.get(deviceId) : null;
    if (!device || device.status !== "approved" || !device.connected || (connection && device !== connection)) {
      throw remoteError("unauthorized", "This device is not authorized.");
    }
    return device;
  }

  async runAction(action, params) {
    this.authorize(params);
    const itemId = params?.itemId;
    const revision = params?.scheduleRevision;
    if (!isValidRemoteId(itemId) || !Number.isSafeInteger(revision)) {
      throw new RemoteRpcError(-32602, "invalid params");
    }
    if (revision !== this.tracker.scheduleRevision) {
      throw remoteError("stale_schedule", "The schedule changed.");
    }
    const item = this.tracker.item(itemId);
    if (!item) throw remoteError("not_found", "Unknown item.");
    if ((action === "display" || action === "stop") && !item.displayable) {
      throw remoteError("not_displayable", "That item cannot be shown from the remote.");
    }
    if (action === "stop" && this.tracker.liveItemId !== itemId) {
      // Never end whatever is live now because of an out-of-date view.
      throw remoteError("not_live", "That item is not being shown.");
    }
    return this.runExclusive(action, { itemId });
  }

  /** One state-changing request at a time, and then the confirmed state. */
  async runExclusive(action, fields) {
    if (this.actionInFlight) throw remoteError("busy", "Another remote request is running.");
    this.actionInFlight = true;
    try {
      const step = action === "slides.step" || action === "bible.step";
      const response = await this.askRenderer(action, step ? {
        ...fields, liveItemId: this.tracker.liveItemId, selectedItemId: this.tracker.selectedItemId,
      } : fields, { mutating: true });
      if (response.timedOut) {
        const waiting = action === "display" || action === "bible.present";
        throw remoteError(waiting ? "confirmation_pending" : "unavailable", "The operator has not responded.");
      }
      if (!response.ok) {
        const code = ["not_found", "not_displayable", "stale_schedule", "busy", "not_live", "no_more"].includes(response.code)
          ? response.code
          : "unavailable";
        throw remoteError(code, "EMS could not complete that request.");
      }
      return {
        stateRevision: this.tracker.stateRevision,
        selectedItemId: this.tracker.selectedItemId,
        liveItemId: this.tracker.liveItemId,
      };
    } finally {
      this.actionInFlight = false;
    }
  }

  // ---- Bible tab ---------------------------------------------------------------

  /** Read-only lookups: translations, books of a translation, one chapter. */
  async runBibleQuery(params) {
    const connection = this.authorize(params);
    const op = params?.op;
    if (!BIBLE_QUERY_OPS.has(op)) throw new RemoteRpcError(-32602, "invalid params");
    let request;
    try {
      request = validateBibleRequest(op, params);
    } catch {
      throw new RemoteRpcError(-32602, "invalid params");
    }
    const generation = this.lookupGeneration;
    const response = await this.askRenderer(`bible.${op}`, request);
    this.authorize(params, generation, connection);
    if (response.timedOut || !response.ok || !response.data) {
      const code = response.code === "not_found" ? "not_found" : "unavailable";
      throw remoteError(code, "EMS could not look that up.");
    }
    let data;
    if (op === BIBLE_OP_VERSIONS) data = sanitizeBibleVersions(response.data);
    else if (op === BIBLE_OP_BOOKS) data = sanitizeBibleBooks(response.data, request.version);
    else {
      try {
        data = sanitizeBibleChapter(response.data, request);
      } catch {
        throw remoteError("scripture_unavailable", "EMS could not send the complete chapter.");
      }
    }
    if (op === BIBLE_OP_BOOKS && data.books.length === 0) throw remoteError("not_found", "No such Bible.");
    if (op === BIBLE_OP_CHAPTER && data.verses.length === 0) throw remoteError("not_found", "No such chapter.");
    if (op === BIBLE_OP_CHAPTER) {
      this.reportBibleUsage(extractBibleUsage(response.data), "remote-browse", params.deviceId);
    }
    return { op, data };
  }

  /** Present a passage, step through the live scripture, or stop a Bible-tab passage. */
  async runBibleAction(params) {
    this.authorize(params);
    const op = params?.op;
    if (!BIBLE_ACTION_OPS.has(op)) throw new RemoteRpcError(-32602, "invalid params");
    let request;
    try {
      request = validateBibleRequest(op, params);
    } catch {
      throw new RemoteRpcError(-32602, "invalid params");
    }
    if (op === BIBLE_OP_STEP || op === BIBLE_OP_STOP) {
      // The phone names what it believes is on screen; never act on a stale view.
      const live = this.tracker.scripture;
      if (!live) throw remoteError("not_live", "No scripture is being shown.");
      if (op === BIBLE_OP_STOP && live.source !== "bible") {
        throw remoteError("not_live", "That scripture is part of the schedule.");
      }
      if (op === BIBLE_OP_STEP && (live.itemId || "") !== request.itemId) {
        throw remoteError("not_live", "That is not the scripture being shown.");
      }
      if (op === BIBLE_OP_STEP && !(request.direction > 0 ? live.canNext : live.canPrev)) {
        throw remoteError("no_more", "There is no verse in that direction.");
      }
    }
    return this.runExclusive(`bible.${op}`, request);
  }

  // ---- Slides tab / live slides ------------------------------------------------

  /** Read-only slide list lookup for a scheduled or live presentation. */
  async runSlidesQuery(params) {
    const connection = this.authorize(params);
    const op = params?.op;
    if (!SLIDES_QUERY_OPS.has(op)) throw new RemoteRpcError(-32602, "invalid params");
    let request;
    try {
      request = validateSlidesRequest(op, params);
    } catch {
      throw new RemoteRpcError(-32602, "invalid params");
    }
    if (request.itemId && !this.tracker.item(request.itemId)) {
      throw remoteError("not_found", "Unknown item.");
    }
    const generation = this.lookupGeneration;
    const revision = this.tracker.scheduleRevision;
    const response = await this.askRenderer(`slides.${op}`, request);
    this.authorize(params, generation, connection);
    if (request.itemId && revision !== this.tracker.scheduleRevision) {
      throw remoteError("stale_schedule", "The schedule changed.");
    }
    if (response.timedOut || !response.ok || !response.data) {
      const code = ["not_found", "not_live"].includes(response.code) ? response.code : "unavailable";
      throw remoteError(code, "EMS could not read slides for that item.");
    }
    let data;
    try {
      data = sanitizeSlidesListResult(response.data);
    } catch {
      throw remoteError("scripture_unavailable", "EMS could not send the complete passage.");
    }
    if (data.kind === "scripture" && data.slides.length > 0) {
      this.reportBibleUsage(extractBibleUsage(response.data), "remote-slides", params.deviceId);
    }
    return { op, data };
  }

  /** Step forward/back in the live presentation or jump to a specific slide. */
  async runSlidesAction(params) {
    this.authorize(params);
    const op = params?.op;
    if (!SLIDES_ACTION_OPS.has(op)) throw new RemoteRpcError(-32602, "invalid params");
    let request;
    try {
      request = validateSlidesRequest(op, params);
    } catch {
      throw new RemoteRpcError(-32602, "invalid params");
    }
    if (op === SLIDES_OP_STEP) {
      const live = this.tracker.slides;
      if (!live || (live.itemId || "") !== request.itemId) {
        throw remoteError("not_live", "That presentation is not being shown.");
      }
      if (!(request.direction > 0 ? live.canNext : live.canPrev)) {
        throw remoteError("no_more", "There is no slide in that direction.");
      }
      return this.runExclusive("slides.step", request);
    }
    if (op === SLIDES_OP_SELECT) {
      const live = this.tracker.slides;
      const isLive = Boolean(live) && (live.itemId || "") === request.itemId;
      if (isLive) {
        if (request.index >= live.count) {
          throw remoteError("no_more", "That slide does not exist.");
        }
        return this.runExclusive("slides.select", {
          itemId: request.itemId,
          index: request.index,
          isLive: true,
        });
      }
      if (!request.itemId) {
        throw remoteError("not_live", "That presentation is not being shown.");
      }
      if (request.scheduleRevision === null) {
        throw new RemoteRpcError(-32602, "invalid params");
      }
      if (request.scheduleRevision !== this.tracker.scheduleRevision) {
        throw remoteError("stale_schedule", "The schedule changed.");
      }
      const item = this.tracker.item(request.itemId);
      if (!item) throw remoteError("not_found", "Unknown item.");
      if (!item.displayable) {
        throw remoteError("not_displayable", "That item cannot be shown from the remote.");
      }
      return this.runExclusive("slides.select", {
        itemId: request.itemId,
        index: request.index,
        isLive: false,
      });
    }
    throw new RemoteRpcError(-32602, "invalid params");
  }

  // ---- Thumbnails --------------------------------------------------------------

  /** Resolve only an approved thumbnail source. Image bytes stay out of JSON-RPC. */
  async getThumbnail(params) {
    this.authorize(params);
    const itemId = params?.itemId;
    if (!isValidRemoteId(itemId)) throw new RemoteRpcError(-32602, "invalid params");
    const item = this.tracker.item(itemId);
    const source = this.tracker.source(itemId);
    if (!item || !item.thumb || !source || !this.thumbnails) throw remoteError("not_found", "No thumbnail.");
    const index = params.index === undefined ? 0 : params.index;
    if (!Number.isSafeInteger(index) || index < 0 || index >= SLIDES_MAX_COUNT || (index && item.kind !== "slides")) {
      throw new RemoteRpcError(-32602, "invalid thumbnail index");
    }
    if (this.thumbnailsRunning >= THUMBNAIL_MAX_CONCURRENT) throw remoteError("busy", "Busy.");
    this.thumbnailsRunning += 1;
    let image = null;
    let timer = null;
    try {
      image = await Promise.race([
        Promise.resolve().then(() => this.thumbnails.get(source)).finally(() => {
          this.thumbnailsRunning -= 1;
        }),
        new Promise((resolve) => {
          timer = this.setTimer(() => resolve(THUMBNAIL_PENDING), THUMBNAIL_TIMEOUT_MS);
        }),
      ]);
    } catch {
      image = null;
    } finally {
      if (timer !== null) this.clearTimer(timer);
    }
    this.authorize(params);
    if (this.tracker.item(itemId)?.thumb !== item.thumb) throw remoteError("not_found", "The item changed.");
    if (image === THUMBNAIL_PENDING) throw remoteError("busy", "Thumbnail is still being generated.");
    if (!image?.sourcePath || !image.version) throw remoteError("not_found", "No thumbnail.");
    const meta = { thumb: item.thumb, sourcePath: image.sourcePath, version: image.version };
    if (item.kind === "slides" && image.slideSource) return { ...meta, slideSource: true };
    if (item.kind !== "slides" && image.imagePath) return { ...meta, imagePath: image.imagePath };
    throw remoteError("not_found", "No thumbnail.");
  }

  askRenderer(action, fields = {}, { mutating = false } = {}) {
    return new Promise((resolve) => {
      this.requestId += 1;
      const requestId = this.requestId;
      const timer = this.setTimer(() => {
        if (this.rendererRequests.delete(requestId)) resolve({ ok: false, timedOut: true });
      }, this.actionTimeoutMs);
      this.rendererRequests.set(requestId, { resolve, timer, action, mutating, scheduleRevision: this.tracker.scheduleRevision });
      try {
        this.sendToRenderer(REMOTE_REQUEST_CHANNEL, { ...fields, requestId, action });
      } catch {
        this.clearTimer(timer);
        this.rendererRequests.delete(requestId);
        resolve({ ok: false, code: "unavailable" });
      }
    });
  }

  /** Called with the control renderer's reply to a remote:request. */
  handleRendererResponse(payload) {
    if (!payload || typeof payload !== "object" || !Number.isSafeInteger(payload.requestId)) return false;
    const pending = this.rendererRequests.get(payload.requestId);
    if (!pending) return false;
    // Apply the confirmed state in IPC arrival order, before resolving the RPC.
    if (pending.mutating) {
      const compact = payload.snapshot?.stateOnly === true || (!payload.snapshot && payload.slideState);
      try {
        if (this.state !== "on") throw new Error("Remote access stopped");
        if (compact && pending.scheduleRevision !== this.tracker.scheduleRevision) {
          payload = { requestId: payload.requestId, ok: false, code: "stale_schedule" };
        } else if (payload.snapshot) {
          this.applySnapshot(payload.snapshot, { command: true });
        } else if (payload.ok === true) {
          if (!payload.slideState || !this.tracker.hasState ||
              (pending.action !== "slides.step" && pending.action !== "bible.step")) {
            throw new TypeError("Missing remote command state");
          }
          const changed = this.tracker.updateSlideState(payload.slideState);
          this.publishTrackedState(payload.slideState.scripture, changed, true);
        }
      } catch {
        payload = { requestId: payload.requestId, ok: false, code: "unavailable" };
      }
    }
    this.rendererRequests.delete(payload.requestId);
    this.clearTimer(pending.timer);
    pending.resolve({
      ok: payload.ok === true,
      code: typeof payload.code === "string" ? payload.code.slice(0, 32) : "",
      data: payload.data && typeof payload.data === "object" ? payload.data : null,
    });
    return true;
  }

  failRendererRequests() {
    // Also invalidate replies already resolved but still awaiting RPC delivery.
    this.lookupGeneration += 1;
    for (const [id, pending] of this.rendererRequests) {
      this.clearTimer(pending.timer);
      this.rendererRequests.delete(id);
      pending.resolve({ ok: false, code: "unavailable" });
    }
  }

  // ---- Sidecar notifications -----------------------------------------------

  onPairingRequested(params) {
    const device = sanitizeDevice({ ...params, status: "pending" });
    if (!device || this.state !== "on" || this.locallyRevoked.has(device.deviceId)) return;
    if (!this.devices.has(device.deviceId)) this.devices.set(device.deviceId, device);
    this.emitStatus();
  }

  onDevicesChanged(params) {
    if (this.state !== "on" || !Array.isArray(params?.devices)) return;
    const next = new Map();
    for (const raw of params.devices.slice(0, 32)) {
      const device = sanitizeDevice(raw);
      if (!device) continue;
      if (this.locallyRevoked.has(device.deviceId)) {
        device.connected = false;
        if (device.status === "approved" || device.status === "pending") device.status = "revoking";
      }
      // A roster refresh can rename a phone without replacing its connection.
      const previous = this.devices.get(device.deviceId);
      if (previous?.connected && device.connected && previous.status === device.status) {
        next.set(device.deviceId, Object.assign(previous, device));
      } else {
        next.set(device.deviceId, device);
      }
    }
    this.devices = next;
    this.emitStatus();
    this.reportLiveScriptureUsage();
  }

  onConnection(params, connected) {
    const previous = typeof params?.deviceId === "string" ? this.devices.get(params.deviceId) : null;
    if (!previous) return;
    // A replacement peer can open before the previous peer reports a close.
    const approved = connected && previous.status === "approved";
    const device = { ...previous, connected: approved, ready: approved && params.ready !== false };
    this.devices.set(device.deviceId, device);
    this.emitStatus();
    if (device.connected) this.reportLiveScriptureUsage([device]);
  }

  onStatusChanged(params) {
    const state = params?.state;
    const message = typeof params?.message === "string" ? params.message.slice(0, 200) : "";
    if (state === "degraded" && this.state === "on") {
      this.degraded = true;
      this.message = message;
      this.emitStatus();
    } else if (state === "running" && this.state === "on") {
      if (this.degraded || message) {
        this.degraded = false;
        this.message = message || this.baseMessage;
        this.emitStatus();
      }
    } else if (state === "error" && this.state === "on") {
      this.failRendererRequests();
      this.degraded = false;
      this.message = message || "Remote access stopped.";
      this.state = "error";
      this.emitStatus();
    } else if (state === "stopped" && this.state === "error") {
      void this.serialize(async () => {
        if (this.state === "error" && !this.closed) await this.client.stop().catch(() => {});
      });
    }
  }

  // ---- Supervision -----------------------------------------------------------

  handleSidecarExit({ expected, exited }) {
    this.sidecarExit = exited;
    if (expected || this.closed || (this.state !== "on" && this.state !== "starting")) return;
    this.startupEvents = null;
    this.failRendererRequests();
    this.devices.clear();
    if (this.state === "on" && this.now() - this.startedAt > HEALTHY_UPTIME_MS) this.restartAttempts = 0;
    if (this.restartAttempts >= this.maxRestarts) {
      this.state = "error";
      this.message = "Remote access stopped unexpectedly. Turn it on again to retry.";
      this.emitStatus();
      return;
    }
    const delay = this.restartBaseMs * 2 ** this.restartAttempts;
    this.restartAttempts += 1;
    this.state = "starting";
    this.message = "Restarting remote access…";
    this.emitStatus();
    this.restartTimer = this.setTimer(() => {
      this.restartTimer = null;
      void this.serialize(async () => {
        if (this.closed || this.state !== "starting") return;
        try {
          const resumed = await this.startSession();
          if (resumed === false && !this.baseMessage) {
            this.baseMessage = "Remote access restarted. Phones must scan the new link.";
            if (!this.degraded) this.message = this.baseMessage;
          }
        } catch (error) {
          this.state = "error";
          this.message = friendlyMessage(error, "Remote access could not restart.");
          await this.client.stop().catch(() => {});
        }
        this.emitStatus();
      });
    }, delay);
  }

  cancelRestart() {
    if (this.restartTimer) {
      this.clearTimer(this.restartTimer);
      this.restartTimer = null;
    }
  }

  /** Permanent shutdown for app quit. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.startupEvents = null;
    this.pairing = { url: "", expiresAt: 0 };
    this.devices.clear();
    this.locallyRevoked.clear();
    this.state = "off";
    this.message = "";
    this.baseMessage = "";
    this.degraded = false;
    this.tracker = new RemoteStateTracker();
    this.liveScriptureUsage = null;
    this.bibleUsage.clear();
    this.thumbnails?.clear?.();
    this.cancelRestart();
    this.failRendererRequests();
    return this.client.close();
  }
}

function friendlyMessage(error, fallback) {
  const text = String(error?.message || "");
  // Sidecar errors are written for operators; transport errors are not.
  if (error instanceof RemoteRpcError && text) return text.slice(0, 200);
  if (/not found/i.test(text)) return "The remote component is missing from this installation.";
  return fallback;
}

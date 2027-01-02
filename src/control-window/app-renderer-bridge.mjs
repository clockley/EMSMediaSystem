/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import {
  collectScheduleEmsMediaPaths, configureEmsMediaUrls, seedEmsMediaUrls,
} from "../shared/app-media-utils.mjs";
import { installEmsMediaCrossOriginPolicy } from "../shared/ems-media-url.mjs";
import {
  mediaQueue,
} from "./app-schedule-state.mjs";

export let bibleAPI;
export let songsAPI;
export let slidesAPI;
export let attachCubicWaveShaper;
let prewarmEmsMediaPaths;
export let timeRemaining;

export let send;
export let invoke;
export let on;
export let getPathForFile;

export async function waitForPreloadBridge(maxWaitTime = 30000) {
  const bridgeStartTime = Date.now();
  while (
    !window.electron ||
    !window.electron.ipcRenderer ||
    !window.windowControls
  ) {
    if (Date.now() - bridgeStartTime > maxWaitTime) {
      throw new Error("Timeout waiting for preload context");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export function attachElectronBridge() {
  const electron = window.electron;
  if (
    !electron ||
    !electron.ipcRenderer ||
    !electron.webUtils ||
    typeof electron.attachCubicWaveShaper !== "function"
  ) {
    throw new Error("Electron preload bridge is incomplete");
  }
  const ipcRenderer = electron.ipcRenderer;
  bibleAPI = electron.bibleAPI;
  songsAPI = electron.songsAPI;
  slidesAPI = electron.slidesAPI;
  attachCubicWaveShaper = electron.attachCubicWaveShaper;
  prewarmEmsMediaPaths =
    typeof electron.prewarmEmsMediaPaths === "function"
      ? electron.prewarmEmsMediaPaths
      : null;
  timeRemaining = electron.timeRemaining;

  send = ipcRenderer.send;
  invoke = ipcRenderer.invoke;
  on = ipcRenderer.on;
  getPathForFile = electron.webUtils.getPathForFile;

  // Local MP4/M4V/MOV clips load through ems-media:// so the main process can
  // repair seek tables Chromium would otherwise freeze on. The policy keeps
  // those cross-origin loads CORS-approved for Web Audio and captureStream.
  installEmsMediaCrossOriginPolicy(window);
  configureEmsMediaUrls(electron.emsMediaUrlForPath);
  globalThis.invoke = invoke;
}

export async function prewarmScheduleMediaPaths(items = mediaQueue, options = {}) {
  if (typeof prewarmEmsMediaPaths !== "function") return [];
  const candidates = collectScheduleEmsMediaPaths(items, options);
  if (candidates.length === 0) return [];
  try {
    const pairs = await prewarmEmsMediaPaths(candidates);
    if (Array.isArray(pairs) && pairs.length > 0) {
      seedEmsMediaUrls(pairs);
    }
    return Array.isArray(pairs) ? pairs : [];
  } catch (err) {
    console.error("Failed to prewarm schedule ems-media paths:", err);
    return [];
  }
}

/**
 * Playback tracing: when enabled, the control renderer forwards timestamped
 * transition traces to the main-process terminal (visible where `yarn start`
 * runs). Enable at runtime with
 * `localStorage.setItem("emsDebugPlayback", "1")` then reload, or set it before
 * launch. This is a diagnostics aid for the queue advance / loop / preview
 * sync race that only manifests on slower machines.
 */
export let playbackTraceEnabled = false;
try {
  playbackTraceEnabled =
    globalThis.localStorage?.getItem("emsDebugPlayback") === "1";
} catch {}

export function tracePlayback(...parts) {
  if (!playbackTraceEnabled) return;
  const line =
    "[app +" +
    Math.round(performance.now()) +
    "ms] " +
    parts
      .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
      .join(" ");
  try {
    send?.("playback-trace", line);
  } catch {}
  try {
    console.debug(line);
  } catch {}
}

export async function showRendererConfirm(message, options = {}) {
  const result = await invoke("show-renderer-message-box", {
    type: options.type || "question",
    title: options.title || "Confirm action",
    message: String(message || "Are you sure?"),
    detail: options.detail || "",
    buttons: [options.cancelLabel || "Cancel", options.confirmLabel || "Continue"],
    defaultId: options.defaultId === 1 ? 1 : 0,
    cancelId: 0,
  });
  return result?.response === 1;
}

export async function showRendererAlert(message, options = {}) {
  await invoke("show-renderer-message-box", {
    type: options.type || "info",
    title: options.title || "EMS Media System",
    message: String(message || "EMS Media System"),
    detail: options.detail || "",
    buttons: [options.buttonLabel || "OK"],
    defaultId: 0,
    cancelId: 0,
  });
}

export function showRendererPrompt(message, initialValue = "", options = {}) {
  return new Promise((resolve) => {
    const dialogElement = document.createElement("dialog");
    dialogElement.className = "adw-dialog renderer-prompt-dialog";
    dialogElement.setAttribute("aria-label", options.title || "Enter text");

    const form = document.createElement("form");
    form.method = "dialog";
    form.className = "renderer-prompt-dialog__form";
    const title = document.createElement("h2");
    title.textContent = options.title || "Enter text";
    const label = document.createElement("label");
    label.className = "renderer-prompt-dialog__label";
    label.textContent = String(message || "Enter a value");
    const input = document.createElement("input");
    input.className = "renderer-prompt-dialog__input";
    input.type = "text";
    input.value = String(initialValue || "");
    input.maxLength = Number.isInteger(options.maxLength) ? options.maxLength : 200;
    input.required = options.required !== false;
    label.appendChild(input);
    const actions = document.createElement("div");
    actions.className = "renderer-prompt-dialog__actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = options.cancelLabel || "Cancel";
    cancel.addEventListener("click", () => dialogElement.close("cancel"));
    const accept = document.createElement("button");
    accept.type = "submit";
    accept.value = "accept";
    accept.className = "suggested-action";
    accept.textContent = options.confirmLabel || "Save";
    actions.append(cancel, accept);
    form.append(title, label, actions);
    dialogElement.appendChild(form);
    document.body.appendChild(dialogElement);
    dialogElement.addEventListener("close", () => {
      const value = dialogElement.returnValue === "accept" ? input.value : null;
      dialogElement.remove();
      resolve(value);
    }, { once: true });
    dialogElement.showModal();
    input.focus();
    input.select();
  });
}

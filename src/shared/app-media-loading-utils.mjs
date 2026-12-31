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
import { classifyQueueMediaType } from "./app-media-utils.mjs";

export const HAVE_NOTHING = 0;
export const HAVE_METADATA = 1;
export const WAIT_FOR_METADATA_TIMEOUT_MS = 4000;
const NETWORK_EMPTY = 0;
const NETWORK_IDLE = 1;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

function mediaMetadataError(mediaEl, fallbackMessage) {
  const mediaError = mediaEl?.error;
  if (!mediaError) return new Error(fallbackMessage);
  const code = Number.isFinite(mediaError.code) ? ` (code ${mediaError.code})` : "";
  const message =
    typeof mediaError.message === "string" && mediaError.message.length > 0
      ? `: ${mediaError.message}`
      : "";
  const audioLoadFailed = mediaError.code === MEDIA_ERR_SRC_NOT_SUPPORTED &&
    /^file:\/\//i.test(mediaEl.src) && classifyQueueMediaType(mediaEl.src) === "audio";
  const unsupportedEncoding = /DEMUXER_ERROR_NO_SUPPORTED_STREAMS/.test(message);
  let detail = `${fallbackMessage}${code}${message}`;
  if (audioLoadFailed) {
    detail = unsupportedEncoding
      ? "Unsupported audio encoding. Try a PCM WAV or AAC M4A copy."
      : "Could not open the audio file (code 4). Check that the file is available and playable on this computer.";
  }
  const error = new Error(detail);
  error.name = "MediaMetadataError";
  error.mediaErrorCode = mediaError.code;
  error.mediaErrorMessage = mediaError.message;
  error.retryable = audioLoadFailed && !unsupportedEncoding;
  return error;
}

export function waitForLoadedMetadata(mediaEl, isCurrent) {
  if (!mediaEl?.src) {
    return Promise.reject(new Error("Invalid media element source."));
  }
  return waitForMetadata(mediaEl, { isCurrent });
}

export function waitForMetadata(mediaEl, callbacks = {}) {
  const { isLiveStream, isImg, isCurrent, onResolved, onRejected } = callbacks;
  const source = mediaEl?.src;
  const ownsSource = () => mediaEl?.src === source && (!isCurrent || isCurrent());

  return new Promise((resolve, reject) => {
    let settled = false;
    let retryError = null;
    let timer = null;

    const cleanup = () => {
      settled = true;
      if (timer === null) return;
      window.clearTimeout(timer);
      mediaEl.removeEventListener("loadedmetadata", onMetadata);
      mediaEl.removeEventListener("canplaythrough", onMetadata);
      mediaEl.removeEventListener("error", onError);
      mediaEl.removeEventListener("emptied", checkOwner);
    };
    // The same element can be reassigned while the previous load is pending.
    // Neither completion callback may update playback state for the next cue.
    const checkOwner = () => {
      if (settled) return false;
      if (ownsSource()) return true;
      cleanup();
      resolve(false);
      return false;
    };
    const onMetadata = (event = {}) => {
      if (!checkOwner()) return;
      cleanup();
      try {
        if (onResolved) onResolved(event, resolve, mediaEl);
        else resolve();
      } catch (error) {
        reject(error);
      }
    };
    const finishError = (event, error) => {
      if (!checkOwner()) return;
      cleanup();
      try {
        onRejected?.(event, error, mediaEl);
      } catch (callbackError) {
        reject(callbackError);
        return;
      }
      reject(error);
    };
    const load = () => {
      try {
        mediaEl.load();
      } catch (error) {
        finishError({}, error);
      }
    };
    const onError = (event) => {
      if (!checkOwner()) return;
      // Chromium can report a failed first local read as MEDIA_ERR_SRC_NOT_SUPPORTED.
      // Reopen the same versioned file once, never a different or remote source.
      const error = mediaMetadataError(mediaEl, "Failed to load media metadata");
      if (!retryError && error.retryable) {
        retryError = error;
        load();
        return;
      }
      finishError(event, error);
    };

    if (!source || isLiveStream?.(source) || isImg?.(source)) {
      finishError({}, new Error("Invalid source or live stream."));
      return;
    }
    if (!checkOwner()) return;
    if (mediaEl.readyState >= HAVE_METADATA && !mediaEl.error) {
      onMetadata();
      return;
    }

    mediaEl.addEventListener("loadedmetadata", onMetadata);
    mediaEl.addEventListener("canplaythrough", onMetadata);
    mediaEl.addEventListener("error", onError);
    mediaEl.addEventListener("emptied", checkOwner);
    timer = window.setTimeout(() => {
      if (retryError && mediaEl.readyState < HAVE_METADATA) finishError({}, retryError);
      else onMetadata();
    }, WAIT_FOR_METADATA_TIMEOUT_MS);
    // Chromium reports NETWORK_NO_SOURCE during source selection immediately
    // after assigning src. Let that selection or an in-flight read continue.
    const idle = mediaEl.networkState === NETWORK_EMPTY || mediaEl.networkState === NETWORK_IDLE;
    if (mediaEl.error || (mediaEl.readyState === HAVE_NOTHING && (idle || mediaEl.preload === "none"))) {
      load();
    }
  });
}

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
  DEFAULT_ITEM_SLIDE_TRANSITION, DEFAULT_SLIDE_TRANSITION,
  DEFAULT_SLIDE_TRANSITION_DURATION_MS, escapeHtml, SLIDE_TRANSITION_EFFECT_LABELS,
  SLIDE_TRANSITION_INHERIT, SLIDE_TRANSITION_NONE, slideTransitionForPlayback,
  slideTransitionLabel, slideTransitionOverrideSnapshot,
} from "../shared/app-media-utils.mjs";
import { createMediaWatchIdentityRegistry } from "../shared/media-watch-identity.mjs";
import { itemThemeForRole } from "../shared/theme-item-overrides.mjs";
import { resolveThemeForTarget } from "../shared/theme-resolver.mjs";
import { isQueueItemBible, queueIndexInRange } from "./app-queue-items.mjs";
import { invoke } from "./app-renderer-bridge.mjs";
import {
  mediaQueue,
} from "./app-schedule-state.mjs";

let globalSlideTransitionState = { ...DEFAULT_SLIDE_TRANSITION };

const scheduleItemThemeIdentity = createMediaWatchIdentityRegistry();

function resolvedThemeForItem(item, contentKind, outputRole, outputSize) {
  const selected = itemThemeForRole(item, outputRole);
  const theme = selected.theme || appliedPresentationTheme;
  if (!theme) return null;
  return resolveThemeForTarget({
    theme,
    contentKind,
    outputRole,
    outputSize,
    itemOverrides: selected.itemOverrides,
  });
}

// Committed theme and project theme bindings. This module is the only writer.
export let appliedPresentationTheme = null;
export let projectThemeDefaults = null;

export function setPresentationThemeState(patch) {
  if (Object.hasOwn(patch, "appliedPresentationTheme")) appliedPresentationTheme = patch.appliedPresentationTheme;
  if (Object.hasOwn(patch, "projectThemeDefaults")) projectThemeDefaults = patch.projectThemeDefaults;
}

// Restores whatever theme was last applied in Theme Manager so audience and
// lower-third output stay themed correctly after an app restart, instead of
// silently reverting to the unthemed default until the operator re-applies.
async function loadActiveThemeFromSettings() {
  try {
    const result = await invoke("themes:getActiveTheme");
    if (result?.theme) {
      setPresentationThemeState({
        appliedPresentationTheme: result.theme,
        projectThemeDefaults: projectThemeDefaults || {
          schema: "ems.project-themes.v1",
          bindings: { song: result.theme.id, scripture: result.theme.id, text: result.theme.id, lowerThird: result.theme.id },
          snapshots: { [result.theme.id]: { theme: result.theme } },
        },
      });
    }
  } catch (err) {
    console.error("Failed to load active theme:", err);
  }
}

function normalizeItemSlideTransitionOverride(transition) {
  return slideTransitionOverrideSnapshot(transition);
}

function slideTransitionPayloadForQueueItem(item) {
  return slideTransitionForPlayback(item?.transition, globalSlideTransitionState);
}

function slideTransitionBadgeMarkup(item) {
  const override = normalizeItemSlideTransitionOverride(item?.transition);
  if (!override) return "";
  const label = slideTransitionLabel(override);
  const duration = Number.isFinite(override.durationMs) ? override.durationMs : DEFAULT_SLIDE_TRANSITION_DURATION_MS;
  return `<span class="state-badge state-badge--transition" title="Slide transition override">${escapeHtml(label)} ${duration}ms</span>`;
}

async function openThemeManagerForQueueItem(index, outputRole = "audience", expectedItem = mediaQueue[index]) {
  const resolvedIndex = expectedItem ? mediaQueue.indexOf(expectedItem) : index;
  if (!queueIndexInRange(resolvedIndex)) return;
  const item = mediaQueue[resolvedIndex];
  const contentKind = isQueueItemBible(item) ? "scripture" : item.type === "song" || item.type === "deck" ? "song" : null;
  if (!contentKind) return;
  const queueItemId = scheduleItemThemeIdentity.idFor(item);
  await invoke("open-theme-manager-window", {
    scope: "item",
    queueItemId,
    queueIndex: resolvedIndex,
    contentKind,
    outputRole,
  });
}

function resolveThemedQueueItemIndex(payload) {
  const targetId =
    typeof payload?.queueItemId === "string" ? payload.queueItemId.trim() : "";
  if (targetId) {
    return mediaQueue.findIndex((item) =>
      scheduleItemThemeIdentity.matches(item, targetId),
    );
  }
  return Number.isInteger(payload?.queueIndex) && queueIndexInRange(payload.queueIndex)
    ? payload.queueIndex
    : -1;
}

const GLOBAL_SLIDE_TRANSITION_STORAGE_KEY = "ems.slideTransition.global";

function readSlideTransitionControls(effectId, durationId, { allowInherit = false } = {}) {
  const effectEl = document.getElementById(effectId);
  const durationEl = document.getElementById(durationId);
  if (allowInherit && !effectEl) {
    return { ...DEFAULT_ITEM_SLIDE_TRANSITION };
  }
  const transition = slideTransitionForPlayback(
    {
      effect: effectEl?.value || (allowInherit ? SLIDE_TRANSITION_INHERIT : SLIDE_TRANSITION_NONE),
      durationMs: durationEl?.value,
    },
    DEFAULT_SLIDE_TRANSITION,
  );
  if (allowInherit && effectEl?.value === SLIDE_TRANSITION_INHERIT) {
    return {
      effect: SLIDE_TRANSITION_INHERIT,
      durationMs: transition.durationMs,
    };
  }
  return transition;
}

function syncSlideTransitionControls(effectId, durationId, transition, { allowInherit = false } = {}) {
  const effectEl = document.getElementById(effectId);
  const durationEl = document.getElementById(durationId);
  if (!effectEl && !durationEl) return;
  const normalized =
    allowInherit && !normalizeItemSlideTransitionOverride(transition)
      ? DEFAULT_ITEM_SLIDE_TRANSITION
      : slideTransitionForPlayback(transition, DEFAULT_SLIDE_TRANSITION);
  if (effectEl) {
    if (!effectEl.options.length) {
      for (const [value, label] of Object.entries(SLIDE_TRANSITION_EFFECT_LABELS)) {
        if (allowInherit || value !== SLIDE_TRANSITION_INHERIT) effectEl.add(new Option(label, value));
      }
    }
    effectEl.value =
      allowInherit && normalized.effect === SLIDE_TRANSITION_INHERIT
        ? SLIDE_TRANSITION_INHERIT
        : normalized.effect || SLIDE_TRANSITION_NONE;
  }
  if (durationEl) {
    durationEl.value = String(
      Number.isFinite(normalized.durationMs)
        ? normalized.durationMs
        : DEFAULT_SLIDE_TRANSITION_DURATION_MS,
    );
  }
}

function loadGlobalSlideTransitionState() {
  try {
    const raw = window.localStorage?.getItem(GLOBAL_SLIDE_TRANSITION_STORAGE_KEY);
    if (raw) {
      globalSlideTransitionState = slideTransitionForPlayback(
        JSON.parse(raw),
        DEFAULT_SLIDE_TRANSITION,
      );
    }
  } catch {
    globalSlideTransitionState = { ...DEFAULT_SLIDE_TRANSITION };
  }
}

function persistGlobalSlideTransitionState() {
  try {
    window.localStorage?.setItem(
      GLOBAL_SLIDE_TRANSITION_STORAGE_KEY,
      JSON.stringify(globalSlideTransitionState),
    );
  } catch {
    /* UI-only preference; ignore storage failures. */
  }
}

function syncGlobalSlideTransitionControls() {
  syncSlideTransitionControls(
    "globalSlideTransitionEffect",
    "globalSlideTransitionDuration",
    globalSlideTransitionState,
  );
}

function installGlobalSlideTransitionControls() {
  const effectEl = document.getElementById("globalSlideTransitionEffect");
  const durationEl = document.getElementById("globalSlideTransitionDuration");
  if (!effectEl || !durationEl || effectEl.dataset.slideTransitionBound === "1") return;
  effectEl.dataset.slideTransitionBound = "1";
  loadGlobalSlideTransitionState();
  syncGlobalSlideTransitionControls();
  const handleChange = () => {
    globalSlideTransitionState = readSlideTransitionControls(
      "globalSlideTransitionEffect",
      "globalSlideTransitionDuration",
    );
    persistGlobalSlideTransitionState();
  };
  effectEl.addEventListener("change", handleChange);
  durationEl.addEventListener("input", handleChange);
  durationEl.addEventListener("change", handleChange);
}

export {
  installGlobalSlideTransitionControls, loadActiveThemeFromSettings,
  normalizeItemSlideTransitionOverride, openThemeManagerForQueueItem,
  readSlideTransitionControls, resolvedThemeForItem, resolveThemedQueueItemIndex,
  slideTransitionBadgeMarkup, slideTransitionPayloadForQueueItem, syncSlideTransitionControls,
};

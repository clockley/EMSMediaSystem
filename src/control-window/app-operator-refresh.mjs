import { updateOutputHoldButtonStates } from "../shared/app-output-hold.mjs";
import { isPlaying, presentationStartInProgress } from "./app-playback-state.mjs";
import { audioOnlyFile } from "./app-preview-state.mjs";
import { renderQueue } from "./app-schedule-view.mjs";

let hooks = null;

export function configureOperatorRefresh(options) {
  hooks = options;
}

function hook(name) {
  const fn = hooks?.[name];
  if (typeof fn !== "function") throw new Error("configureOperatorRefresh: missing hook " + name);
  return fn;
}

export function updateDynUI() {
  hook("setMediaCountdownText")("");
  const playButton = document.getElementById("mediaWindowPlayButton");
  if (playButton) {
    // The button now wraps an icon + label; write only into the label span
    // so the SVG glyphs survive each state change. The `data-playing`
    // attribute drives which icon (▶ vs ■) is visible via CSS.
    playButton.title = isPlaying ? "Stop the presentation" : "Take the selected item live";
    playButton.dataset.playing = isPlaying ? "true" : "false";
    playButton.disabled = presentationStartInProgress;
    playButton.setAttribute(
      "aria-busy",
      presentationStartInProgress ? "true" : "false",
    );
    const label = document.getElementById("mediaWindowPlayButtonLabel");
    if (label) {
      label.textContent = isPlaying ? "Stop" : audioOnlyFile ? "Play Live" : "Take Live";
    } else {
      playButton.textContent = isPlaying ? "Stop" : "Take Live";
    }
  }
  hook("updateClearLiveTextButtonState")();
  updateOutputHoldButtonStates();
  hook("syncBibleOperatorPreviewState")();
  hook("syncSongOperatorPreviewState")();

  document.querySelectorAll("#dspSelct, #dspSelctStreams").forEach((sel) => {
    sel.disabled = isPlaying && audioOnlyFile;
  });
  // Presentation status and queue badges (Live / Cued) mirror `isPlaying`
  // and related flags. Keep them in sync at one choke point so callers
  // don't have to remember to refresh the sidebar after flipping playback
  // state — e.g. `playCurrentQueueItem` calls `renderQueue` while
  // `isPlaying` is still false, then sets it true, then `updateDynUI`.
  // Without this, a one-file queue stayed at "Nothing live" forever and
  // the Live / Cued pills never appeared because no later path called
  // `renderQueue` again.
  hook("syncMediaLoopState")({ notify: false });
  renderQueue();
}

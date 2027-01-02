import assert from "node:assert/strict";
import test from "node:test";
import { createAlertState, prepareAlert, showAlert } from "../src/shared/alert-state.mjs";
import { PIDController } from "../src/shared/app-controls-utils.mjs";
import {
  applyOutputHoldPreferences,
  configureOutputHold,
  getAudienceHoldMode,
  getAudienceHoldRevision,
  OUTPUT_HOLD_LOGO,
  resetAudienceOutputHold,
  setAudienceHoldMode,
  toggleLogoHold,
} from "../src/shared/app-output-hold.mjs";
import { FadeOut } from "../src/shared/audioFx.mjs";
import { adjacentBibleVerseEntry } from "../src/shared/bible-verse-navigation.mjs";
import { StdioRpcClient } from "../src/main-process/stdio_rpc_client.mjs";

test("prepareAlert produces unique IDs within the same millisecond", () => {
  const first = prepareAlert({ message: "First" }, 1000);
  const second = prepareAlert({ message: "Second" }, 1000);
  assert.notEqual(first.id, second.id);
  const state = showAlert(showAlert(createAlertState(), first, 1000), second, 1000);
  assert.equal(state.queue.length, 1);
});

test("PIDController resets playbackRate, integral, and lastUpdateTime on maxTimeGap hard seek", () => {
  const video = { currentTime: 10, playbackRate: 1.08, paused: false, seeking: false, muted: false };
  const pid = new PIDController(video, { maxTimeGap: 1000, hardSeekThreshold: 2 });
  pid.integral = 42;
  pid.isFirstAdjustment = false;
  pid.lastWallTime = Date.now() - 5000;
  pid.lastUpdateTime = performance.now() - 5000;
  pid.adjustPlaybackRate(15);
  assert.equal(video.currentTime, 15);
  assert.equal(video.playbackRate, 1.0);
  assert.equal(pid.integral, 0);
  assert.equal(pid.lastTimeDifference, 0);
});

test("adjacentBibleVerseEntry preserves verseEnd ranges on combined-verse rows", async () => {
  const entry = {
    version: "TEST",
    book: "John",
    chapter: 3,
    verse: 24,
    selectedVerses: [24],
    attribution: { abbreviation: "TEST" },
  };
  const api = {
    getBookMetadata: async () => ({
      version: "TEST",
      books: [{ name: "John", abbreviation: "Jn", chapters: 3 }],
    }),
    getText: async () => ({
      verseRows: [
        { verseNumber: 24, text: "Verse 24" },
        { verseNumber: 25, verseEnd: 26, text: "Verses 25-26" },
      ],
    }),
  };
  const next = await adjacentBibleVerseEntry(entry, 1, api);
  assert.equal(next.verse, 25);
  assert.equal(next.verseEnd, 26);
  assert.equal(next.reference, "John 3:25-26");
  assert.equal(next.verseSelector, "25-26");
  assert.deepEqual(next.selectedVerses, [25, 26]);
});

test("FadeOut finalizes cleanly when initialVolume is zero or duration is non-finite", () => {
  const prevMedia = globalThis.HTMLMediaElement;
  class FakeMediaElement {
    constructor() {
      this.volume = 0;
      this.duration = Number.POSITIVE_INFINITY;
      this.currentTime = 5;
      this.style = { opacity: 0.5 };
      this.paused = false;
      this.events = [];
    }
    pause() { this.paused = true; }
    dispatchEvent(evt) { this.events.push(evt.type); }
  }
  globalThis.HTMLMediaElement = FakeMediaElement;
  try {
    const mediaEl = new FakeMediaElement();
    const fader = new FadeOut({ duration: 0.1, interval: 10 });
    fader.attach(mediaEl);
    let completed = false;
    fader.fade(mediaEl, () => { completed = true; });
    assert.equal(mediaEl.paused, true);
    assert.equal(mediaEl.currentTime, 5);
    assert.equal(mediaEl.style.opacity, 1);
    assert.deepEqual(mediaEl.events, ["ended"]);
    assert.equal(completed, true);
  } finally {
    if (prevMedia === undefined) delete globalThis.HTMLMediaElement;
    else globalThis.HTMLMediaElement = prevMedia;
  }
});

test("toggleLogoHold ignores overlapping calls and tracks hold revisions", async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: () => null, querySelectorAll: () => [] };
  try {
    let starts = 0;
    let releaseStart;
    configureOutputHold({
      isActiveMediaWindow: () => false,
      showGnomeToast() {},
      send() {},
      pathToMediaUrl: (p) => `file://${p}`,
      getTransition: () => ({ effect: "cut", durationMs: 0 }),
      startLogoHoldPresentation: () => {
        starts += 1;
        return new Promise((resolve) => { releaseStart = resolve; });
      },
    });
    applyOutputHoldPreferences({ logoPath: "/logo.png", logoBackground: "#000000", logoFit: "contain" });
    resetAudienceOutputHold({ quiet: true, sendToAudience: false });
    const before = getAudienceHoldRevision();
    const first = toggleLogoHold();
    const second = await toggleLogoHold();
    assert.equal(second, false);
    assert.equal(starts, 1);
    releaseStart(true);
    assert.equal(await first, true);
    assert.ok(getAudienceHoldRevision() > before);
    assert.equal(setAudienceHoldMode(OUTPUT_HOLD_LOGO, { quiet: true }), false);
    const resume = Promise.withResolvers();
    configureOutputHold({ onLogoHoldDeactivated: () => resume.promise });
    const releasing = toggleLogoHold();
    setAudienceHoldMode("black", { quiet: true });
    resume.resolve();
    assert.equal(await releasing, false);
    assert.equal(getAudienceHoldMode(), "black");
    resetAudienceOutputHold({ quiet: true, sendToAudience: false });
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("StdioRpcClient.request rejects cleanly without timer leak when session is null", async () => {
  const client = new StdioRpcClient({ binaryPath: "/nonexistent", label: "test-rpc" });
  await assert.rejects(() => client.request(null, "ping", []), /unavailable/);
});

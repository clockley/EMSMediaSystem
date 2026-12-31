import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { waitForLoadedMetadata, waitForMetadata } from "../src/shared/app-media-loading-utils.mjs";
import { pathToMediaUrl } from "../src/shared/app-media-utils.mjs";

function mediaHarness(t, src) {
  const timers = new Set();
  const previous = globalThis.window;
  globalThis.window = {
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
  };
  const el = Object.assign(new EventTarget(), {
    src, readyState: 0, networkState: 2, error: null, loads: [],
    load() {
      this.loads.push(this.src);
      this.error = null;
      this.dispatchEvent(new Event("emptied"));
    },
    fail(code = 4, message = "MEDIA_ELEMENT_ERROR: Format error") {
      this.error = { code, message };
      this.dispatchEvent(new Event("error"));
    },
    complete() {
      this.readyState = 1;
      this.dispatchEvent(new Event("loadedmetadata"));
    },
  });
  t.after(() => {
    globalThis.window = previous;
    assert.equal(timers.size, 0);
    for (const event of ["loadedmetadata", "canplaythrough", "error", "emptied"]) {
      assert.equal(getEventListeners(el, event).length, 0, event);
    }
  });
  return { el, timers };
}

for (const path of [String.raw`C:\Media\Track #1.WAV`, "/music/100% ready.m4a"]) {
  test(`a local audio format error retries the same file revision once for ${path}`, async t => {
    const url = pathToMediaUrl(path, "pinned");
    const { el } = mediaHarness(t, url);
    let completed = 0;
    const pending = waitForMetadata(el, {
      onResolved(event, resolve, media) { completed++; resolve(media); },
      onRejected: assert.fail,
    });
    assert.deepEqual(el.loads, [], "a read in progress should not be restarted");
    el.fail();
    assert.deepEqual(el.loads, [url]);
    el.complete();
    assert.equal(await pending, el);
    assert.equal(completed, 1);
  });
}

test("a persistent local audio error is reported once and never loops", async t => {
  const { el } = mediaHarness(t, "file:///music/track.m4a");
  let rejected = 0;
  const pending = waitForMetadata(el, { onRejected() { rejected++; } });
  el.fail();
  el.fail();
  el.fail();
  await assert.rejects(pending, { name: "MediaMetadataError", mediaErrorCode: 4 });
  assert.equal(rejected, 1);
  assert.equal(el.loads.length, 1);
});

test("a timed-out retry cannot report success after a format error", async t => {
  const { el, timers } = mediaHarness(t, "file:///music/track.wav");
  const pending = waitForLoadedMetadata(el);
  el.fail();
  [...timers][0]();
  await assert.rejects(pending, { mediaErrorCode: 4, mediaErrorMessage: "MEDIA_ELEMENT_ERROR: Format error" });
});

test("unsupported audio streams provide a conversion hint without retrying", async t => {
  const { el } = mediaHarness(t, "file:///music/track.m4a");
  const pending = waitForLoadedMetadata(el);
  el.fail(4, "PipelineStatus::DEMUXER_ERROR_NO_SUPPORTED_STREAMS");
  await assert.rejects(pending, /PCM WAV or AAC M4A/);
  assert.deepEqual(el.loads, []);
});

for (const [src, code] of [["https://example.org/live.m4a", 4], ["file:///clip.wav", 3], ["file:///clip.mp4", 4]]) {
  test(`metadata errors propagate without retry for ${src} code ${code}`, async t => {
    const { el } = mediaHarness(t, src);
    const pending = waitForLoadedMetadata(el);
    el.fail(code);
    await assert.rejects(pending, { name: "MediaMetadataError", mediaErrorCode: code });
    assert.deepEqual(el.loads, []);
  });
}

for (const event of ["error", "loadedmetadata", "emptied", "timeout"]) {
  test(`a superseded preview ignores ${event} and cannot reload the next cue`, async t => {
    const { el, timers } = mediaHarness(t, "file:///music/track.wav?v=1");
    let current = true;
    const pending = waitForMetadata(el, {
      isCurrent: () => current, onResolved: assert.fail, onRejected: assert.fail,
    });
    if (event === "emptied") el.src = "file:///music/track.wav?v=2";
    else current = false;
    if (event === "timeout") [...timers][0]();
    else if (event === "error") el.fail();
    else el.dispatchEvent(new Event(event));
    assert.equal(await pending, false);
    assert.deepEqual(el.loads, []);
  });
}

test("metadata completes without callbacks and callback exceptions reject the wait", async t => {
  const { el } = mediaHarness(t, "file:///music/track.wav");
  const withoutCallbacks = waitForMetadata(el);
  const broken = waitForMetadata(el, { onResolved() { throw new Error("render failed"); } });
  el.complete();
  await withoutCallbacks;
  await assert.rejects(broken, /render failed/);
});

test("synchronous load events and load exceptions leave no timers behind", async t => {
  const { el } = mediaHarness(t, "file:///music/track.wav");
  el.networkState = 0;
  el.load = () => { throw new Error("load failed"); };
  await assert.rejects(waitForLoadedMetadata(el), /load failed/);
  el.load = () => el.complete();
  await waitForLoadedMetadata(el);
});

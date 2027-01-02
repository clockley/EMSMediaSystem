import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { isQueueItemImage, isQueueItemPptx } from "../src/control-window/app-queue-items.mjs";
import {
  cleanupExtractedProjectMedia,
  loadEmprojSnapshot,
  saveEmprojSnapshot,
} from "../src/main-process/emproj.mjs";

test("queue media checks recognize signed URLs and extensionless typed media", () => {
  assert.ok(isQueueItemImage({ path: "https://example.test/poster.png?token=abc" }));
  assert.ok(isQueueItemPptx({ path: "https://example.test/slides.pptx?token=abc" }));
  assert.ok(isQueueItemImage({ path: "https://example.test/artwork", type: "image" }));
  assert.equal(isQueueItemImage({ path: "https://example.test/clip.mp4?poster=x.png" }), false);
});

for (const packMedia of [false, true]) {
  test(`local playlists retain video transitions in ${packMedia ? "packed" : "working"} projects`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ems-playlist-round-trip-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const projectPath = path.join(root, "service.emproj");
    const transition = { effect: "fade", durationMs: 550 };
    const mediaQueue = ["list.m3u8", "manifest.mpd"].map(name => ({
      name, path: path.join(root, name), type: "video", transition,
    }));
    for (const item of mediaQueue) await writeFile(item.path, item.name);
    await saveEmprojSnapshot(projectPath, { mediaQueue }, {}, { packMedia });
    const snapshot = await loadEmprojSnapshot(projectPath);
    t.after(() => cleanupExtractedProjectMedia(snapshot));
    assert.equal(snapshot.mediaQueue.length, 2);
    for (const item of snapshot.mediaQueue) {
      assert.equal(item.type, "video");
      assert.deepEqual(item.transition, transition);
      assert.equal(await readFile(item.path, "utf8"), item.name);
    }
  });

  test(`network cues preserve metadata and availability in ${packMedia ? "packed" : "working"} projects`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ems-network-round-trip-"));
    const loadedSnapshots = [];
    t.after(async () => {
      for (const snapshot of loadedSnapshots) await cleanupExtractedProjectMedia(snapshot);
      await rm(root, { recursive: true, force: true });
    });
    const cues = [
      { path: "https://example.test/live", type: "video", networkSource: { kind: "stream", isLive: true } },
      { path: "https://example.test/listen", type: "audio", networkSource: { kind: "audio", isLive: false } },
      { path: "https://example.test/watch?v=abc", type: "video", networkSource: {
        kind: "video", youtubeVideoId: "abc", author: "Author", addedAt: "2026-12-12T00:00:00Z", isLive: false,
      } },
      { path: "rtsp://example.test/live", type: "video", networkSource: { kind: "stream", isLive: true } },
      { path: "https://example.test/movie.mp4", type: "video" },
      { path: "https://example.test/play?id=5", type: "video" },
      { path: "https://example.test/event", type: "video", networkSource: { kind: "auto" } },
      { path: "https://example.test/artwork", type: "image" },
      { path: "https://example.test/poster.png?token=abc", type: "image" },
      { path: "https://example.test/movie.mp4?token=abc", type: "video", networkSource: { kind: "auto" } },
      { path: "https://www.youtube.com/watch?v=abc", type: "video", networkSource: { kind: "auto" } },
      { path: "rtsp://example.test/legacy-live", type: "video" },
      { path: "rtmp://example.test/live", type: "video" },
      { path: "m3u8:playlist", type: "video" },
      { path: "mpd:manifest", type: "video" },
      { path: "https://example.test/slides.pptx?token=abc", type: "pptx", pptxSlideIndex: 2 },
      ...(packMedia ? [] : [
        { path: "blob:https://example.test/media", type: "video", networkSource: { kind: "video" } },
      ]),
    ].map((cue, index) => ({
      ...cue, id: `network-${index}`, name: `Network ${index}`, missing: false,
      transition: cue.type === "audio" ? undefined : { effect: "fade", durationMs: 550 },
    }));
    let snapshot = { mediaQueue: cues };
    for (let round = 0; round < 2; round += 1) {
      const projectPath = path.join(root, `network-${round}.emproj`);
      await saveEmprojSnapshot(projectPath, snapshot, {}, { packMedia });
      snapshot = await loadEmprojSnapshot(projectPath);
      loadedSnapshots.push(snapshot);
      assert.equal(snapshot.mediaQueue.length, cues.length);
      for (const [index, cue] of snapshot.mediaQueue.entries()) {
        assert.equal(cue.path, cues[index].path);
        assert.equal(cue.type, cues[index].type);
        assert.equal(cue.missing, false);
        assert.equal(cue.liveSource, undefined);
        assert.deepEqual(cue.networkSource, cues[index].networkSource);
        assert.deepEqual(cue.transition, cues[index].transition, cue.path);
        assert.equal(cue.pptxSlideIndex, cues[index].pptxSlideIndex ?? -1);
      }
    }
  });
}

test("packing refuses temporary blob cues and backgrounds before replacing the archive", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-blob-"));
  const url = URL.createObjectURL(new Blob(["temporary video"]));
  t.after(() => URL.revokeObjectURL(url));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dest = path.join(root, "service.emproj");
  await saveEmprojSnapshot(dest, { mediaQueue: [] }, {}, { packMedia: true });
  const previous = await readFile(dest);
  for (const snapshot of [
    { mediaQueue: [{ path: url, type: "video" }] },
    { projectScriptureText: { presentation: { backgroundPath: "  BLOB:https://example.test/asset " } } },
    { projectOutputHold: { logoPath: url } },
  ]) {
    await assert.rejects(saveEmprojSnapshot(dest, snapshot, {}, { packMedia: true }), /temporary blob URL/);
    assert.deepEqual(await readFile(dest), previous);
  }
});

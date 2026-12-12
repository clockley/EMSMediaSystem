import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cleanupExtractedProjectMedia,
  loadEmprojSnapshot,
  saveEmprojSnapshot,
} from "../src/main-process/emproj.mjs";

for (const packMedia of [false, true]) {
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
      { path: "https://example.test/movie.mp4?token=abc", type: "video", networkSource: { kind: "auto" } },
      { path: "https://www.youtube.com/watch?v=abc", type: "video", networkSource: { kind: "auto" } },
      { path: "rtsp://example.test/legacy-live", type: "video" },
    ].map((cue, index) => ({ ...cue, id: `network-${index}`, name: `Network ${index}`, missing: false }));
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
      }
    }
  });
}

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  collectScheduleEmsMediaPaths,
  configureEmsMediaUrls,
  mediaSourceAsFileUrl,
  mediaSourceAsLocalPath,
  pathToMediaUrl,
  seedEmsMediaUrls,
} from "../src/shared/app-media-utils.mjs";
import {
  createEmsMediaLruCache,
  isEmsMediaEligiblePath,
  localPathFromFileUrl,
} from "../src/shared/ems-media-url.mjs";
import {
  createEmsMediaAccessToken,
  createEmsMediaPathRegistry,
} from "../src/main-process/media-protocol.mjs";

test.afterEach(() => {
  configureEmsMediaUrls(null);
});

test("collectScheduleEmsMediaPaths extracts unique eligible clip, deck, staged, and theme video paths", () => {
  const queue = [
    { id: "section-1", type: "section", name: "Opening" },
    {
      id: "cue-video",
      type: "video",
      path: "/media/opening/welcome.mp4",
      originalPath: "/media/opening/welcome.mp4",
      liveSource: {
        mode: "linked",
        originalPath: "/media/raw/welcome-master.mov",
      },
    },
    {
      id: "cue-deck",
      type: "pptx",
      path: "file:///media/decks/sermon%20slides.pptx",
    },
    {
      id: "cue-image",
      type: "image",
      path: "/media/stills/poster.png",
    },
    {
      id: "cue-audio",
      type: "audio",
      path: "/media/audio/pad.mp3",
    },
    {
      id: "cue-stream",
      type: "stream",
      path: "https://example.com/live.mp4",
    },
    {
      id: "cue-bible",
      type: "bible",
      path: "bible://John%203:16?version=KJV",
      bible: {
        backgroundPath: "/media/loops/scripture-loop.m4v",
        lowerThirdBarBackgroundPath: "/media/loops/lower-third.mov",
      },
      itemTheme: {
        snapshot: {
          assets: [{ id: "bg1", path: "/media/loops/theme-asset.mp4" }],
          profiles: {
            scripture: {
              audience: {
                canvas: { background: { path: "/media/loops/profile-bg.mov" } },
              },
            },
          },
        },
        overrides: {
          lowerThird: {
            lowerThird: { bar: { backgroundPath: "/media/loops/lt-bar.mp4" } },
          },
        },
      },
    },
    {
      id: "cue-song",
      type: "song",
      path: "ems-song://song-1",
      songSnapshot: {
        style: { backgroundPath: "/media/loops/song-bg.mp4" },
        sections: [
          {
            slideObjects: [
              { kind: "text", background: { path: "/media/loops/object-bg.mov" } },
              { kind: "image", image: { path: "/media/stills/logo.png" } },
            ],
          },
        ],
        pageOverrides: {
          chorus: { background: { type: "video", path: "/media/loops/chorus.mp4" } },
        },
      },
    },
    {
      id: "cue-native-deck",
      type: "deck",
      path: "ems-song://deck/deck-1",
      deckSnapshot: {
        theme: { background: { path: "/media/loops/deck-theme.mp4" } },
        pages: [
          {
            background: { path: "/media/loops/deck-page.mov" },
            objects: [{ video: { path: "/media/loops/deck-obj.m4v" } }],
          },
        ],
      },
    },
  ];

  const collected = collectScheduleEmsMediaPaths(queue, {
    extraPaths: [
      "/staging/snapshots/ab12cd-welcome.mp4",
      "/media/opening/welcome.mp4",
      "/staging/snapshots/poster.jpg",
    ],
    projectThemes: {
      snapshots: {
        defaultSong: {
          theme: {
            profiles: {
              song: {
                audience: {
                  canvas: { background: { path: "/media/loops/project-theme.mp4" } },
                },
              },
            },
          },
        },
      },
    },
  });

  assert.deepEqual(collected, [
    "/media/opening/welcome.mp4",
    "/media/raw/welcome-master.mov",
    "/media/decks/sermon slides.pptx",
    "/media/loops/scripture-loop.m4v",
    "/media/loops/lower-third.mov",
    "/media/loops/theme-asset.mp4",
    "/media/loops/profile-bg.mov",
    "/media/loops/lt-bar.mp4",
    "/media/loops/song-bg.mp4",
    "/media/loops/object-bg.mov",
    "/media/loops/chorus.mp4",
    "/media/loops/deck-theme.mp4",
    "/media/loops/deck-page.mov",
    "/media/loops/deck-obj.m4v",
    "/staging/snapshots/ab12cd-welcome.mp4",
    "/media/loops/project-theme.mp4",
  ]);
});

test("seedEmsMediaUrls populates renderer URL and reverse maps so pathToMediaUrl avoids sync registration", () => {
  const registry = createEmsMediaPathRegistry({
    accessToken: createEmsMediaAccessToken(),
  });
  let syncFallbackCalls = 0;
  configureEmsMediaUrls((localPath) => {
    syncFallbackCalls += 1;
    return registry.registerPath(localPath);
  });

  const videoPath = "/media/service/announcements.mp4";
  const pptxPath = "/media/service/slides.pptx";
  const videoUrl = registry.registerPath(videoPath);
  const pptxUrl = registry.registerPath(pptxPath);

  const count = seedEmsMediaUrls([
    [videoPath, videoUrl],
    [`file://${pptxPath}`, pptxUrl],
  ]);
  assert.equal(count, 2);

  assert.equal(pathToMediaUrl(videoPath, "hash1"), `${videoUrl}?v=hash1`);
  assert.equal(pathToMediaUrl(`file://${pptxPath}`), pptxUrl);
  assert.equal(syncFallbackCalls, 0, "seeded schedule paths must not fall back to synchronous registration");
  assert.equal(mediaSourceAsLocalPath(`${videoUrl}?v=hash1`), videoPath);
  assert.equal(mediaSourceAsFileUrl(`${videoUrl}?v=hash1`), `file://${videoPath}?v=hash1`);
});

test("renderer URL caches stay bounded and keep actively used forward/reverse mappings in lockstep", () => {
  const registry = createEmsMediaPathRegistry({
    accessToken: createEmsMediaAccessToken(),
  });
  let syncFallbackCalls = 0;
  configureEmsMediaUrls((localPath) => {
    syncFallbackCalls += 1;
    return registry.registerPath(localPath);
  });

  const hotPath = "/media/hot.mp4";
  const coldPath = "/media/cold-0.mp4";
  const hotUrl = registry.registerPath(hotPath);
  const coldUrl = registry.registerPath(coldPath);
  seedEmsMediaUrls([
    [hotPath, hotUrl],
    [coldPath, coldUrl],
  ]);

  // Touch hotPath via pathToMediaUrl midway through >4096 insertions so both
  // forward and reverse LRUs promote it while coldPath gets evicted.
  const batchA = [];
  for (let i = 1; i <= 2500; i++) {
    const p = `/media/item-${i}.mp4`;
    batchA.push([p, registry.registerPath(p)]);
  }
  seedEmsMediaUrls(batchA);
  assert.equal(pathToMediaUrl(hotPath), hotUrl);
  assert.equal(syncFallbackCalls, 0);

  const batchB = [];
  for (let i = 2501; i <= 4200; i++) {
    const p = `/media/item-${i}.mp4`;
    batchB.push([p, registry.registerPath(p)]);
  }
  seedEmsMediaUrls(batchB);

  // hotPath remained MRU in both forward and reverse caches (no sync fallback, reverse map intact).
  assert.equal(pathToMediaUrl(hotPath), hotUrl);
  assert.equal(syncFallbackCalls, 0);
  assert.equal(mediaSourceAsLocalPath(hotUrl), hotPath);

  // coldPath was evicted from the bounded reverse map (returns the URL unchanged) and re-registers on lookup.
  assert.equal(mediaSourceAsLocalPath(coldUrl), coldUrl);
  assert.equal(pathToMediaUrl(coldPath), coldUrl);
  assert.equal(syncFallbackCalls, 1);
});

test("preload prewarmer deduplicates concurrent in-flight paths, returns push-cached entries, and cleans up after failures", async () => {
  const preloadSrc = await readFile(
    new URL("../src/control-window/app_preload.mjs", import.meta.url),
    "utf8",
  );
  const prewarmMatch = preloadSrc.match(/prewarmEmsMediaPaths:\s*async\s*\(filePaths\)\s*=>\s*\{[\s\S]*?\n  \},/);
  assert.ok(prewarmMatch, "app_preload exposes prewarmEmsMediaPaths");

  const registry = createEmsMediaPathRegistry({
    accessToken: createEmsMediaAccessToken(),
  });
  const emsMediaUrlCache = createEmsMediaLruCache(4096);
  const inFlightEmsMediaPrewarms = new Map();
  const invokeCalls = [];
  let invokeImpl = async (chunk) => chunk.map((p) => [p, registry.registerPath(p)]);

  const rememberEmsMediaUrl = (filePath, url) => {
    if (typeof filePath === "string" && typeof url === "string" && filePath && url) {
      emsMediaUrlCache.set(filePath, url);
    }
  };
  const cacheEmsMediaEntries = (entries) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (Array.isArray(entry)) rememberEmsMediaUrl(entry[0], entry[1]);
    }
  };

  const ipcRenderer = {
    invoke: (channel, chunk) => {
      assert.equal(channel, "ems-media-register-paths");
      invokeCalls.push(chunk);
      return invokeImpl(chunk);
    },
  };
  const api = new Function(
    "emsMediaUrlCache",
    "inFlightEmsMediaPrewarms",
    "isEmsMediaEligiblePath",
    "localPathFromFileUrl",
    "cacheEmsMediaEntries",
    "ipcRenderer",
    `return ({ ${prewarmMatch[0]} });`,
  )(
    emsMediaUrlCache,
    inFlightEmsMediaPrewarms,
    isEmsMediaEligiblePath,
    localPathFromFileUrl,
    cacheEmsMediaEntries,
    ipcRenderer,
  );

  // Seed one path as if an earlier "ems-media-registered" broadcast arrived.
  const pushedUrl = registry.registerPath("/media/pushed.mp4");
  emsMediaUrlCache.set("/media/pushed.mp4", pushedUrl);

  // Concurrent overlapping calls share a single IPC for /media/shared.mp4.
  let releaseBatch;
  const gate = new Promise((resolve) => {
    releaseBatch = resolve;
  });
  invokeImpl = async (chunk) => {
    await gate;
    return chunk.map((p) => [p, registry.registerPath(p)]);
  };

  const firstCall = api.prewarmEmsMediaPaths([
    "/media/pushed.mp4",
    "/media/shared.mp4",
    "/media/ignore.png",
  ]);
  const secondCall = api.prewarmEmsMediaPaths([
    "file:///media/shared.mp4",
    "/media/second.pptx",
  ]);

  assert.deepEqual(invokeCalls, [["/media/shared.mp4"], ["/media/second.pptx"]]);
  assert.equal(inFlightEmsMediaPrewarms.size, 2);

  releaseBatch();
  const [firstPairs, secondPairs] = await Promise.all([firstCall, secondCall]);
  assert.equal(inFlightEmsMediaPrewarms.size, 0, "in-flight map must empty after completion");
  assert.deepEqual(firstPairs, [
    ["/media/pushed.mp4", pushedUrl],
    ["/media/shared.mp4", registry.registerPath("/media/shared.mp4")],
  ]);
  assert.deepEqual(
    new Map(secondPairs),
    new Map([
      ["/media/shared.mp4", registry.registerPath("/media/shared.mp4")],
      ["/media/second.pptx", registry.registerPath("/media/second.pptx")],
    ]),
  );

  // Rejection cleans up inFlightEmsMediaPrewarms without leaking stale promises.
  invokeImpl = async () => {
    throw new Error("simulated IPC failure");
  };
  await assert.rejects(
    api.prewarmEmsMediaPaths(["/media/failing.mp4"]),
    /simulated IPC failure/,
  );
  assert.equal(inFlightEmsMediaPrewarms.size, 0, "in-flight map must empty after rejection");

  // Retry succeeds cleanly after failure.
  invokeImpl = async (chunk) => chunk.map((p) => [p, registry.registerPath(p)]);
  const retried = await api.prewarmEmsMediaPaths(["/media/failing.mp4"]);
  assert.equal(retried.length, 1);
  assert.equal(inFlightEmsMediaPrewarms.size, 0);
});

test("project/schedule load, pinning, clear-undo, and main batch registration guard against races", async () => {
  const [projectSessionSrc, rendererSrc, mainSrc] = await Promise.all([
    readFile(new URL("../src/control-window/app-project-session.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-queue-undo.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
  ]);

  assert.match(
    projectSessionSrc,
    /prewarmScheduleMediaPaths\(incomingQueue,[\s\S]*?pinQueueMediaSources\(incomingQueue,[\s\S]*?if \(projectSessionRevision !== sessionRevision\) return false;[\s\S]*?await opts\.commitOpen\(\)[\s\S]*?setSharedRendererState\(\{ mediaQueue: incomingQueue \}\)[\s\S]*?previewLoadToken: nextPreviewLoadToken\(\)/,
    "stale sessions cannot activate prepared cues and preview loads get a fresh token",
  );
  assert.match(
    projectSessionSrc,
    /if \(projectSessionRevision !== sessionRevision\) return false;[\s\S]*?if \(!opts\.pendingProject && !mediaQueue\.includes\(item\)\) continue;[\s\S]*?await prewarmScheduleMediaPaths\(pinnedTargets,\s*\{\s*extraPaths:\s*resolvedPaths\s*\}\)/,
    "pinQueueMediaSources guards sessionRevision and live queue membership across awaits",
  );
  assert.match(
    rendererSrc,
    /async function restoreQueueClearUndoSnapshot\(\)[\s\S]*?void prewarmScheduleMediaPaths\(restoredQueue,/,
    "restoreQueueClearUndoSnapshot prewarms without yielding before snapshot consumption",
  );
  assert.match(
    mainSrc,
    /ipcMain\.handle\("ems-media-register-paths"[\s\S]*?excludeSender:\s*sender/,
    "ems-media-register-paths excludes the caller from redundant push broadcast echo",
  );
});

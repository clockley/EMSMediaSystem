import { normalizedProjectBibleSelectedVerses } from "../src/control-window/app-bible-queue.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  cleanupExtractedProjectMedia, loadEmprojSnapshot, saveEmprojSnapshot,
} from "../src/main-process/emproj.mjs";
import { queueItemOriginalPathForStaging } from "../src/main-process/staging-index.mjs";
import {
  classifyQueueMediaType, collectScheduleEmsMediaPaths, isFileBackedMediaPath, isRemoteMediaPath, pathToMediaUrl,
} from "../src/shared/app-media-utils.mjs";
import {
  generateProjectGuid, normalizeProjectGuid, projectGuidFromSnapshot,
} from "../src/shared/project-guid.mjs";
import {
  normalizeProjectScriptureOverrides, overridesFromProjectScriptureText, projectScriptureTextFromOverrides,
  scriptureCueStyle,
} from "../src/shared/project-scripture.mjs";

test("project GUIDs normalize before choosing the snapshot or nested project ID", () => {
  const guid = generateProjectGuid();
  const alternate = generateProjectGuid();
  assert.equal(normalizeProjectGuid(" " + guid.toUpperCase() + " "), guid);
  assert.equal(projectGuidFromSnapshot({ projectGuid: guid, project: { guid: alternate } }), guid);
  assert.equal(projectGuidFromSnapshot({ projectGuid: "invalid", project: { guid } }), guid);
  for (const invalid of [null, 42, "", "no-id", "00000000-0000-0000-0000-000000000000"]) {
    assert.equal(normalizeProjectGuid(invalid), "");
  }
});

test("staging uses resolved paths before original paths and queue fallbacks", () => {
  const item = {
    resolvedOriginalFsPath: "/media/video.mp4",
    liveSource: { originalPath: "ems-media://token/1" },
    originalPath: "/old/video.mp4",
    path: "/staged/video.mp4",
  };
  assert.equal(queueItemOriginalPathForStaging(item), item.resolvedOriginalFsPath);
  item.resolvedOriginalFsPath = "";
  assert.equal(queueItemOriginalPathForStaging(item), item.liveSource.originalPath);
  item.liveSource.originalPath = null;
  assert.equal(queueItemOriginalPathForStaging(item), item.originalPath);
  item.originalPath = 1;
  assert.equal(queueItemOriginalPathForStaging(item), item.path);
  assert.equal(queueItemOriginalPathForStaging(null), "");
});

test("remote schemes stay URLs and local playlist filenames stay file-backed", () => {
  assert.equal(isFileBackedMediaPath("  "), false);
  for (const scheme of ["http", "HTTPS", "rtmp", "RTSP", "mpd", "m3u8", "blob"]) {
    const source = scheme + ":clip.mp4";
    assert.equal(isRemoteMediaPath(source), true);
    assert.equal(isFileBackedMediaPath(source), false);
    assert.equal(pathToMediaUrl(source), source);
    assert.deepEqual(collectScheduleEmsMediaPaths([{ path: source }]), []);
  }
  for (const local of ["C:\\clip.mp4", "/video/list.m3u8", "file:///list.mpd", "ems-media://token/1"]) {
    assert.equal(isRemoteMediaPath(local), false);
    assert.equal(isFileBackedMediaPath(local), true);
  }
  for (const virtual of ["bible://verse", "song://song", "deck://deck/page.mp4"]) {
    assert.equal(classifyQueueMediaType(virtual), virtual.split(":")[0]);
    assert.equal(pathToMediaUrl(virtual), "");
    assert.deepEqual(collectScheduleEmsMediaPaths([{ path: virtual }]), []);
    assert.equal(isRemoteMediaPath(virtual), false);
    assert.equal(isFileBackedMediaPath(virtual), false);
  }
});

test("scripture overrides preserve explicit choices and ignore invalid or empty settings", () => {
  assert.equal(projectScriptureTextFromOverrides(null), undefined);
  assert.equal(projectScriptureTextFromOverrides({ fontSize: "30", autoSplit: 0 }), undefined);
  assert.equal(projectScriptureTextFromOverrides({ autoSplit: false }).presentation.autoSplit, false);
  const overrides = overridesFromProjectScriptureText({
    presentation: { fontFamily: "", fontSize: 32, autoSplit: false, textColor: null },
    themeOverrides: {
      textContainer: { typography: {
        fontFamily: "Legacy", fontSize: 55, minFontSize: 80, autosizeMode: "invalid",
        autoSplit: true, fontColor: "#ffeeaa",
      } },
      background: { color: "#010203" },
    },
  });
  assert.deepEqual(overrides, normalizeProjectScriptureOverrides({
    fontSize: 32, minFontSize: 32, autosizeMode: "fit", autoSplit: false,
    color: "#ffeeaa", backgroundColor: "#010203",
  }));
  assert.deepEqual(overridesFromProjectScriptureText(projectScriptureTextFromOverrides(overrides)), overrides);
});

test("only a valid numeric preferred scripture size can cap the saved minimum", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-scripture-size-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = path.join(root, "service.emproj");
  const mediaQueue = [null, "", "32", undefined, 32, 66].map((fontSize, index) => ({
    id: "bible-" + index,
    type: "bible",
    path: "bible://KJV:John%203%3A16",
    bible: { version: "KJV", reference: "John 3:16", fontSize, minFontSize: 42 },
  }));
  await saveEmprojSnapshot(archive, { mediaQueue });
  const snapshot = await loadEmprojSnapshot(archive);
  t.after(() => cleanupExtractedProjectMedia(snapshot));
  assert.deepEqual(snapshot.mediaQueue.map(item => item.bible.minFontSize), [42, 42, 42, 42, 32, 42]);
});

for (const packMedia of [false, true]) {
  test("scheduled Scripture keeps its own lower third across two " + (packMedia ? "packed" : "linked") + " saves", async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ems-cue-scripture-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const backdrop = path.join(root, "audience.png");
    const bar = path.join(root, "lower.png");
    await writeFile(backdrop, "audience");
    await writeFile(bar, "lower third");
    const style = {
      lowerThirdFontFamily: "Example Font", lowerThirdFontFamilyOverride: true,
      lowerThirdFontSize: 42, lowerThirdBarBackgroundColor: "#123456", lowerThirdColor: "#dddddd",
      lowerThirdChromaKeyColor: "#ff00ff", autoSplit: false,
    };
    const workspace = await readFile(new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url), "utf8");
    const state = vm.createContext({
      normalizedProjectBibleSelectedVerses,
      scriptureCueStyle, bibleVersionValue: x => x, normalizeScriptureReference: x => x,
      resolvedBibleStyleDefaults: () => ({ lowerThirdFontSize: 60, lowerThirdBarBackgroundPath: backdrop }),
    });
    vm.runInContext(workspace.slice(workspace.indexOf("function normalizedProjectBibleVersion("),
      workspace.indexOf("function projectBibleReferenceEntryForQueueItem(")), state);
    let snapshot = {
      mediaQueue: [bar, ""].map((lowerThirdBarBackgroundPath, i) => ({
        id: "cue-" + i, type: "bible", path: "bible://KJV:John%203%3A16",
        bible: {
          version: "KJV", reference: "John 3:16", text: "transient", verseRows: [{}],
          ...style, backgroundPath: backdrop, lowerThirdBarBackgroundPath,
          lowerThirdBarBackgroundAssetId: "asset_1",
        },
      })),
    };
    for (let round = 0; round < 2; round++) {
      for (const cue of snapshot.mediaQueue) {
        cue.bible = state.projectBibleReferenceOnlyEntry(cue.bible);
        assert.equal(cue.bible.text, undefined);
        assert.equal(cue.bible.verseRows, undefined);
        assert.equal(cue.bible.lowerThirdBarBackgroundAssetId, undefined);
      }
      const archive = path.join(root, round + ".emproj");
      await saveEmprojSnapshot(archive, snapshot, {}, { packMedia });
      if (packMedia && round === 0) await Promise.all([rm(bar), rm(backdrop)]);
      const loaded = await loadEmprojSnapshot(archive);
      t.after(() => cleanupExtractedProjectMedia(loaded));
      snapshot = loaded;
      assert.equal(loaded.mediaQueue.length, 2);
      for (const { bible } of loaded.mediaQueue) {
        for (const [key, value] of Object.entries(style)) assert.equal(bible[key], value, key);
        assert.equal(await readFile(bible.backgroundPath, "utf8"), "audience");
      }
      const barPath = loaded.mediaQueue[0].bible.lowerThirdBarBackgroundPath;
      assert.equal(await readFile(barPath, "utf8"), "lower third");
      if (!packMedia) assert.equal(barPath, bar);
      assert.equal(loaded.mediaQueue[1].bible.lowerThirdBarBackgroundPath, "");
    }
  });
}

test("packed projects round-trip legacy scripture typography and both background assets", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-scripture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = path.join(root, "service.emproj");
  const backgroundPath = path.join(root, "back.png");
  const lowerThirdBarBackgroundPath = path.join(root, "bar.png");
  await writeFile(backgroundPath, "audience");
  await writeFile(lowerThirdBarBackgroundPath, "lower third");
  const projectScriptureText = {
    themeOverrides: {
      textContainer: { typography: { fontSize: 45, minFontSize: 62, autosizeMode: "normalize" } },
    },
    presentation: {
      backgroundPath, lowerThirdBarBackgroundPath, autoSplit: false,
      lowerThirdFontFamily: "Test", lowerThirdTextColor: "#abcdef", lowerThirdFontSize: 24,
    },
  };
  await saveEmprojSnapshot(archive, { mediaQueue: [], projectScriptureText }, {}, { packMedia: true });
  await Promise.all([rm(backgroundPath), rm(lowerThirdBarBackgroundPath)]);
  const snapshot = await loadEmprojSnapshot(archive);
  t.after(() => cleanupExtractedProjectMedia(snapshot));
  const actual = overridesFromProjectScriptureText(snapshot.projectScriptureText);
  assert.equal(await readFile(actual.backgroundPath, "utf8"), "audience");
  assert.equal(await readFile(actual.lowerThirdBarBackgroundPath, "utf8"), "lower third");
  assert.deepEqual({ ...actual, backgroundPath, lowerThirdBarBackgroundPath },
    overridesFromProjectScriptureText(projectScriptureText));
  assert.equal(snapshot.projectScriptureText.presentation.minFontSize, 45);
  assert.equal(snapshot.projectScriptureText.themeOverrides.textContainer.typography.autoSplit, false);
});

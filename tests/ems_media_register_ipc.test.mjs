import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { MediaLibraryRpcClient } from "../src/main-process/media-library-rpc-client.mjs";
import { isEmsMediaUrl } from "../src/shared/ems-media-url.mjs";
import { isRemoteMediaPath, isVirtualMediaPath } from "../src/shared/app-media-utils.mjs";

const mainSource = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");

// Electron sends a sendSync reply on the FIRST assignment to event.returnValue
// and ignores later ones. An early `event.returnValue = ""` default therefore
// made every renderer receive "" and silently fall back to file:// URLs, which
// bypassed the stss repair and brought the rapid-seek freeze back.
test("ems-media path registration replies to sendSync exactly once", () => {
  const match = mainSource.match(/ipcMain\.on\("ems-media-register-path",[^]*?\n  \}\);/);
  assert.ok(match, "main process registers the ems-media path handler");
  const assignments = match[0].match(/event\.returnValue\s*=/g) || [];
  assert.equal(assignments.length, 1, "event.returnValue must be assigned once, after the URL is computed");
  assert.match(match[0], /registerPath\([^]*event\.returnValue\s*=/, "the reply is sent after registration");
});

test("media IPC resolves URLs and sends whole batches directly to the shared service", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "ems-check-ipc-"));
  const clip = path.join(root, "a #1.mp4");
  const token = "ems-media://token/1";
  const urls = [token, pathToFileURL(clip).href, "ems-media://expired/1"];
  const mediaLibrary = new MediaLibraryRpcClient({
    app: { getPath: () => root }, devRoot: path.resolve(import.meta.dirname, "../derived"),
  });
  t.after(async () => {
    await mediaLibrary.closeGracefully();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(clip, "hello");
  const context = vm.createContext({
    AbortController, fileURLToPath, isEmsMediaUrl, isRemoteMediaPath, isVirtualMediaPath, mediaLibrary,
    emsMediaPathRegistry: { pathForUrl: value => value === token ? clip : null },
  });
  for (const name of ["localFileSystemPathFromMediaPath", "handleCheckMediaPathsExist",
    "mediaCheckPath", "handleComputeMediaBaselines", "handlePreflightCheckMedia", "handleRelinkMissingMedia"]) {
    const source = mainSource.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`));
    vm.runInContext(source[0], context);
  }
  const requests = t.mock.method(mediaLibrary, "requestSession");
  const nonFiles = [
    "deck://intro/page", "  SONG://id ", "bible://1", "https://example.com/live", "HTTP:stream", "mpd:live", "m3u8:list", "blob:clip",
    "rtsp://host/live", "rtmp://host/live", "  RTSP://host/live  ", "  https://host/live  ",
  ];
  const invalid = [null, 123, "", " ", "file:///%ZZ", urls[2]];
  const checkPaths = async paths => structuredClone(await context.handleCheckMediaPathsExist(null, paths));
  assert.deepEqual(await checkPaths(null), []);
  assert.deepEqual(await checkPaths([...nonFiles, ...invalid]), [
    ...nonFiles.map(path => ({ path, exists: true })),
    ...invalid.map(path => ({ path, exists: false })),
  ]);
  assert.equal(requests.mock.callCount(), 0);
  const missing = path.join(root, "gone.mp4");
  const paths = [token, missing, urls[1], root, nonFiles[0], null, clip, missing, urls[2], `  ${clip}  `];
  assert.deepEqual(await checkPaths(paths), paths.map((path, i) => ({
    path, exists: [0, 2, 4, 6, 9].includes(i),
  })));
  assert.deepEqual(structuredClone(requests.mock.calls[0].arguments[2]), [{ paths: [clip, missing, root] }]);
  const batch = [...urls, ...nonFiles];
  const baselines = await context.handleComputeMediaBaselines(null, batch);
  assert.deepEqual(baselines.map(item => item.path), batch);
  assert.equal(baselines[0].baseline.fileHash, "9555e8555c62dcfd");
  assert.deepEqual(baselines[1].baseline, baselines[0].baseline);
  assert.ok(baselines.slice(2).every(item => item.baseline === null));
  const checks = await context.handlePreflightCheckMedia(null, batch.map(path => ({
    path, ...baselines[0].baseline, modifiedTime: "drift", resolvedFsPath: clip,
  })));
  assert.deepEqual(checks.map(item => item.status), ["ok", "ok", "missing", ...nonFiles.map(() => "ok")]);
  assert.deepEqual(checks.map(item => item.path), batch);
  const sender = new EventEmitter();
  const result = await context.handleRelinkMissingMedia({ sender }, {
    searchRoot: root, missingItems: [{ index: 1, name: path.basename(clip), ...baselines[0].baseline }],
  });
  assert.equal(result.matches[0].path, clip);
  assert.equal(sender.listenerCount("destroyed"), 0);
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[1]), [
    "media.pathsExist", "media.baselines", "media.preflight", "library.ready", "media.relink",
  ]);
});

test("autosave recovery batches extracted media and retains its slot if the service fails", async t => {
  const clip = path.resolve("ems-emproj-temp", "a.mp4");
  const other = path.resolve("ems-emproj-temp", "b.mp4");
  const snapshot = { mediaQueue: [] };
  const saves = [];
  const check = t.mock.fn(async () => [true, true]);
  const context = vm.createContext({
    fileURLToPath, isEmsMediaUrl, isRemoteMediaPath, isVirtualMediaPath, path,
    mediaLibrary: { checkMediaPathsExist: check },
    autosaveProjectPathFromSettings: () => "recovery.emproj",
    loadEmprojSnapshotOffThread: async () => snapshot,
    cleanupExtractedProjectMediaOffThread: async () => {},
    AUTOSAVE_PROJECT_PATH_KEY: "recovery",
    writeSettings: async data => saves.push(data.recovery),
  });
  for (const name of ["localFileSystemPathFromMediaPath",
    "autosaveSnapshotHasMissingExtractedMedia", "isMissingArchiveMemberError", "loadAutosaveProjectSnapshotFromSettings"]) {
    const source = mainSource.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`));
    vm.runInContext(source[0], context);
  }

  snapshot.mediaQueue.push({ path: "/linked.mp4" }, { path: "https://example.com/ems-emproj-a/live" });
  assert.equal(await context.loadAutosaveProjectSnapshotFromSettings(), snapshot);
  assert.equal(check.mock.callCount(), 0);
  snapshot.mediaQueue.push({ path: clip }, { path: pathToFileURL(clip).href }, { path: other });
  assert.equal(await context.loadAutosaveProjectSnapshotFromSettings(), snapshot);
  assert.equal(check.mock.callCount(), 1);
  assert.deepEqual([...check.mock.calls[0].arguments[0]], [clip, other]);

  check.mock.mockImplementationOnce(async () => { throw new Error("unavailable"); });
  assert.equal(await context.loadAutosaveProjectSnapshotFromSettings(), null);
  assert.deepEqual(saves, []);
  check.mock.mockImplementationOnce(async () => [true, false]);
  assert.equal(await context.loadAutosaveProjectSnapshotFromSettings(), null);
  assert.deepEqual(saves, [""]);
});

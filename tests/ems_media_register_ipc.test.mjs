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
    AbortController, fileURLToPath, isEmsMediaUrl, mediaLibrary,
    emsMediaPathRegistry: { pathForUrl: value => value === token ? clip : null },
  });
  for (const name of ["localFileSystemPathFromMediaPath", "mediaCheckPath", "handleComputeMediaBaselines",
    "handlePreflightCheckMedia", "handleRelinkMissingMedia"]) {
    const source = mainSource.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`));
    vm.runInContext(source[0], context);
  }
  const requests = t.mock.method(mediaLibrary, "requestSession");
  const baselines = await context.handleComputeMediaBaselines(null, urls);
  assert.deepEqual(baselines.map(item => item.path), urls);
  assert.equal(baselines[0].baseline.fileHash, "9555e8555c62dcfd");
  assert.deepEqual(baselines[1].baseline, baselines[0].baseline);
  assert.equal(baselines[2].baseline, null);
  const checks = await context.handlePreflightCheckMedia(null, urls.map(path => ({
    path, ...baselines[0].baseline, modifiedTime: "drift", resolvedFsPath: clip,
  })));
  assert.deepEqual(checks.map(item => item.status), ["ok", "ok", "missing"]);
  const sender = new EventEmitter();
  const result = await context.handleRelinkMissingMedia({ sender }, {
    searchRoot: root, missingItems: [{ index: 1, name: path.basename(clip), ...baselines[0].baseline }],
  });
  assert.equal(result.matches[0].path, clip);
  assert.equal(sender.listenerCount("destroyed"), 0);
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[1]), [
    "media.baselines", "media.preflight", "library.ready", "media.relink",
  ]);
});

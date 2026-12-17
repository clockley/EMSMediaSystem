import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  generateVideoPoster,
  videoPosterSidecar,
} from "../src/main-process/video-poster.mjs";

test("video poster is disabled without spawning a sidecar on unsupported platforms", async () => {
  const result = await generateVideoPoster("/tmp/example.mp4", {
    platform: "darwin",
  });
  assert.deepEqual(result, { ok: false, code: "unsupported_platform" });
});

test("development poster backends resolve under the project bin directory", () => {
  assert.deepEqual(
    videoPosterSidecar({ app: { isPackaged: false }, devRoot: "/workspace", platform: "linux" }),
    {
      command: "gjs",
      args: ["/workspace/bin/gnome-video-poster.js"],
      artifact: "/workspace/bin/gnome-video-poster.js",
    },
  );
  assert.deepEqual(
    videoPosterSidecar({ app: { isPackaged: false }, devRoot: "C:\\workspace", platform: "win32" }),
    {
      command: "C:\\workspace/bin/video-poster-win32-x64.exe",
      args: [],
      artifact: "C:\\workspace/bin/video-poster-win32-x64.exe",
    },
  );
});

test("poster transport errors stop the generator exactly once", async t => {
  const devRoot = await mkdtemp(path.join(tmpdir(), "ems-poster-"));
  t.after(() => rm(devRoot, { recursive: true, force: true }));
  await mkdir(path.join(devRoot, "bin"));
  await writeFile(path.join(devRoot, "bin", "gnome-video-poster.js"), "");
  let child;
  const spawn = t.mock.method(childProcess, "spawn", () => {
    child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kills: 0, kill() { this.kills++; this.emit("close", null); },
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  for (const stream of ["stdin", "stdout", "stderr"]) {
    const result = generateVideoPoster("/clip.mp4", { devRoot, platform: "linux" });
    child[stream].emit("error", new Error("broken transport"));
    child.emit("error", new Error("late failure"));
    assert.equal((await result).message, "broken transport");
    assert.equal(child.kills, 1);
  }
});

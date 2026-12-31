import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cleanupExtractedProjectMedia,
  loadEmprojSnapshot,
  saveEmprojSnapshot,
  sweepStaleExtractedProjectRoots,
} from "../src/main-process/emproj.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

test("project extraction roots are tagged with the owning app session", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-extract-owner-"));
  const privateTmp = path.join(root, "tmp");
  await mkdir(privateTmp);
  const saved = Object.fromEntries(["EMS_EXTRACT_OWNER_PID", "TMPDIR", "TMP", "TEMP"].map(key => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const media = path.join(root, "clip.mp4");
  await writeFile(media, "video-bytes");
  const projectPath = path.join(root, "packed.emproj");
  await saveEmprojSnapshot(projectPath, { mediaQueue: [{ path: media }] }, {}, { packMedia: true });

  // Keep the sweep away from the real temp directory and other test processes.
  for (const key of ["TMPDIR", "TMP", "TEMP"]) process.env[key] = privateTmp;
  process.env.EMS_EXTRACT_OWNER_PID = "424242";
  const snapshot = await loadEmprojSnapshot(projectPath);
  const extractRoot = path.dirname(path.dirname(snapshot.mediaQueue[0].path));
  assert.match(path.basename(extractRoot), /^ems-emproj-424242-[A-Za-z0-9]{6}$/);
  assert.equal(path.dirname(extractRoot), path.resolve(privateTmp));

  // This session's own roots survive a sweep even though PID 424242 is fake.
  await sweepStaleExtractedProjectRoots({ isProcessAlive: () => false });
  assert.equal((await stat(extractRoot)).isDirectory(), true);
  await cleanupExtractedProjectMedia(snapshot);
  await assert.rejects(stat(extractRoot), { code: "ENOENT" });
});

test("startup sweep removes only provably abandoned extraction roots", async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ems-extract-sweep-"));
  const previous = process.env.EMS_EXTRACT_OWNER_PID;
  process.env.EMS_EXTRACT_OWNER_PID = "1000";
  t.after(async () => {
    if (previous === undefined) delete process.env.EMS_EXTRACT_OWNER_PID;
    else process.env.EMS_EXTRACT_OWNER_PID = previous;
    await rm(tmpDir, { recursive: true, force: true });
  });
  const now = Date.now();
  const bootTimeMs = now - 2 * DAY_MS;
  const make = async (name, { ageMs = 0, withFile = true } = {}) => {
    const dir = path.join(tmpDir, name);
    await mkdir(path.join(dir, "media"), { recursive: true });
    if (withFile) await writeFile(path.join(dir, "media", "clip.mp4"), "x");
    const when = new Date(now - ageMs);
    await utimes(dir, when, when);
    return dir;
  };

  await make("ems-emproj-1000-ownAAA");               // this session
  await make("ems-emproj-2000-liveBB");               // another live session
  await make("ems-emproj-3000-deadCC");               // crashed session
  await make("ems-emproj-2000-bootDD", { ageMs: 3 * DAY_MS }); // live PID, but from before boot
  await make("ems-emproj-1000-bootOw", { ageMs: 3 * DAY_MS }); // own PID reused after a reboot
  await make("ems-emproj-fresh1");                    // legacy name, recent
  await make("ems-emproj-oldLeg", { ageMs: DAY_MS + 60_000 }); // legacy name, stale
  await make("ems-emproj-empty1", { ageMs: DAY_MS + 60_000, withFile: false });
  await make("ems-emproj-not-ours-at-all", { ageMs: 3 * DAY_MS });
  await make("ems-emprojX-3000-abcdef", { ageMs: 3 * DAY_MS });
  await writeFile(path.join(tmpDir, "ems-emproj-3000-fileEE"), "not a directory");
  const target = await make("symlink-target", { ageMs: 3 * DAY_MS });
  await symlink(target, path.join(tmpDir, "ems-emproj-3000-linkFF"));

  const { removed } = await sweepStaleExtractedProjectRoots({
    tmpDir, now, bootTimeMs, isProcessAlive: pid => pid === 2000,
  });
  assert.deepEqual(removed.map(dir => path.basename(dir)).sort(), [
    "ems-emproj-1000-bootOw",
    "ems-emproj-2000-bootDD",
    "ems-emproj-3000-deadCC",
    "ems-emproj-empty1",
    "ems-emproj-oldLeg",
  ]);
  assert.deepEqual((await readdir(tmpDir)).sort(), [
    "ems-emproj-1000-ownAAA",
    "ems-emproj-2000-liveBB",
    "ems-emproj-3000-fileEE",
    "ems-emproj-3000-linkFF",
    "ems-emproj-fresh1",
    "ems-emproj-not-ours-at-all",
    "ems-emprojX-3000-abcdef",
    "symlink-target",
  ]);
  // The symlink was skipped, not followed.
  assert.equal((await stat(path.join(target, "media", "clip.mp4"))).isFile(), true);
});

test("startup sweep tolerates a missing temp directory", async () => {
  const missing = path.join(os.tmpdir(), `ems-extract-missing-${process.pid}-${Date.now()}`);
  assert.deepEqual(await sweepStaleExtractedProjectRoots({ tmpDir: missing }), { removed: [] });
});

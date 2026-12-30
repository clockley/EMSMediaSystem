import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import verifyPackagedBibleAssets from "../scripts/verify-packaged-bible-assets.cjs";

test("packaging requires the consolidated media sidecar on Linux and Windows", async t => {
  const appOutDir = await mkdtemp(path.join(tmpdir(), "ems-package-"));
  t.after(() => rm(appOutDir, { recursive: true, force: true }));
  const bible = path.join(appOutDir, "resources", "bible");
  const bin = path.join(appOutDir, "resources", "bin");
  await mkdir(bible, { recursive: true });
  await mkdir(bin);
  await writeFile(path.join(bible, "bundle.manifest.json"), JSON.stringify({
    format: "ems.bible-bundle.v1", edition: "public", sources: [{ id: "test", abbreviation: "T" }],
  }));
  const cache = path.join(bible, "bible-runtime.sqlite");
  await writeFile(cache, "");
  await truncate(cache, 1024 * 1024);
  for (const [electronPlatformName, suffix] of [["linux", "linux-x64"], ["win32", "win32-x64.exe"]]) {
    if (process.platform === "win32" && electronPlatformName === "linux") continue;
    const context = { appOutDir, arch: 1, electronPlatformName };
    await writeFile(path.join(bin, "bible-rpc-" + suffix), "stub", { mode: 0o755 });
    await assert.rejects(verifyPackagedBibleAssets(context), /media-library-rpc-/);
    await writeFile(path.join(bin, "media-library-rpc-" + suffix), "stub", { mode: 0o755 });
    await verifyPackagedBibleAssets(context);
  }
});

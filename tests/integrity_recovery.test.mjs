import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import yazl from "yazl";

import { BibleRpcClient, platformBinaryName } from "../src/main-process/bible_rpc_client.mjs";
import {
  cleanupExtractedProjectMedia,
  loadEmprojSnapshot,
  saveEmprojSnapshot,
} from "../src/main-process/emproj.mjs";
import settings from "../src/main-process/settings.mjs";
import { hostedWorker, readStagingIndex } from "./fixtures/project-worker.mjs";

const PROJECT_GUID = "11111111-1111-4111-8111-111111111111";
const SNAPSHOT_ID = "0123456789abcdef";

test("corrupt settings are preserved before replacement settings are written", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-settings-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "settings.json"), "{broken", "utf8");

  await settings.init(root);
  await settings.set("fresh", true);
  await settings.flush();

  const entries = await readdir(root);
  const backup = entries.find((entry) => entry.startsWith("settings.json.corrupt-"));
  assert.ok(backup);
  assert.equal(await readFile(path.join(root, backup), "utf8"), "{broken");
  assert.deepEqual(JSON.parse(await readFile(path.join(root, "settings.json"), "utf8")), {
    fresh: true,
  });
});

test("corrupt staging metadata quarantines existing files without disabling future cleanup", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-staging-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "staging-index.json"), "{broken", "utf8");
  await writeFile(path.join(root, `${SNAPSHOT_ID}.mp4`), "snapshot", "utf8");

  const { client, mediaLibrary } = hostedWorker(t, root);
  const payload = { stagingDir: root, projectGuid: PROJECT_GUID, projectPath: path.join(root, "recovered.emproj") };
  await client.call("maintainMediaStagingIndexOnStartup", payload);
  const index = await readStagingIndex(root);
  assert.equal(index.recoveryRequired, false);
  assert.deepEqual(index.recoverySnapshotIds, [SNAPSHOT_ID]);
  const backup = (await readdir(root)).find(name => name.startsWith("staging-index.json.bak-"));
  assert.equal(await readFile(path.join(root, backup), "utf8"), "{broken");

  // Even an explicit cleanup request must respect quarantine across a restart.
  mediaLibrary.stop();
  await mediaLibrary.deleteStagedSnapshots({ stagingDir: root, snapshotIds: [SNAPSHOT_ID] });
  const staged = path.join(root, SNAPSHOT_ID + ".mp4");
  assert.equal(await readFile(staged, "utf8"), "snapshot");
  await client.call("registerSessionStagedSnapshot", { ...payload, snapshotId: SNAPSHOT_ID });
  assert.deepEqual((await readStagingIndex(root)).recoverySnapshotIds, []);
  await client.call("reconcileStagingForProject", { ...payload, queue: [] });
  await assert.rejects(stat(staged), { code: "ENOENT" });
});

test("transient project-read failures retain staging references", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-staging-transient-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "project.emproj");
  await writeFile(projectPath, "temporarily unreadable project", "utf8");
  const stagingDir = path.join(root, "staging");
  const { client } = hostedWorker(t, stagingDir);
  await client.call("registerSessionStagedSnapshot", {
    stagingDir, projectGuid: PROJECT_GUID, projectPath, snapshotId: SNAPSHOT_ID,
  });
  const verifyRetained = async () => {
    await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
    assert.deepEqual((await readStagingIndex(stagingDir)).projects[PROJECT_GUID].snapshotIds, [SNAPSHOT_ID]);
  };
  await verifyRetained();
  await rm(projectPath);
  await verifyRetained();
  await mkdir(projectPath);
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  assert.deepEqual((await readStagingIndex(stagingDir)).projects, {});
});

test("extracted-project cleanup never deletes a similarly named user directory", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-cleanup-safety-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userDirectory = path.join(root, "ems-emproj-sunday-service");
  const mediaPath = path.join(userDirectory, "video.mp4");
  await mkdir(userDirectory);
  await writeFile(mediaPath, "user media", "utf8");

  await cleanupExtractedProjectMedia({ mediaQueue: [{ path: mediaPath }] });

  assert.equal((await stat(mediaPath)).isFile(), true);
});

test("failed project publication removes its temporary archive", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-project-temp-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = path.join(root, "blocked.emproj");
  await mkdir(destination);

  await assert.rejects(
    saveEmprojSnapshot(destination, { project: { name: "Blocked" }, mediaQueue: [] }),
  );

  assert.deepEqual(
    (await readdir(root)).filter((entry) => entry.startsWith("blocked.emproj.") && entry.endsWith(".tmp")),
    [],
  );
});

test("project loading rejects archives with excessive entry counts", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-project-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archivePath = path.join(root, "too-many.emproj");
  const zip = new yazl.ZipFile();
  const writing = pipeline(zip.outputStream, createWriteStream(archivePath));
  for (let index = 0; index <= 10_000; index += 1) {
    zip.addEmptyDirectory(`entry-${index}/`);
  }
  zip.end();
  await writing;

  await assert.rejects(loadEmprojSnapshot(archivePath), /too many entries/i);
});

test("Bible sidecar can restart after an executable spawn error", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-bible-restart-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin");
  const bundleDir = path.join(root, "bible");
  await mkdir(binDir, { recursive: true });
  await mkdir(bundleDir, { recursive: true });
  await writeFile(path.join(bundleDir, "bundle.manifest.json"), "{}", "utf8");
  const binaryPath = path.join(binDir, platformBinaryName());
  await writeFile(binaryPath, "not executable", { mode: 0o644 });
  const client = new BibleRpcClient({
    app: { isPackaged: false, getPath: () => root },
    devRoot: root,
  });
  t.after(() => client.stop());

  await assert.rejects(client.ready());
  assert.equal(client.child, null);

  await writeFile(
    binaryPath,
    [
      "#!/usr/bin/env node",
      "let buffer = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', chunk => {",
      "  buffer += chunk;",
      "  let newline;",
      "  while ((newline = buffer.indexOf('\\n')) >= 0) {",
      "    const line = buffer.slice(0, newline);",
      "    buffer = buffer.slice(newline + 1);",
      "    if (!line.trim()) continue;",
      "    const request = JSON.parse(line);",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: true }) + '\\n');",
      "  }",
      "});",
    ].join("\n"),
    "utf8",
  );
  await chmod(binaryPath, 0o755);

  assert.equal(await client.ready(), true);
});

test("replacing settings during a flush preserves the replacement for the next flush", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-settings-flush-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await settings.init(root);
  settings.setSync({ label: "before" });
  const first = settings.flush();
  settings.setSync({ label: "after" });
  await first;
  await settings.flush();
  assert.deepEqual(JSON.parse(await readFile(path.join(root, "settings.json"), "utf8")), { label: "after" });
});

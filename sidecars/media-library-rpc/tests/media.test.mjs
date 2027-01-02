import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MediaLibraryRpcClient } from "../../../src/main-process/media-library-rpc-client.mjs";

const derived = path.resolve(import.meta.dirname, "../../../derived");
const { DatabaseSync } = await import("node:sqlite").catch((e) => {
  if (e.code === "ERR_UNKNOWN_BUILTIN_MODULE") return {};
  throw e;
});
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "ems-media-rpc-"));
  const events = [],
    changes = [];
  const client = new MediaLibraryRpcClient({
    app: { getPath: () => root },
    devRoot: derived,
    onWatchEvent: (e) => events.push(e),
    notify: (_, e) => changes.push(e),
  });
  t.after(async () => {
    if (client.child) {
      const exit = once(client.child, "close");
      client.child.stdin.end();
      await exit;
    }
    client.close();
    await rm(root, { recursive: true, force: true });
  });
  return { client, root, events, changes };
}

async function until(check, timeout = 5000, interval = 15) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(interval);
  }
  assert.fail("condition did not become true");
}

test("folder scan, FTS, escaped parent filters, offline recovery and explicit removal", async (t) => {
  const { client, root, changes } = await fixture(t);
  const dir = path.join(root, "gallery");
  for (const name of ["100%_good", "10000good"]) {
    await mkdir(path.join(dir, name, "slides"), { recursive: true });
    await writeFile(path.join(dir, name, "slides", "Café Art.png"), png);
  }
  await writeFile(path.join(dir, ".ignored.png"), png);
  const { sources, items } = await client.addDroppedPaths([dir, path.join(root, "missing")]);
  assert.equal(items.length, 0);
  const sourceId = sources[0].id;
  await Promise.all([client.scanSource(sourceId), client.scanSource(sourceId)]);
  assert.equal((await client.snapshot()).counts.image, 2);
  assert.equal((await client.listFolders(sourceId)).length, 2);
  assert.equal((await client.listFolders(sourceId, "100%_good"))[0].id, "100%_good/slides");
  const results = await client.query({ query: "!!! caf ar", parentId: "100%_good", kinds: ["image"] });
  assert.equal(results.total, 1);
  assert.equal((await client.query({ query: "!!!" })).total, 0);
  const item = results.items[0];
  const thumb = await client.thumbnail({ itemId: item.id, size: 96 });
  assert.equal(thumb.ok, true);
  assert.equal((await readFile(thumb.output)).readUInt16BE(0), 0xffd8);
  await rename(dir, dir + "-offline");
  assert.equal((await client.scanSource(sourceId)).status, "offline");
  assert.equal((await client.getItem(item.id)).availability, "source-offline");
  await rename(dir + "-offline", dir);
  await client.scanSource(sourceId);
  assert.equal((await client.getItem(item.id)).availability, "available");
  await rm(item.localPath);
  await client.scanSource(sourceId);
  assert.equal((await client.getItem(item.id)).availability, "missing");
  assert.equal(existsSync(thumb.output), false);
  assert.equal(await client.removeMissingItems([item.id]), 1);
  assert.equal(await client.getItem(item.id), null);
  assert.ok(await client.removeSource(sourceId));
  assert.equal((await client.query({})).total, 0);
  assert.ok(changes.some((e) => e.kind === "source-scanned"));
  assert.ok(changes.some((e) => e.kind === "source-removed"));
});

test(
  "added files refresh, recent promotion, thumbnail invalidation and transactional rollback",
  { skip: !DatabaseSync },
  async (t) => {
    const { root, client } = await fixture(t);
    const file = path.join(root, "recent.png");
    await writeFile(file, png);
    const mtime = new Date("2025-01-01T00:00:00Z");
    await utimes(file, mtime, mtime);
    const recent = await client.recordActivity({ localPath: file });
    assert.equal((await client.query({})).total, 0);
    assert.equal((await client.query({ sourceId: "recent" })).items[0].id, recent.itemId);
    const old = await client.thumbnail({ itemId: recent.itemId });
    const [added] = await client.addFiles([file]);
    assert.equal(existsSync(old.output), false);
    const fresh = await client.thumbnail({ itemId: added.id });
    const sql = new DatabaseSync(client.databasePath());
    try {
      sql.exec(
        "CREATE TRIGGER fail_delete BEFORE DELETE ON items BEGIN SELECT raise(ABORT,'forced rollback'); END",
      );
      await assert.rejects(client.removeAddedItems([added.id]), /forced rollback/);
      assert.equal((await client.query({ query: "rec" })).items[0].id, added.id);
      assert.ok(existsSync(fresh.output));
      sql.exec("DROP TRIGGER fail_delete");
    } finally {
      sql.close();
    }
    await writeFile(file, Buffer.concat([png, Buffer.of(0)]));
    await utimes(file, mtime, mtime);
    await client.scanSource("added-files");
    assert.equal((await client.getItem(added.id)).size, png.length + 1);
    assert.equal(existsSync(fresh.output), false);
    await rm(file);
    await client.scanSource("added-files");
    assert.equal((await client.getItem(added.id)).availability, "missing");
    assert.equal(await client.removeAddedItems([added.id]), 1);
    await assert.rejects(client.addFiles([file]), /no files were added/);
  },
);

test(
  "paginated journal returns the last delivered revision and detects compaction",
  { skip: !DatabaseSync },
  async (t) => {
    const { client } = await fixture(t);
    await client.ready();
    const sql = new DatabaseSync(client.databasePath());
    sql.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1010)
    INSERT INTO change_journal(revision,kind,ids_json,created_at) SELECT x+50,'test','[]','now' FROM n`);
    sql.close();
    const first = await client.changesSince(0);
    assert.equal(first.compacted, true);
    assert.equal(first.revision, 1050);
    assert.equal(first.currentRevision, 1060);
    const next = await client.changesSince(first.revision);
    assert.equal(next.changes.length, 10);
    assert.equal(next.compacted, false);
    assert.equal((await client.changesSince(next.revision)).revision, next.revision);
  },
);

test("queue verifies partial pins, deduplicates paths, transfers pending changes and clears stale work", async (t) => {
  const { root, client, events } = await fixture(t);
  const file = path.join(root, "example.mp4");
  await writeFile(file, "hello");
  assert.equal(await client.hashFile(file), "9555e8555c62dcfd");
  const options = { debounceMs: 60, stabilityIntervalMs: 10, stabilitySamples: 2, pollIntervalMs: 100 };
  const item = { originalPath: file, pinnedFileHash: "9555e8555c62dcfd", pinnedSizeBytes: 5.5 };
  const summary = await client.setWatches(
    ["old", "copy"].map((queueItemId) => ({ ...item, queueItemId })),
    options,
  );
  assert.equal(summary.watchedFiles, 1);
  const first = await until(() => events.find((e) => e.status === "unchanged"));
  assert.deepEqual(first.queueItemIds, ["old", "copy"]);
  assert.equal(first.matchesPinned, true);
  events.length = 0;
  await writeFile(file, "world");
  await until(() => events.some((e) => e.status === "stabilizing"));
  await client.setWatches([{ ...item, queueItemId: "new" }], options);
  const ready = await until(() => events.find((e) => e.status === "ready"));
  assert.equal(ready.fileHash, await client.hashFile(file));
  assert.equal(ready.fileHashAlg, "xxh3-64");
  assert.deepEqual(ready.queueItemIds, ["new"]);
  await rm(file);
  await until(() => events.some((e) => e.status === "missing"));
  events.length = 0;
  await writeFile(file, "world");
  await until(() => events.some((e) => e.status === "ready"));
  await Promise.all([client.callRaw("watch.set", [[item]]), client.callRaw("watch.clear")]);
  events.length = 0;
  await writeFile(file, "hello");
  await delay(400);
  assert.deepEqual(events, []);
});

test("queue and library keep receiving events when their shared directory changes owners", async (t) => {
  const { client, root, events } = await fixture(t);
  const dir = path.join(root, "source");
  await mkdir(dir);
  const file = path.join(dir, "clip.mp4");
  await writeFile(file, "first");
  const { id } = await client.addSource(dir);
  await client.scanSource(id);
  await client.setWatches([{ originalPath: file }], { debounceMs: 5, stabilitySamples: 1 });
  await client.removeSource(id);
  await writeFile(file, "changed");
  await until(() => events.some((e) => e.status === "ready"));
  const next = await client.addSource(dir);
  await client.scanSource(next.id);
  await client.clearWatches();
  await writeFile(path.join(dir, "new.pptx"), "mock");
  await until(async () => (await client.query({ query: "new" })).total === 1);
});

test(
  "special files cannot strand the hasher or block other commands",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { client, root } = await fixture(t);
    const pipe = path.join(root, "fake.mp4");
    execFileSync("mkfifo", [pipe]);
    await Promise.all([
      assert.rejects(client.hashFile(pipe), /regular file/),
      assert.rejects(client.ensureStagedMediaFile({
        stagingDir: root, sourcePath: pipe, snapshotId: "0123456789abcdef",
      }), /regular file/),
      client.watchReady(),
      client.ready(),
    ]);
    assert.deepEqual(await client.checkMediaPathsExist([pipe]), [false]);
  },
);

test(
  "two hung helpers cannot starve a normal poster, hashing, watches or queries",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { client, root } = await fixture(t);
    const bin = path.join(root, "bin");
    await mkdir(bin);
    const target = path.join(bin, "media-library-rpc-linux-x64");
    await copyFile(client.binaryPath(), target);
    await chmod(target, 0o755);
    await symlink(process.execPath, path.join(bin, "gjs"));
    await writeFile(
      path.join(bin, "gnome-video-poster.js"),
      `
    const fs = require('node:fs');
    require('node:readline').createInterface({input:process.stdin}).on('line', line=>{
      const {id,params:[{path,sourceVersion}]}=JSON.parse(line);
      fs.appendFileSync(path+'.started','x');
      fs.writeFileSync(path+'.pid',String(process.pid));
      if(path.includes('hang-shutdown-')) setTimeout(()=>process.exit(0),6500);
      if(path.includes('hang-')) return;
      if(path.endsWith('crash.mp4')) process.exit(1);
      setTimeout(()=>{
        fs.writeFileSync(path+'.png','test');
        console.log(JSON.stringify({id,result:{ok:true,output:path+'.png',mtime:process.pid,sourceVersion}}));
      },path.endsWith('shared.mp4') ? 600 : 250);
    });`,
    );
    client.getSpawnSpec = () => ({
      command: target,
      env: { ...process.env, PATH: bin + ":" + process.env.PATH },
    });
    const files = ["hang-a.mp4", "hang-b.mp4", "normal.mp4", "next.mp4"].map((name) => path.join(root, name));
    await Promise.all(files.map((f) => writeFile(f, "hello")));
    const fixed = new Date("2025-03-04T00:00:00Z");
    await utimes(files[2], fixed, fixed);
    const [item] = await client.addFiles([files[2]]);
    const blocked = files.slice(0, 2).map((file) => client.generateVideoPoster(file, { timeoutMs: 3000 }));
    await until(() => files.slice(0, 2).every((f) => existsSync(f + ".started")));
    const start = Date.now();
    const [normal, duplicate, thumb, hash, query, watch] = await Promise.all([
      client.generateVideoPoster(files[2]),
      client.generateVideoPoster(files[2]),
      client.thumbnail({ itemId: item.id }),
      client.hashFile(files[2]),
      client.query({}),
      client.watchReady(),
    ]);
    const elapsed = Date.now() - start;
    t.diagnostic("250 ms poster and concurrent RPCs completed in " + elapsed + " ms");
    assert.ok(elapsed < 2000);
    assert.ok(normal.ok, JSON.stringify(normal));
    assert.equal(normal.output, duplicate.output);
    assert.equal(thumb.output, normal.output);
    assert.equal((await stat(files[2] + ".started")).size, 1);
    assert.equal(hash, "9555e8555c62dcfd");
    assert.equal(query.total, 1);
    assert.ok(watch.ok);
    assert.equal((await client.generateVideoPoster(files[2])).cached, true);
    const reused = await client.generateVideoPoster(files[3]);
    assert.equal(normal.mtime, reused.mtime);
    await rm(normal.output);
    assert.ok((await client.generateVideoPoster(files[2])).ok);
    assert.equal((await stat(files[2] + ".started")).size, 2);
    await writeFile(files[2], "world");
    await utimes(files[2], fixed, fixed);
    const edited = await client.generateVideoPoster(files[2]);
    assert.ok(edited.ok && edited.sourceVersion);
    assert.notEqual(edited.sourceVersion, normal.sourceVersion);
    assert.equal((await stat(files[2] + ".started")).size, 3);
    assert.deepEqual(
      (await Promise.all(blocked)).map((r) => r.code),
      ["timeout", "timeout"],
    );
    const expired = await client.callRaw("poster.generate", [
      { path: files[3], deadlineMs: Date.now() - 10 },
    ]);
    assert.equal(expired.code, "timeout");

    const shared = path.join(root, "shared.mp4");
    await writeFile(shared, "hello");
    const short = client.generateVideoPoster(shared, { timeoutMs: 350 });
    await until(() => existsSync(shared + ".started"), 300);
    const long = client.generateVideoPoster(shared);
    assert.equal((await short).code, "timeout");
    assert.ok((await long).ok);
    assert.equal((await stat(shared + ".started")).size, 1);

    const pool = Array.from({ length: 10 }, (_, i) => path.join(root, "hang-pool-" + i + ".mp4"));
    const overflow = path.join(root, "overflow.mp4");
    await Promise.all([...pool, overflow].map((file) => writeFile(file, "hello")));
    let busy = 0;
    const waiting = pool.map((file) =>
      client.generateVideoPoster(file, { timeoutMs: 1800 }).then((result) => {
        if (result.code === "busy") busy++;
        return result;
      }),
    );
    await until(() => busy >= 2, 1000);
    const before = Date.now();
    const [cached, overload, digest, snapshot] = await Promise.all([
      client.generateVideoPoster(shared),
      client.generateVideoPoster(overflow),
      client.hashFile(overflow),
      client.snapshot(),
    ]);
    t.diagnostic(
      "Saturated pool, cache hit, hash and snapshot completed in " + (Date.now() - before) + " ms",
    );
    assert.equal(cached.cached, true);
    assert.equal(overload.code, "busy");
    assert.equal(existsSync(overflow + ".started"), false);
    assert.equal(snapshot.counts.all, 1);
    assert.equal(digest, hash);
    assert.ok(Date.now() - before < 900);
    const results = await Promise.all(waiting);
    assert.ok(results.every((r) => r.code === "busy" || r.code === "timeout"));
    assert.ok(results.filter((r) => r.code === "timeout").length >= 4);

    const crash = path.join(root, "crash.mp4");
    await writeFile(crash, "hello");
    const recovery = Date.now();
    const failed = await until(async () => {
      const result = await client.generateVideoPoster(crash);
      return result.code !== "busy" && result;
    }, 1500);
    t.diagnostic("A new helper handled the crash fixture after " + (Date.now() - recovery) + " ms");
    assert.equal(failed.code, "sidecar_unavailable");
    assert.ok((await client.generateVideoPoster(overflow)).ok);
    // Many callers joining one hung render must leave the other workers and
    // warm images available, including when every old RPC slot would be held.
    const blockedClip = path.join(root, "hang-duplicates.mp4");
    const still = path.join(root, "still.png");
    await writeFile(blockedClip, "hello");
    await writeFile(still, png);
    const [blockedItem, stillItem] = await client.addFiles([blockedClip, still]);
    const warm = await client.thumbnail({ itemId: stillItem.id });
    assert.ok(warm.ok);
    const duplicateCallers = [
      ...Array.from({ length: 48 }, () => client.generateVideoPoster(blockedClip, { timeoutMs: 1800 })),
      ...Array.from({ length: 24 }, () =>
        client.thumbnail({ itemId: blockedItem.id, deadlineMs: Date.now() + 1800 }),
      ),
    ];
    await until(() => existsSync(blockedClip + ".started"));
    await delay(80);
    const checkStart = Date.now();
    const [warmImage, warmPoster, normalPoster] = await Promise.all([
      client.thumbnail({ itemId: stillItem.id }),
      client.generateVideoPoster(shared),
      client.generateVideoPoster(overflow, { size: 128 }),
    ]);
    const latency = Date.now() - checkStart;
    t.diagnostic(
      "With 72 waiters on one hung helper, two cache hits and a fresh 250 ms render took " + latency + " ms",
    );
    assert.ok(latency < 1200);
    assert.equal(warmImage.output, warm.output);
    assert.equal(warmPoster.cached, true);
    assert.ok(normalPoster.ok);
    assert.ok((await Promise.all(duplicateCallers)).every((r) => r.code === "timeout"));
    assert.equal((await stat(blockedClip + ".started")).size, 1);
    await delay(150);

    // Stall all helpers even if stdin closes. Verify EOF terminates all
    // processes before the host has to kill the sidecar.
    const shutdown = Array.from({ length: 8 }, (_, i) => path.join(root, "hang-shutdown-" + i + ".mp4"));
    await Promise.all(shutdown.map((file) => writeFile(file, "hello")));
    let rejected = 0;
    const pending = shutdown.map((file) =>
      client.generateVideoPoster(file).then(
        (result) => {
          assert.equal(result.code, "busy");
          rejected++;
        },
        (err) => assert.match(err.message, /closed/),
      ),
    );
    await until(() => shutdown.filter((file) => existsSync(file + ".pid")).length + rejected === 8);
    const pids = await Promise.all(
      shutdown
        .filter((file) => existsSync(file + ".pid"))
        .map(async (file) => Number(await readFile(file + ".pid", "utf8"))),
    );
    assert.ok(pids.length >= 4 && pids.every((pid) => pid > 0));
    const child = client.child;
    const shutdownStart = Date.now();
    try {
      await client.closeGracefully();
      await Promise.all(pending);
      t.diagnostic(
        "Shutdown with " + pids.length + " hung helpers took " + (Date.now() - shutdownStart) + " ms",
      );
      assert.equal(child.killed, false);
      await until(() => pids.every((pid) => !existsSync("/proc/" + pid + "/exe")), 1000);
    } finally {
      for (const pid of pids) {
        const cmdline = await readFile("/proc/" + pid + "/cmdline", "utf8").catch(() => "");
        if (cmdline.includes(bin + "/gnome-video-poster.js")) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    }
  },
);

test("a replacement directory regains events after a rescan", async (t) => {
  const { client, root } = await fixture(t);
  const dir = path.join(root, "replace");
  await mkdir(dir);
  await writeFile(path.join(dir, "old.png"), png);
  const { id } = await client.addSource(dir);
  await client.scanSource(id);
  await rename(dir, dir + "-old");
  await mkdir(dir);
  await client.scanSource(id);
  await writeFile(path.join(dir, "restored.png"), png);
  await until(async () => (await client.query({ query: "restored" })).total === 1);
});

test(
  "an external write lock leaves snapshots, hashes, and watch control responsive",
  { skip: !DatabaseSync },
  async (t) => {
    const { client, root } = await fixture(t);
    const file = path.join(root, "document.ppt");
    await writeFile(file, "hello");
    const image = path.join(root, "image.png");
    await writeFile(image, png);
    const [item] = await client.addFiles([image]);
    const thumb = await client.thumbnail({ itemId: item.id });
    assert.ok(thumb.ok);
    const db = new DatabaseSync(client.databasePath(), { timeout: 2000 });
    db.exec("BEGIN IMMEDIATE");
    let finished = false;
    const add = client.addFiles([file]).finally(() => {
      finished = true;
    });
    try {
      await delay(75);
      const [snapshot, digest, status, cached] = await Promise.all([
        client.snapshot(),
        client.hashFile(file),
        client.watchReady(),
        client.thumbnail({ itemId: item.id }),
      ]);
      assert.equal(cached.output, thumb.output);
      assert.equal(snapshot.counts.all, 1);
      assert.equal(digest, "9555e8555c62dcfd");
      assert.equal(status.ok, true);
      assert.equal(finished, false);
    } finally {
      db.exec("ROLLBACK");
      db.close();
    }
    assert.equal((await add)[0].kind, "presentation");
  },
);

test("same-size writes with preserved timestamps are rehashed and a clear cancels checks", async (t) => {
  const { client, root, events } = await fixture(t);
  const file = path.join(root, "same.mp4");
  const mtime = new Date("2025-01-01T00:00:00Z");
  await writeFile(file, "hello");
  await utimes(file, mtime, mtime);
  const item = {
    originalPath: file,
    pinnedSizeBytes: 5,
    pinnedMtimeMs: mtime.getTime(),
    pinnedFileHash: "9555e8555c62dcfd",
  };
  await client.setWatches([item], { debounceMs: 100, stabilitySamples: 1 });
  await writeFile(file, "again");
  await utimes(file, mtime, mtime);
  const changed = await until(() => events.find((e) => e.status === "ready"));
  assert.equal(changed.mtimeMs, mtime.getTime());
  assert.notEqual(changed.fileHash, item.pinnedFileHash);
  events.length = 0;
  await writeFile(file, "third");
  await until(() => events.find((e) => e.status === "stabilizing"));
  await client.clearWatches();
  events.length = 0;
  await delay(300);
  assert.deepEqual(events, []);
});

test(
  "polling detects same-size edits outside the watched directory through a symlink",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { client, root, events } = await fixture(t);
    const dir = path.join(root, "links");
    await mkdir(dir);
    const originalPath = path.join(dir, "link.mp4");
    const target = path.join(root, "target.mp4");
    const fixed = new Date("2025-02-01T04:30:20Z");
    await writeFile(target, "hello");
    await utimes(target, fixed, fixed);
    await symlink(target, originalPath);
    const pin = { originalPath, pinnedFileHash: await client.hashFile(target) };
    await client.setWatches([pin], { debounceMs: 10, stabilitySamples: 1, pollIntervalMs: 50 });
    await until(() => events.some((e) => e.status === "unchanged"));
    await writeFile(target + ".replacement", "world");
    await utimes(target + ".replacement", fixed, fixed);
    await rename(target + ".replacement", target);
    const changed = await until(() => events.find((e) => e.status === "ready"));
    assert.equal(changed.detectedBy, "poll");
    assert.equal(changed.fileHash, await client.hashFile(target));
  },
);

test("parallel scans commit complete sources while repeated reads and streamed hashes stay live", async (t) => {
  const { client, root } = await fixture(t);
  const dirs = await Promise.all(
    Array.from({ length: 4 }, async (_, idx) => {
      const dir = path.join(root, "source-" + idx);
      await mkdir(dir);
      await Promise.all(
        Array.from({ length: 80 }, (_, n) => writeFile(path.join(dir, "image-" + n + ".png"), png)),
      );
      return dir;
    }),
  );
  const file = path.join(root, "large.bin");
  const data = Buffer.alloc(12 * 1024 * 1024 + 127);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  await writeFile(file, data);
  const sources = await Promise.all(dirs.map((dir) => client.addSource(dir)));
  const scans = Promise.all(sources.map((s) => client.scanSource(s.id)));
  const hashes = Promise.all(Array.from({ length: 12 }, () => client.hashFile(file)));
  const queries = await Promise.all(
    Array.from({ length: 10 }, () => client.query({ query: "ima", limit: 10 })),
  );
  for (const page of queries) assert.equal(page.total % 80, 0);
  for (const digest of await hashes) assert.equal(digest, "529f26499f25bc88");
  await scans;
  const result = await client.query({ limit: 400 });
  assert.equal(result.total, 320);
  assert.equal(result.items.length, 200);
  assert.equal(result.hasMore, true);
  assert.equal((await client.query({ offset: 200, limit: 200 })).items.length, 120);
});

test("recent activity respects the requested source and defaults to the added-file identity", async (t) => {
  const { client, root } = await fixture(t);
  const dir = path.join(root, "group");
  await mkdir(dir);
  const file = path.join(dir, "image.png");
  await writeFile(file, png);
  const { id } = await client.addSource(dir);
  await client.scanSource(id);
  const folderItem = (await client.query({ sourceId: id })).items[0];
  const [added] = await client.addFiles([file]);
  assert.equal((await client.recordActivity({ localPath: file, sourceId: id })).itemId, folderItem.id);
  assert.equal((await client.recordActivity({ localPath: file })).itemId, added.id);
  assert.equal((await client.query({ sourceId: "recent" })).total, 2);
  await client.removeSource(id);
  assert.equal((await client.query({ sourceId: "recent" })).items[0].id, added.id);
});

test("a missing watched directory regains native events when it returns", async (t) => {
  const { client, root, events } = await fixture(t);
  const dir = path.join(root, "offline");
  const file = path.join(dir, "media.mp4");
  const opts = { debounceMs: 15, stabilitySamples: 1, pollIntervalMs: 75 };
  const initial = await client.setWatches([{ originalPath: file }], opts);
  assert.equal(initial.failedDirectories.length, 1);
  await until(() => events.some((e) => e.status === "missing"));
  await mkdir(dir);
  await writeFile(file, "hello");
  await until(() => events.some((e) => e.status === "ready"));
  events.length = 0;
  await writeFile(file, "again");
  await until(() => events.some((e) => e.status === "ready" && e.detectedBy === "fsnotify"));
});

test(
  "a failed added-file stat preserves thumbnails and lets other sources refresh",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { client, root } = await fixture(t);
    const file = path.join(root, "added.png");
    await writeFile(file, png);
    const gone = path.join(root, "gone.png");
    const modified = path.join(root, "modified.png");
    await writeFile(gone, png);
    await writeFile(modified, png);
    const [added, deleted, changed] = await client.addFiles([file, gone, modified]);
    const thumb = await client.thumbnail({ itemId: added.id });
    const dir = path.join(root, "healthy");
    await mkdir(dir);
    const { id } = await client.addSource(dir);
    await client.scanSource(id);
    await rename(file, file + ".saved");
    await symlink(file, file);
    await rm(gone);
    await writeFile(modified, Buffer.concat([png, Buffer.of(0)]));
    await writeFile(path.join(dir, "added.png"), png);
    await assert.rejects(client.refreshAll(), /added-files/);
    const all = await client.snapshot();
    assert.equal(all.sources.find((s) => s.id === "added-files").status, "error");
    assert.equal(all.sources.find((s) => s.id === id).itemCount, 1);
    assert.ok(existsSync(thumb.output));
    assert.equal((await client.getItem(deleted.id)).availability, "missing");
    assert.equal((await client.getItem(changed.id)).size, png.length + 1);
    await rename(file + ".saved", file);
    assert.equal((await client.scanSource("added-files")).status, "ready");
  },
);

test("stdio survives a malformed frame and a burst larger than the output buffer", async (t) => {
  const { client, root } = await fixture(t);
  const filePath = path.join(root, "hello.txt");
  await writeFile(filePath, "hello");
  const count = 20000;
  const input =
    [
      "{broken",
      JSON.stringify({ jsonrpc: "2.0", method: "watch.ready" }),
      ...Array.from({ length: count }, (_, id) =>
        JSON.stringify(
          id % 5 === 0
            ? { jsonrpc: "2.0", id, method: "hash.file", params: [{ filePath }] }
            : { jsonrpc: "2.0", id, method: "watch.ready", params: [] },
        ),
      ),
    ].join("\n") + "\n";
  const output = execFileSync(client.binaryPath(), [], {
    input,
    encoding: "utf8",
    maxBuffer: 12 * 1024 * 1024,
    timeout: 15000,
  });
  const replies = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(replies.length, count + 1);
  assert.equal(replies.shift().error.code, -32700);
  replies.sort((a, b) => a.id - b.id);
  let hashed = 0;
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.id, index);
    if (index % 5 !== 0) assert.equal(reply.result.ok, true);
    else if (reply.error) assert.equal(reply.error.code, -32001);
    else {
      assert.equal(reply.result, "9555e8555c62dcfd");
      hashed++;
    }
  }
  assert.ok(hashed > 0);
});

test("polling verifies a timestamp-only pin before accepting the file as its baseline", async (t) => {
  const { client, root, events } = await fixture(t);
  const file = path.join(root, "timestamp.mp4");
  await writeFile(file, "changed");
  const item = { queueItemId: "cue", originalPath: file, pinnedMtimeMs: 1000 };
  await client.setWatches([item], { pollIntervalMs: 50, debounceMs: 10, stabilitySamples: 1 });
  const ready = await until(() => events.find((event) => event.status === "ready"));
  assert.deepEqual(ready.queueItemIds, ["cue"]);
  assert.equal(ready.fileHash, await client.hashFile(file));
});

test("replacement queue pins and conflicting pins are compared with actual bytes", async (t) => {
  const { client, root, events } = await fixture(t);
  const file = path.join(root, "current.mp4");
  await writeFile(file, "hello");
  const pin = { queueItemId: "a", originalPath: file, pinnedFileHash: await client.hashFile(file) };
  const stale = { ...pin, queueItemId: "b", pinnedFileHash: "123456789abcdef0" };
  const options = { debounceMs: 10, stabilitySamples: 1, pollIntervalMs: 50 };
  await client.setWatches([pin], options);
  await until(() => events.find((e) => e.status === "unchanged"));
  events.length = 0;
  await client.setWatches([stale], options);
  const actual = await until(() => events.find((e) => e.status === "ready"));
  assert.deepEqual(actual.queueItemIds, ["b"]);
  assert.equal(actual.fileHash, pin.pinnedFileHash);
  events.length = 0;
  await client.setWatches([pin, stale], options);
  const both = await until(() => events.find((e) => e.status === "ready"));
  assert.deepEqual(both.queueItemIds, ["a", "b"]);
  assert.equal(both.fileHash, pin.pinnedFileHash);
  assert.equal(
    events.some((e) => e.status === "unchanged"),
    false,
  );
});

test("a write while installing watches is delivered to the incoming queue", async (t) => {
  const { client, root, events } = await fixture(t);
  const file = path.join(root, "install.mp4");
  const mtime = new Date("2025-02-01T04:30:20Z");
  await writeFile(file, "hello");
  await utimes(file, mtime, mtime);
  // The first failed subscription supplies an observable point during setup.
  // No pinned digest or polling can mask a dropped filesystem event here.
  const item = { queueItemId: "new", originalPath: file, pinnedSizeBytes: 5, pinnedMtimeMs: mtime.getTime() };
  let errors = 0;
  client.onWatchError = () => {
    if (++errors === 40) {
      writeFileSync(file, "world");
      utimesSync(file, mtime, mtime);
    }
  };
  const offline = Array.from({ length: 900 }, (_, i) => ({
    originalPath: path.join(root, "offline" + i, "other.mp4"),
  }));
  await client.setWatches([item, ...offline], { debounceMs: 15, stabilitySamples: 1 });
  assert.equal(errors, offline.length);
  const changed = await until(() => events.find((e) => e.status === "ready" && e.originalPath === file));
  assert.deepEqual(changed.queueItemIds, ["new"]);
  assert.equal(changed.fileHash, await client.hashFile(file));
});

test(
  "nested queue and library roots share native watches and downgrade on removal",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { client, root, events } = await fixture(t);
    const dir = path.join(root, "collection");
    const paths = Array.from({ length: 6 }, (_, i) => path.join(dir, "sub" + i, "file.mp4"));
    for (const file of paths) await mkdir(path.dirname(file), { recursive: true });
    const top = path.join(dir, "root.mp4");
    const options = { stabilitySamples: 1, debounceMs: 10 };
    const items = [top, ...paths].map((originalPath) => ({ originalPath }));
    await client.setWatches(items, options);
    async function watches() {
      const proc = "/proc/" + client.child.pid;
      let instances = 0,
        entries = 0;
      for (const fd of await readdir(proc + "/fd")) {
        if ((await readlink(proc + "/fd/" + fd).catch(() => "")) !== "anon_inode:inotify") continue;
        instances++;
        const info = await readFile(proc + "/fdinfo/" + fd, "utf8").catch(() => "");
        entries += (info.match(/inotify wd:/g) || []).length;
      }
      return [instances, entries];
    }
    const { id } = await client.addSource(dir);
    await client.scanSource(id);
    await until(async () => (await watches())[0] === 1);
    assert.deepEqual(await watches(), [1, 7]);
    await writeFile(paths[1], "first");
    await until(() => events.some((e) => e.originalPath === paths[1] && e.status === "ready"));
    await client.setWatches([items[0], items[2]], options);
    await client.removeSource(id);
    await until(async () => (await watches()).join() === "2,2");
    events.length = 0;
    await writeFile(paths[1], "second");
    await writeFile(top, "hello");
    await until(() => events.filter((e) => e.status === "ready").length >= 2);
    await client.clearWatches();
    await until(async () => (await watches())[0] === 0);
  },
);

test(
  "subtree filters distinguish folders whose names differ only by case",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { client, root } = await fixture(t);
    const dir = path.join(root, "gallery");
    for (const name of ["A", "a"]) {
      await mkdir(path.join(dir, name, "child"), { recursive: true });
      await writeFile(path.join(dir, name, "child", "pic.png"), png);
    }
    const { id } = await client.addSource(dir);
    await client.scanSource(id);
    assert.equal((await client.listFolders(id)).length, 2);
    for (const parentId of ["A", "a"]) {
      const result = await client.query({ sourceId: id, parentId });
      assert.deepEqual(
        result.items.map((i) => i.parentId),
        [parentId + "/child"],
      );
    }
  },
);

test("thumbnail requests cannot mix a stale library identity with new bytes", async t => {
  const { client, root } = await fixture(t);
  const file = path.join(root, "preview.svg");
  await writeFile(file, "<svg>before</svg>");
  const [item] = await client.addFiles([file]);
  const request = { itemId: item.id, contentIdentity: item.contentIdentity };
  await writeFile(file, "<svg>after</svg>");
  assert.equal((await client.thumbnail(request)).code, "unavailable");
  assert.deepEqual(await readdir(client.thumbnailCachePath()), []);
  await client.scanSource("added-files");
  assert.equal((await client.thumbnail(request)).code, "unavailable");
  const current = await client.getItem(item.id);
  const thumb = await client.thumbnail({ ...request, contentIdentity: current.contentIdentity });
  assert.equal(await readFile(thumb.output, "utf8"), "<svg>after</svg>");
  await writeFile(file, "<svg>new version</svg>");
  assert.equal((await client.thumbnail({ itemId: item.id })).code, "unavailable");
});

test("a rescan invalidates same-length image edits with restored write times", async (t) => {
  const { client, root } = await fixture(t);
  const dir = path.join(root, "images");
  const fixed = new Date("2025-03-04T00:00:00Z");
  await mkdir(dir);
  const file = path.join(dir, "sample.svg");
  const write = async (color) => {
    await writeFile(file, "<svg>" + color + "</svg>");
    await utimes(file, fixed, fixed);
  };
  await write("blue");
  const { id } = await client.addSource(dir);
  await client.scanSource(id);
  await client.addFiles([file]);
  const { items } = await client.query({});
  assert.equal(items.length, 2);
  const thumbs = await Promise.all(items.map((i) => client.thumbnail({ itemId: i.id })));
  await delay(20);
  await write("pink");
  await client.refreshAll();
  for (const [index, item] of items.entries()) {
    assert.notEqual((await client.getItem(item.id)).contentIdentity, item.contentIdentity);
    assert.equal(existsSync(thumbs[index].output), false);
    const next = await client.thumbnail({ itemId: item.id });
    assert.equal(await readFile(next.output, "utf8"), "<svg>pink</svg>");
  }
});

test(
  "thumbnail rollback cleans published files and concurrent requests share a single output",
  { skip: !DatabaseSync },
  async (t) => {
    const { client, root } = await fixture(t);
    const file = path.join(root, "image.png");
    await writeFile(file, png);
    const [item] = await client.addFiles([file]);
    const sql = new DatabaseSync(client.databasePath());
    try {
      sql.exec(
        "CREATE TRIGGER fail_thumb BEFORE INSERT ON thumbnails BEGIN SELECT RAISE(ABORT,'forced failure'); END",
      );
      const result = await client.thumbnail({ itemId: item.id });
      assert.equal(result.code, "cache_write_failed");
      assert.deepEqual(await readdir(client.thumbnailCachePath()), []);
      assert.equal(sql.prepare("SELECT count(*) as n FROM thumbnails").get().n, 0);
      sql.exec("DROP TRIGGER fail_thumb");
      const results = await Promise.all(
        Array.from({ length: 30 }, () => client.thumbnail({ itemId: item.id })),
      );
      assert.ok(results.every((r) => r.ok && r.output === results[0].output));
      assert.equal((await readdir(client.thumbnailCachePath())).length, 1);
      assert.equal(sql.prepare("SELECT count(*) as n FROM thumbnails").get().n, 1);
      await client.removeAddedItems([item.id]);
      assert.deepEqual(await readdir(client.thumbnailCachePath()), []);
    } finally {
      sql.close();
    }
  },
);

test("path batches check live regular files in order without hashing or opening SQLite", async t => {
  const { client, root } = await fixture(t);
  const file = path.join(root, "unindexed");
  const other = path.join(root, "next.mp4");
  await writeFile(file, "");
  const paths = [file, root, other, "", null, file + "\0suffix", file];
  assert.deepEqual(await client.checkMediaPathsExist(paths), [true, false, false, false, false, false, true]);
  await rename(file, other);
  assert.deepEqual(await client.checkMediaPathsExist(paths), [false, false, true, false, false, false, false]);
  assert.deepEqual(await client.checkMediaPathsExist([]), []);
  const invalid = { path: other + "\0suffix" };
  assert.deepEqual(await client.computeMediaBaselines([invalid]), [{ ...invalid, baseline: null }]);
  assert.deepEqual(await client.preflightCheckMedia([invalid]), [{ ...invalid, status: "missing" }]);
  assert.equal(existsSync(client.databasePath()), false);
});

// Observe the actual read instead of sleeping for an assumed disk speed.
async function waitForOpenFile(client, file) {
  const fds = "/proc/" + client.child.pid + "/fd";
  await until(async () => {
    const files = await Promise.all((await readdir(fds)).map(fd => readlink(path.join(fds, fd)).catch(() => "")));
    return files.includes(file);
  }, 5000, 1);
}

test("preflight retries a path replaced while its previous inode is open", { skip: process.platform !== "linux" }, async t => {
  const { client, root } = await fixture(t);
  const file = path.join(root, "clip.mp4");
  const replacement = file + ".new";
  await writeFile(file, "");
  await truncate(file, 256 * 1024 * 1024);
  await writeFile(replacement, "changed");
  const fileHash = await client.hashFile(file);
  const pending = client.preflightCheckMedia([{
    path: file, modifiedTime: "drift", fileHash, fileHashAlg: "xxh3-64",
  }]);
  await waitForOpenFile(client, file);
  await rename(replacement, file);
  const [result] = await pending;
  assert.equal(result.status, "changed");
  assert.equal(result.currentSizeBytes, 7);
  assert.equal(result.currentFileHash, await client.hashFile(file));
});

test("staged lookup reports a miss if the file disappears during verification", { skip: process.platform !== "linux" }, async t => {
  const { client, root } = await fixture(t);
  const snapshotId = "0123456789abcdef";
  const file = path.join(root, snapshotId + ".mp4");
  await writeFile(file, "");
  await truncate(file, 128 * 1024 * 1024);
  await client.ensureStarted();
  const lookup = client.statStagedMediaFile({ sourcePath: "song.mp4", stagingDir: root, snapshotId });
  await waitForOpenFile(client, file);
  await rm(file);
  assert.equal(await lookup, null);
});

test("a competing publisher cannot win a staged filename with different bytes", { skip: process.platform !== "linux" }, async t => {
  const { client, root } = await fixture(t);
  const sourcePath = path.join(root, "source.mp4");
  await writeFile(sourcePath, "");
  await truncate(sourcePath, 128 * 1024 * 1024);
  const snapshotId = await client.hashFile(sourcePath);
  const destination = path.join(root, snapshotId + ".mp4");
  const request = { sourcePath, snapshotId, stagingDir: root };
  const staging = client.ensureStagedMediaFile(request);
  await until(async () => (await readdir(root)).some(name => name.startsWith(".ems-stage-")), 5000, 1);
  await writeFile(destination, "different", { flag: "wx" });
  await assert.rejects(staging, /Conflicting staged snapshot/);
  assert.equal(await client.statStagedMediaFile(request), null);
  await assert.rejects(client.ensureStagedMediaFile(request), /Conflicting staged snapshot/);
  assert.equal(await readFile(destination, "utf8"), "different");
  assert.ok(!(await readdir(root)).some(name => name.startsWith(".ems-stage-")));
});

test("staging verifies new copies before publication and reuses pins without the original", async t => {
  const { client, root } = await fixture(t);
  const stagingDir = path.join(root, "staging");
  const sourcePath = path.join(root, "clip.Final.MP4");
  const snapshotId = "9555e8555c62dcfd";
  const request = { stagingDir, sourcePath, snapshotId };
  const staged = path.join(stagingDir, snapshotId + ".mp4");
  await writeFile(sourcePath, "wrong");
  await assert.rejects(client.ensureStagedMediaFile(request), /source changed/);
  assert.equal(await client.statStagedMediaFile(request), null);
  assert.equal(await client.probeMediaStaging(stagingDir), true);
  assert.deepEqual(await readdir(stagingDir), []);

  await writeFile(sourcePath, "hello");
  assert.equal(await client.ensureStagedMediaFile({ ...request, snapshotId: snapshotId.toUpperCase() }), staged);
  await writeFile(sourcePath, "world");
  assert.equal(await readFile(staged, "utf8"), "hello");
  await rm(sourcePath);
  assert.equal(await client.ensureStagedMediaFile(request), staged);
  const info = await stat(staged);
  assert.deepEqual(await client.statStagedMediaFile(request), {
    stagedPath: staged, info: { size: 5, mtimeMs: info.mtimeMs },
  });
  assert.deepEqual(await readdir(stagingDir), [path.basename(staged)]);
  await writeFile(staged, "wrong");
  await utimes(staged, info.atime, info.mtime);
  assert.equal(await client.statStagedMediaFile(request), null);
  assert.equal(existsSync(client.databasePath()), false);
});

test("staging deletes only eligible snapshot names in the staging directory", async t => {
  const { client, root } = await fixture(t);
  const stagingDir = path.join(root, "staging");
  const first = "9555e8555c62dcfd";
  const second = "0123456789abcdef";
  const names = [first, first.toUpperCase() + ".mp4", first + ".wav", second + ".mp3"];
  const referenced = "1111111111111111", held = "2222222222222222";
  const keep = ["staging-index.json", first + ".mp4.tmp", referenced + ".mp4", held + ".wav", "notes"];
  const probe = ".ems-reflink-probe-abandoned";
  const folder = path.join(stagingDir, second + ".folder");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, first), "nested");
  for (const name of [...names, ...keep, probe]) await writeFile(path.join(stagingDir, name), "file");
  await writeFile(path.join(stagingDir, "staging-index.json"), JSON.stringify({
    schemaVersion: 1, recoverySnapshotIds: [held],
    projects: { "11111111-1111-4111-8111-111111111111": { snapshotIds: [referenced] } },
  }));
  await assert.rejects(client.callRaw("staging.ensure", [{
    stagingDir, fileName: first + ".x/escape", sourcePath: path.join(stagingDir, first),
  }]), /Invalid staged snapshot name/);
  await assert.rejects(client.deleteStagedSnapshots({ stagingDir, snapshotIds: [first, "../notes"] }), /Invalid/);
  assert.equal(await readFile(path.join(stagingDir, first), "utf8"), "file");
  await client.deleteStagedSnapshots({ stagingDir, snapshotIds: [first, second, first, referenced, held] });
  assert.deepEqual((await readdir(stagingDir)).sort(), [...keep, probe, path.basename(folder)].sort());
  await client.deleteStagedSnapshots({ stagingDir, snapshotIds: [], removeProbes: true });
  assert.deepEqual((await readdir(stagingDir)).sort(), [...keep, path.basename(folder)].sort());
  assert.equal(await readFile(path.join(folder, first), "utf8"), "nested");
});

test("staging repairs v1 reverse links and narrows a global recovery hold before cleanup", async t => {
  const { client, root: stagingDir } = await fixture(t);
  const indexPath = path.join(stagingDir, "staging-index.json");
  const projectGuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const ghost = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const owned = "0123456789abcdef", held = "abcdef0123456789", existingHold = "0000000000000000";
  const projectPath = path.join(stagingDir, "Música.emproj");
  await writeFile(indexPath, JSON.stringify({
    schemaVersion: 1, recoveryRequired: true, recoverySnapshotIds: [owned, existingHold],
    projects: {
      [projectGuid.toUpperCase()]: { path: projectPath, snapshotIds: [owned.toUpperCase(), owned, "bad", 1111111111111111] },
      invalid: { snapshotIds: [held] },
    },
    snapshots: {
      [owned.toUpperCase()]: { refCount: 0, protectedBy: [ghost, projectGuid.toUpperCase()], lastPinnedMs: 123 },
      [held]: { refCount: 2, projectGuids: [ghost], protectedBy: [projectGuid] },
    },
  }));
  for (const name of [owned + ".mp4", held.toUpperCase(), held + ".wav", "1111111111111111.wav.tmp"]) {
    await writeFile(path.join(stagingDir, name), "snapshot");
  }
  assert.deepEqual(await client.callRaw("staging.projectPaths", [{ stagingDir }]), [projectPath]);
  await client.callRaw("staging.maintain", [{ stagingDir, archives: [] }]);
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.recoveryRequired, false);
  assert.deepEqual(index.recoverySnapshotIds, [existingHold, held]);
  assert.deepEqual(index.projects[projectGuid].snapshotIds, [owned]);
  assert.deepEqual(index.snapshots, {
    [owned]: { refCount: 1, projectGuids: [projectGuid], protectedBy: [projectGuid], lastPinnedMs: 123 },
  });
  assert.equal(await readFile(path.join(stagingDir, held + ".wav"), "utf8"), "snapshot");

  const request = { stagingDir, projectGuid, projectPath };
  await client.callRaw("staging.register", [{ ...request, snapshotId: held }]);
  const pins = [{ snapshotId: owned, previousSnapshotId: held }];
  await client.callRaw("staging.reconcile", [{ ...request, pins }]);
  const registered = JSON.parse(await readFile(indexPath, "utf8"));
  assert.deepEqual(registered.recoverySnapshotIds, [existingHold]);
  assert.deepEqual(registered.snapshots[owned], index.snapshots[owned]);
  await client.callRaw("staging.reconcile", [{ ...request, pins, protectedSnapshotIds: [] }]);
  assert.deepEqual(JSON.parse(await readFile(indexPath, "utf8")).snapshots[owned].protectedBy, []);
  assert.equal(existsSync(client.databasePath()), false);
});

test("staging serializes registration with deletion and rejects malformed releases", async t => {
  const { client, root: stagingDir } = await fixture(t);
  const snapshotId = "9555e8555c62dcfd";
  const staged = path.join(stagingDir, snapshotId + ".mp4");
  const projectGuid = "11111111-1111-4111-8111-111111111111";
  const indexPath = path.join(stagingDir, "staging-index.json");
  await writeFile(staged, "hello");
  await client.ensureStarted();
  await Promise.all([
    client.statStagedMediaFile({ stagingDir, projectGuid, snapshotId, sourcePath: "clip.mp4" }),
    client.deleteStagedSnapshots({ stagingDir, snapshotIds: [snapshotId] }),
    client.callRaw("staging.register", [{ stagingDir, projectGuid, snapshotId }]),
  ]);
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  assert.equal(index.snapshots[snapshotId].refCount, 1);
  assert.equal(index.projects[projectGuid].unsaved, true);
  await assert.rejects(client.callRaw("staging.reconcile", [{ stagingDir, projectGuid }]), /pins/);
  await assert.rejects(client.callRaw("staging.reconcile", [{ stagingDir, projectGuid, pins: [{}] }]), /pin/);
  await assert.rejects(client.callRaw("staging.reconcile", [{ stagingDir, projectGuid: "bad", pins: [] }]), /GUID/);
  const archives = [
    { projectPath: "first.emproj", projectGuid, pins: [] },
    { projectPath: "last.emproj", projectGuid, pins: [{}] },
  ];
  await assert.rejects(client.callRaw("staging.releaseUnsaved", [{ stagingDir }]), /archives/);
  await assert.rejects(client.callRaw("staging.releaseUnsaved", [{ stagingDir, archives }]), /pin/);
  assert.deepEqual(JSON.parse(await readFile(indexPath, "utf8")), index);
  assert.equal(await readFile(staged, "utf8"), "hello");
  await client.callRaw("staging.releaseUnsaved", [{ stagingDir, archives: [] }]);
  assert.equal(existsSync(staged), false);
});

test("staging reloads a replaced index even when its size and mtime are unchanged", async t => {
  const { client, root: stagingDir } = await fixture(t);
  const indexPath = path.join(stagingDir, "staging-index.json");
  const original = "11111111-1111-4111-8111-111111111111";
  const replacement = "22222222-2222-4222-8222-222222222222";
  const later = "33333333-3333-4333-8333-333333333333";
  const snapshotId = "9555e8555c62dcfd";
  const register = projectGuid => client.callRaw("staging.register", [{ stagingDir, snapshotId, projectGuid }]);
  await register(original);
  const time = 1_700_000_000;
  await utimes(indexPath, time, time);
  await client.callRaw("staging.projectPaths", [{ stagingDir }]);
  const tmp = indexPath + ".replacement";
  await writeFile(tmp, (await readFile(indexPath, "utf8")).replaceAll(original, replacement));
  await utimes(tmp, time, time);
  await rename(tmp, indexPath);
  await register(later);
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  assert.deepEqual(index.snapshots[snapshotId].projectGuids, [replacement, later]);
  assert.equal(index.snapshots[snapshotId].refCount, 2);

  await rm(indexPath);
  await register(original);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(indexPath, "utf8")).projects), [original]);
});

test("an unsupported staging index holds all files until the directory can be inventoried", {
  skip: process.platform !== "linux" || process.getuid() === 0,
}, async t => {
  const { client, root: stagingDir } = await fixture(t);
  const indexPath = path.join(stagingDir, "staging-index.json");
  const snapshotId = "9555e8555c62dcfd";
  const staged = path.join(stagingDir, snapshotId + ".mp4");
  await writeFile(staged, "hello");
  await writeFile(indexPath, JSON.stringify({ schemaVersion: 2 }));
  // Existing names can be opened and replaced, but enumeration is denied.
  await chmod(stagingDir, 0o300);
  try {
    await client.callRaw("staging.projectPaths", [{ stagingDir }]);
    assert.equal(JSON.parse(await readFile(indexPath, "utf8")).recoveryRequired, true);
  } finally {
    await chmod(stagingDir, 0o700);
  }
  await client.callRaw("staging.maintain", [{ stagingDir, archives: [] }]);
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  assert.equal(index.recoveryRequired, false);
  assert.deepEqual(index.recoverySnapshotIds, [snapshotId]);
  assert.equal(await readFile(staged, "utf8"), "hello");
});

test("failed staging index commits keep the last committed pins and bytes", {
  skip: process.platform !== "linux" || process.getuid() === 0,
}, async t => {
  const { client, root } = await fixture(t);
  const stagingDir = path.join(root, "staging");
  const snapshotId = "9555e8555c62dcfd";
  const owner = { stagingDir, projectGuid: "11111111-1111-4111-8111-111111111111" };
  await client.callRaw("staging.register", [{ ...owner, snapshotId }]);
  const staged = path.join(stagingDir, snapshotId);
  await writeFile(staged, "hello");
  const indexPath = path.join(stagingDir, "staging-index.json");
  const before = await readFile(indexPath);
  await chmod(stagingDir, 0o500);
  try {
    await assert.rejects(client.callRaw("staging.reconcile", [{ ...owner, pins: [] }]));
  } finally {
    await chmod(stagingDir, 0o700);
  }
  assert.deepEqual(await readFile(indexPath), before);
  await client.deleteStagedSnapshots({ stagingDir, snapshotIds: [snapshotId] });
  assert.equal(await readFile(staged, "utf8"), "hello");
  await client.callRaw("staging.reconcile", [{ ...owner, pins: [] }]);
  assert.deepEqual(await readdir(stagingDir), ["staging-index.json"]);
});

test("media batches retain queue order, Node timestamps and XXH3 preflight decisions without opening SQLite", async t => {
  const { client, root } = await fixture(t);
  const clip = path.join(root, "intro.mp4");
  const token = "ems-media://token/1";
  const missing = path.join(root, "missing.mp4");
  const remote = "https://example.com/live.m3u8";
  await writeFile(clip, "hello");
  await utimes(clip, 1_600_000_000, 1_600_000_000.0008);
  const info = await stat(clip);
  const baseline = {
    sizeBytes: 5, modifiedTime: info.mtime.toISOString(), fileHash: "9555e8555c62dcfd", fileHashAlg: "xxh3-64",
  };
  assert.deepEqual(await client.computeMediaVersion(clip), { ...baseline, mtimeMs: info.mtimeMs });
  const skipped = [remote, "bible://1", "song://1", missing, root];
  assert.deepEqual(await client.computeMediaBaselines([
    { path: token, fsPath: clip },
    ...skipped.map(path => ({ path })),
    { path: clip },
  ]), [
    { path: token, baseline },
    ...skipped.map(path => ({ path, baseline: null })),
    { path: clip, baseline },
  ]);

  const saved = { path: clip, ...baseline };
  const checks = await client.preflightCheckMedia([
    { ...saved, path: token, resolvedFsPath: clip },
    { path: remote },
    { path: "blob:video" },
    { path: missing },
    { path: root },
    null,
    { path: clip, fileHashAlg: "other", fileHash: baseline.fileHash },
    { path: clip, fileHashAlg: "xxh3-64", fileHash: "invalid" },
    { path: clip, sizeBytes: 5 },
    { ...saved, sizeBytes: 4 },
    { path: clip, modifiedTime: "2000-01-01T00:00:00.000Z", sizeBytes: 5 },
    { ...saved, fileHash: baseline.fileHash.toUpperCase(), modifiedTime: "" },
  ]);
  const current = {
    currentSizeBytes: 5, currentModifiedTime: baseline.modifiedTime, currentMtimeMs: info.mtimeMs,
  };
  assert.deepEqual(checks, [
    { path: token, status: "ok", ...current },
    { path: remote, status: "ok" },
    { path: "blob:video", status: "ok" },
    { path: missing, status: "missing" },
    { path: root, status: "missing" },
    { path: "", status: "missing" },
    { path: clip, status: "unverifiable", ...current },
    { path: clip, status: "unverifiable", ...current },
    { path: clip, status: "ok", ...current },
    { path: clip, status: "changed", confirmedByHash: false, ...current },
    { path: clip, status: "changed", confirmedByHash: false, ...current },
    { path: clip, status: "ok", ...current, currentFileHash: baseline.fileHash, currentFileHashAlg: "xxh3-64" },
  ]);
  // Some editors preserve both size and mtime. A pending watch warning
  // or incomplete baseline must not be dismissed by timestamp alone.
  const stale = { ...saved, fileHash: "0000000000000000" };
  const rechecked = await client.preflightCheckMedia([
    { ...stale, verifyHash: true },
    { ...stale, sizeBytes: undefined },
  ]);
  for (const result of rechecked) {
    assert.equal(result.status, "changed");
    assert.equal(result.confirmedByHash, true);
    assert.equal(result.currentFileHash, baseline.fileHash);
  }
  await utimes(clip, 1_700_000_000, 1_700_000_000);
  const [touched] = await client.preflightCheckMedia([saved]);
  assert.equal(touched.status, "ok");
  assert.equal(touched.currentFileHash, baseline.fileHash);
  await writeFile(clip, "world");
  const [changed] = await client.preflightCheckMedia([saved]);
  assert.equal(changed.status, "changed");
  assert.equal(changed.confirmedByHash, true);
  assert.equal(changed.currentFileHash, await client.hashFile(clip));
  assert.equal(existsSync(client.databasePath()), false);
});

test("indexed relink searches only the selected subtree, verifies live files and preserves ties", async t => {
  const { client, root } = await fixture(t);
  const folder = path.join(root, "gallery");
  const searchRoot = path.join(folder, "set");
  const file = path.join(searchRoot, "one", "Intro.mp4");
  for (const dir of ["one", "two", "three", "build", "node_modules"]) {
    await mkdir(path.join(searchRoot, dir), { recursive: true });
    await writeFile(path.join(searchRoot, dir, dir === "three" ? "INTRO.mp4" : "Intro.mp4"),
      dir === "two" ? "world" : "hello");
  }
  await writeFile(path.join(folder, "Intro.mp4"), "hello");
  await client.addFiles([file]);
  const source = await client.addSource(folder);
  await client.scanSource(source.id);
  const progress = [];
  const originalPath = "C:\\old\\Intro.mp4";
  const item = { originalPath, sizeBytes: 5, fileHash: "9555E8555C62DCFD", fileHashAlg: "xxh3-64" };
  const result = await client.findRelinkMatches({
    searchRoot,
    missingItems: [
      { index: 7, ...item },
      { index: 4, originalPath },
      { index: 5, originalName: "Intro.mp4", sizeBytes: 6 },
      { index: 2, path: "/old/not-here.mp4" },
      { index: 1, ...item, fileHash: "0000000000000000" },
    ],
  }, { onProgress: p => progress.push(p.scannedFiles) });
  assert.deepEqual(progress, [0], "complete indexed folder needs no directory walk");
  assert.deepEqual(result.matches, [{
    index: 7, path: file, originalPath, sizeBytes: 5, modifiedTime: (await stat(file)).mtime.toISOString(),
    fileHash: "9555e8555c62dcfd", fileHashAlg: "xxh3-64",
  }]);
  assert.deepEqual(result.unresolved, [
    { index: 4, name: "Intro.mp4", reason: "ambiguous", candidateCount: 3 },
    { index: 5, name: "Intro.mp4", reason: "metadata-mismatch" },
    { index: 2, name: "not-here.mp4", reason: "not-found" },
    { index: 1, name: "Intro.mp4", reason: "metadata-mismatch" },
  ]);

  // The old rows still point at the old files before the watcher's rescan.
  const moved = path.join(searchRoot, "new", "Intro.mp4");
  await mkdir(path.dirname(moved));
  await rename(file, moved);
  await writeFile(file, "world");
  const after = await client.findRelinkMatches({ searchRoot, missingItems: [{ index: 7, ...item }] });
  assert.equal(after.matches[0].path, moved);
});

test("relink walks unindexed and hidden folders, ignores links and excluded directories and reports progress", async t => {
  const { client, root } = await fixture(t);
  const searchRoot = path.join(root, "search");
  const hidden = path.join(searchRoot, ".slides");
  await mkdir(hidden, { recursive: true });
  const file = path.join(hidden, "Hymn.custom");
  await writeFile(file, "hello");
  for (const name of [".git", "node_modules", "derived", "dist", "build", ".cache", ".config"]) {
    await mkdir(path.join(searchRoot, name));
    await writeFile(path.join(searchRoot, name, "Hymn.custom"), "hello");
  }
  if (process.platform !== "win32") {
    await symlink(searchRoot, path.join(hidden, "loop"));
    await symlink(file, path.join(searchRoot, "Hymn.custom"));
  }
  const added = path.join(searchRoot, "song.mp3");
  await writeFile(added, "hello");
  await client.addFiles([added]);
  await writeFile(path.join(hidden, "song.mp3"), "hello");
  const song = { index: 0, name: "song.mp3" };
  const partial = await client.findRelinkMatches({ searchRoot, missingItems: [song] });
  assert.equal(partial.unresolved[0].reason, "ambiguous", "Added Files cannot rule out an unindexed duplicate");
  const source = await client.addSource(searchRoot);
  await client.scanSource(source.id);
  const indexed = await client.findRelinkMatches({ searchRoot, missingItems: [song] });
  assert.deepEqual(indexed, partial, "a hidden directory also requires a full search");

  for (let i = 0; i < 4; i++) {
    const dir = path.join(searchRoot, String(i));
    await mkdir(dir);
    await Promise.all(Array.from({ length: 51 }, (_, j) => writeFile(path.join(dir, String(j)), "")));
  }
  const progress = [];
  const result = await client.findRelinkMatches({
    searchRoot, missingItems: [{ index: 1, path: "/old/hymn.CUSTOM" }, song],
  }, { onProgress: p => progress.push(p.scannedFiles) });
  assert.deepEqual(result.matches, [{
    index: 1, path: file, sizeBytes: 5, modifiedTime: (await stat(file)).mtime.toISOString(),
  }]);
  assert.deepEqual(result.unresolved, [{ index: 0, name: "song.mp3", reason: "ambiguous", candidateCount: 2 }]);
  assert.equal(progress.at(-1), 207);
  assert.ok(progress.length >= 2 && progress.every((n, i) => !i || n > progress[i - 1]));
});

test("the service accepts relink cancellation immediately and continues serving other requests", async t => {
  const { client, root } = await fixture(t);
  const clip = path.join(root, "clip.mp4");
  await writeFile(clip, "");
  await truncate(clip, 64 * 1024 * 1024);
  await client.ensureStarted();
  const request = client.request("media.relink", [{
    searchRoot: root,
    missingItems: [{ index: 0, name: "clip.mp4", fileHash: "9555e8555c62dcfd", fileHashAlg: "xxh3-64" }],
  }], 5000);
  const [id] = client.pending.keys();
  client.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } }) + "\n");
  await assert.rejects(request, { code: -32800 });
  assert.equal((await client.preflightCheckMedia([{ path: clip }]))[0].status, "unverifiable");
});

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
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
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

async function until(check, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(15);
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
      client.watchReady(),
      client.ready(),
    ]);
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
      const {id,params:[{path}]}=JSON.parse(line);
      fs.appendFileSync(path+'.started','x');
      fs.writeFileSync(path+'.pid',String(process.pid));
      if(path.includes('hang-')) return;
      if(path.endsWith('crash.mp4')) process.exit(1);
      setTimeout(()=>{
        fs.writeFileSync(path+'.png','test');
        console.log(JSON.stringify({id,result:{ok:true,output:path+'.png',mtime:process.pid}}));
      },path.endsWith('shared.mp4') ? 600 : 250);
    });`,
    );
    client.getSpawnSpec = () => ({
      command: target,
      env: { ...process.env, PATH: bin + ":" + process.env.PATH },
    });
    const files = ["hang-a.mp4", "hang-b.mp4", "normal.mp4", "next.mp4"].map((name) => path.join(root, name));
    await Promise.all(files.map((f) => writeFile(f, "hello")));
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
    const shutdown = path.join(root, "hang-shutdown.mp4");
    await writeFile(shutdown, "hello");
    const pending = assert.rejects(client.generateVideoPoster(shutdown), /closed/);
    await until(() => existsSync(shutdown + ".pid"));
    const pid = Number(await readFile(shutdown + ".pid", "utf8"));
    assert.ok(pid > 0);
    await client.closeGracefully();
    await pending;
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (e) {
        return e.code === "ESRCH";
      }
    }, 1500);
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
    const [added] = await client.addFiles([file]);
    const thumb = await client.thumbnail({ itemId: added.id });
    const dir = path.join(root, "healthy");
    await mkdir(dir);
    const { id } = await client.addSource(dir);
    await client.scanSource(id);
    await rename(file, file + ".saved");
    await symlink(file, file);
    await writeFile(path.join(dir, "added.png"), png);
    await assert.rejects(client.refreshAll(), /added-files/);
    const all = await client.snapshot();
    assert.equal(all.sources.find((s) => s.id === "added-files").status, "error");
    assert.equal(all.sources.find((s) => s.id === id).itemCount, 1);
    assert.ok(existsSync(thumb.output));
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

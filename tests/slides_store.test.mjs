import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createBlankDeck, createBlankPage } from "../src/shared/app-slide-utils.mjs";
import { SongsRpcClient } from "../src/main-process/songs_rpc_client.mjs";

const devRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "derived");

function deck(id, title = "Deck", bodyText = "") {
  const result = createBlankDeck({ title, pages: [createBlankPage({ text: bodyText })] });
  if (id) result.id = id;
  else delete result.id;
  return result;
}

function createClient(userDataPath) {
  return new SongsRpcClient({
    app: { isPackaged: false, getPath: () => userDataPath },
    devRoot,
    modelsDir: null,
  });
}

async function withClient(run) {
  const userDataPath = await mkdtemp(path.join(os.tmpdir(), "ems-slides-rpc-"));
  const client = createClient(userDataPath);
  try {
    await run(client, userDataPath);
  } finally {
    await client.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
}

test("new decks receive generated IDs and unsafe caller IDs never collide", async () => {
  await withClient(async (client) => {
    const saved = await client.call("slides.save", [deck("renderer_provisional_id")]);
    assert.match(saved.id, /^deck_[0-9a-f]{32}$/);
    assert.equal((await client.call("slides.get", [saved.id])).title, "Deck");

    const first = await client.call("slides.save", [deck("a/b", "First")]);
    const second = await client.call("slides.save", [deck("a?b", "Second")]);
    assert.notEqual(first.id, second.id);
    assert.equal((await client.call("slides.get", [first.id])).title, "First");
    assert.equal((await client.call("slides.get", [second.id])).title, "Second");
  });
});

test("duplicate gets a distinct generated ID and remains independently addressable", async () => {
  await withClient(async (client) => {
    const original = await client.call("slides.save", [deck(null, "Original", "Verse text")]);
    const copy = await client.call("slides.duplicate", [original.id, {}]);
    assert.match(copy.id, /^deck_[0-9a-f]{32}$/);
    assert.notEqual(copy.id, original.id);
    assert.equal((await client.call("slides.get", [copy.id])).title, "Original (Copy)");
  });
});

test("moving a deck persists updatedAt and folder deletion clears deck references", async () => {
  await withClient(async (client) => {
    const folder = await client.call("slides.folders.create", ["Service"]);
    const saved = await client.call("slides.save", [deck(null, "Move Me")]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const moved = await client.call("slides.moveToFolder", [saved.id, folder.id]);
    const persisted = await client.call("slides.get", [saved.id]);
    assert.equal(moved.folderId, folder.id);
    assert.equal(moved.updatedAt, persisted.updatedAt);
    assert.notEqual(moved.updatedAt, saved.updatedAt);

    const renamed = await client.call("slides.folders.rename", [folder.id, "Sunday Service"]);
    assert.equal(renamed.name, "Sunday Service");

    assert.equal(await client.call("slides.folders.delete", [folder.id]), true);
    assert.equal((await client.call("slides.get", [saved.id])).folderId, null);
  });
});

test("overlapping first saves and a retry after restart address the same deck", async () => {
  const userDataPath = await mkdtemp(path.join(os.tmpdir(), "ems-slides-restart-"));
  const client = createClient(userDataPath);
  try {
    const draft = deck("provisional-id");
    const [first, second] = await Promise.all([
      client.call("slides.save", [draft]),
      client.call("slides.save", [{ ...draft, title: "Second" }]),
    ]);
    assert.equal(first.id, second.id);
    await client.close();

    const restarted = createClient(userDataPath);
    try {
      const third = await restarted.call("slides.save", [{ ...draft, title: "Third" }]);
      assert.equal(third.id, first.id);
      assert.equal(third.draftId, draft.id);
      assert.equal((await restarted.call("slides.get", [first.id])).title, "Third");
      assert.equal((await restarted.call("slides.list", [{}])).length, 1);
      const copy = await restarted.call("slides.duplicate", [first.id, {}]);
      assert.notEqual(copy.id, first.id);
      await restarted.call("slides.save", [{ ...draft, title: "Fourth" }]);
      assert.equal((await restarted.call("slides.get", [copy.id])).title, "Third (Copy)");
    } finally {
      await restarted.close();
    }
  } finally {
    await rm(userDataPath, { recursive: true, force: true });
  }
});

test("slides.list supports FTS5 slide body search and folder filtering", async () => {
  await withClient(async (client) => {
    const folder = await client.call("slides.folders.create", ["Announcements"]);
    const welcome = await client.call("slides.save", [
      deck(null, "Sunday Welcome", "Youth retreat starts Friday evening"),
    ]);
    await client.call("slides.moveToFolder", [welcome.id, folder.id]);
    await client.call("slides.save", [
      deck(null, "Evening Prayer", "Quiet reflection and worship"),
    ]);

    const bodyMatch = await client.call("slides.list", [{ search: "retreat" }]);
    assert.equal(bodyMatch.length, 1);
    assert.equal(bodyMatch[0].id, welcome.id);

    const folderMatch = await client.call("slides.list", [{ folderId: folder.id }]);
    assert.equal(folderMatch.length, 1);
    assert.equal(folderMatch[0].id, welcome.id);

    const unfiled = await client.call("slides.list", [{ folderId: "" }]);
    assert.equal(unfiled.length, 1);
    assert.equal(unfiled[0].title, "Evening Prayer");
  });
});

test("one-time legacy decks directory migration imports decks and preserves corrupt folders", async () => {
  const userDataPath = await mkdtemp(path.join(os.tmpdir(), "ems-slides-migrate-"));
  const decksDir = path.join(userDataPath, "decks");
  await mkdir(decksDir, { recursive: true });
  await writeFile(path.join(decksDir, ".folders.json"), "{broken", "utf8");
  await writeFile(
    path.join(decksDir, "legacy_id.ems-slide.json"),
    JSON.stringify({ ...deck("legacy/id", "Legacy Deck", "Imported slide lyrics"), _draftId: "draft_1" }),
    "utf8",
  );

  const client = createClient(userDataPath);
  try {
    await assert.rejects(client.call("slides.ready"), /could not import 1 legacy slide.*\.folders\.json/);
    const entries = await readdir(decksDir);
    const backup = entries.find((entry) => entry.startsWith(".folders.json.corrupt-"));
    assert.ok(backup, "unreadable .folders.json should be retained as backup");
    assert.equal(await readFile(path.join(decksDir, backup), "utf8"), "{broken");

    const migrated = await client.call("slides.get", ["legacy/id"]);
    assert.equal(migrated.title, "Legacy Deck");
    const searched = await client.call("slides.list", [{ search: "Imported" }]);
    assert.equal(searched.length, 1);
    assert.equal(searched[0].id, "legacy/id");
  } finally {
    await client.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

test("a partial import retries only failed decks after restart", async () => {
  await withClient(async (client, userDataPath) => {
    const dir = path.join(userDataPath, "decks");
    await mkdir(dir);
    await writeFile(path.join(dir, "first.ems-slide.json"), JSON.stringify(deck("first")));
    const broken = path.join(dir, "second.ems-slide.json");
    await writeFile(broken, "{broken");
    await assert.rejects(client.call("slides.ready"), /could not import 1 legacy slide/);
    assert.equal((await client.call("slides.list", [{}]))[0].id, "first");
    await client.call("slides.delete", ["first"]);
    await client.close();
    await writeFile(broken, JSON.stringify(deck("second")));
    const restarted = createClient(userDataPath);
    try {
      assert.equal(await restarted.call("slides.ready"), true);
      assert.deepEqual((await restarted.call("slides.list", [{}])).map(deck => deck.id), ["second"]);
    } finally {
      await restarted.close();
    }
  });
});

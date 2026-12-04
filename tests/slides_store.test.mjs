import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SlidesStore } from "../src/main-process/slides_store.mjs";

function deck(id, title = "Deck") {
  return {
    schema: "ems.slideDeck.v1",
    ...(id ? { id } : {}),
    title,
    canvas: { width: 1920, height: 1080 },
    pages: [{ id: "page_1", objects: [] }],
    pageSequence: ["page_1"],
  };
}

async function withStore(run) {
  const userDataPath = await mkdtemp(path.join(os.tmpdir(), "ems-slides-store-"));
  try {
    await run(new SlidesStore({ userDataPath }), path.join(userDataPath, "decks"));
  } finally {
    await rm(userDataPath, { recursive: true, force: true });
  }
}

test("new decks receive generated IDs that are also used as filenames", async () => {
  await withStore(async (store, root) => {
    const saved = await store.save(deck("renderer_provisional_id"));
    assert.match(saved.id, /^deck_[0-9a-f]{32}$/);
    assert.equal((await store.get(saved.id)).title, "Deck");
    assert.deepEqual(await readdir(root), [`${saved.id}.ems-slide.json`]);
  });
});

test("different unsafe caller IDs cannot collide or overwrite decks", async () => {
  await withStore(async (store) => {
    const first = await store.save(deck("a/b", "First"));
    const second = await store.save(deck("a?b", "Second"));
    assert.notEqual(first.id, second.id);
    assert.equal((await store.get(first.id)).title, "First");
    assert.equal((await store.get(second.id)).title, "Second");
  });
});

test("legacy decks are looked up by exact embedded ID and migrate safely", async () => {
  await withStore(async (store, root) => {
    await mkdir(root, { recursive: true });
    const legacy = deck("a/b", "Legacy");
    const legacyPath = path.join(root, "a_b.ems-slide.json");
    await writeFile(legacyPath, JSON.stringify(legacy), "utf8");

    assert.equal((await store.get("a/b")).title, "Legacy");
    const saved = await store.save({ ...legacy, title: "Updated" });
    assert.equal(saved.id, "a/b");
    assert.equal((await store.get("a/b")).title, "Updated");

    const files = await readdir(root);
    assert.equal(files.length, 1);
    assert.match(files[0], /^deck_[0-9a-f]{32}\.ems-slide\.json$/);
    assert.equal(JSON.parse(await readFile(path.join(root, files[0]), "utf8")).id, "a/b");
  });
});

test("failed legacy migration removes the conflicting replacement", async () => {
  await withStore(async (store, root) => {
    await mkdir(root, { recursive: true });
    const legacy = deck("legacy/custom", "Legacy");
    const legacyPath = path.join(root, "legacy_custom.ems-slide.json");
    await writeFile(legacyPath, JSON.stringify(legacy), "utf8");
    const removeDeckFile = store._removeDeckFile.bind(store);
    store._removeDeckFile = async filePath => {
      if (filePath === legacyPath) throw new Error("injected legacy removal failure");
      return removeDeckFile(filePath);
    };

    await assert.rejects(
      store.save({ ...legacy, title: "Replacement" }),
      /injected legacy removal failure/,
    );

    assert.deepEqual(await readdir(root), [path.basename(legacyPath)]);
    assert.equal((await store.get(legacy.id)).title, "Legacy");
  });
});

test("duplicate gets a distinct generated ID and remains independently addressable", async () => {
  await withStore(async (store) => {
    const original = await store.save(deck(null, "Original"));
    const copy = await store.duplicate(original.id);
    assert.match(copy.id, /^deck_[0-9a-f]{32}$/);
    assert.notEqual(copy.id, original.id);
    assert.equal((await store.get(copy.id)).title, "Original (Copy)");
  });
});

test("moving a deck returns the timestamp that was persisted", async () => {
  await withStore(async (store) => {
    const saved = await store.save(deck(null, "Move Me"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const moved = await store.moveToFolder(saved.id, "folder_one");
    const persisted = await store.get(saved.id);
    assert.equal(moved.folderId, "folder_one");
    assert.equal(moved.updatedAt, persisted.updatedAt);
    assert.notEqual(moved.updatedAt, saved.updatedAt);
  });
});

test("corrupt folder metadata is preserved before a new folder file is written", async () => {
  await withStore(async (store, root) => {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, ".folders.json"), "{broken", "utf8");

    assert.deepEqual(await store.listFolders(), []);
    await store.createFolder("Recovered");

    const entries = await readdir(root);
    const backup = entries.find((entry) => entry.startsWith(".folders.json.corrupt-"));
    assert.ok(backup, "the unreadable metadata should be retained as a backup");
    assert.equal(await readFile(path.join(root, backup), "utf8"), "{broken");
    assert.equal(
      JSON.parse(await readFile(path.join(root, ".folders.json"), "utf8")).folders[0].name,
      "Recovered",
    );
  });
});

test("failed folder writes do not mutate the in-memory folder cache", async () => {
  await withStore(async (store) => {
    const originalPersist = store._persistFolders.bind(store);
    store._persistFolders = async () => {
      throw new Error("injected folder write failure");
    };
    await assert.rejects(store.createFolder("Phantom"), /injected folder write failure/);
    assert.deepEqual(await store.listFolders(), []);

    store._persistFolders = originalPersist;
    const folder = await store.createFolder("Original");
    store._persistFolders = async () => {
      throw new Error("injected folder rename failure");
    };
    await assert.rejects(
      store.renameFolder(folder.id, "Phantom Rename"),
      /injected folder rename failure/,
    );
    assert.equal((await store.listFolders())[0].name, "Original");
  });
});

test("folder deletion rolls deck changes back when one deck cannot be updated", async () => {
  await withStore(async (store) => {
    const folder = await store.createFolder("Service");
    const first = await store.save({ ...deck(null, "First"), folderId: folder.id });
    const second = await store.save({ ...deck(null, "Second"), folderId: folder.id });
    const originalSave = store._save.bind(store);
    let clearAttempts = 0;
    store._save = async candidate => {
      if (candidate.folderId === null && ++clearAttempts === 2) {
        throw new Error("injected deck write failure");
      }
      return originalSave(candidate);
    };

    await assert.rejects(store.deleteFolder(folder.id), /injected deck write failure/);

    assert.equal((await store.get(first.id)).folderId, folder.id);
    assert.equal((await store.get(second.id)).folderId, folder.id);
    assert.equal((await store.listFolders()).some((entry) => entry.id === folder.id), true);
  });
});

test("deck deletion propagates filesystem errors", async () => {
  await withStore(async (store, root) => {
    await mkdir(root, { recursive: true });
    const directoryPath = path.join(root, "not-a-deck-file");
    await mkdir(directoryPath);
    store._findDeckRecord = async () => ({
      deck: deck("legacy"),
      filePath: directoryPath,
      fileName: path.basename(directoryPath),
    });

    await assert.rejects(store.delete("legacy"), /directory|operation not permitted|EISDIR/i);
  });
});

test("overlapping first saves and a retry after restart address the same deck", async () => {
  await withStore(async (store, root) => {
    const draft = deck("provisional-id");
    const [first, second] = await Promise.all([store.save(draft), store.save({ ...draft, title: "Second" })]);
    assert.equal(first.id, second.id);
    const restarted = new SlidesStore({ userDataPath: path.dirname(root) });
    const third = await restarted.save({ ...draft, title: "Third" });
    assert.equal(third.id, first.id);
    assert.equal(third.draftId, draft.id);
    assert.equal((await restarted.get(first.id)).title, "Third");
    assert.equal((await restarted.list()).length, 1);
    const copy = await restarted.duplicate(first.id);
    assert.notEqual(copy.id, first.id);
    await restarted.save({ ...draft, title: "Fourth" });
    assert.equal((await restarted.get(copy.id)).title, "Third (Copy)");
  });
});

test("folder reads wait for a failed write to roll back", async () => {
  await withStore(async store => {
    await store.createFolder("Existing");
    const writing = Promise.withResolvers();
    const finish = Promise.withResolvers();
    store._persistFolders = () => { writing.resolve(); return finish.promise; };
    const create = assert.rejects(store.createFolder("Uncommitted"), /disk full/);
    await writing.promise;
    const listing = store.listFolders();
    finish.reject(new Error("disk full"));
    await create;
    assert.deepEqual((await listing).map(folder => folder.name), ["Existing"]);
  });
});

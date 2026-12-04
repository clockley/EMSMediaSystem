/*
Copyright (C) 2026 Christian Lockley

Main-process file-system store for EMS slide decks. Each deck is persisted
as a single JSON file in `<userData>/decks/<id>.ems-slide.json`. A lightweight
in-memory index is rebuilt by scanning the directory on demand.

This module is loaded by the Electron main process and is not exposed to
renderers directly — `src/main-process/main.mjs` registers `slides:*` IPC handlers that
call into it.
*/

import { randomUUID } from "crypto";
import { mkdir, readdir, readFile, rename, rm, stat } from "fs/promises";
import path from "path";
import writeFileAtomic from "write-file-atomic";

const DECK_FILE_SUFFIX = ".ems-slide.json";
const SCHEMA_ID = "ems.slideDeck.v1";

function shortId(prefix = "deck") {
  try {
    const uuid =
      typeof globalThis !== "undefined" &&
      globalThis.crypto &&
      typeof globalThis.crypto.randomUUID === "function"
        ? globalThis.crypto.randomUUID().replace(/-/g, "")
        : "";
    if (uuid) return `${prefix}_${uuid.slice(0, 12)}`;
  } catch {}
  return `${prefix}_${Math.random().toString(36).slice(2, 14)}`;
}

function generatedDeckId() {
  return `deck_${randomUUID().replace(/-/g, "")}`;
}

function isGeneratedDeckId(id) {
  return /^deck_[0-9a-f]{32}$/.test(id);
}

function normalizePageSequence(pages, pageSequence) {
  const pageIds = (Array.isArray(pages) ? pages : [])
    .map((page) => page?.id)
    .filter((id) => typeof id === "string" && id);
  const validIds = new Set(pageIds);
  const seen = new Set();
  const sequence = [];
  const source = Array.isArray(pageSequence) ? pageSequence : pageIds;
  for (const rawId of source) {
    const id = typeof rawId === "string" ? rawId : String(rawId || "");
    if (!id || !validIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    sequence.push(id);
  }
  for (const id of pageIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    sequence.push(id);
  }
  return sequence;
}

function deckPageCount(deck) {
  return normalizePageSequence(deck?.pages, deck?.pageSequence).length;
}

function summarizeDeck(deck) {
  if (!deck || typeof deck !== "object") return null;
  return {
    id: deck.id,
    title: deck.title || "Untitled Deck",
    folderId: typeof deck.folderId === "string" ? deck.folderId : null,
    pageCount: deckPageCount(deck),
    updatedAt: deck.updatedAt || null,
    createdAt: deck.createdAt || null,
  };
}

export class SlidesStore {
  constructor({ userDataPath }) {
    if (!userDataPath) throw new Error("SlidesStore requires userDataPath");
    this.root = path.join(userDataPath, "decks");
    this.foldersFile = path.join(this.root, ".folders.json");
    this._foldersCache = null;
    this._operationQueue = Promise.resolve();
  }

  _enqueue(task) {
    const run = this._operationQueue.catch(() => {}).then(task);
    this._operationQueue = run.catch(() => {});
    return run;
  }

  async _ensureDir() {
    await mkdir(this.root, { recursive: true });
  }

  _deckPath(id) {
    if (!isGeneratedDeckId(id)) throw new Error("Invalid generated deck storage ID");
    return path.join(this.root, `${id}${DECK_FILE_SUFFIX}`);
  }

  async _deckRecords() {
    await this._ensureDir();
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    const records = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(DECK_FILE_SUFFIX)) continue;
      const filePath = path.join(this.root, entry.name);
      try {
        const deck = JSON.parse(await readFile(filePath, "utf8"));
        if (!deck || typeof deck !== "object" || typeof deck.id !== "string" || !deck.id) {
          console.warn("SlidesStore: ignored deck with no ID", entry.name);
          continue;
        }
        records.push({ deck, filePath, fileName: entry.name });
      } catch (err) {
        console.warn("SlidesStore: failed to parse", entry.name, err);
      }
    }
    return records;
  }

  async _findDeckRecord(id, { includeDraft = false } = {}) {
    if (typeof id !== "string" || !id) return null;
    // Generated IDs map directly to filenames, but still verify the embedded ID.
    if (isGeneratedDeckId(id)) {
      const filePath = this._deckPath(id);
      try {
        const deck = JSON.parse(await readFile(filePath, "utf8"));
        if (deck?.id === id) return { deck, filePath, fileName: path.basename(filePath) };
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
    // Legacy filenames were lossy sanitizations of IDs. Scan and compare the
    // exact embedded ID so two different IDs can never resolve to one file.
    const records = await this._deckRecords();
    return records.find(record => record.deck.id === id) ||
      (includeDraft && records.find(record => record.deck._draftId === id)) || null;
  }

  async _loadFolders() {
    if (this._foldersCache) return this._foldersCache;
    try {
      const raw = await readFile(this.foldersFile, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.folders)) {
        this._foldersCache = parsed.folders;
        return this._foldersCache;
      }
      const invalid = new TypeError("Slide folder metadata must contain a folders array");
      invalid.code = "EMS_INVALID_SLIDE_FOLDERS";
      throw invalid;
    } catch (err) {
      if (err?.code === "ENOENT") {
        this._foldersCache = [];
        return this._foldersCache;
      }
      if (err instanceof SyntaxError || err?.code === "EMS_INVALID_SLIDE_FOLDERS") {
        const backupPath = `${this.foldersFile}.corrupt-${Date.now()}-${randomUUID()}`;
        await rename(this.foldersFile, backupPath);
        console.error(`SlidesStore: preserved corrupt folder metadata at ${backupPath}`, err);
        this._foldersCache = [];
        return this._foldersCache;
      }
      throw err;
    }
  }

  async _persistFolders() {
    await this._ensureDir();
    await writeFileAtomic(
      this.foldersFile,
      JSON.stringify({ schema: "ems.slideDeckFolders.v1", folders: this._foldersCache || [] }, null, 2),
      "utf8",
    );
  }

  list(options) {
    return this._enqueue(() => this._list(options));
  }

  async _list({ search = "", folderId = null } = {}) {
    const summaries = [];
    for (const { deck } of await this._deckRecords()) {
      const summary = summarizeDeck(deck);
      if (summary) summaries.push(summary);
    }
    let filtered = summaries;
    if (folderId === null) {
      // no-op
    } else if (folderId === "") {
      filtered = filtered.filter((s) => !s.folderId);
    } else {
      filtered = filtered.filter((s) => s.folderId === folderId);
    }
    const q = String(search || "").trim().toLowerCase();
    if (q) {
      filtered = filtered.filter((s) => (s.title || "").toLowerCase().includes(q));
    }
    filtered.sort((a, b) => (a.title || "").localeCompare(b.title || ""));
    return filtered;
  }

  get(id) {
    return this._enqueue(() => this._get(id));
  }

  async _get(id) {
    const record = await this._findDeckRecord(id);
    if (!record) return null;
    const { _draftId, ...deck } = record.deck;
    return deck;
  }

  async _save(deck) {
    if (!deck || typeof deck !== "object") throw new Error("Invalid deck");
    if (deck.schema && deck.schema !== SCHEMA_ID) {
      throw new Error(`Unsupported deck schema: ${deck.schema}`);
    }
    await this._ensureDir();
    const requestedId = typeof deck.id === "string" ? deck.id : "";
    const existing = requestedId ? await this._findDeckRecord(requestedId, { includeDraft: true }) : null;
    const out = { ...deck, id: existing?.deck.id || generatedDeckId() };
    // Retain the first caller identity across concurrent saves, retries and restart.
    out._draftId = existing ? existing.deck._draftId : requestedId || undefined;
    if (!out.schema) out.schema = SCHEMA_ID;
    out.pageSequence = normalizePageSequence(out.pages, out.pageSequence);
    out.updatedAt = new Date().toISOString();
    if (!out.createdAt) out.createdAt = out.updatedAt;
    const storageId = isGeneratedDeckId(out.id) ? out.id : generatedDeckId();
    const destination = this._deckPath(storageId);
    await writeFileAtomic(destination, JSON.stringify(out, null, 2), "utf8");
    if (existing && existing.filePath !== destination) {
      try {
        await this._removeDeckFile(existing.filePath);
      } catch (error) {
        try {
          await this._removeDeckFile(destination);
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "Failed to migrate the deck and remove the incomplete replacement",
          );
        }
        throw error;
      }
    }
    return { ...summarizeDeck(out), draftId: out._draftId };
  }

  async _removeDeckFile(filePath) {
    await rm(filePath, { force: true });
  }

  save(deck) {
    return this._enqueue(() => this._save(deck));
  }

  delete(id) {
    return this._enqueue(() => this._delete(id));
  }

  async _delete(id) {
    if (!id) return false;
    const existing = await this._findDeckRecord(id);
    if (!existing) return false;
    await this._removeDeckFile(existing.filePath);
    return true;
  }

  duplicate(id, { title = null } = {}) {
    return this._enqueue(() => this._duplicate(id, { title }));
  }

  async _duplicate(id, { title = null } = {}) {
    const src = await this._get(id);
    if (!src) return null;
    const copy = JSON.parse(JSON.stringify(src));
    delete copy.id;
    copy.title = title || `${src.title || "Untitled Deck"} (Copy)`;
    const now = new Date().toISOString();
    copy.createdAt = now;
    copy.updatedAt = now;
    const summary = await this._save(copy);
    return this._get(summary.id);
  }

  listFolders() {
    return this._enqueue(async () => [...(await this._loadFolders())]);
  }

  createFolder(name) {
    return this._enqueue(() => this._createFolder(name));
  }

  async _createFolder(name) {
    const trimmed = String(name || "").trim();
    if (!trimmed) throw new Error("Folder name required");
    const folders = await this._loadFolders();
    const exists = folders.find((f) => f.name === trimmed);
    if (exists) return exists;
    const folder = { id: shortId("folder"), name: trimmed };
    this._foldersCache = [...folders, folder];
    try {
      await this._persistFolders();
    } catch (error) {
      this._foldersCache = folders;
      throw error;
    }
    return folder;
  }

  renameFolder(id, name) {
    return this._enqueue(() => this._renameFolder(id, name));
  }

  async _renameFolder(id, name) {
    const trimmed = String(name || "").trim();
    if (!trimmed) throw new Error("Folder name required");
    const folders = await this._loadFolders();
    const folderIndex = folders.findIndex((f) => f.id === id);
    if (folderIndex < 0) return null;
    const folder = { ...folders[folderIndex], name: trimmed };
    this._foldersCache = folders.map((entry, index) =>
      index === folderIndex ? folder : entry,
    );
    try {
      await this._persistFolders();
    } catch (error) {
      this._foldersCache = folders;
      throw error;
    }
    return folder;
  }

  deleteFolder(id) {
    return this._enqueue(() => this._deleteFolder(id));
  }

  async _deleteFolder(id) {
    const folders = await this._loadFolders();
    const remainingFolders = folders.filter((f) => f.id !== id);
    if (remainingFolders.length === folders.length) return false;
    const affectedRecords = (await this._deckRecords()).filter(
      ({ deck }) => deck.folderId === id,
    );
    const updatedRecords = [];
    const rollbackDecks = async () => {
      const rollbackResults = await Promise.allSettled(
        updatedRecords.map(({ deck }) => this._save(deck)),
      );
      return rollbackResults
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
    };
    try {
      for (const record of affectedRecords) {
        await this._save({ ...record.deck, folderId: null });
        updatedRecords.push(record);
      }
      this._foldersCache = remainingFolders;
      await this._persistFolders();
    } catch (error) {
      this._foldersCache = folders;
      const rollbackErrors = await rollbackDecks();
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          "Failed to delete the folder and restore all affected decks",
        );
      }
      throw error;
    }
    return true;
  }

  moveToFolder(deckId, folderId) {
    return this._enqueue(() => this._moveToFolder(deckId, folderId));
  }

  async _moveToFolder(deckId, folderId) {
    const deck = await this._get(deckId);
    if (!deck) return null;
    deck.folderId = folderId || null;
    return this._save(deck);
  }

  stats() {
    return this._enqueue(() => this._stats());
  }

  async _stats() {
    await this._ensureDir();
    let total = 0;
    try {
      const entries = await readdir(this.root, { withFileTypes: true });
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith(DECK_FILE_SUFFIX)) total++;
      }
    } catch {}
    return { total, root: this.root };
  }

  /**
   * Returns whether the user data path exists / is writable (for diagnostics).
   */
  async ready() {
    try {
      await this._ensureDir();
      await stat(this.root);
      return true;
    } catch {
      return false;
    }
  }
}

export default SlidesStore;

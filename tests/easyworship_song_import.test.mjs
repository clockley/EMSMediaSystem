import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

const preload = await readFile(new URL("../src/control-window/app_preload.mjs", import.meta.url), "utf8");
const importer = preload.slice(preload.indexOf("const SONG_IMPORT_BATCH_SIZE"), preload.indexOf("const bibleAPI"));

function libraryHarness() {
  const calls = [];
  const rows = [
    { rowId: "9007199254740993", title: "First", fingerprint: "one" },
    { rowId: "9007199254740994", title: "Second", fingerprint: "two" },
  ];
  const context = vm.createContext({
    async callSongs(method, [param]) {
      calls.push({ method, param });
      switch (method) {
        case "songs.previewEasyWorship": return { rows: param.after ? [] : rows };
        case "songs.importEasyWorship": return { imported: ["ems-second"] };
        case "songs.get": return { id: param };
        case "songs.importFiles": return { imported: ["text-song"] };
        default: throw new Error(method);
      }
    },
  });
  vm.runInContext(importer, context);
  return { importFiles: context.importSongFiles, calls };
}

test("song picker commits selected preview fingerprints, including 64-bit row IDs", async () => {
  const { importFiles, calls } = libraryHarness();
  const result = await importFiles(["C:\\Library\\Songs.db", "additional.txt"], {
    defaultFolderId: "folder", reviewEasyWorship: rows => [rows[1].rowId],
  });
  assert.deepEqual(Array.from(result.imported), ["ems-second", "text-song"]);
  const commit = calls.find(call => call.method === "songs.importEasyWorship").param;
  assert.equal(commit.folderId, "folder");
  assert.deepEqual(Object.entries(commit.selected), [["9007199254740994", "two"]]);
  assert.equal(calls[1].param.after, "9007199254740994");
});

test("dismissing a profile preview leaves the library untouched", async () => {
  const { importFiles, calls } = libraryHarness();
  const result = await importFiles(["Default.ewp"], { reviewEasyWorship: () => [] });
  assert.equal(result.dismissed, true);
  assert.ok(calls.every(call => call.method === "songs.previewEasyWorship"));
});

test("an import finishing after a new workspace selection only refreshes the current browser", async () => {
  const source = await readFile(new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function importSongFromDialog()"), source.indexOf("async function openSongsWorkspaceFromButton()"));
  const { promise, resolve } = Promise.withResolvers();
  const started = Promise.withResolvers();
  const search = { value: "initial" };
  const calls = [];
  let current = true;
  const ctx = vm.createContext({
    songLibraryIntentGate: { begin: () => ({}), isCurrent: () => current },
    invoke: async () => ({ filePaths: ["Songs.db"] }),
    document: { getElementById: () => search }, reviewEasyWorshipSongs() {},
    songsAPI: { importFiles: () => { started.resolve(); return promise; } },
    songFoldersCache: [], songSearchOptionsForCurrentFolder: () => ({}),
    refreshSongFolders: (...args) => calls.push(["folders", ...args]),
    refreshSongsBrowser: (...args) => calls.push(["search", ...args]),
    loadSongIntoWorkspace: () => calls.push(["load"]), showGnomeToast() {},
  });
  vm.runInContext(body, ctx);
  const pending = ctx.importSongFromDialog();
  await started.promise;
  current = false;
  search.value = "new selection";
  resolve({ lastSong: { id: "old" }, imported: ["old"], searchResults: ["stale"], folders: ["stale"] });
  await pending;
  assert.deepEqual(calls, [["folders"], ["search", "new selection"]]);
});

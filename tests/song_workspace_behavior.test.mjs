import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";
import vm from "node:vm";
import { createLatestRequestGate } from "../src/shared/async-operation-ownership.mjs";
import { PlaybackTransitionCoordinator } from "../src/shared/playback-transition-coordinator.mjs";
import * as songUtils from "../src/shared/app-song-utils.mjs";
import * as slideUtils from "../src/shared/app-slide-utils.mjs";
import { slideTransitionOverrideSnapshot } from "../src/shared/app-media-utils.mjs";

const workspaceSource = await readFile(
  new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url), "utf8",
);

function functionSource(name) {
  const match = workspaceSource.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^\\}`, "m"));
  assert.ok(match, `missing workspace function ${name}`);
  return match[0];
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const savedRender = {
  fontFamily: "Saved Song Font", fontSize: 48, minFontSize: 24, autosizeMode: "fixed",
  color: "#123456", backgroundColor: "#234567", backgroundPath: "/saved/background.png",
};
const priorRender = {
  fontFamily: "Prior Workspace Font", fontSize: 96, minFontSize: 60, autosizeMode: "fit",
  color: "#abcdef", backgroundColor: "#fedcba", backgroundPath: "/prior/background.png",
};

function savedSong(id = "saved-song") {
  return songUtils.normalizeToSongAST({
    schema: "ems.song.v1", id, title: `Song ${id}`,
    metadata: { authors: ["Saved Author"], copyright: "Saved copyright" },
    defaultRender: songUtils.songDefaultRenderFromRender(savedRender),
    sections: [{
      id: "verse", kind: "verse", label: "Verse 1",
      blocks: [{
        id: "line", type: "lyricLine",
        primary: { lang: "en", segments: [{ type: "text", text: "Saved lyrics", style: { italic: true, color: "#445566" } }] },
      }],
    }],
  });
}

function harness() {
  const elements = new Map([
    "songEditorDrawer", "songEditorTitle", "songEditorAuthor", "songEditorFolder",
    "songEditorNumber", "songEditorTextarea", "songsWorkspaceTitle", "songsShowNowBtn",
    "songsAddScheduleBtn", "songsEditBtn", "songsDeleteBtn", "songsSearchInput",
  ].map((id) => [id, {
    value: "", hidden: true, disabled: false, textContent: "",
    setAttribute(name) { if (name === "hidden") this.hidden = true; },
    removeAttribute(name) { if (name === "hidden") this.hidden = false; },
  }]));
  const library = new Map();
  const resolvedTheme = {
    typography: { fontFamily: "Applied Theme Font", fontSize: 120, minFontSize: 80, color: "#ff0000" },
    canvas: { background: { type: "color", color: "#00ff00" } },
    textFrame: { x: 0.2, y: 0.3, width: 0.4, height: 0.5 },
  };
  const context = vm.createContext({
    ...songUtils, ...slideUtils, structuredClone,
    normalizeItemSlideTransitionOverride: slideTransitionOverrideSnapshot,
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: () => [],
    },
    console: { error: mock.fn(), warn: mock.fn() },
    currentWorkspaceSong: null, currentWorkspaceSongDeck: null, currentEditingSongId: null,
    currentSongRenderState: { ...priorRender },
    currentSongSectionId: null, currentSongSequenceEntryId: null, currentSongSlideId: null,
    currentSongQueueItem: null, currentSongThemeEditingContext: null,
    songLyricsEditor: null, songLyricsEditorOriginal: null, songLyricsEditorQueueItem: null,
    songEditorSections: [], songEditorActiveIndex: 0, songEditorRevision: 0, songOutputRevision: 0,
    songEditorLibrarySaveInFlight: false, songEditorInitialFolderId: null, songLowerThirdState: { sourceKey: "" }, mediaQueue: [],
    songEditorOpenGate: createLatestRequestGate(), songEditorSaveGate: createLatestRequestGate(),
    songWorkspaceLoadGate: createLatestRequestGate(), songLibraryIntentGate: createLatestRequestGate(),
    appliedPresentationTheme: { id: "applied-theme", profiles: { song: resolvedTheme } },
    checkIfSongInLibrary: mock.fn(async () => true),
    songsAPI: {
      get: mock.fn(async (id) => structuredClone(library.get(id))),
      save: mock.fn(async (song) => structuredClone(song)),
      moveToFolder: mock.fn(async () => { throw new Error("unexpected folder move"); }),
    },
    loadFullLibrarySong: mock.fn(async (summary) => structuredClone(library.get(summary.id))),
    selectedBiblePreviewOutputSize: () => ({ width: 1920, height: 1080 }),
    resolvedThemeForItem: mock.fn(() => structuredClone(resolvedTheme)),
    itemThemeForRole: () => ({ theme: context.appliedPresentationTheme }),
    createSongLyricsEditor: mock.fn(() => ({ flush: () => true, dispose: mock.fn() })),
    flushSongEditorStateForSave: () => structuredClone(context.currentSongRenderState),
    currentSongEnabledSections: () => context.currentWorkspaceSong?.sections || [],
    currentSongSequenceItems: () => [],
    currentResolvedSongPresentation: () => null,
    currentSongActiveSection: () => null,
    renderStateForLibrarySong: (song) => context.songRenderStateFromSongDocument(song),
  });
  for (const name of [
    "syncSongsMoveFolderSelect", "syncSongEditorFolderOptions", "syncSongEditorRenderControls",
    "syncSongEditorWorkspaceStyles", "showSongsWorkspace", "closeSongEditor", "showGnomeToast",
    "showRendererAlert", "refreshSongFolders", "refreshSongsBrowser", "syncCurrentSongSequenceEntry",
    "updateSongNavButtonsState",
    "syncActiveScheduledSongPresentation",
  ]) context[name] = mock.fn();

  // Run production functions, keeping document conversion real and stubbing UI/IO boundaries.
  vm.runInContext([
    "songDeckDocumentFromSongDocument", "songDeckWithResolvedTheme", "transientSongFromSongDocument",
    "songRenderStateFromSongDocument", "songEditorTextFromSections", "markSongEditorChanged",
    "openSongEditor", "loadSongIntoWorkspace", "saveSongEditor", "activateSongFromLibrary",
  ].map(functionSource).join("\n"), context);
  context.loadSongIntoWorkspace = mock.fn(context.loadSongIntoWorkspace);
  return { context, elements, library };
}

test("Stop during the library membership check keeps the current song and editor", async () => {
  const { context: c, library } = harness();
  vm.runInContext(["showSongFromLibraryNow", "performShowLibrarySongNow"].map(functionSource).join("\n"), c);
  c.audiencePlaybackCoordinator = new PlaybackTransitionCoordinator();
  const original = c.currentWorkspaceSong = savedSong("original");
  const editor = c.songLyricsEditor = { dispose: mock.fn() };
  library.set("next", savedSong("next"));
  const checking = deferred();
  const membership = deferred();
  c.checkIfSongInLibrary = () => { checking.resolve(); return membership.promise; };
  const pending = c.showSongFromLibraryNow({ id: "next" });
  await checking.promise;
  c.audiencePlaybackCoordinator.cancel();
  membership.resolve(true);
  assert.equal(await pending, false);
  assert.equal(c.currentWorkspaceSong, original);
  assert.equal(editor.dispose.mock.callCount(), 0);
  assert.equal(c.songLyricsEditor, editor);
});

test("saved library and schedule backgrounds survive live theme resolution", () => {
  const { context: c } = harness();
  vm.runInContext(["definedSongQueueRenderValues", "songItemForAudienceResolution"]
    .map(functionSource).join("\n"), c);
  vm.runInContext(workspaceSource.slice(workspaceSource.indexOf("function buildSongQueueEntryFromDeck("),
    workspaceSource.indexOf("function definedSongQueueRenderValues(")), c);
  for (const [path, field] of [["/saved/sky.jpg", "backgroundImage"],
    ["/saved/sky.mkv", "backgroundVideo"], ["", "backgroundImage"]]) {
    const render = { ...savedRender, backgroundPath: path, backgroundPathOverride: true };
    const song = savedSong();
    song.defaultRender = songUtils.songDefaultRenderFromRender(render);
    const libraryDeck = c.songDeckDocumentFromSongDocument(song, render);
    const scheduled = c.buildSongQueueEntryFromDeck({ deck: libraryDeck,
      render: c.songRenderStateFromSongDocument(libraryDeck), currentSectionId: "verse" });
    const restored = JSON.parse(JSON.stringify(scheduled));
    for (const item of [restored, { ...restored, render: { currentSectionId: "verse" } }]) {
      const audience = c.songItemForAudienceResolution(item);
      assert.equal(audience.resolvedTheme.canvas.background.path, path);
      for (const source of [audience, { ...item, resolvedTheme: c.resolvedThemeForItem(item) }]) {
        const message = songUtils.resolvedSongPresentation(source).message;
        assert.equal(message.backgroundPath, path);
        assert.equal(message.backgroundColor, render.backgroundColor);
        assert.equal(Boolean(message[field]), Boolean(path));
        assert.equal(message[field === "backgroundImage" ? "backgroundVideo" : "backgroundImage"], "");
      }
    }
    libraryDeck.pages[0].backgroundOverride = true;
    libraryDeck.pages[0].background = { type: "color", color: "#314159" };
    const pageItem = c.buildSongQueueEntryFromDeck({ deck: libraryDeck, render,
      currentSectionId: "verse" });
    const pageMessage = songUtils.resolvedSongPresentation(c.songItemForAudienceResolution(pageItem)).message;
    assert.equal(pageMessage.backgroundPath, "");
    assert.equal(pageMessage.backgroundImage, "");
    assert.equal(pageMessage.backgroundVideo, "");
    assert.equal(pageMessage.backgroundColor, "#314159");
  }
  const item = songUtils.queueEntryFromSong({ song: savedSong(), render: savedRender });
  const inherited = songUtils.resolvedSongPresentation(c.songItemForAudienceResolution(item)).message;
  assert.equal(inherited.backgroundPath, "");
  assert.equal(inherited.backgroundColor, "#00ff00", "unmodified songs still inherit the active theme");
});

test("live draft updates use fresh canonical lyrics and explicit styles, not the opened deck", async () => {
  const { context: c, elements } = harness();
  vm.runInContext(["syncCurrentWorkspaceSongDefaultRender", "definedSongQueueRenderValues",
    "currentSongPresentationItem", "songItemForAudienceResolution",
    "songPresentationSourceId", "syncActiveScheduledSongPresentation"].map(functionSource).join("\n"), c);
  vm.runInContext(workspaceSource.slice(workspaceSource.indexOf("function buildSongQueueEntryFromDeck("),
    workspaceSource.indexOf("function definedSongQueueRenderValues(")), c);
  c.currentWorkspaceSong = savedSong();
  c.currentWorkspaceSong.metadata.extra = { lyricsEditor: { version: 1 } };
  c.currentWorkspaceSongDeck = c.songDeckDocumentFromSongDocument(c.currentWorkspaceSong, savedRender);
  c.currentWorkspaceSong.sections[0].blocks[0].primary.segments = [{ type: "text", text: "Updated live lyrics" }];
  c.currentSongRenderState = { ...savedRender, color: "#ff0000", colorOverride: true };
  c.resolvedThemeForItem.mock.mockImplementation(() => ({ typography: { color: "#ffffff", fontSize: 48 } }));
  c.currentSongSectionId = "verse";
  c.songLyricsEditor = { flush: () => true };
  elements.get("songEditorDrawer").hidden = false;
  c.hasLiveAudienceTextPresentation = () => true;
  c.currentQueueIndex = -1;
  c.isCurrentWorkspaceSongShownNow = () => true;
  c.isQueueItemSong = (item) => item?.type === "song";
  c.sendSongTextToOutput = mock.fn(async () => true);
  c.syncCurrentWorkspaceSongDefaultRender();
  assert.equal(await c.syncActiveScheduledSongPresentation(), false, "draft stays local");
  assert.equal(c.sendSongTextToOutput.mock.callCount(), 0);
  assert.equal(await c.syncActiveScheduledSongPresentation({ applyDraft: true }), true);
  elements.set("immediateLyrics", { checked: true });
  const [item, options] = c.sendSongTextToOutput.mock.calls[0].arguments;
  assert.equal(item.songSnapshot.sections[0].blocks[0].primary.segments[0].text, "Updated live lyrics");
  assert.equal(item.render.colorOverride, true);
  const resolved = c.songItemForAudienceResolution(item);
  assert.equal(resolved.resolvedTheme.typography.color, "#ff0000");
  const presentation = songUtils.resolvedSongPresentation(resolved);
  assert.equal(presentation.message.color, "#ff0000");
  assert.match(presentation.message.text || presentation.message.bodyText, /Updated live lyrics/);
  assert.equal(options.isCurrent(), true);
  c.songEditorRevision++;
  assert.equal(options.isCurrent(), false, "an obsolete draft cannot finish sending");
  c.isCurrentWorkspaceSongShownNow = () => false;
  c.currentQueueIndex = 0;
  c.mediaQueue = [{ type: "song", source: { songId: "other-song" } }];
  assert.equal(await c.syncActiveScheduledSongPresentation(), false);
  c.mediaQueue = [{ type: "song", source: { songId: c.currentWorkspaceSong.id }, render: { currentSectionId: "verse" } }];
  assert.equal(await c.syncActiveScheduledSongPresentation(), true, "the matching scheduled live song also updates");

  vm.runInContext(functionSource("sendSongTextToOutput"), c);
  const fonts = deferred();
  let playbackId = "playback-1";
  c.audiencePlaybackCoordinator = {
    activePlaybackId: () => playbackId,
    matchesActivePlayback: ({ playbackId: expected }) => expected === playbackId,
  };
  c.waitForTextFonts = () => fonts.promise;
  c.slideTransitionPayloadForQueueItem = () => null;
  c.sendAudienceTextMessage = mock.fn();
  const obsoleteSend = c.syncActiveScheduledSongPresentation();
  c.songEditorRevision++;
  fonts.resolve();
  assert.equal(await obsoleteSend, false);
  assert.equal(c.sendAudienceTextMessage.mock.callCount(), 0);
  const changedPlayback = c.syncActiveScheduledSongPresentation();
  playbackId = "playback-2";
  assert.equal(await changedPlayback, false);
  assert.equal(c.sendAudienceTextMessage.mock.callCount(), 0);
  assert.equal(await c.syncActiveScheduledSongPresentation(), true);
  const [, message] = c.sendAudienceTextMessage.mock.calls[0].arguments;
  assert.equal(message.color, "#ff0000");
  assert.match(message.text || message.bodyText, /Updated live lyrics/);
});

test("saving the active scheduled song preserves its identity and resends committed lyrics and styles", async () => {
  const { context: c, elements } = harness();
  vm.runInContext(["saveSongToSchedule", "reconcileSongQueueEntryInPlace"].map(functionSource).join("\n"), c);
  vm.runInContext(workspaceSource.slice(workspaceSource.indexOf("function buildSongQueueEntryFromDeck("),
    workspaceSource.indexOf("function definedSongQueueRenderValues(")) + functionSource("definedSongQueueRenderValues"), c);
  c.SCHEDULE_NOTE_FIELDS = [];
  c.invalidateQueueUndoToastAfterMutation = mock.fn();
  c.queueItemCueStartTime = (item) => item.cueStartTime;
  c.renderQueue = mock.fn();
  c.saveMediaFile = mock.fn();
  c.currentWorkspaceSong = savedSong();
  c.currentWorkspaceSong.metadata.extra = { lyricsEditor: { version: 1 } };
  c.currentWorkspaceSong.sections[0].blocks[0].primary.segments = [{ type: "text", text: "Saved live update" }];
  c.currentEditingSongId = c.currentWorkspaceSong.id;
  c.currentSongSectionId = "verse";
  c.songEditorSections = c.currentWorkspaceSong.sections;
  c.songLyricsEditor = { flush: () => true, dispose: mock.fn() };
  c.currentSongRenderState = { ...savedRender, color: "#ff0000", colorOverride: true };
  elements.get("songEditorTitle").value = c.currentWorkspaceSong.title;
  const target = { id: "schedule-entry", type: "song", render: { currentSectionId: "verse" }, cueStartTime: 7 };
  c.songLyricsEditorQueueItem = target;
  c.mediaQueue = [target];
  c.syncActiveScheduledSongPresentation = mock.fn(async () => {
    assert.equal(c.mediaQueue[0], target);
    assert.equal(target.songSnapshot.sections[0].blocks[0].primary.segments[0].text, "Saved live update");
    assert.equal(target.render.colorOverride, true);
    assert.equal(c.saveMediaFile.mock.callCount(), 1);
    return true;
  });
  assert.equal(await c.saveSongToSchedule(), true);
  assert.equal(target.id, "schedule-entry");
  assert.equal(target.cueStartTime, 7);
  assert.equal(c.syncActiveScheduledSongPresentation.mock.callCount(), 0, "Save to Schedule does not send a draft live");
});

for (const format of ["AST", "deck"]) {
  for (const source of ["library", "schedule"]) {
    test(`opening a ${source} ${format} uses saved styles, not the prior workspace or applied theme`, async () => {
      const { context: c, elements, library } = harness();
      const ast = savedSong();
      const song = format === "deck" ? slideUtils.songAstToDeck(ast) : ast;
      if (format === "deck") {
        song.pages[0].backgroundOverride = true;
        song.pages[0].background = { type: "color", color: "#314159" };
        song.pages[0].objects[0].style.fontSize = 37;
        song.pages[0].objects[0].frame = { x: 0.1, y: 0.2, width: 0.7, height: 0.6 };
      }
      const original = structuredClone(song);
      c.currentWorkspaceSong = savedSong("prior");
      c.currentWorkspaceSongDeck = slideUtils.songAstToDeck(c.currentWorkspaceSong);
      const priorSong = c.currentWorkspaceSong;
      const priorDeck = c.currentWorkspaceSongDeck;
      if (source === "schedule") {
        c.currentSongQueueItem = { type: "song", source: { songId: song.id }, deckSnapshot: song };
        c.mediaQueue.push(c.currentSongQueueItem);
        library.set(song.id, { ...savedSong(), title: "Different library revision" });
      } else {
        library.set(song.id, song);
      }

      assert.equal(await c.openSongEditor(source === "library" ? { id: song.id } : song), true);
      for (const [key, value] of Object.entries(savedRender)) {
        assert.equal(c.currentSongRenderState[key], value, `saved render ${key}`);
      }
      assert.equal(c.currentWorkspaceSongDeck.theme.fontFamily, savedRender.fontFamily);
      assert.equal(c.currentWorkspaceSongDeck.theme.fontSize, savedRender.fontSize);
      assert.equal(c.currentWorkspaceSongDeck.theme.textColor, savedRender.color);
      assert.equal(c.currentWorkspaceSongDeck.theme.backgroundPath, savedRender.backgroundPath);
      if (format === "deck") {
        assert.deepEqual(c.currentWorkspaceSongDeck.pages, original.pages);
      } else {
        // AST conversion allocates fresh object IDs; compare all other content and styles.
        const withoutGeneratedIds = (pages) => pages.map((page) => ({
          ...page, objects: page.objects.map((object) => ({ ...object, id: null })),
        }));
        assert.deepEqual(
          withoutGeneratedIds(c.currentWorkspaceSongDeck.pages),
          withoutGeneratedIds(slideUtils.songAstToDeck(original).pages),
        );
        assert.deepEqual(c.currentWorkspaceSong.sections, original.sections);
      }
      assert.deepEqual(song, original, "opening must not mutate the source document");
      assert.equal(c.songLyricsEditorOriginal.song, priorSong);
      assert.equal(c.songLyricsEditorOriginal.deck, priorDeck);
      assert.deepEqual(c.songLyricsEditorOriginal.render, priorRender);
      assert.equal(elements.get("songEditorTitle").value, song.title);
      assert.equal(elements.get("songEditorDrawer").hidden, false);
      const editorOptions = c.createSongLyricsEditor.mock.calls[0].arguments[0];
      assert.equal(editorOptions.song.id, song.id);
      assert.equal(editorOptions.getRender(), c.currentSongRenderState);
      assert.equal(c.syncSongEditorRenderControls.mock.calls[0].arguments[0], c.currentSongRenderState);
      assert.equal(c.songsAPI.get.mock.callCount(), source === "library" ? 1 : 0);
      assert.equal(c.resolvedThemeForItem.mock.callCount(), source === "schedule" ? 1 : 0);
      assert.equal(c.songLyricsEditorQueueItem, source === "schedule" ? c.currentSongQueueItem : null);
      if (source === "schedule") {
        assert.equal(c.currentSongThemeEditingContext.queueItem, c.currentSongQueueItem);
        assert.equal(c.currentSongThemeEditingContext.baseProfile.typography.fontFamily, "Applied Theme Font");
      }
    });
  }
}

test("Save to Library keeps rich lyrics outside the play order and explicit song colors", async () => {
  const { context: c, library } = harness();
  const song = savedSong();
  const omitted = { ...structuredClone(song.sections[0]), id: "omitted" };
  song.sections.push(omitted);
  song.playOrder = [{ sectionId: "verse", enabled: true }];
  library.set(song.id, song);
  await c.openSongEditor(song);
  Object.assign(c.currentSongRenderState, { colorOverride: true, backgroundColorOverride: true });
  assert.equal(await c.saveSongEditor(), true);
  const saved = c.songsAPI.save.mock.calls[0].arguments[0];
  assert.deepEqual(saved.sections[1].blocks, omitted.blocks);
  const restored = slideUtils.deckDefaultRender(slideUtils.songAstToDeck(saved));
  assert.equal(restored.colorOverride, true);
  assert.equal(restored.backgroundColorOverride, true);
  assert.equal(restored.color, savedRender.color);
  assert.equal(restored.backgroundColor, savedRender.backgroundColor);
});

test("workspace library save keeps the lyric source and coalesces repeated clicks", async () => {
  const { context: c, elements } = harness();
  const shell = await readFile(new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url), "utf8");
  const button = {
    disabled: false, hidden: false,
    addEventListener(_type, handler) { this.click = () => handler({ currentTarget: this }); },
  };
  elements.set("songsSaveToLibraryBtn", button);
  c.songWorkspaceSaveGate = createLatestRequestGate();
  c.currentWorkspaceSong = savedSong();
  c.currentWorkspaceSong.metadata.extra = { lyricsEditor: { version: 1 } };
  c.syncCurrentWorkspaceSongDefaultRender = mock.fn();
  c.updateScheduleSongsWithUpdatedSong = mock.fn();
  const save = deferred();
  c.songsAPI.save.mock.mockImplementation(() => save.promise);
  const start = shell.indexOf('document.getElementById("songsSaveToLibraryBtn")?.addEventListener');
  vm.runInContext(shell.slice(start, shell.indexOf('document.getElementById("songsEditBtn")', start)), c);
  const pending = button.click();
  await button.click();
  assert.equal(c.songsAPI.save.mock.callCount(), 1);
  assert.deepEqual(c.songsAPI.save.mock.calls[0].arguments[0], c.currentWorkspaceSong);
  save.resolve(c.currentWorkspaceSong);
  await pending;
  assert.equal(button.hidden, true);
});

test("a style save preserves a folder move made after the editor opened", async () => {
  const { context: c, library } = harness();
  const song = savedSong();
  song.folderId = "original";
  library.set(song.id, song);
  await c.openSongEditor(song);
  c.currentWorkspaceSong.folderId = "moved";
  c.songsAPI.save.mock.mockImplementation(async doc => ({ ...doc, folderId: "moved" }));
  assert.equal(await c.saveSongEditor(), true);
  assert.equal(c.songsAPI.moveToFolder.mock.callCount(), 0);
});

for (const intent of ["open", "load", "library activation"]) {
  for (const outcome of ["success", "failure"]) {
    test(`a pending ${intent} supersedes save UI ownership on ${outcome}`, async () => {
      const { context: c, elements, library } = harness();
      const oldSong = savedSong("old");
      const nextSong = savedSong("next");
      library.set(oldSong.id, oldSong);
      library.set(nextSong.id, nextSong);
      assert.equal(await c.openSongEditor(oldSong), true);
      const owner = c.currentWorkspaceSong;
      const deck = c.currentWorkspaceSongDeck;
      const editor = c.songLyricsEditor;
      const revision = c.songEditorRevision;
      const save = deferred();
      c.songsAPI.save.mock.mockImplementation(() => save.promise);
      const saving = c.saveSongEditor();
      assert.equal(c.songsAPI.save.mock.callCount(), 1);
      assert.equal(c.songsAPI.save.mock.calls[0].arguments[0].id, oldSong.id);
      assert.equal(c.songEditorLibrarySaveInFlight, true);

      const lookup = deferred();
      if (intent === "library activation") {
        c.loadFullLibrarySong.mock.mockImplementation(() => lookup.promise);
      } else {
        c.checkIfSongInLibrary.mock.mockImplementation(() => lookup.promise);
      }
      const pending = intent === "open" ? c.openSongEditor(nextSong)
        : intent === "load" ? c.loadSongIntoWorkspace(nextSong)
          : c.activateSongFromLibrary({ id: nextSong.id });
      const loadsBeforeSaveSettles = c.loadSongIntoWorkspace.mock.callCount();

      // Identity/revision checks alone cannot protect this interval: the new lookup is still pending.
      assert.equal(c.currentWorkspaceSong, owner);
      assert.equal(c.currentEditingSongId, oldSong.id);
      assert.equal(c.songEditorRevision, revision);
      if (outcome === "success") save.resolve(c.songsAPI.save.mock.calls[0].arguments[0]);
      else save.reject(new Error("Save failed after navigation"));
      assert.equal(await saving, outcome === "success");
      assert.equal(c.songEditorLibrarySaveInFlight, false);
      assert.equal(c.closeSongEditor.mock.callCount(), 0);
      assert.equal(c.loadSongIntoWorkspace.mock.callCount(), loadsBeforeSaveSettles);
      assert.equal(c.showRendererAlert.mock.callCount(), 0);
      assert.equal(c.showGnomeToast.mock.callCount(), 0);
      assert.equal(c.currentWorkspaceSong, owner);
      assert.equal(c.currentWorkspaceSongDeck, deck);
      assert.equal(c.songLyricsEditor, editor);
      assert.equal(editor.dispose.mock.callCount(), 0);
      assert.equal(elements.get("songEditorTitle").value, oldSong.title);
      assert.equal(elements.get("songEditorDrawer").hidden, false);
      assert.equal(c.refreshSongFolders.mock.callCount(), outcome === "success" ? 1 : 0);
      assert.equal(c.refreshSongsBrowser.mock.callCount(), outcome === "success" ? 1 : 0);

      lookup.resolve(intent === "library activation" ? nextSong : true);
      assert.ok(await pending);
      assert.equal(c.currentWorkspaceSong.id, nextSong.id);
      assert.equal(c.currentWorkspaceSongDeck.id, nextSong.id);
      assert.equal(c.closeSongEditor.mock.callCount(), 0);
      assert.equal(c.showRendererAlert.mock.callCount(), 0);
      assert.equal(elements.get("songEditorDrawer").hidden, intent !== "open");
    });
  }
}

for (const outcome of ["success", "failure"]) {
  test(`a save that still owns the editor retains its ${outcome} UI behavior`, async () => {
    const { context: c, library } = harness();
    const song = savedSong();
    library.set(song.id, song);
    assert.equal(await c.openSongEditor(song), true);
    const save = deferred();
    c.songsAPI.save.mock.mockImplementation(() => save.promise);
    const saving = c.saveSongEditor();
    if (outcome === "success") save.resolve(c.songsAPI.save.mock.calls[0].arguments[0]);
    else save.reject(new Error("Current save failed"));

    assert.equal(await saving, outcome === "success");
    assert.equal(c.songEditorLibrarySaveInFlight, false);
    assert.equal(c.closeSongEditor.mock.callCount(), outcome === "success" ? 1 : 0);
    assert.equal(c.loadSongIntoWorkspace.mock.callCount(), outcome === "success" ? 1 : 0);
    assert.equal(c.showRendererAlert.mock.callCount(), outcome === "failure" ? 1 : 0);
    if (outcome === "failure") {
      const [message, options] = c.showRendererAlert.mock.calls[0].arguments;
      assert.equal(message, "Failed to save song");
      assert.equal(options.detail, "Current save failed");
    } else {
      assert.equal(c.currentWorkspaceSong.id, song.id);
      assert.equal(c.loadSongIntoWorkspace.mock.calls[0].arguments[0].id, song.id);
    }
  });
}

function createFakeSidebarElement(tagName = "div") {
  const classes = new Set();
  const children = [];
  let rawInnerHtml = "";
  const element = {
    tagName: String(tagName).toUpperCase(),
    dataset: {},
    style: {},
    children,
    _listeners: new Map(),
    get className() {
      return [...classes].join(" ");
    },
    set className(value) {
      classes.clear();
      for (const token of String(value || "").split(/\s+/).filter(Boolean)) {
        classes.add(token);
      }
    },
    classList: {
      add: (...tokens) => tokens.forEach((token) => classes.add(token)),
      remove: (...tokens) => tokens.forEach((token) => classes.delete(token)),
      contains: (token) => classes.has(token),
      toggle(token, force) {
        if (force === undefined) {
          if (classes.has(token)) { classes.delete(token); return false; }
          classes.add(token);
          return true;
        }
        if (force) classes.add(token);
        else classes.delete(token);
        return Boolean(force);
      },
    },
    get innerHTML() {
      return rawInnerHtml;
    },
    set innerHTML(value) {
      rawInnerHtml = String(value || "");
      children.length = 0;
    },
    get lastChild() {
      return children[children.length - 1] || null;
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      return child;
    },
    addEventListener(type, fn) {
      this._listeners.set(type, fn);
    },
    setAttribute(name, value) {
      this[name] = value;
    },
    querySelectorAll(selector) {
      const targetClass = selector.startsWith(".") ? selector.slice(1) : null;
      const matches = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if (targetClass && child.classList?.contains(targetClass)) matches.push(child);
          visit(child);
        }
      };
      visit(element);
      return matches;
    },
    querySelector(selector) {
      return element.querySelectorAll(selector)[0] || null;
    },
  };
  return element;
}

function sidebarHarness() {
  const songsList = createFakeSidebarElement("div");
  songsList.innerHTML = '<span class="list-placeholder-title">No songs found</span>';
  const songsFolderList = createFakeSidebarElement("div");
  const searchInput = { value: "" };
  const elements = new Map([
    ["songsList", songsList],
    ["songsFolderList", songsFolderList],
    ["songsSearchInput", searchInput],
  ]);
  const document = {
    createElement: (tag) => createFakeSidebarElement(tag),
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: (selector) => {
      if (selector === "#songsList .songs-list-item") {
        return songsList.querySelectorAll(".songs-list-item");
      }
      return [];
    },
  };
  const context = vm.createContext({
    ...songUtils,
    document,
    console: { error: mock.fn(), warn: mock.fn() },
    SONG_FOLDER_ALL: "__all__",
    SONG_FOLDER_UNFILED: "__unfiled__",
    currentSongFolderFilter: "__all__",
    songFoldersCache: [],
    loadedSongBrowserLists: new WeakSet(),
    loadedSongFolderLists: new WeakSet(),
    songsBrowserLoadPromise: null,
    songLibraryRefineTimer: null,
    currentWorkspaceSong: null,
    selectedSongIds: new Set(),
    songLibraryInteraction: 0,
    songLibraryQueryGate: createLatestRequestGate(),
    songBrowserLoadGate: createLatestRequestGate(),
    songFolderQueryGate: createLatestRequestGate(),
    songFolderMutationGate: createLatestRequestGate(),
    songsAPI: {
      waitForReady: mock.fn(async () => true),
      listFolders: mock.fn(async () => [{ id: "hymns", name: "Hymns", songCount: 2 }]),
      search: mock.fn(async () => [
        { id: "song-1", title: "Amazing Grace", author: "John Newton", songNumber: 1 },
        { id: "song-2", title: "How Great Thou Art", author: "Carl Boberg", songNumber: 2 },
      ]),
    },
    syncSongEditorFolderOptions: mock.fn(),
    syncSongsMoveFolderSelect: mock.fn(),
    syncSongsBulkMoveFolderOptions: mock.fn(),
    syncSongsBulkActions: mock.fn(),
    clearSongSelection: mock.fn(),
    songListExcerpt: () => "",
    setTimeout,
    clearTimeout,
  });
  vm.runInContext([
    "asSongArray",
    "formatSongListLabel",
    "formatSongListNumber",
    "songSearchOptionsForCurrentFolder",
    "refreshSongFolders",
    "songsBrowserIsLoaded",
    "syncSelectedSongListItem",
    "songLibraryFailure",
    "ensureSongsBrowserLoaded",
    "refreshSongsBrowser",
  ].map(functionSource).join("\n"), context);
  return { context, elements, songsList, songsFolderList, searchInput };
}

test("ensureSongsBrowserLoaded populates sidebar on first open and coalesces concurrent calls", async () => {
  const { context: c, songsList, songsFolderList } = sidebarHarness();
  const readyGate = deferred();
  c.songsAPI.waitForReady.mock.mockImplementation(() => readyGate.promise);
  c.currentWorkspaceSong = { id: "song-2", title: "How Great Thou Art" };

  const first = c.ensureSongsBrowserLoaded();
  const second = c.ensureSongsBrowserLoaded();
  assert.match(songsList.innerHTML, /Loading songs…/);
  assert.equal(c.songsAPI.waitForReady.mock.callCount(), 1);

  readyGate.resolve(true);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(c.songsAPI.listFolders.mock.callCount(), 1);
  assert.equal(c.songsAPI.search.mock.callCount(), 1);
  assert.equal(songsFolderList.children.length, 2);
  assert.equal(songsList.children.length, 2);
  assert.equal(songsList.children[0].dataset.songId, "song-1");
  assert.equal(songsList.children[1].dataset.songId, "song-2");
  assert.equal(songsList.children[1].classList.contains("is-selected"), true);

  // Subsequent switches avoid redundant RPCs and re-sync active song selection.
  c.currentWorkspaceSong = { id: "song-1", title: "Amazing Grace" };
  assert.equal(await c.ensureSongsBrowserLoaded(), true);
  assert.equal(c.songsAPI.waitForReady.mock.callCount(), 1);
  assert.equal(c.songsAPI.search.mock.callCount(), 1);
  assert.equal(songsList.children[0].classList.contains("is-selected"), true);
  assert.equal(songsList.children[1].classList.contains("is-selected"), false);
});

test("ensureSongsBrowserLoaded recovers after a failed load and retries on the next switch", async () => {
  const { context: c, songsList } = sidebarHarness();
  c.songsAPI.waitForReady.mock.mockImplementationOnce(async () => {
    throw new Error("Sidecar starting");
  });

  assert.equal(await c.ensureSongsBrowserLoaded(), false);
  assert.match(songsList.innerHTML, /Song library unavailable/);
  assert.equal(songsList.children[0].textContent, "Retry");
  assert.equal(c.songsBrowserIsLoaded(), false);

  assert.equal(await c.ensureSongsBrowserLoaded(), true);
  assert.equal(c.songsAPI.waitForReady.mock.callCount(), 2);
  assert.equal(songsList.children.length, 2);
  assert.equal(c.songsBrowserIsLoaded(), true);
});

test("ensureSongsBrowserLoaded guards against newer searches and forced reloads", async () => {
  const { context: c, songsList } = sidebarHarness();
  const foldersGate = deferred();
  c.songsAPI.listFolders.mock.mockImplementationOnce(() => foldersGate.promise);

  const initialLoad = c.ensureSongsBrowserLoaded();
  await Promise.resolve();
  // Simulate a direct search starting while folders were still loading.
  const newerSearch = c.refreshSongsBrowser("grace");
  assert.equal(await newerSearch, true);
  foldersGate.resolve([{ id: "hymns", name: "Hymns", songCount: 2 }]);
  await initialLoad;
  assert.equal(c.songsAPI.search.mock.callCount(), 1, "stale initial load must not overwrite newer search");

  // Force reload superseding an in-flight failed load must not clobber the list placeholder.
  const { context: c2, songsList: list2 } = sidebarHarness();
  const failedReady = deferred();
  const forcedReady = deferred();
  c2.songsAPI.waitForReady.mock.mockImplementationOnce(() => failedReady.promise);
  const staleRun = c2.ensureSongsBrowserLoaded();
  c2.songsAPI.waitForReady.mock.mockImplementationOnce(() => forcedReady.promise);
  const forcedRun = c2.ensureSongsBrowserLoaded({ force: true });
  failedReady.reject(new Error("transient failure"));
  assert.equal(await staleRun, false);
  assert.match(list2.innerHTML, /Loading songs…/, "superseded run must not reset placeholder");

  forcedReady.resolve(true);
  assert.equal(await forcedRun, true);
  assert.equal(list2.children.length, 2);
});

test("superseded ensureSongsBrowserLoaded stops before refreshSongFolders when force reload starts", async () => {
  const { context: c, songsList } = sidebarHarness();
  const staleReady = deferred();
  const forcedReady = deferred();
  c.songsAPI.waitForReady.mock.mockImplementationOnce(() => staleReady.promise);
  const staleRun = c.ensureSongsBrowserLoaded();
  c.songsAPI.waitForReady.mock.mockImplementationOnce(() => forcedReady.promise);
  const forcedRun = c.ensureSongsBrowserLoaded({ force: true });

  staleReady.resolve(true);
  assert.equal(await staleRun, false);
  assert.equal(c.songsAPI.listFolders.mock.callCount(), 0, "superseded run must not invoke refreshSongFolders");

  forcedReady.resolve(true);
  assert.equal(await forcedRun, true);
  assert.equal(c.songsAPI.listFolders.mock.callCount(), 1);
  assert.equal(songsList.children.length, 2);
});

test("synchronous throw in waitForReady restores placeholder, clears promise, and allows retry", async () => {
  const { context: c, songsList } = sidebarHarness();
  c.songsAPI.waitForReady.mock.mockImplementationOnce(() => {
    throw new Error("Immediate bridge failure");
  });

  assert.equal(await c.ensureSongsBrowserLoaded(), false);
  assert.match(songsList.innerHTML, /Song library unavailable/);
  assert.equal(songsList.children[0].textContent, "Retry");
  assert.equal(c.songsBrowserIsLoaded(), false);

  assert.equal(await c.ensureSongsBrowserLoaded(), true);
  assert.equal(c.songsAPI.waitForReady.mock.callCount(), 2);
  assert.equal(songsList.children.length, 2);
  assert.equal(c.songsBrowserIsLoaded(), true);
});

test("forced ensureSongsBrowserLoaded does not overwrite a newer search started mid-load", async () => {
  const { context: c } = sidebarHarness();
  const foldersGate = deferred();
  c.songsAPI.listFolders.mock.mockImplementationOnce(() => foldersGate.promise);

  const forcedLoad = c.ensureSongsBrowserLoaded({ force: true });
  await Promise.resolve();
  const newerSearch = c.refreshSongsBrowser("grace");
  assert.equal(await newerSearch, true);

  foldersGate.resolve([{ id: "hymns", name: "Hymns", songCount: 2 }]);
  await forcedLoad;
  assert.equal(c.songsAPI.search.mock.callCount(), 1, "forced load must not overwrite newer search");
});

test("failed refreshSongsBrowser distinguishes errors from an empty result when list still shows Loading songs", async () => {
  const { context: c, songsList } = sidebarHarness();
  const foldersGate = deferred();
  c.songsAPI.listFolders.mock.mockImplementationOnce(() => foldersGate.promise);
  c.songsAPI.search.mock.mockImplementationOnce(async () => {
    throw new Error("Search failed");
  });

  const initialLoad = c.ensureSongsBrowserLoaded();
  await Promise.resolve();
  assert.match(songsList.innerHTML, /Loading songs…/);

  const failingSearch = c.refreshSongsBrowser("grace");
  assert.equal(await failingSearch, false);
  assert.match(songsList.innerHTML, /Could not load songs/);

  foldersGate.resolve([{ id: "hymns", name: "Hymns", songCount: 2 }]);
  await initialLoad;
});

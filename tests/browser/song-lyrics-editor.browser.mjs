import { createSongLyricsEditor } from "../../src/control-window/song-lyrics-editor.mjs";
import { bindSongSidebarResize } from "../../src/control-window/song-sidebar-resize.mjs";
import { readSongEditorColorInput, syncSongEditorColorInput, syncSongEditorFontInput } from "../../src/control-window/song-editor-style-controls.mjs";
import { generateMediaFormHTML } from "../../src/shared/app-ui-templates.mjs";
import { DEFAULT_SONG_RENDER, queueEntryFromSong, resolvedSongPresentation } from "../../src/shared/app-song-utils.mjs";
import { songAstToDeck, normalizeSlideDeck, deckToTransientSong } from "../../src/shared/app-slide-utils.mjs";

const clone = value => structuredClone(value);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const canonicalJSON = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
function equal(actual, expected, message) {
  if (canonicalJSON(actual) !== canonicalJSON(expected)) {
    throw new Error(`${message}\nExpected: ${JSON.stringify(expected)}\nActual:   ${JSON.stringify(actual)}`);
  }
}
async function until(predicate, message) {
  const deadline = performance.now() + 4000;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${typeof message === "function" ? message() : message}`);
    await delay(20);
  }
}
const line = (id, text, extra = {}) => ({
  id, type: "lyricLine", primary: { lang: "en", segments: [{ type: "text", text }] }, ...extra,
});
function fixture() {
  return {
    schema: "ems.song.v1", id: "browser-song", title: "Morning Song",
    metadata: { authors: ["Test Author"], extra: { unrelated: { keep: true } } },
    sections: [
      { id: "verse", kind: "verse", number: 1, label: "Verse 1", blocks: [
        line("v1", "Morning light", { manualBreakAfter: true }), line("v2", "Hope awakens"),
      ] },
      { id: "chorus", kind: "chorus", label: "Chorus", blocks: [line("c1", "Together we sing")] },
    ],
    playOrder: [],
  };
}
function richFixture() {
  const song = fixture();
  song.sections[0].blocks[0].primary.segments = [
    { type: "text", text: "Morning ", style: { color: "#aabbcc", bold: true } },
    { type: "text", text: "light", style: { italic: true, fontSizePt: 32 } },
  ];
  song.sections[0].blocks[0].translations = [{ lang: "fr", segments: [{ type: "text", text: "Matin" }] }];
  song.sections[0].blocks[0].annotations = [{ type: "chord", value: "D", offset: 0 }];
  return song;
}

let mounted;
function mount(song = fixture(), { native = false, render = {} } = {}) {
  mounted?.editor.dispose();
  mounted?.root.remove();
  const template = document.createElement("template");
  template.innerHTML = generateMediaFormHTML();
  const root = template.content.querySelector("#songEditorDrawer");
  assert(root, "Production template must contain the lyrics drawer");
  root.hidden = false;
  document.body.append(root);
  const el = id => {
    const node = root.querySelector(`#${id}`);
    assert(node, `Production drawer is missing #${id}`);
    return node;
  };
  // The workspace owns title initialization. Native scenarios deliberately omit
  // paintPreview, rather than injecting another renderer or wrapping the default.
  el("songEditorTitle").value = song.title;
  const h = {
    root, el, changes: [], paints: [], renderReads: 0, messages: new WeakMap(),
    input(id, value) {
      const node = el(id);
      node.focus();
      node.value = value;
      node.dispatchEvent(new Event("input", { bubbles: true }));
    },
    order(value) { h.input("songArrangementOrder", value); },
    toggle() { el("songArrangementCustom").click(); },
    key(key, options = {}) {
      const node = el("songLyricsDocument");
      node.focus();
      node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
    },
    select(text) {
      const node = el("songLyricsDocument");
      const start = node.value.indexOf(text);
      assert(start >= 0, `Missing source text: ${text}`);
      node.focus();
      node.setSelectionRange(start, start + text.length);
    },
    button(label) {
      const node = [...root.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === label);
      assert(node && !node.disabled, `Missing or disabled button: ${label}`);
      node.click();
    },
    tiles() { return [...el("songGeneratedSlides").querySelectorAll("button")]; },
    bodies() { return h.tiles().map(tile => h.messages.get(tile.firstElementChild)?.bodyText); },
    async preview(expected) {
      await until(() => JSON.stringify(h.bodies()) === JSON.stringify(expected),
        `generated slides ${JSON.stringify(expected)}; diagnostics: ${el("songLyricsDiagnostics").textContent}`);
      assert(!el("songLyricsDiagnostics").textContent.includes("Preview failed:"), "Preview compilation must succeed");
    },
    draft() { return h.changes.at(-1); },
    saved() {
      const result = h.editor.flush();
      assert(result, `Save unexpectedly blocked: ${el("songLyricsDiagnostics").textContent}`);
      return result;
    },
    blocked() {
      assert(el("songEditorSaveBtn").disabled, "Save to Library must be disabled");
      assert(el("songEditorSaveScheduleBtn").disabled, "Save to Schedule must be disabled");
      equal(h.editor.flush(), null, "Invalid draft must not flush");
      assert(el("songLyricsDiagnostics").textContent.trim(), "Invalid draft must explain why saving is blocked");
    },
  };
  mounted = h;
  const options = {
    root, song,
    getRender() {
      h.renderReads++;
      return { ...DEFAULT_SONG_RENDER, fontFamily: "sans-serif", fontSize: 48, minFontSize: 24, ...render };
    },
    onChange(draft) { h.changes.push(clone(draft)); },
  };
  if (!native) {
    // Retain the original message-level scenarios alongside native DOM coverage.
    options.paintPreview = (node, message) => {
      assert(message && typeof message.bodyText === "string", "Compiler must provide a text message");
      h.paints.push({ node, message: clone(message) });
      h.messages.set(node, clone(message));
      node.textContent = message.bodyText;
    };
  }
  h.editor = createSongLyricsEditor(options);
  return h;
}
const runs = (song, section = 0, block = 0) => song.sections[section].blocks[block].primary.segments;
const entries = h => h.draft().metadata.extra.lyricsEditor.entries;
const tests = [];
async function test(name, action) {
  const errorStart = window.__songLyricsEditorErrors.length;
  try {
    await action();
    equal(window.__songLyricsEditorErrors.slice(errorStart), [], "Scenario raised an uncaught browser error");
    tests.push({ name, ok: true });
  } catch (error) {
    tests.push({ name, ok: false, error: error.stack || String(error) });
  } finally {
    mounted?.editor.dispose();
    mounted?.root.remove();
    mounted = null;
  }
}

await test("replaced arrangement buttons release their handlers", () => {
  const h = mount();
  const oldButton = h.el("songArrangementPalette").querySelector("button");
  oldButton.click();
  assert(!oldButton.isConnected, "changing the arrangement should replace the palette");
  const after = h.editor.flush().playOrder;
  oldButton.click();
  equal(h.editor.flush().playOrder, after, "a detached button cannot change the song");
});

for (const [source, display] of [
  ["rebeccapurple", "#663399"],
  ["rgb(18, 52, 86)", "#123456"],
  ["hsl(120, 100%, 50%)", "#00ff00"],
  ["#AbC", "#aabbcc"],
  ["#A1B2C3", "#a1b2c3"],
  ["rgba(255, 0, 0, 0.5)", "#ff0000"],
  ["#00ff0080", "#00ff00"],
  ["transparent", "#000000"],
]) {
  await test(`style color controls normalize ${source} without losing CSS readback`, async () => {
    const h = mount();
    for (const id of ["songEditorTextColor", "songEditorBackgroundColor"]) {
      const input = h.el(id);
      assert(input instanceof HTMLInputElement && input.type === "color", "Exercise the production browser color input");
      syncSongEditorColorInput(input, source, "#ffffff");
      equal(input.value, display, `${id} displays the opaque six-digit CSS color`);
      equal(readSongEditorColorInput(input, "#ffffff"), source, `${id} preserves original notation and alpha when untouched`);
      syncSongEditorColorInput(input, readSongEditorColorInput(input, "#ffffff"), "#ffffff");
      equal(input.value, display, `${id} remains stable after repeated synchronization`);
      equal(readSongEditorColorInput(input, "#ffffff"), source, `${id} repeated sync does not replace the stored CSS source`);
      h.input(id, "#2468ac");
      equal(readSongEditorColorInput(input, "#ffffff"), "#2468ac", `${id} reads an operator's changed picker value, not stale CSS`);
      syncSongEditorColorInput(input, readSongEditorColorInput(input, "#ffffff"), "#ffffff");
      equal(readSongEditorColorInput(input, "#ffffff"), "#2468ac", `${id} changed color survives subsequent synchronization`);
    }
  });
}

await test("style color readback handles missing controls, defaults and invalid CSS", async () => {
  equal(readSongEditorColorInput(null, "navy"), "navy", "Missing control returns the original fallback");
  syncSongEditorColorInput(null, "red", "#ffffff");
  const h = mount();
  for (const id of ["songEditorTextColor", "songEditorBackgroundColor"]) {
    const input = h.el(id);
    h.input(id, "#123456");
    equal(readSongEditorColorInput(input, "navy"), "#123456", "Unsynchronized picker reads its current value");
    for (const source of [undefined, null, ""]) {
      syncSongEditorColorInput(input, source, "navy");
      equal(input.value, "#000080", "Missing source displays the CSS fallback");
      equal(readSongEditorColorInput(input, "#ffffff"), "navy", "Readback preserves the synchronized fallback, not a later default");
    }
    syncSongEditorColorInput(input, "not-a-css-color", "#123456");
    equal(input.value, "#123456", "Invalid CSS displays the supplied fallback instead of browser black");
    equal(readSongEditorColorInput(input, "#ffffff"), "not-a-css-color", "Untouched invalid source is not silently rewritten");
    syncSongEditorColorInput(input, "tomato", "#ffffff");
    equal(input.value, "#ff6347", "New source replaces the previous display");
    equal(readSongEditorColorInput(input, "#ffffff"), "tomato", "New source replaces stale readback metadata");
  }
});

await test("style font control selects custom families without duplicating or removing built-ins", async () => {
  const h = mount();
  const input = h.el("songEditorFontInput");
  assert(input instanceof HTMLSelectElement, "Exercise the production font select");
  const builtins = [...input.options];
  const original = builtins.map(option => [option.value, option.textContent]);
  const first = '"Browser Regression Font", sans-serif';
  const second = '"Another <custom> & font", monospace';
  for (const family of [first, first, second, second]) {
    syncSongEditorFontInput(input, family);
    equal(input.value, family, "Custom family and fallback stack read back exactly");
    equal(input.options.length, builtins.length + 1, "Only one custom option exists after replacement or repeated sync");
    const option = input.selectedOptions[0];
    equal(option.textContent, family, "Custom font label remains literal text");
    equal(option.children.length, 0, "Font names are not interpreted as HTML");
    equal([...input.options].filter(option => !builtins.includes(option)).map(option => option.value), [family], "No stale custom font remains");
  }
  for (const builtin of builtins) {
    syncSongEditorFontInput(input, builtin.value);
    equal(input.value, builtin.value, "Built-in family reads back exactly after a custom font");
    equal([...input.options].map(option => [option.value, option.textContent]), original, "Returning to built-ins removes the custom option and preserves option order and labels");
    assert(builtins.every(option => option.parentElement === input), "Existing built-in options are retained");
  }
  syncSongEditorFontInput(null, first);
});

await test("the song list remains reachable with folders and bulk actions", async () => {
  const template = document.createElement("template");
  template.innerHTML = generateMediaFormHTML();
  const workspace = template.content.querySelector("#songsWorkspace");
  workspace.hidden = false;
  document.body.append(workspace);
  try {
    const navigator = workspace.querySelector(".songs-workspace__navigator");
    const folders = workspace.querySelector("#songsFolderList");
    const songs = workspace.querySelector("#songsList");
    folders.innerHTML = '<div class="songs-folder-item">Folder</div>'.repeat(7);
    songs.innerHTML = '<div class="songs-list-item">Song</div>'.repeat(30);
    for (const height of [170, 290, 420]) {
      workspace.style.setProperty("--song-browser-height", height + "px");
      for (const bulk of [false, true]) {
        workspace.querySelector("#songsBulkActions").hidden = !bulk;
        const list = songs.getBoundingClientRect();
        const panel = navigator.getBoundingClientRect();
        const visible = Math.min(list.bottom, panel.bottom) - Math.max(list.top, panel.top);
        assert(visible >= 84, `Song list clipped at ${height}px with bulk actions ${bulk}`);
        folders.lastElementChild.scrollIntoView({ block: "nearest" });
        assert(folders.lastElementChild.getBoundingClientRect().bottom <= list.top + 1,
          "Last folder can scroll into view above the song list");
      }
    }
  } finally {
    workspace.remove();
  }
});

await test("lower-third view stays hidden only while the song editor is open", async () => {
  const h = mount();
  const workspace = document.createElement("section");
  workspace.id = "songsWorkspace";
  const template = document.createElement("template");
  template.innerHTML = generateMediaFormHTML();
  const panel = template.content.querySelector("#songLowerThirdPanel");
  assert(panel, "Production workspace contains the lower-third panel");
  panel.hidden = false;
  h.root.before(workspace);
  workspace.append(h.root, panel);
  try {
    h.root.hidden = true;
    assert(getComputedStyle(panel).display !== "none", "Lower-third view is available outside the editor");
    h.root.hidden = false;
    equal(getComputedStyle(panel).display, "none", "Opening the editor removes the lower-third view from layout");
    panel.hidden = true;
    panel.hidden = false;
    equal(getComputedStyle(panel).display, "none", "Workspace updates cannot reveal it while editing");
    h.root.hidden = true;
    assert(getComputedStyle(panel).display !== "none", "Closing the editor restores the workspace view");
  } finally {
    workspace.before(h.root);
    workspace.remove();
  }
});

await test("real drawer compiles explicit breaks and selects the matching lyric source", async () => {
  const h = mount();
  assert(h.el("songLyricsDocument") instanceof HTMLTextAreaElement, "Use the real textarea");
  assert(h.el("songGeneratedSlides").clientWidth > 0, "Drawer must participate in browser layout");
  await h.preview(["Morning light", "Hope awakens", "Together we sing"]);
  h.tiles()[1].click();
  const textarea = h.el("songLyricsDocument");
  equal(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd), "Hope awakens", "Thumbnail maps to source block");
  equal(h.messages.get(h.el("songEditorLivePreviewSlide")).bodyText, "Hope awakens", "Click selects live preview");
  const strip = h.el("songGeneratedSlides");
  strip.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
  equal(h.messages.get(h.el("songEditorLivePreviewSlide")).bodyText, "Together we sing", "End selects final slide");
  equal(h.tiles().map(tile => tile.getAttribute("aria-pressed")), ["false", "false", "true"], "One selected slide");
});

await test("arrangement repeats have distinct occurrences and editable chips preserve identity", async () => {
  const h = mount();
  const source = h.el("songLyricsDocument").value;
  h.toggle();
  h.order("V1, C, V1");
  const original = clone(entries(h));
  equal(original.map(entry => entry.sectionId), ["verse", "chorus", "verse"], "Repeat references source section");
  equal(new Set(original.map(entry => entry.id)).size, 3, "Occurrence IDs must be unique");
  await h.preview(["Morning light", "Hope awakens", "Together we sing", "Morning light", "Hope awakens"]);
  const messages = h.tiles().map(tile => h.messages.get(tile.firstElementChild));
  assert(messages.every(message => message.slideId), "Compiler supplies slide identities");
  equal(new Set(messages.map(message => message.slideId)).size, 5, "Repeated compiled slide IDs are distinct");
  equal(messages.map(message => message.resolvedUnit.occurrenceIndex), [0, 0, 0, 1, 1], "Repeated chunks share their occurrence index");
  h.tiles()[3].click();
  equal(h.messages.get(h.el("songEditorLivePreviewSlide")).slideId, messages[3].slideId, "Selecting a repeat must not jump to first occurrence");
  h.button("Move occurrence 3 up");
  equal(entries(h).map(entry => entry.id), [original[0].id, original[2].id, original[1].id], "Move keeps occurrence IDs");
  h.button("Remove occurrence 2");
  equal(entries(h).map(entry => entry.id), [original[0].id, original[1].id], "Remove only the chosen repeat");
  h.button("Add Verse 1 to arrangement");
  const select = [...h.el("songArrangementChips").querySelectorAll("select")].at(-1);
  select.value = "chorus";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  equal(entries(h).map(entry => entry.sectionId), ["verse", "chorus", "chorus"], "Added chip can change target");
  equal(h.el("songLyricsDocument").value, source, "Arrangement never rewrites lyrics");
  await h.preview(["Morning light", "Hope awakens", "Together we sing", "Together we sing"]);
});

function dragTo(source, target) {
  const dataTransfer = new DataTransfer();
  source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
  const over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer });
  target.dispatchEvent(over);
  assert(over.defaultPrevented, "Arrangement accepts its own drag payload");
  assert(target.classList.contains("is-drop-target"), "Drop position is visibly highlighted");
  target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  source.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer }));
}

await test("palette drag inserts repeats at precise positions and enables custom arrangement", async () => {
  const h = mount();
  const source = h.el("songLyricsDocument").value;
  const palette = () => h.el("songArrangementPalette").querySelector('[aria-label="Add Chorus to arrangement"]');
  const slot = index => h.el("songArrangementChips").querySelector(`[data-insert-index="${index}"]`);
  dragTo(palette(), slot(1));
  assert(h.el("songArrangementCustom").checked, "Dragging from source order enables custom arrangement");
  equal(entries(h).map(entry => entry.sectionId), ["verse", "chorus", "chorus"], "Insert between source sections");
  const before = clone(entries(h));
  dragTo(palette(), slot(0));
  dragTo(palette(), slot(4));
  equal(entries(h).map(entry => entry.sectionId), ["chorus", "verse", "chorus", "chorus", "chorus"], "Insert at start and end");
  equal(entries(h).slice(1, 4), before, "Existing occurrences keep identity");
  equal(new Set(entries(h).map(entry => entry.id)).size, 5, "Repeated sections have distinct identities");
  equal(h.el("songLyricsDocument").value, source, "Drag does not rewrite source lyrics");
  assert(!h.root.querySelector(".is-drop-target, .is-dragging"), "Drag feedback clears after drop");
  h.key("z", { ctrlKey: true });
  equal(entries(h).length, 4, "Drag insertion is undoable");
  h.key("z", { ctrlKey: true, shiftKey: true });
  equal(entries(h).length, 5, "Drag insertion is redoable");
});

await test("card drag reorders in both directions and no-op drops keep undo history", async () => {
  const h = mount();
  h.toggle();
  h.order("V1, C, V1");
  const original = clone(entries(h));
  const cards = () => h.el("songArrangementChips").querySelectorAll(".song-lyrics-editor__chip");
  const slot = index => h.el("songArrangementChips").querySelector(`[data-insert-index="${index}"]`);
  dragTo(cards()[0], slot(3));
  equal(entries(h).map(entry => entry.id), [original[1].id, original[2].id, original[0].id], "First card moves to end");
  dragTo(cards()[2], slot(0));
  equal(entries(h), original, "Last card moves to start without changing entries");
  dragTo(cards()[1], slot(2));
  h.key("z", { ctrlKey: true });
  equal(entries(h).map(entry => entry.id), [original[1].id, original[2].id, original[0].id], "No-op drop does not add an undo checkpoint");
});

await test("empty arrangement accepts a palette drop and rejects external drags", async () => {
  const h = mount();
  h.toggle();
  h.order("");
  const empty = h.root.querySelector(".song-lyrics-editor__empty-arrangement");
  const dataTransfer = new DataTransfer();
  dataTransfer.setData("text/plain", "unrelated content");
  const external = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer });
  empty.dispatchEvent(external);
  assert(!external.defaultPrevented, "External drag is not accepted");
  dragTo(h.el("songArrangementPalette").querySelector('[aria-label="Add BLANK to arrangement"]'), empty);
  equal(entries(h)[0].target, { kind: "blank" }, "Blank slide can start an arrangement");
  h.saved();
  await h.preview([""]);
});

await test("dragging source-order cards enables an undoable custom arrangement", async () => {
  const h = mount();
  const source = h.el("songLyricsDocument").value;
  const cards = h.el("songArrangementChips").querySelectorAll(".song-lyrics-editor__chip");
  dragTo(cards[1], h.el("songArrangementChips").querySelector('[data-insert-index="0"]'));
  assert(h.el("songArrangementCustom").checked, "Source-order drag automatically enables custom arrangement");
  equal(h.saved().playOrder.map(entry => entry.sectionId), ["chorus", "verse"], "Reordered source cards determine playback");
  equal(h.el("songLyricsDocument").value, source, "Source document stays in authored order");
  h.key("z", { ctrlKey: true });
  assert(!h.el("songArrangementCustom").checked, "Undo restores source-order mode");
  equal(h.saved().playOrder.map(entry => entry.sectionId), ["verse", "chorus"], "Undo restores playback order");
});

await test("custom order toggle preserves disabled order across save and reopen", async () => {
  let h = mount();
  h.toggle();
  h.order("C, V1, C");
  const custom = clone(entries(h));
  h.toggle();
  assert(h.el("songArrangementOrder").disabled, "Source order disables text order editing");
  assert(!h.el("songArrangementAdd").disabled, "Source order still allows choosing a section to add");
  assert([...h.el("songArrangementChips").querySelectorAll("select")].every(node => node.disabled), "Source chips are read-only");
  equal(h.saved().playOrder.map(entry => entry.sectionId), ["verse", "chorus"], "Playback uses document order");
  h = mount(JSON.parse(JSON.stringify(h.saved())));
  equal(entries(h), custom, "Disabled custom order persists");
  await h.preview(["Morning light", "Hope awakens", "Together we sing"]);
  h.toggle();
  equal(h.saved().playOrder, custom, "Re-enable restores exact custom occurrences");
  await h.preview(["Together we sing", "Morning light", "Hope awakens", "Together we sing"]);
});

await test("TITLE and BLANK compile, repeat, update title, and never leak into lyrics", async () => {
  const h = mount();
  const source = h.el("songLyricsDocument").value;
  h.toggle();
  h.order("TITLE, V1, BLANK, TITLE, C");
  await h.preview(["Morning Song", "Morning light", "Hope awakens", "", "Morning Song", "Together we sing"]);
  const saved = h.saved();
  equal(saved.metadata.extra.lyricsEditor.pseudoSectionIds.length, 2, "Repeated TITLE shares one synthetic section");
  equal(saved.playOrder[0].sectionId, saved.playOrder[3].sectionId, "Repeated titles share canonical content");
  h.input("songEditorTitle", "  Updated title  ");
  await h.preview(["Updated title", "Morning light", "Hope awakens", "", "Updated title", "Together we sing"]);
  h.input("songEditorTitle", "   ");
  await h.preview(["Untitled Song", "Morning light", "Hope awakens", "", "Untitled Song", "Together we sing"]);
  equal(h.el("songLyricsDocument").value, source, "Pseudo slides never become editable lyrics");
});

await test("rich selection style splits runs and preserves unrelated AST payloads", async () => {
  const song = richFixture();
  const original = clone(song);
  const h = mount(song);
  h.select("ning li");
  h.editor.applyStyle({ italic: true });
  const saved = h.saved();
  equal(runs(saved), [
    { type: "text", text: "Mor", style: { color: "#aabbcc", bold: true } },
    { type: "text", text: "ning ", style: { color: "#aabbcc", bold: true, italic: true } },
    { type: "text", text: "li", style: { italic: true, fontSizePt: 32 } },
    { type: "text", text: "ght", style: { italic: true, fontSizePt: 32 } },
  ], "Only selected characters acquire style");
  equal(saved.sections[0].blocks[0].translations, original.sections[0].blocks[0].translations, "Translations preserved");
  equal(saved.sections[0].blocks[0].annotations, original.sections[0].blocks[0].annotations, "Annotations preserved");
  equal(saved.sections[0].blocks[1], original.sections[0].blocks[1], "Unselected block unchanged");
  equal(song, original, "Caller-owned song must not be mutated");
  h.input("songLyricsDocument", h.el("songLyricsDocument").value.replace("Hope awakens", "Hope returns"));
  equal(runs(h.saved()), runs(saved), "Editing another block retains rich runs");
  await h.preview(["Morning light", "Hope returns", "Together we sing"]);
});

await test("Current Slide style scope does not style other chunks in the same section", async () => {
  const h = mount();
  await h.preview(["Morning light", "Hope awakens", "Together we sing"]);
  h.tiles()[0].click();
  equal(h.el("songEditorStyleScope").querySelector('option[value="page"]').textContent, "Current Slide", "Use production scope contract");
  h.editor.applyStyle({ bold: true }, "page");
  const saved = h.saved();
  assert(runs(saved).every(run => run.style?.bold), "Selected slide receives bold");
  equal(runs(saved, 0, 1), runs(fixture(), 0, 1), "Other chunk in selected section must retain its style");
  equal(runs(saved, 1), runs(fixture(), 1), "Other section must retain its style");
});

await test("allSlides style scope applies to all canonical lyric blocks", async () => {
  const h = mount();
  h.editor.applyStyle({ color: "#123456", italic: true }, "allSlides");
  const saved = h.saved();
  assert(saved.sections.every(section => section.blocks.every(block => block.primary.segments.every(run =>
    run.style?.color === "#123456" && run.style?.italic))), "All source blocks styled");
  h.key("z", { ctrlKey: true });
  equal(h.saved().sections, fixture().sections, "Undo restores entire rich document");
  h.key("z", { ctrlKey: true, shiftKey: true });
  equal(h.saved().sections, saved.sections, "Redo restores styles");
});

await test("keyboard undo and redo restore text, style and arrangement checkpoints", async () => {
  const h = mount(richFixture());
  const initial = h.saved();
  h.input("songLyricsDocument", h.el("songLyricsDocument").value.replace("Hope awakens", "Hope returns"));
  const edited = h.saved();
  h.select("Morning");
  h.editor.applyStyle({ italic: true });
  const styled = h.saved();
  h.toggle();
  h.order("C, V1, C");
  const arranged = h.saved();
  h.key("z", { ctrlKey: true });
  equal(h.saved().playOrder.map(entry => entry.sectionId), ["verse", "chorus"], "Undo custom text order");
  h.key("z", { ctrlKey: true });
  equal(h.saved(), styled, "Undo custom order toggle");
  h.key("z", { ctrlKey: true });
  equal(h.saved(), edited, "Undo selection style");
  h.key("z", { ctrlKey: true });
  equal(h.saved(), initial, "Undo lyrics edit");
  for (let i = 0; i < 4; i++) h.key("z", { ctrlKey: true, shiftKey: true });
  equal(h.saved(), arranged, "Redo restores exact occurrence IDs and rich AST");
  h.key("z", { ctrlKey: true });
  h.order("V1");
  const branched = h.saved();
  h.key("z", { ctrlKey: true, shiftKey: true });
  equal(h.saved(), branched, "New edit discards redo branch");
  await h.preview(["Morning light", "Hope returns"]);
});

await test("invalid and empty arrangements block both save actions without dropping tokens", async () => {
  const h = mount();
  h.toggle();
  h.order("V1, missing, , C");
  h.blocked();
  equal(entries(h).length, 4, "Invalid tokens remain editable");
  equal(h.el("songArrangementOrder").getAttribute("aria-invalid"), "true", "Invalid order announced");
  h.order("C, V1");
  assert(!h.el("songEditorSaveBtn").disabled && !h.el("songEditorSaveScheduleBtn").disabled, "Correction re-enables saves");
  h.saved();
  h.order("");
  h.blocked();
  h.button("Add Verse 1 to arrangement");
  h.saved();
});

await test("deleting a referenced section blocks saving and undo repairs the reference", async () => {
  const h = mount();
  h.toggle();
  h.order("V1, C, V1");
  const before = h.saved();
  h.input("songLyricsDocument", "Chorus\nTogether we sing");
  h.blocked();
  equal(entries(h).map(entry => entry.sectionId), ["verse", "chorus", "verse"], "Deleted references are retained, not silently pruned");
  h.key("z", { ctrlKey: true });
  equal(h.saved(), before, "Undo repairs section IDs and arrangement");
});

await test("ambiguous references remain visible and explicit section IDs repair them", async () => {
  const song = fixture();
  song.sections.push({ id: "chorus2", kind: "chorus", label: "Chorus", blocks: [line("c2", "Second chorus")] });
  const h = mount(song);
  h.toggle();
  h.order("C");
  h.blocked();
  equal(entries(h).length, 1, "Ambiguous occurrence is not silently dropped");
  assert(/ambiguous/i.test(h.el("songLyricsDiagnostics").textContent), "Explain ambiguous reference");
  h.order("chorus, chorus2");
  equal(h.saved().playOrder.map(entry => entry.sectionId), ["chorus", "chorus2"], "Explicit IDs select duplicate labels unambiguously");
  await h.preview(["Together we sing", "Second chorus"]);
});

await test("turning custom order off allows saving source order despite an invalid stored order", async () => {
  const h = mount();
  h.toggle();
  h.order("V1, missing");
  h.blocked();
  const custom = clone(entries(h));
  h.toggle();
  equal(h.draft().playOrder.map(entry => entry.sectionId), ["verse", "chorus"], "Active playback contains only valid source references");
  equal(h.saved().metadata.extra.lyricsEditor.entries, custom, "Inactive invalid order remains available for later repair");
});

await test("empty lyrics block saving and flush parses pending textarea content", async () => {
  const h = mount();
  h.input("songLyricsDocument", "");
  h.blocked();
  h.key("z", { ctrlKey: true });
  h.saved();
  h.el("songLyricsDocument").value = h.el("songLyricsDocument").value.replace("Hope awakens", "Pending change");
  equal(runs(h.saved(), 0, 1).map(run => run.text).join(""), "Pending change", "Flush handles pending native input before save");
  await h.preview(["Morning light", "Pending change", "Together we sing"]);
});

await test("JSON save/reopen is stable for rich lyrics, repeats, TITLE/BLANK and ID collisions", async () => {
  const song = richFixture();
  song.sections.push({ id: "editor_title", kind: "custom", label: "Existing title", blocks: [line("existing", "Real lyrics")] });
  let h = mount(song);
  h.toggle();
  h.order("TITLE, V1, BLANK, C, TITLE, V1");
  h.select("light");
  h.editor.applyStyle({ color: "#fedcba" });
  const source = h.el("songLyricsDocument").value;
  const saved = h.saved();
  assert(!saved.metadata.extra.lyricsEditor.pseudoSectionIds.includes("editor_title"), "Synthetic ID must not collide with real section");
  for (let i = 0; i < 2; i++) {
    h = mount(JSON.parse(JSON.stringify(h.saved())));
    equal(h.el("songLyricsDocument").value, source, "Reopen excludes pseudo sections but retains real collision section");
    equal(h.saved(), saved, "Repeated save/reopen must preserve AST, IDs, metadata and order exactly");
  }
  await h.preview(["Morning Song", "Morning light", "Hope awakens", "", "Together we sing", "Morning Song", "Morning light", "Hope awakens"]);
});

await test("dispose cancels pending compile and removes static control listeners", async () => {
  const h = mount();
  h.editor.dispose();
  h.editor.dispose();
  const changes = h.changes.length;
  h.input("songLyricsDocument", "Verse 1\nAfter disposal");
  h.input("songEditorTitle", "Disposed title");
  h.toggle();
  h.order("C");
  h.el("songArrangementAdd").click();
  h.el("songLyricsToolbar").querySelector("button").click();
  h.key("z", { ctrlKey: true });
  h.el("songGeneratedSlides").dispatchEvent(new Event("scroll"));
  await delay(250);
  equal(h.changes.length, changes, "Disposed static controls must not emit changes");
  equal(h.renderReads, 0, "Disposed debounce must not call getRender");
  equal(h.paints.length, 0, "Disposed editor must not paint");
});

await test("dispose during font loading prevents stale compilation from painting", async () => {
  const h = mount();
  const originalLoad = document.fonts.load;
  let release;
  let started = false;
  const gate = new Promise(resolve => { release = resolve; });
  // Hold only the external font readiness boundary, then release the real result.
  document.fonts.load = async function (...args) {
    started = true;
    await gate;
    return originalLoad.apply(this, args);
  };
  try {
    await until(() => started, "compile reaches document.fonts.load");
    h.editor.dispose();
    const count = h.paints.length;
    const changes = h.changes.length;
    const reopenedSong = fixture();
    reopenedSong.sections[0].blocks[0].primary.segments[0].text = "Reopened lyrics";
    const reopened = mount(reopenedSong);
    release();
    await reopened.preview(["Reopened lyrics", "Hope awakens", "Together we sing"]);
    equal(h.paints.length, count, "In-flight compile must not paint after disposal");
    equal(h.changes.length, changes, "Disposed editor must not emit into the reopened session");
  } finally {
    release();
    document.fonts.load = originalLoad;
  }
});

await test("dispose removes dynamic arrangement chip listeners", async () => {
  const h = mount();
  h.toggle();
  h.order("V1, C, V1");
  await h.preview(["Morning light", "Hope awakens", "Together we sing", "Morning light", "Hope awakens"]);
  const remove = h.el("songArrangementChips").querySelector('[aria-label="Remove occurrence 1"]');
  h.editor.dispose();
  const changes = h.changes.length;
  remove.click();
  equal(h.changes.length, changes, "Disposed dynamic chip button must not mutate or emit onChange");
});

await test("dispose removes dynamic generated-thumbnail listeners", async () => {
  const h = mount();
  await h.preview(["Morning light", "Hope awakens", "Together we sing"]);
  const tile = h.tiles()[1];
  h.editor.dispose();
  const paints = h.paints.length;
  tile.click();
  equal(h.paints.length, paints, "Disposed thumbnail must not select, repaint or rebuild the strip");
});

// Native checks inspect the editor-owned renderer DOM, never the injected spy's
// message map. In particular, CSS values are read from rendered lyric spans.
const liveViewport = h => h.el("songEditorLivePreviewSlide");
const nativeViewports = h => [liveViewport(h), ...h.tiles().map(tile => tile.firstElementChild)];
function nativeBody(viewport) {
  const body = viewport.querySelector(".stage-native-slide .scripture-render__body, .stage-native-slide .slide-text-output-object__body");
  if (!body) return null;
  const blocks = [...body.querySelectorAll(".song-block")];
  return (blocks.length ? blocks.map(block => block.textContent).join("\n") : body.textContent).replace(/\u00a0/g, " ").trim();
}
async function nativePreview(h, expected) {
  await until(() => JSON.stringify(h.tiles().map(tile => nativeBody(tile.firstElementChild))) === JSON.stringify(expected),
    `native thumbnail bodies ${JSON.stringify(expected)}`);
  assert(!h.el("songLyricsDiagnostics").textContent.includes("Preview failed:"),
    `Native preview failed: ${h.el("songLyricsDiagnostics").textContent}`);
  for (const viewport of nativeViewports(h)) {
    equal(viewport.querySelectorAll(":scope > .stage-native-slide").length, 1, "Exactly one native canvas per viewport");
    assert(viewport.classList.contains("stage-native-viewport"), "Default painter must own viewport");
    assert(!viewport.querySelector(".stage-native-slide").hidden, "Native canvas must be visible");
  }
}
function spanWithText(viewport, text) {
  return [...viewport.querySelectorAll(".stage-native-slide .song-block > span")].find(span => span.textContent === text);
}
async function renderedStyle(viewport, text, expected) {
  await until(() => {
    const span = spanWithText(viewport, text);
    return span && Object.entries(expected).every(([key, value]) => getComputedStyle(span)[key] === value);
  }, () => `rendered span ${JSON.stringify(text)} has ${JSON.stringify(expected)}; actual spans: ${JSON.stringify(
    [...viewport.querySelectorAll(".song-block > span")].map(span => ({ text: span.textContent,
      ...Object.fromEntries(Object.keys(expected).map(key => [key, getComputedStyle(span)[key]])),
    })),
  )}`);
  const span = spanWithText(viewport, text);
  const bounds = span.getBoundingClientRect();
  assert(bounds.width > 0 && bounds.height > 0 && span.checkVisibility(), "Styled text must occupy visible layout, not just exist in the AST");
}
function deckRoundtrip(song) {
  return deckToTransientSong(normalizeSlideDeck(JSON.parse(JSON.stringify(songAstToDeck(song)))));
}
let resizeSerial = 0;
async function resizeWindow(width, height) {
  const id = ++resizeSerial;
  window.__songLyricsEditorResize = { id, width, height };
  await until(() => window.__songLyricsEditorResizeAck === id && innerWidth === width && innerHeight === height,
    `Electron content viewport ${width}x${height}`);
  await delay(80); // Allow ResizeObservers and native renderer refits to run.
}
function near(actual, expected, message, tolerance = 1.5) {
  assert(Math.abs(actual - expected) <= tolerance, `${message}: expected ${expected}, actual ${actual}`);
}
function contained(inner, outer, message) {
  assert(inner.width > 0 && inner.height > 0, `${message}: collapsed rectangle ${JSON.stringify(inner.toJSON())}`);
  assert(inner.left >= outer.left - 1.5 && inner.top >= outer.top - 1.5 && inner.right <= outer.right + 1.5 && inner.bottom <= outer.bottom + 1.5,
    `${message}: inner ${JSON.stringify(inner.toJSON())}, outer ${JSON.stringify(outer.toJSON())}`);
}

async function withSongsWorkspace(preferences, action) {
  const keys = ["ems.songSidebarWidth", "ems.songBrowserHeight"];
  const saved = keys.map(key => localStorage.getItem(key));
  const main = document.createElement("main");
  main.innerHTML = `<nav class="global-navigation"></nav><div id="dyneForm">${generateMediaFormHTML()}</div>`;
  const workspace = main.querySelector("#songsWorkspace");
  const pane = workspace.querySelector(".songs-workspace__navigator");
  const handle = workspace.querySelector("#songSidebarResizeHandle");
  const key = key => handle.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
  try {
    keys.forEach(key => localStorage.removeItem(key));
    for (const [key, value] of Object.entries(preferences)) localStorage.setItem(key, value);
    main.querySelector("#mediaLibraryWorkspace").hidden = true;
    main.querySelector("#previewStack").dataset.activeSurface = "songs";
    workspace.hidden = false;
    document.body.append(main);
    bindSongSidebarResize(workspace);
    await action({ workspace, pane, handle, key });
  } finally {
    main.remove();
    keys.forEach((key, i) => saved[i] === null ? localStorage.removeItem(key) : localStorage.setItem(key, saved[i]));
  }
}

await test("Songs keeps the title, actions and navigation visible beside a resized navigator", async () => {
  await resizeWindow(1280, 800);
  await withSongsWorkspace({}, async ({ workspace, pane, handle, key }) => {
    const preview = workspace.querySelector(".songs-workspace__main");
    const save = workspace.querySelector("#songsSaveToLibraryBtn");
    const strip = workspace.querySelector("#songArrangementStrip");
    strip.innerHTML = '<button class="pill-button">Verse 1</button>'.repeat(12);
    const checkToolbar = () => {
      const bounds = preview.getBoundingClientRect();
      for (const el of preview.querySelectorAll(
        "#songsWorkspaceTitle, #songsMoveFolderSelect, .songs-workspace__toolbar button:not([hidden]), .song-arrangement-wrapper > button",
      )) {
        contained(el.getBoundingClientRect(), bounds, el.id);
      }
      assert(strip.clientWidth > 0 && strip.scrollWidth <= strip.clientWidth + 1, "Arrangement fits between navigation buttons");
    };
    equal(pane.offsetWidth, 256, "Compact CSS default is used before resizing");
    equal(save.offsetWidth, 0, "Hidden Save to Library takes no space");
    checkToolbar();
    save.hidden = false;
    workspace.querySelector("#songsMoveFolderSelect").add(new Option("Long folder name for a song collection"));
    for (const width of [1280, 1181, 1440]) {
      await resizeWindow(width, 800);
      key("End");
      const max = pane.offsetWidth;
      equal(handle.ariaValueMax, String(max), "End reaches the announced maximum");
      equal(handle.ariaValueNow, String(max), "Reported size matches the rendered width");
      checkToolbar();
      key("ArrowLeft");
      equal(pane.offsetWidth, max - 16, "The first key after End moves the separator");
    }
    handle.dispatchEvent(new MouseEvent("dblclick"));
    equal(pane.offsetWidth, 256, "Reset restores compact default");
    await resizeWindow(1600, 900);
    equal(pane.offsetWidth, 280, "Reset follows the wide default after resizing");
  });
});

await test("Songs preserves independent width and height preferences across layout changes", async () => {
  await resizeWindow(960, 600);
  await withSongsWorkspace({ "ems.songSidebarWidth": 420, "ems.songBrowserHeight": 410 }, async ({ pane, handle, key }) => {
    assert(pane.offsetHeight < 410, "Short window limits the saved height");
    await resizeWindow(1600, 900);
    equal(handle.ariaOrientation, "vertical", "Wide layout resizes horizontally");
    equal(pane.offsetWidth, 420, "Opening narrow preserves the saved width");
    await resizeWindow(1280, 800);
    assert(pane.offsetWidth < 420, "Compact window limits the saved width");
    equal(handle.ariaValueNow, String(pane.offsetWidth), "Resizing without changing orientation updates ARIA");
    await resizeWindow(1180, 1000);
    equal(handle.ariaOrientation, "horizontal", "Stacked layout resizes vertically");
    equal(pane.offsetHeight, 410, "Height returns when space permits");
    key("End");
    equal(handle.ariaValueMax, String(pane.offsetHeight), "Stacked maximum matches CSS");
    key("ArrowUp");
    equal(pane.offsetHeight, Number(handle.ariaValueMax) - 16, "The first key after End changes height");
    await resizeWindow(1600, 900);
    equal(pane.offsetWidth, 420, "Resizing height leaves the saved width intact");
  });
});

function nativeGeometry(viewport) {
  const slide = viewport.querySelector(".stage-native-slide");
  assert(slide, "Default painter must mount a native canvas");
  const canvas = slide.getBoundingClientRect();
  const outer = viewport.getBoundingClientRect();
  const scale = Math.min(viewport.clientWidth / 1920, viewport.clientHeight / 1080);
  assert(scale > 0, "Native canvas scale must be positive");
  near(parseFloat(slide.style.width), 1920, "Virtual canvas width");
  near(parseFloat(slide.style.height), 1080, "Virtual canvas height");
  near(canvas.width, 1920 * scale, "Scaled native width");
  near(canvas.height, 1080 * scale, "Scaled native height");
  contained(canvas, outer, "Native canvas fits preview viewport");
  near(canvas.left + canvas.width / 2, outer.left + outer.width / 2, "Native canvas horizontally centered");
  near(canvas.top + canvas.height / 2, outer.top + outer.height / 2, "Native canvas vertically centered");
  for (const span of slide.querySelectorAll(".song-block > span")) {
    if (span.textContent.trim()) contained(span.getBoundingClientRect(), canvas, "Lyric span fits native canvas");
  }
}
function importedFixture() {
  const song = richFixture();
  song.metadata.extra.easyworship = { song_item_uid: "browser-import" };
  // Model the actual import contract: base RTF metrics use the EMS theme while
  // relative emphasis and explicit songEditor overrides can remain visible.
  song.sections[0].blocks[0].primary.segments = [
    { type: "text", text: "Morning ", style: { fontFamily: "serif", fontSizePt: 14, color: "#ff0000", fontWeight: "400" } },
    { type: "text", text: "light", style: { fontFamily: "serif", color: "#ff0000", fontWeight: "700", fontStyle: "italic", textDecoration: "underline" } },
  ];
  return song;
}

await test("default native painter renders live preview and thumbnails, then disposes its canvases", async () => {
  const h = mount(fixture(), { native: true });
  await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing"]);
  equal(nativeBody(liveViewport(h)), "Morning light", "Live preview paints initial lyrics");
  const firstCanvas = h.tiles()[0].firstElementChild.querySelector(".stage-native-slide");
  h.tiles()[1].click();
  equal(nativeBody(liveViewport(h)), "Hope awakens", "Native painter follows selection");
  equal(firstCanvas.parentNode, null, "Rebuilding thumbnails disposes detached native canvases");
  const viewports = nativeViewports(h);
  h.editor.dispose();
  h.editor.dispose();
  await delay(200);
  for (const viewport of viewports) {
    equal(viewport.querySelector(".stage-native-slide"), null, "Disposal removes native canvas");
    assert(!viewport.classList.contains("stage-native-viewport"), "Disposal releases renderer viewport class");
  }
  equal(h.paints.length, 0, "Native scenarios never call injected spy");
});

await test("native preview recovers after deleting all lyrics and undo, including a redo cycle", async () => {
  const h = mount(richFixture(), { native: true });
  const expected = ["Morning light", "Hope awakens", "Together we sing"];
  await nativePreview(h, expected);
  const before = h.saved();
  const source = h.el("songLyricsDocument").value;
  h.tiles()[1].click();
  equal(nativeBody(liveViewport(h)), "Hope awakens", "Start with a noninitial selected slide");
  for (let cycle = 0; cycle < 2; cycle++) {
    const oldThumbnails = h.tiles().map(tile => tile.firstElementChild);
    if (cycle === 0) h.input("songLyricsDocument", "");
    else h.key("z", { ctrlKey: true, shiftKey: true });
    equal(h.el("songLyricsDocument").value, "", "Delete or redo empties the source");
    h.blocked();
    // Wait for the debounced empty compilation, not just synchronous validation.
    await until(() => h.tiles().length === 0 && !nativeBody(liveViewport(h)), "Empty lyrics clear thumbnails and live native content");
    for (const viewport of oldThumbnails) {
      equal(viewport.querySelector(".stage-native-slide"), null, "Clearing lyrics disposes old thumbnail canvases");
    }
    assert(![...liveViewport(h).querySelectorAll(".stage-native-slide")].some(canvas => canvas.checkVisibility()), "Empty preview cannot display a stale native canvas");
    assert(!h.el("songLyricsDiagnostics").textContent.includes("Preview failed:"), "Empty preview clears without a compilation error");
    h.key("z", { ctrlKey: true });
    equal(h.el("songLyricsDocument").value, source, "Undo restores the exact lyric source");
    equal(h.saved(), before, "Undo restores rich AST, metadata and arrangement");
    assert(!h.el("songEditorSaveBtn").disabled && !h.el("songEditorSaveScheduleBtn").disabled, "Undo re-enables both save actions");
    await nativePreview(h, expected);
    equal(nativeBody(liveViewport(h)), "Morning light", "Recovered live preview selects the first restored slide");
    equal(h.tiles().map(tile => tile.getAttribute("aria-pressed")), ["true", "false", "false"], "Recovery selects exactly one restored thumbnail");
    for (const viewport of [liveViewport(h), h.tiles()[0].firstElementChild]) {
      await renderedStyle(viewport, "Morning ", { color: "rgb(170, 187, 204)", fontWeight: "700" });
      nativeGeometry(viewport);
    }
    h.tiles()[2].click();
    equal(nativeBody(liveViewport(h)), "Together we sing", "Recovered thumbnail listeners still update the live renderer");
  }
  equal(h.paints.length, 0, "Recovery exercises only the native painter");
});

for (const [width, height] of [[1280, 900], [820, 720], [640, 720], [360, 800]]) {
  await test(`native responsive geometry at ${width}x${height}`, async () => {
    await resizeWindow(width, height);
    const h = mount(fixture(), { native: true });
    h.toggle();
    h.order("V1, C, V1, C");
    await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing", "Morning light", "Hope awakens", "Together we sing"]);
    h.el("songLyricsDocument").blur();
    const body = h.root.querySelector(".song-lyrics-editor__body");
    body.scrollTop = 0;
    await delay(80);
    const rootBounds = h.root.getBoundingClientRect();
    near(rootBounds.width, width, "Drawer follows Electron viewport width");
    near(rootBounds.height, height, "Drawer follows Electron viewport height");
    assert(body.scrollWidth <= body.clientWidth + 1,
      `Drawer body must not overflow horizontally: scrollWidth=${body.scrollWidth}, clientWidth=${body.clientWidth}`);
    for (const id of ["songEditorCancelBtn", "songEditorSaveBtn", "songEditorSaveScheduleBtn"]) {
      const control = h.el(id);
      const bounds = control.getBoundingClientRect();
      contained(bounds, rootBounds, `${id} remains reachable in header`);
      assert(control.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)), `${id} must not be obscured`);
    }
    const lyrics = h.root.querySelector(".song-lyrics-editor__document").getBoundingClientRect();
    const preview = h.root.querySelector(".song-lyrics-editor__preview").getBoundingClientRect();
    if (width <= 720) assert(preview.top >= lyrics.bottom, "Narrow drawer stacks preview below lyrics");
    else assert(preview.left >= lyrics.right, "Wide drawer places preview beside lyrics");
    const frame = h.root.querySelector(".song-lyrics-editor__preview-frame").getBoundingClientRect();
    near(frame.width / frame.height, 16 / 9, "Preview frame retains 16:9", 0.03);
    for (const viewport of nativeViewports(h)) nativeGeometry(viewport);
    const strip = h.el("songGeneratedSlides");
    strip.scrollIntoView({ block: "end" });
    strip.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await until(() => nativeBody(liveViewport(h)) === "Together we sing", "End selects final native slide after scrolling");
    await delay(80); // Scroll events can rebuild the virtual thumbnail window.
    const selected = strip.querySelector('[aria-pressed="true"]');
    contained(selected.getBoundingClientRect(), strip.getBoundingClientRect(),
      `Final selected thumbnail scrolls into view (scrollLeft=${strip.scrollLeft}, scrollWidth=${strip.scrollWidth}, clientWidth=${strip.clientWidth})`);
    equal(h.el("songLyricsDocument").value.includes("Hope awakens"), true, "Responsive layout does not rewrite lyrics");
  });
}

await test("mounted native renderer refits after wide-to-narrow-to-wide window resize", async () => {
  await resizeWindow(1280, 900);
  const h = mount(fixture(), { native: true });
  await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing"]);
  h.tiles()[1].click();
  const before = h.saved();
  const largeWidth = liveViewport(h).getBoundingClientRect().width;
  await resizeWindow(360, 800);
  assert(liveViewport(h).getBoundingClientRect().width < largeWidth, "Live viewport changes size");
  nativeGeometry(liveViewport(h));
  equal(nativeBody(liveViewport(h)), "Hope awakens", "Resize preserves selected slide");
  await resizeWindow(1280, 900);
  nativeGeometry(liveViewport(h));
  near(liveViewport(h).getBoundingClientRect().width, largeWidth, "Restored preview width");
  equal(h.saved(), before, "Refits do not mutate canonical lyrics or arrangement");
});

await test("omitted source section survives deck/JSON/queue roundtrip and can be restored by the toggle", async () => {
  const song = richFixture();
  song.sections.push({ id: "verse2", kind: "verse", number: 2, label: "Verse 2", blocks: [line("omitted", "Kept but not sung")] });
  let h = mount(song, { native: true });
  h.toggle();
  h.order("C, V1, C");
  const before = h.saved();
  const custom = clone(entries(h));
  const source = h.el("songLyricsDocument").value;
  await nativePreview(h, ["Together we sing", "Morning light", "Hope awakens", "Together we sing"]);
  const deck = songAstToDeck(before);
  equal(deck.pages.map(page => page.id), ["chorus", "verse"], "Playback pages omit unsung section");
  const restored = deckToTransientSong(normalizeSlideDeck(JSON.parse(JSON.stringify(deck))));
  const queued = queueEntryFromSong({ song: restored, render: { fontFamily: "sans-serif", fontSize: 48 } });
  equal(queued.songSnapshot.sections.map(section => section.id), ["verse", "chorus", "verse2"], "Queue retains canonical source order including omitted section");
  equal(queued.sequence.entries, before.playOrder, "Queue preserves custom occurrences exactly");
  equal(resolvedSongPresentation(queued).resolvedPresentation.slides.map(slide => slide.bodyText),
    ["Together we sing", "Morning light", "Hope awakens", "Together we sing"], "Queue playback still omits unsung lyrics");
  h = mount(JSON.parse(JSON.stringify(queued.songSnapshot)), { native: true });
  equal(h.el("songLyricsDocument").value, source, "Reopen retains omitted editable lyrics");
  equal(runs(h.saved()), runs(before), "Deck bridge retains canonical rich runs");
  await nativePreview(h, ["Together we sing", "Morning light", "Hope awakens", "Together we sing"]);
  h.toggle();
  await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing", "Kept but not sung"]);
  h.toggle();
  equal(entries(h), custom, "Restoring source order does not erase custom omissions or repeat IDs");
  await nativePreview(h, ["Together we sing", "Morning light", "Hope awakens", "Together we sing"]);
});

for (const placement of ["firstSlide", "everySlide"]) {
  await test(`native BLANK credits are hidden with ${placement}, including after deck roundtrip`, async () => {
    const song = fixture();
    Object.assign(song.metadata, { copyright: "Copyright 2026 Regression", ccliNumber: "123456", oneLicense: "A-654321" });
    const options = { native: true, render: { copyrightPlacement: placement } };
    let h = mount(song, options);
    h.toggle();
    h.order("C, BLANK, TITLE, BLANK");
    await nativePreview(h, ["Together we sing", "", "Morning Song", ""]);
    const credits = viewport => viewport.querySelector(".stage-native-slide__copyright");
    const visibleCredits = credits(liveViewport(h));
    assert(visibleCredits && !visibleCredits.hidden && visibleCredits.checkVisibility(), "Control lyric slide must display credits");
    assert(visibleCredits.textContent.includes("Copyright 2026 Regression") && visibleCredits.textContent.includes("123456"), "Control uses real copyright and license metadata");
    h.order("BLANK, C, BLANK, TITLE");
    for (let pass = 0; pass < 2; pass++) {
      if (pass) h = mount(deckRoundtrip(h.saved()), options);
      await nativePreview(h, ["", "Together we sing", "", "Morning Song"]);
      for (const index of [0, 2]) {
        h.tiles()[index].click();
        for (const viewport of [liveViewport(h), h.tiles()[index].firstElementChild]) {
          equal(nativeBody(viewport), "", "BLANK has no lyric text");
          const node = credits(viewport);
          assert(node && node.hidden && getComputedStyle(node).display === "none", "BLANK credits node must be hidden, not merely clipped");
          equal(node.textContent, "", "BLANK must not carry stale credits from previous slide");
          equal(viewport.querySelector(".stage-native-slide__content").innerText.trim(), "", "BLANK content has no title, reference or attribution");
        }
      }
      if (placement === "everySlide") {
        h.tiles()[1].click();
        assert(credits(liveViewport(h)).checkVisibility(), "Leaving BLANK restores lyric credits");
      }
    }
  });
}

await test("imported emphasis actually renders while base RTF metrics follow the EMS theme", async () => {
  const h = mount(importedFixture(), { native: true });
  await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing"]);
  for (const viewport of [liveViewport(h), h.tiles()[0].firstElementChild]) {
    await renderedStyle(viewport, "Morning ", { color: "rgb(255, 255, 255)", fontFamily: "sans-serif", fontSize: "48px" });
    await renderedStyle(viewport, "light", { fontWeight: "700", fontStyle: "italic", textDecorationLine: "underline", color: "rgb(255, 255, 255)" });
  }
  equal(runs(h.saved())[0].style.fontSizePt, 14, "Rendering must not erase imported source metrics");
});

await test("scrollable section palette does not compress or clip names and lyric excerpts", async () => {
  const song = fixture();
  song.sections = Array.from({ length: 12 }, (_, index) => ({
    id: `palette_${index}`, kind: "verse", label: `Verse ${index + 1}`,
    blocks: [line(`palette_line_${index}`, `Visible lyrics for verse ${index + 1}`)],
  }));
  const h = mount(song);
  const palette = h.el("songArrangementPalette");
  assert(palette.scrollHeight > palette.clientHeight, "Many sections scroll instead of shrinking");
  for (const item of palette.querySelectorAll("button")) {
    const bounds = item.getBoundingClientRect();
    assert(bounds.height >= 64, "Each palette card keeps its natural height");
    for (const text of item.querySelectorAll("strong, span")) {
      const textBounds = text.getBoundingClientRect();
      assert(textBounds.height >= parseFloat(getComputedStyle(text).lineHeight) - 1, "Section text has a complete line box");
      assert(textBounds.top >= bounds.top && textBounds.bottom <= bounds.bottom, "Names and excerpts fit within their cards");
    }
  }
});

await test("caret formatting toggles the lyric line, previews it, and supports keyboard undo", async () => {
  const h = mount(fixture(), { native: true, render: { fontWeight: 400 } });
  await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing"]);
  const textarea = h.el("songLyricsDocument");
  const caret = textarea.value.indexOf("Together") + 3;
  textarea.focus();
  textarea.setSelectionRange(caret, caret);
  h.button("Italicize selected lyrics");
  await until(() => nativeBody(liveViewport(h)) === "Together we sing", "Formatting previews the edited lyric slide");
  await renderedStyle(liveViewport(h), "Together we sing", { fontStyle: "italic" });
  equal(runs(h.saved(), 0, 0)[0].style, undefined, "Formatting does not affect another lyric line");
  const bold = h.el("songLyricsToolbar").querySelector('[data-song-lyrics-action="bold"]');
  const italic = h.el("songLyricsToolbar").querySelector('[data-song-lyrics-action="italic"]');
  equal(italic.getAttribute("aria-pressed"), "true", "Italic toggle reflects the selected line");
  h.key("b", { ctrlKey: true });
  await renderedStyle(liveViewport(h), "Together we sing", { fontWeight: "700", fontStyle: "italic" });
  equal(bold.getAttribute("aria-pressed"), "true", "Bold shortcut updates toolbar state");
  h.key("b", { ctrlKey: true });
  await renderedStyle(liveViewport(h), "Together we sing", { fontWeight: "400", fontStyle: "italic" });
  h.key("i", { ctrlKey: true });
  await renderedStyle(liveViewport(h), "Together we sing", { fontStyle: "normal" });
  h.key("z", { ctrlKey: true });
  await renderedStyle(liveViewport(h), "Together we sing", { fontStyle: "italic" });
  equal(italic.getAttribute("aria-pressed"), "true", "Undo restores toggle feedback");
});

await test("toolbar mouse press preserves selection and bold toggles inherited theme weight", async () => {
  const h = mount(fixture(), { native: true, render: { fontWeight: 700 } });
  await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing"]);
  h.select("Morning");
  const textarea = h.el("songLyricsDocument");
  const selection = [textarea.selectionStart, textarea.selectionEnd];
  const bold = h.el("songLyricsToolbar").querySelector('[data-song-lyrics-action="bold"]');
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  bold.firstElementChild.dispatchEvent(press);
  assert(press.defaultPrevented, "Toolbar mouse press does not steal lyrics focus");
  bold.click();
  equal([textarea.selectionStart, textarea.selectionEnd], selection, "Formatting keeps the exact source selection");
  assert(document.activeElement === textarea, "Lyrics retain focus after formatting");
  await renderedStyle(liveViewport(h), "Morning", { fontWeight: "400" });
  equal(bold.getAttribute("aria-pressed"), "false", "Inherited bold can be turned off");
  bold.click();
  await renderedStyle(liveViewport(h), "Morning", { fontWeight: "700" });
  equal(bold.getAttribute("aria-pressed"), "true", "Bold can be turned back on");
});

await test("formatting on a section heading explains how to select lyrics", async () => {
  const h = mount();
  const before = h.saved();
  h.el("songLyricsDocument").setSelectionRange(0, 0);
  h.button("Bold selected lyrics");
  assert(h.el("songLyricsDiagnostics").textContent.includes("Place the cursor in a lyric line"), "Invalid formatting target has visible guidance");
  equal(h.saved(), before, "Formatting a heading does not modify the song");
});

await test("toolbar emphasis on imported lyrics renders and undo/redo updates live and thumbnail styles", async () => {
  const h = mount(importedFixture(), { native: true, render: { fontWeight: 400 } });
  await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing"]);
  h.select("Morning");
  h.button("Bold selected lyrics");
  h.button("Italicize selected lyrics");
  const check = async style => {
    await renderedStyle(liveViewport(h), "Morning", style);
    await renderedStyle(h.tiles()[0].firstElementChild, "Morning", style);
  };
  await check({ fontWeight: "700", fontStyle: "italic" });
  h.button("Remove emphasis from selected lyrics");
  await check({ fontWeight: "400", fontStyle: "normal" });
  h.button("Undo lyrics or arrangement edit");
  await check({ fontWeight: "700", fontStyle: "italic" });
  h.button("Redo lyrics or arrangement edit");
  await check({ fontWeight: "400", fontStyle: "normal" });
});

await test("explicit imported style overrides render after text edits and deck save/reopen", async () => {
  let h = mount(importedFixture(), { native: true });
  await nativePreview(h, ["Morning light", "Hope awakens", "Together we sing"]);
  h.select("Morning");
  const applied = { fontFamily: "monospace", fontSizePt: 30, color: "#123456", fontWeight: "700", fontStyle: "italic", textDecoration: "underline" };
  h.editor.applyStyle(applied);
  equal(runs(h.saved())[0].style.songEditor, applied, "Explicit import overrides must first be stored canonically");
  const expected = { fontFamily: "monospace", fontSize: "40px", color: "rgb(18, 52, 86)", fontWeight: "700", fontStyle: "italic", textDecorationLine: "underline" };
  const mismatches = [];
  const inspect = async phase => {
    await until(() => nativeViewports(h).slice(0, 2).every(viewport => spanWithText(viewport, "Morning")),
      `${phase}: renderer receives split styled run`);
    for (const [surface, viewport] of [["live", liveViewport(h)], ["thumbnail", h.tiles()[0].firstElementChild]]) {
      const span = spanWithText(viewport, "Morning");
      assert(span.checkVisibility() && span.getBoundingClientRect().width > 0, `${phase}: styled span must render visibly`);
      const actual = Object.fromEntries(Object.keys(expected).map(key => [key, getComputedStyle(span)[key]]));
      if (canonicalJSON(actual) !== canonicalJSON(expected)) mismatches.push({ phase, surface, actual });
    }
  };
  // Collect all three phases before asserting: an initial style regression must
  // not prevent us from exercising the text-edit and persistence paths as well.
  await inspect("after applyStyle");
  h.input("songLyricsDocument", h.el("songLyricsDocument").value.replace("Hope awakens", "Hope returns"));
  await nativePreview(h, ["Morning light", "Hope returns", "Together we sing"]);
  await inspect("after text edit");
  const saved = h.saved();
  h = mount(deckRoundtrip(saved), { native: true });
  await nativePreview(h, ["Morning light", "Hope returns", "Together we sing"]);
  equal(runs(h.saved()), runs(saved), "Import overrides remain canonical after deck bridge");
  await inspect("after deck reopen");
  assert(!mismatches.length, `Imported overrides stored but not rendered. Expected: ${JSON.stringify(expected)}\n${mismatches.map(value => JSON.stringify(value)).join("\n")}`);
});

window.__songLyricsEditorResult = { tests, errors: window.__songLyricsEditorErrors };

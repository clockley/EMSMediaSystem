// node node_modules/electron/cli.js --headless --no-sandbox tests/browser/bible-passage-versions.electron.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");
const { build } = require("esbuild");

app.whenReady().then(async () => {
  const root = path.resolve(__dirname, "../..");
  const win = new BrowserWindow({ show: false, width: 1100, height: 730,
    webPreferences: { partition: "passage-versions-test", backgroundThrottling: false } });
  const run = code => win.webContents.executeJavaScript(code);
  win.webContents.debugger.attach();
  const key = async (key, code, modifiers = 0) => {
    for (const type of [key === "Enter" ? "keyDown" : "rawKeyDown", "keyUp"]) {
      await win.webContents.debugger.sendCommand("Input.dispatchKeyEvent", {
        type, key, code: key, windowsVirtualKeyCode: code, modifiers,
        text: key === "Enter" && type === "keyDown" ? "\r" : "",
      });
    }
  };
  win.webContents.on("console-message", (details) => {
    if (details.level === "error") console.error(details.message);
  });
  const waitFor = async expression => {
    for (let i = 0; i < 100; i++) {
      if (await run(expression)) return;
      await delay(20);
    }
    assert.fail("Timed out waiting for " + expression);
  };
  await win.loadFile(path.join(root, "src/control-window/index.html"));
  await run('document.querySelector("link[rel=stylesheet]").remove()');
  const css = require("node:fs").readFileSync(path.join(root, "src/main.css"), "utf8");
  await win.webContents.insertCSS(css);
  const bundle = await build({
    stdin: { resolveDir: root, contents: `
      import "./src/control-window/app-renderer.mjs";
      import * as ns_schedule from "./src/control-window/app-schedule-state.mjs";
import * as ns_preview from "./src/control-window/app-preview-state.mjs";
import * as ns_playback from "./src/control-window/app-playback-state.mjs";
import * as ns_output from "./src/control-window/app-output-state.mjs";
import * as ns_chrome from "./src/control-window/app-chrome-state.mjs";
      function setSharedRendererState(patch) {
        for (const ns of [ns_schedule,ns_preview,ns_playback,ns_output,ns_chrome]) for (const k of Object.keys(ns)) if (k.startsWith("set") && k !== "setStageDisplay" && k !== "setStageProfile" && k !== "setMediaPlayerFilePaths" && k !== "setMediaPlayerUrl") ns[k](patch);
      }
      import { installMediaQueueListDelegation, renderQueue } from "./src/control-window/app-schedule-controller.mjs";
      import { showBibleWorkspace } from "./src/control-window/app-workspace-shell.mjs";
      import { generateMediaFormHTML } from "./src/shared/app-ui-templates.mjs";
      import { bibleQueuePath } from "./src/shared/app-media-utils.mjs";
      import * as bible from "./src/control-window/app-bible-workspace.mjs";
      window.r = { setSharedRendererState, installMediaQueueListDelegation, renderQueue,
        showBibleWorkspace, generateMediaFormHTML, bibleQueuePath };
      window.b = bible;
    ` },
    bundle: true, platform: "browser", format: "iife", write: false,
  });
  await run(`
    window.windowControls = {};
    window.saved = [];
    window.electron = { webUtils: {}, attachCubicWaveShaper() {},
      ipcRenderer: {
        on() {}, send() {}, async invoke(channel, value) {
          if (channel === "get-setting") return new Promise(() => {});
          if (channel === "save-autosave-project-state") return { ok: true };
          if (channel === "remember-last-bible-version") saved.push(value);
          return {};
        }
      },
      bibleAPI: {
        async getVersions() { return [
          { abbreviation: "KJV", version: "King James Version" },
          { abbreviation: "BSB", version: "Berean Standard Bible" },
          { abbreviation: "YLT", version: "Young’s Literal Translation" },
        ]; },
        async getBookMetadata(version) { return { version, books: [{ name: "Acts", id: 44, chapters: 28 }] }; },
        async getPassage(version, reference) {
          const requested = reference.endsWith(":37") ? [37] : reference.endsWith(":36,38") ? [36, 38] : [36, 37, 38];
          const selectedVerses = requested.filter(n => version !== "BSB" || n !== 37);
          const verses = selectedVerses.map(verse => ({ verse, text: version + " " + verse }));
          return { version, book: "Acts", chapter: 8, reference, verse: selectedVerses[0],
            verseSelector: reference.split(":")[1], selectedVerses, verses, text: verses.map(v => v.text).join(" ") };
        },
        async getText(version) {
          return { version, chapter: "8", verseRows: [36, 37, 38].map(verse => ({ verse, text: version + " " + verse })) };
        }
      },
    };
    ${bundle.outputFiles[0].text}
  `);
  await run(`(async () => {
    window.q = selector => document.querySelector(selector);
    window.rightClick = el => el.dispatchEvent(new MouseEvent("contextmenu", {
      button: 2, clientX: 1080, clientY: 700, bubbles: true, cancelable: true,
    }));
    q("#tab-panel-media").innerHTML = r.generateMediaFormHTML();
    r.showBibleWorkspace();
    await b.loadBibleVersionMetadataFromSidecar();
    Object.assign(b.bibleDesignerState, { version: "KJV", reference: "Acts 8:36", book: "Acts", chapter: 8, verse: 36 });
    await b.renderBibleVerseList();
    q('[data-verse="37"]').focus();
  })()`);
  const dialog = "#biblePassageVersionDialog";
  await key("F10", 121, 8);
  await waitFor('q("#bibleTextContextMenu:not([hidden])")');
  assert.ok(await run('q("#bibleTextContextMenu").contains(document.activeElement)'));
  await key("ArrowDown", 40);
  assert.ok(await run('document.activeElement.matches("[data-bible-change-version]")'));
  await key("Enter", 13);
  await waitFor(`q("${dialog} input[value=YLT]")`);
  assert.equal(await run('q("#biblePassageReference").textContent'), "Acts 8:37");
  assert.deepEqual(await run(`[...q("${dialog}").querySelectorAll("input")].map(el => el.value)`), ["KJV", "YLT"]);
  assert.equal(await run(`q("${dialog} :checked").value`), "KJV");
  assert.ok(await run(`q("${dialog} [type=submit]").disabled`));
  await key("ArrowDown", 40);
  assert.equal(await run(`q("${dialog} :checked").value`), "YLT");
  await key("Enter", 13);
  await waitFor('b.bibleDesignerState.version === "YLT"');
  assert.deepEqual(await run(`[q("#bibleVersionSelect").value, q("#bibleReferenceInput").value,
    b.bibleDesignerState.text, q(".bible-verse-row.is-selected").dataset.verse, ...saved]`),
    ["YLT", "Acts 8:37", "YLT 37", "37", "YLT"]);

  // Opening the menu on a selected row keeps the full, non-contiguous selection.
  await run(`b.setBibleVerseSelectionFromEntry({ selectedVerses: [36, 38] });
    rightClick(q('[data-verse="38"]'));
    q("#bibleTextContextMenu [data-bible-change-version]").click()`);
  await waitFor(`q("${dialog} input[value=BSB]")`);
  assert.equal(await run('q("#biblePassageReference").textContent'), "Acts 8:36,38");
  await key("Escape", 27);
  await waitFor(`!q("${dialog}")`);
  assert.equal(await run('document.activeElement.dataset.verse'), "38");
  assert.deepEqual(await run("saved"), ["YLT"]);

  await run(`(() => {
    window.item = { type: "bible", path: r.bibleQueuePath("Acts 8:36-38", "KJV"),
      name: "Acts 8:36-38 KJV", notes: "Keep", presentationId: "reading",
      bible: { version: "KJV", text: "Old", color: "#facade", attribution: { viewId: "old" }, selectedVerses: [36] } };
    r.setSharedRendererState({ mediaQueue: [item], currentQueueIndex: -1, previewCueIndex: -1 });
    r.installMediaQueueListDelegation();
    r.renderQueue();
    rightClick(q("#mediaQueueList .queue-item"));
    q("#scheduleBibleContextMenu [data-bible-change-version]").click();
  })()`);
  await waitFor(`q("${dialog} input[value=YLT]")`);
  assert.equal(await run('q("#biblePassageReference").textContent'), "Acts 8:36-38");
  assert.equal(await run(`q("${dialog} input[value=BSB]")`), null);
  await run(`q("${dialog} input[value=YLT]").click(); q("${dialog} [type=submit]").click()`);
  await waitFor('item.bible.version === "YLT"');
  assert.ok(await run(`item.path === r.bibleQueuePath("Acts 8:36-38", "YLT") && item.name === "Acts 8:36-38 YLT" &&
    !item.bible.text && !item.bible.attribution && item.bible.color === "#facade" &&
    item.notes === "Keep" && item.presentationId === "reading" && saved.length === 1`));
  // A reading might go live from the remote while the dialog is open; changing
  // its version should still update it safely while live.
  await run(`rightClick(q("#mediaQueueList .queue-item"));
    q("#scheduleBibleContextMenu [data-bible-change-version]").click()`);
  await waitFor(`q("${dialog} input[value=KJV]")`);
  await run(`r.setSharedRendererState({ currentQueueIndex: 0, isQueuePlaying: true, isPlaying: true });
    q("${dialog} input[value=KJV]").click(); q("${dialog} [type=submit]").click()`);
  await waitFor(`!q("${dialog}")`);
  assert.equal(await run("item.bible.version"), "KJV");
  console.log("Bible passage version changes passed");
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });

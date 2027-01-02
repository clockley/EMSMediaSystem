// node node_modules/electron/cli.js --headless --no-sandbox tests/browser/api-bible-purge.electron.cjs
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");
const { app, BrowserWindow } = require("electron");
const { build } = require("esbuild");

const repo = path.resolve(__dirname, "../..");
function hiddenWindow() {
  return new BrowserWindow({ show: false, webPreferences: { partition: "purge-test", backgroundThrottling: false } });
}

async function stageFixture() {
  const win = hiddenWindow();
  const run = code => win.webContents.executeJavaScript(code);
  await win.loadFile(path.join(repo, "src/stage-window/stage.html"));
  const bundle = await build({
    entryPoints: [path.join(repo, "src/stage-window/stage.mjs")],
    bundle: true, platform: "browser", format: "iife", write: false,
    plugins: [{ name: "source-modules", setup(builder) {
      builder.onResolve({ filter: /\.min\.mjs$/ }, ({ path: module, resolveDir }) =>
        ({ path: path.resolve(resolveDir, module.replace(/\.min\.mjs$/, ".mjs")) }));
    } }],
  });
  await run(`window.stageOutput = {
    sessionId: "fixture", ready() {}, onCommand(fn) { window.deliver = fn; }, acknowledge() {}
  };
  ${bundle.outputFiles[0].text}`);
  const { createOutputCommand } = await import("../../src/shared/output-compositor.mjs");
  let revision = 0;
  const send = (targetRole, layer, payload) => {
    const command = createOutputCommand({ commandId: randomUUID(), sessionId: "fixture", revision: ++revision,
      targetRole, layer, payload, type: payload === null ? "layer.clear" : "layer.set" });
    return run(`deliver(${JSON.stringify(command)})`);
  };
  const retained = () => run('document.body.textContent.includes("fixture-removed")');
  await send("stage", "content", { current: "fixture-removed", next: "fixture-removed" });
  assert.ok(await retained());
  return { win, send, retained };
}

async function desktop() {
  const operator = hiddenWindow();
  const run = code => operator.webContents.executeJavaScript(code);
  await operator.loadFile(path.join(repo, "src/control-window/index.html"));
  // Bundle the real workspace. Supply only the preload bridge and stop startup
  // at the first preferences read so there is no network or keyring access.
  const bundle = await build({
    stdin: {
      resolveDir: repo,
      contents: `import "./src/control-window/app-renderer.mjs";
        import * as ns_schedule from "./src/control-window/app-schedule-state.mjs";
import * as ns_preview from "./src/control-window/app-preview-state.mjs";
import * as ns_playback from "./src/control-window/app-playback-state.mjs";
import * as ns_output from "./src/control-window/app-output-state.mjs";
import * as ns_chrome from "./src/control-window/app-chrome-state.mjs";
        const state = {};
        for (const ns of [ns_schedule,ns_preview,ns_playback,ns_output,ns_chrome]) for (const k of Object.keys(ns)) Object.defineProperty(state, k, { enumerable: true, get: () => ns[k] });
        state.setSharedRendererState = patch => {
          for (const ns of [ns_schedule,ns_preview,ns_playback,ns_output,ns_chrome]) for (const k of Object.keys(ns)) if (k.startsWith("set") && !["setStageDisplay","setStageProfile","setMediaPlayerFilePaths","setMediaPlayerUrl"].includes(k)) ns[k](patch);
        };
        import * as workspace from "./src/control-window/app-bible-workspace.mjs";
        import { bibleQueuePath } from "./src/shared/app-media-utils.mjs";
        window.renderSearch = workspace.renderBibleSearchResults;
        window.resolveBible = workspace.bibleEntryWithLookupText;
        window.renderer = { state, workspace, bibleQueuePath };`,
    },
    bundle: true, platform: "browser", format: "iife", write: false,
  });
  await run(`
    window.calls = { views: [] };
    window.windowControls = {};
    window.electron = { webUtils: {}, attachCubicWaveShaper() {},
      bibleAPI: { reportUsage(event) { calls.views.push(event); return { accepted: true }; } },
      ipcRenderer: {
        on: (channel, fn) => { calls[channel] = fn; },
        send: (...args) => { if (args[0] === "bible-purge-complete") window.ack = args; },
        invoke: async channel => channel === "get-setting" ? new Promise(() => {}) : {},
      },
    };
    ${bundle.outputFiles[0].text}
  `);
  const version = "apibible.a556c5305ee15c3f-01";
  await run(`(() => {
    const r = renderer;
    const entry = { version: "${version}", reference: "John 3:16", text: "fixture-removed",
      verseRows: [{ verseNumber: 16, text: "fixture-removed" }], attribution: { viewId: "fixture-removed" } };
    Object.assign(r.workspace.bibleDesignerState, entry);
    window.staleCopy = { ...entry };
    r.workspace.bibleSearchState.results = [entry];
    r.workspace.bibleSearchState.query = entry.text;
    r.state.setSharedRendererState({
      mediaQueue: [entry, { ...entry, version: "KJV", text: "local" }].map(bible => ({
        type: "bible", bible, path: r.bibleQueuePath(bible.reference, bible.version),
      })),
      lastAudienceBibleTextMessage: entry, lastLowerThirdBibleTextMessage: entry,
      activeMediaWindowContentType: "bible", activeLowerThirdContentType: "bible",
      isPlaying: true, isQueuePlaying: true, bibleLowerThirdOutputActive: true,
      stageContentCache: { current: entry.text, next: entry.text, apiBible: true },
    });
    for (const id of ["biblePreviewText", "bibleVerseList", "bibleLowerThirdPreviewText", "bibleSearchResults"]) {
      const el = document.getElementById(id) || document.body.appendChild(document.createElement("div"));
      el.id = id;
      el.textContent = entry.text;
    }
    const workspace = document.getElementById("bibleWorkspace") || document.body.appendChild(document.createElement("div"));
    workspace.id = "bibleWorkspace";
    workspace.hidden = true;
    r.workspace.bibleSearchState.active = true;
    r.workspace.scripturePresentation.dispatch({ type: "TAKE_REQUESTED", source: { id: "schedule:x", origin: "schedule", scheduleIndex: 0 } });
  })()`);
  // Search can show arbitrarily long matches. Check the actual layout at a
  // narrow width before verifying that the purge clears the result.
  assert.equal(await run(`(() => {
    const results = document.getElementById("bibleSearchResults");
    document.body.append(results);
    results.hidden = false;
    results.style.cssText = "position:fixed;top:0;left:0;width:300px;height:200px;overflow:auto";
    const text = "fixture-removed <b>  語 ".repeat(90) + "last line";
    renderSearch({ results: [{ version: "${version}", attribution: { abbreviation: "TEST", viewId: "fixture-removed" },
      reference: "John 3:16", text }] });
    const span = results.querySelector(".bible-search-result-text");
    return span.textContent === text && !span.children.length && span.clientHeight > 100 &&
      span.scrollHeight <= span.clientHeight + 1 && results.scrollHeight > results.clientHeight &&
      results.querySelector(".bible-search-result-version").textContent === "TEST";
  })()`), true, "a full search result is readable in the scrolling list");
  assert.equal(await run("calls.views.length"), 0);
  assert.deepEqual(await run(`(() => {
    document.getElementById("bibleWorkspace").hidden = false;
    renderer.workspace.reportVisibleBibleWorkspaceUsage();
    renderer.workspace.reportVisibleBibleWorkspaceUsage();
    return calls.views.map(v => [v.viewId, v.displayKind]);
  })()`), [["fixture-removed", "search"]]);
  const audience = hiddenWindow();
  const lower = hiddenWindow();
  const stage = await stageFixture();
  await Promise.all([audience, lower].map(win => win.loadURL("data:text/html,fixture-removed")));
  const source = await readFile(path.join(repo, "src/main-process/main.mjs"), "utf8");
  const ipcMain = new EventEmitter();
  const cleared = [];
  const context = {
    mediaWindow: audience, lowerThirdWindow: lower, copyrightWindow: null, mediaWindowSlipstreamGeneration: 1,
    stageLayerCommands: new Map(), hasActiveAlerts: () => false,
    remoteService: { purgeBible: () => cleared.push("remote") },
    sendOutputLayer: (...args) => {
      cleared.push(args);
      stage.sent = stage.send(...args);
    },
    ipcMain, randomUUID, setTimeout, clearTimeout, isControlSender: () => true,
    win: { webContents: { send(channel, payload) {
      run(`calls["${channel}"](null, ${JSON.stringify(payload)}).then(() => ack)`).then(
        args => ipcMain.emit(args[0], {}, args[1], args[2]),
        err => { console.error(err); ipcMain.emit("bible-purge-complete", {}, payload.requestId, false); },
      );
    } } },
  };
  const purgeEnd = source.indexOf("\n}", source.indexOf("async function purgeWebBibleDisplays()"));
  vm.runInNewContext(source.slice(source.indexOf("const apiBibleOutputs"), purgeEnd + 2), context);
  for (const win of [audience, lower]) context.trackBibleOutput(win, { version });
  const outcome = await context.purgeWebBibleDisplays();
  assert.ok(outcome.remote && outcome.live && outcome.operator);
  assert.equal(await run("renderer.workspace.reportVisibleBibleWorkspaceUsage(); calls.views.length"), 1,
    "a purge must not resubmit a removed search view");
  assert.ok(audience.isDestroyed() && lower.isDestroyed());
  assert.deepEqual(cleared, ["remote", ["stage", "content", null]]);
  await stage.sent;
  assert.equal(await stage.retained(), false);
  stage.win.destroy();
  const result = await run(`(async () => {
    const r = renderer;
    const fallback = await resolveBible(staleCopy);
    return {
      status: r.workspace.scripturePresentation.state.status,
      reference: r.state.mediaQueue[0].bible.reference, local: r.state.mediaQueue[1].bible.text,
      restore: await r.workspace.restoreLiveBibleText({ quiet: true }),
      retained: document.body.textContent.includes("fixture-removed") ||
        JSON.stringify([fallback, r.workspace.bibleDesignerState, r.workspace.bibleSearchState, r.state.mediaQueue[0], r.state.stageContentCache,
          r.state.lastAudienceBibleTextMessage, r.state.lastLowerThirdBibleTextMessage]).includes("fixture-removed"),
    };
  })()`);
  assert.deepEqual(result, { status: "idle", reference: "John 3:16", local: "local", restore: false, retained: false });
  operator.destroy();
}

async function phone() {
  const win = hiddenWindow();
  const run = code => win.webContents.executeJavaScript(code);
  win.setContentSize(390, 844);
  const root = path.join(repo, "cloud/remote-pwa");
  const assets = pathToFileURL(path.join(root, "public/"));
  const demo = pathToFileURL(path.join(root, "scripts/demo/"));
  const urls = ["api.mjs", "connection.mjs"].map(name => new URL(name, assets).href);
  win.webContents.session.webRequest.onBeforeRequest({ urls }, ({ url }, respond) => {
    respond({ redirectURL: new URL(path.basename(url), demo).href });
  });
  await win.loadFile(path.join(root, "public/index.html"), { query: { latency: "10", live: "verse-1" } });
  async function waitForChapterParts() {
    const deadline = Date.now() + 5000;
    while (!await run("!!window.finishChapter")) {
      assert.ok(Date.now() < deadline, "Timed out waiting for chapter parts");
      await delay(10);
    }
  }
  async function waitFor(selector) {
    const deadline = Date.now() + 5000;
    while (!await run(`!!document.querySelector('${selector}')`)) {
      assert.ok(Date.now() < deadline, "Timed out waiting for " + selector);
      await delay(20);
    }
  }
  await waitFor('#schedule .live .item[data-id="verse-1"]');
  await run(`(async () => {
    const { RemoteConnection } = await import("./connection.mjs");
    const send = RemoteConnection.prototype.send;
    window.listReads = 0;
    window.partsDecoded = 0;
    const decode = window.atob.bind(window);
    window.atob = data => { window.partsDecoded++; return decode(data); };
    window.longText = "Text <i>  語 ".repeat(170) + "last line";
    window.credit = "© Fixture ".repeat(40) + "end";
    RemoteConnection.prototype.send = function(text) {
      window.host = this;
      const { type, requestId, op, itemId, version, book, chapter } = JSON.parse(text);
      if (type === "slides" && op === "list") {
        if (itemId === "verse-2") window.listReads++;
        this.onMessage(JSON.stringify({ v: 1, type: "slides.result", requestId, op, data: {
          itemId, kind: "scripture", count: 1, credit, slides: [{ index: 0, label: "John 3:16", text: longText }],
        } }));
        return true;
      }
      if (type === "bible" && op === "chapter") {
        const verses = Array.from({ length: 60 }, (_, i) => ({ n: i + 1, text: longText }));
        const bytes = new TextEncoder().encode(JSON.stringify({ version, book, chapter, credit, verses }));
        const size = 48 * 1024;
        const count = Math.ceil(bytes.length / size);
        const sendPart = index => this.onMessage(JSON.stringify({ v: 1, type: "scripture.part", requestId, op,
          count, index, data: btoa(String.fromCharCode(...bytes.slice(index * size, (index + 1) * size))) }));
        for (let i = 0; i < count - 1; i++) sendPart(i);
        window.finishChapter = () => sendPart(count - 1);
        return true;
      }
      return send.call(this, text);
    };
    document.querySelector('.item[data-id="verse-2"]').click();
  })()`);
  await waitFor(".scripture-card-text");
  assert.ok(await run(`(() => {
    const card = document.querySelector(".scripture-card-text");
    return card.textContent === longText && card.clientHeight > 100 && card.scrollHeight <= card.clientHeight + 1 &&
      document.querySelector("#slides-credit").textContent === credit;
  })()`), "slide cards display full Scripture and credit");
  await run('document.querySelector("#item-back").click()');
  await waitFor("#item-page[hidden]");
  await run('document.querySelector(\'.item[data-id="verse-2"]\').click()');
  await waitFor(".scripture-card-text");
  assert.equal(await run("listReads"), 2, "closing a passage releases its slide list");
  await run(`(() => {
    document.querySelector("#item-back").click();
    document.querySelector("#tab-bible").click();
  })()`);
  await waitForChapterParts();
  assert.equal(await run('document.querySelector("#bible-verses").childElementCount'), 0);
  await run('window.previousChapter = finishChapter; window.finishChapter = null; document.querySelector("#bible-chapter-next").click()');
  await waitForChapterParts();
  await run("finishChapter()");
  await waitFor("#bible-verses .verse");
  assert.ok(await run("(() => { const before = partsDecoded; previousChapter(); return before === partsDecoded; })()"),
    "a superseded chapter has no pending buffer to finish decoding");
  assert.ok(await run(`(() => {
    const live = { source: "bible", itemId: "", text: longText, credit, count: 1, index: 0 };
    host.onMessage(JSON.stringify({ v: 1, type: "presentation.state", revision: 20, scheduleRevision: 1,
      selectedItemId: "", liveItemId: "", scripture: live, slides: { ...live, kind: "scripture", title: "John 3:16" } }));
    const el = id => document.getElementById(id);
    return el("now-text").textContent === longText && el("now-credit").textContent === credit &&
      el("bible-verses").childElementCount === 60 && document.querySelector("#bible-verses li:last-child .vt").textContent === longText &&
      el("bible-credit").textContent === credit;
  })()`), "live content and the final verse are intact");
  const state = await run(`(() => {
    const el = id => document.getElementById(id);
    const before = [el("now-text").textContent, el("bible-verses").textContent, el("bible-credit").textContent];
    host.onMessage(JSON.stringify({ v: 1, type: "bible.purge" }));
    return { loaded: before.every(Boolean), retained: before.some(value => document.body.textContent.includes(value)),
      verseCount: el("bible-verses").childElementCount, credit: el("bible-credit").textContent, now: el("now-text").textContent };
  })()`);
  assert.deepEqual(state, { loaded: true, retained: false, verseCount: 0, credit: "", now: "" });
  await run('window.finishChapter = null; document.querySelector("#tab-bible").click()');
  await waitForChapterParts();
  assert.ok(await run(`(() => {
    const before = partsDecoded;
    host.onMessage(JSON.stringify({ v: 1, type: "bible.purge" }));
    finishChapter();
    return before === partsDecoded && !document.querySelector("#bible-verses .verse");
  })()`), "purge discards an incomplete chapter and ignores late parts");
  await run('window.finishChapter = null; document.querySelector("#tab-bible").click()');
  await waitForChapterParts();
  await run("finishChapter()");
  await waitFor("#bible-verses .verse");
  const expired = await run(`(() => {
    const now = Date.now();
    Date.now = () => now + 6 * 60 * 60_000;
    document.dispatchEvent(new Event("visibilitychange"));
    return !document.querySelector("#bible-verses .verse") && !document.getElementById("bible-credit").textContent;
  })()`);
  assert.ok(expired, "a resumed phone must discard an expired chapter without a host message");
  win.destroy();
}

app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  await phone();
  await desktop();
  console.log("API.Bible display and remote purge passed");
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });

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
      contents: `import * as renderer from "./src/control-window/app-renderer.mjs";
        import { bibleEntryWithLookupText } from "./src/control-window/app-bible-workspace.mjs";
        window.resolveBible = bibleEntryWithLookupText;
        window.renderer = renderer;`,
    },
    bundle: true, platform: "browser", format: "iife", write: false,
  });
  await run(`
    window.calls = {};
    window.windowControls = {};
    window.electron = { webUtils: {}, attachCubicWaveShaper() {}, ipcRenderer: {
      on: (channel, fn) => { calls[channel] = fn; },
      send: (...args) => { if (args[0] === "bible-purge-complete") window.ack = args; },
      invoke: async channel => channel === "get-setting" ? new Promise(() => {}) : {},
    }};
    ${bundle.outputFiles[0].text}
  `);
  const version = "apibible.a556c5305ee15c3f-01";
  await run(`(() => {
    const r = renderer;
    const entry = { version: "${version}", reference: "John 3:16", text: "fixture-removed",
      verseRows: [{ verseNumber: 16, text: "fixture-removed" }], attribution: { viewId: "fixture-removed" } };
    Object.assign(r.bibleDesignerState, entry);
    window.staleCopy = { ...entry };
    r.bibleSearchState.results = [entry];
    r.bibleSearchState.query = entry.text;
    r.setSharedRendererState({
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
    r.scripturePresentation.dispatch({ type: "TAKE_REQUESTED", source: { id: "schedule:x", origin: "schedule", scheduleIndex: 0 } });
  })()`);
  const audience = hiddenWindow();
  const lower = hiddenWindow();
  const stage = await stageFixture();
  await Promise.all([audience, lower].map(win => win.loadURL("data:text/html,fixture-removed")));
  const source = await readFile(path.join(repo, "src/main-process/main.mjs"), "utf8");
  const ipcMain = new EventEmitter();
  const cleared = [];
  const context = {
    mediaWindow: audience, lowerThirdWindow: lower, mediaWindowSlipstreamGeneration: 1,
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
  vm.runInNewContext(source.slice(source.indexOf("const apiBibleOutputs"), source.indexOf("const bibleService =")), context);
  for (const win of [audience, lower]) context.trackBibleOutput(win, { version });
  const outcome = await context.purgeWebBibleDisplays();
  assert.ok(outcome.remote && outcome.live && outcome.operator);
  assert.ok(audience.isDestroyed() && lower.isDestroyed());
  assert.deepEqual(cleared, ["remote", ["stage", "content", null]]);
  await stage.sent;
  assert.equal(await stage.retained(), false);
  stage.win.destroy();
  const result = await run(`(async () => {
    const r = renderer;
    const fallback = await resolveBible(staleCopy);
    return {
      status: r.scripturePresentation.state.status,
      reference: r.mediaQueue[0].bible.reference, local: r.mediaQueue[1].bible.text,
      restore: await r.restoreLiveBibleText({ quiet: true }),
      retained: document.body.textContent.includes("fixture-removed") ||
        JSON.stringify([fallback, r.bibleDesignerState, r.bibleSearchState, r.mediaQueue[0], r.stageContentCache,
          r.lastAudienceBibleTextMessage, r.lastLowerThirdBibleTextMessage]).includes("fixture-removed"),
    };
  })()`);
  assert.deepEqual(result, { status: "idle", reference: "John 3:16", local: "local", restore: false, retained: false });
  operator.destroy();
}

async function phone() {
  const win = hiddenWindow();
  const run = code => win.webContents.executeJavaScript(code);
  const root = path.join(repo, "cloud/remote-pwa");
  const assets = pathToFileURL(path.join(root, "public/"));
  const demo = pathToFileURL(path.join(root, "scripts/demo/"));
  const urls = ["api.mjs", "connection.mjs"].map(name => new URL(name, assets).href);
  win.webContents.session.webRequest.onBeforeRequest({ urls }, ({ url }, respond) => {
    respond({ redirectURL: new URL(path.basename(url), demo).href });
  });
  await win.loadFile(path.join(root, "public/index.html"), { query: { latency: "10", live: "verse-1" } });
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
    RemoteConnection.prototype.send = function(text) {
      window.host = this;
      return send.call(this, text);
    };
    document.querySelector("#tab-bible").click();
  })()`);
  await waitFor("#bible-verses .verse");
  const state = await run(`(() => {
    const el = id => document.getElementById(id);
    const before = [el("now-text").textContent, el("bible-verses").textContent, el("bible-credit").textContent];
    host.onMessage(JSON.stringify({ v: 1, type: "bible.purge" }));
    return { loaded: before.every(Boolean), retained: before.some(value => document.body.textContent.includes(value)),
      verseCount: el("bible-verses").childElementCount, credit: el("bible-credit").textContent, now: el("now-text").textContent };
  })()`);
  assert.deepEqual(state, { loaded: true, retained: false, verseCount: 0, credit: "", now: "" });
  await run('document.querySelector("#tab-bible").click()');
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

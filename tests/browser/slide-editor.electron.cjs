// Run: node node_modules/electron/cli.js --headless --no-sandbox tests/browser/slide-editor.electron.cjs
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

app.disableHardwareAcceleration();
let window;
const watchdog = setTimeout(() => {
  console.error("Slide editor browser harness timed out after 60 seconds");
  app.exit(1);
}, 60_000);

async function runWorkspaceTests() {
  const { build } = require("esbuild");
  const bridge = path.join(__dirname, "slide-editor-renderer.cjs");
  const bundle = await build({
    stdin: {
      contents: `
        import * as slides from "../../src/control-window/app-song-slides-workspace.mjs";
        import { shortcutHandler } from "../../src/control-window/app-operator-chrome.mjs";
        import { generateMediaFormHTML } from "../../src/shared/app-ui-templates.mjs";
        import bridge from "./slide-editor-renderer.cjs";
        export const run = () => window.runSlideWorkspaceTests(slides, shortcutHandler, generateMediaFormHTML, bridge);
      `,
      resolveDir: __dirname,
    },
    plugins: [{
      name: "slide-editor-test-bridge",
      setup(builder) {
        const hostModule = /^(\.\/app-.*|\.\.\/shared\/(app-output-hold|app-toasts|text-measure))\.mjs$/;
        builder.onResolve({ filter: hostModule }, ({ importer }) => {
          if (path.basename(path.dirname(importer)) === "control-window") return { path: bridge };
        });
      },
    }],
    bundle: true,
    format: "iife",
    globalName: "editorTests",
    write: false,
  });
  return window.webContents.executeJavaScript(`${bundle.outputFiles[0].text}\neditorTests.run()`);
}

async function main() {
  await app.whenReady();
  window = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    useContentSize: true,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    console.error("Renderer exited", details);
    app.exit(1);
  });
  await window.loadFile(path.join(__dirname, "slide-editor.html"));
  let result = null;
  while (!result) {
    result = await window.webContents.executeJavaScript("window.__slideEditorResult || null");
    if (!result) await delay(25);
  }
  result = await runWorkspaceTests();
  console.log(`Slide editor: Electron ${process.versions.electron}, Chromium ${process.versions.chrome}`);
  for (const t of result.tests) {
    console.log(`${t.ok ? "PASS" : "FAIL"} ${t.name}`);
    if (!t.ok) console.error(t.error);
  }
  for (const err of result.errors) console.error(`BROWSER ERROR ${err}`);
  const failed = result.tests.filter((t) => !t.ok).length;
  console.log(`${result.tests.length - failed} passed, ${failed} failed, ${result.errors.length} browser errors`);
  return failed || result.errors.length || !result.tests.length ? 1 : 0;
}

main().then((code) => {
  clearTimeout(watchdog);
  app.exit(code);
}).catch((err) => {
  clearTimeout(watchdog);
  console.error(err);
  app.exit(1);
});

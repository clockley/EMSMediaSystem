// Run: node node_modules/electron/cli.js --headless --no-sandbox tests/browser/song-lyrics-editor.electron.cjs
// No application build, sidecars, persistence services, or generated bundles required.
// Tests cover injected compiler-message checks AND the default native painter's
// DOM/computed styles, real window resizing, and JSON/deck/queue roundtrips.
// Library/schedule RPCs and screenshot pixel comparisons remain out of scope.
// Every scenario runs, and any assertion/browser error gives a nonzero exit status.
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

app.disableHardwareAcceleration();
let window;
const watchdog = setTimeout(() => {
  console.error("Song lyrics editor harness timed out after 90 seconds");
  app.exit(1);
}, 90_000);

async function main() {
  await app.whenReady();
  window = new BrowserWindow({
    show: false, width: 1440, height: 1000, useContentSize: true,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    console.error("Renderer exited", details);
    app.exit(1);
  });
  await window.loadFile(path.join(__dirname, "song-lyrics-editor.html"));
  let result;
  let resizeId = 0;
  while (!result) {
    const state = await window.webContents.executeJavaScript(`({
      result: window.__songLyricsEditorResult || null,
      resize: window.__songLyricsEditorResize || null
    })`);
    result = state.result;
    if (state.resize && state.resize.id !== resizeId) {
      const { id, width, height } = state.resize;
      if (![id, width, height].every(Number.isInteger) || width < 320 || width > 1920 || height < 480 || height > 1200) {
        throw new Error(`Invalid test resize request: ${JSON.stringify(state.resize)}`);
      }
      window.setContentSize(width, height);
      resizeId = id;
      await window.webContents.executeJavaScript(`window.__songLyricsEditorResizeAck = ${id}`);
    }
    if (!result) await delay(25);
  }
  console.log(`Song lyrics editor: Electron ${process.versions.electron}, Chromium ${process.versions.chrome}`);
  for (const test of result.tests) {
    console.log(`${test.ok ? "PASS" : "FAIL"} ${test.name}`);
    if (!test.ok) console.error(test.error);
  }
  for (const error of result.errors) console.error(`BROWSER ERROR ${error}`);
  const failed = result.tests.filter(test => !test.ok).length;
  console.log(`${result.tests.length - failed} passed, ${failed} failed, ${result.errors.length} browser errors`);
  return failed || result.errors.length || !result.tests.length ? 1 : 0;
}

main().then(code => {
  clearTimeout(watchdog);
  window?.destroy();
  app.exit(code);
}).catch(error => {
  clearTimeout(watchdog);
  console.error(error);
  window?.destroy();
  app.exit(1);
});

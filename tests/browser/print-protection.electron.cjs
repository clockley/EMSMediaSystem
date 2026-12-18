// Build with make app-dev, then run Electron --headless on this file.
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { once } = require("node:events");
const { app, BrowserWindow, session } = require("electron");

const root = path.resolve(__dirname, "../..");
const built = path.join(root, "derived/src");

async function checkPrintMedia(contents) {
  const run = code => contents.executeJavaScript(code);
  assert.equal(await run('Object.getOwnPropertyDescriptor(window,"print")?.writable'), false);
  assert.equal(await run('window.print()'), undefined);
  const display = "getComputedStyle(document.documentElement).display";
  assert.notEqual(await run(display), "none");
  contents.debugger.attach();
  try {
    await contents.debugger.sendCommand("Emulation.setEmulatedMedia", { media: "print" });
    assert.equal(await run(display), "none");
    await contents.debugger.sendCommand("Emulation.setEmulatedMedia", { media: "screen" });
    assert.notEqual(await run(display), "none");
  } finally {
    contents.debugger.detach();
  }
}

async function main() {
  await app.whenReady();
  const remote = new BrowserWindow({ show: false, webPreferences: { partition: "remote-test" } });
  await remote.loadFile(path.join(root, "cloud/remote-pwa/public/index.html"));
  const remoteKey = options => remote.webContents.executeJavaScript(`
    document.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, cancelable: true, ...${JSON.stringify(options)}
    }))`);
  assert.equal(await remoteKey({ key: "p", ctrlKey: true }), false);
  assert.equal(await remoteKey({ key: "P", metaKey: true, shiftKey: true }), false);
  assert.equal(await remoteKey({ key: "p" }), true);
  await checkPrintMedia(remote.webContents);

  const { disablePrinting } = await import(pathToFileURL(path.join(built, "main-process/print-protection.min.mjs")).href);
  const output = session.fromPartition("output-test");
  disablePrinting(app, [session.defaultSession, output], path.join(built, "shared/disable-printing.min.js"));
  for (const sandbox of [false, true]) {
    const win = new BrowserWindow({
      show: false, webPreferences: { sandbox, contextIsolation: true, session: sandbox ? output : session.defaultSession },
    });
    const contents = win.webContents;
    await win.loadURL("data:text/html,<style>@media print { html { display:block!important } }</style><p>Sample passage</p>");
    const blocked = input => {
      let prevented = false;
      contents.emit("before-input-event", { preventDefault() { prevented = true; } }, input);
      return prevented;
    };
    assert.equal(blocked({ key: "p", control: true }), true);
    assert.equal(blocked({ code: "KeyP", shift: true, meta: true }), true);
    assert.equal(blocked({ key: "Print" }), true);
    assert.equal(blocked({ key: "p" }), false);
    assert.equal(blocked({ code: "KeyP", control: true, alt: true }), false);
    assert.equal(blocked({ key: "F4", alt: true }), false);
    assert.equal(blocked({ key: "s", control: true }), false);
    await checkPrintMedia(contents);
    if (!sandbox) {
      const opened = once(contents, "did-create-window");
      await contents.executeJavaScript('void window.open("about:blank", "ems-confidence-monitor")');
      const [popout] = await opened;
      await checkPrintMedia(popout.webContents);
      popout.destroy();
    }
    win.destroy();
  }
  remote.destroy();
}

main().then(() => {
  console.log("Print protection passed for desktop, popout, output and remote.");
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});

// node node_modules/electron/cli.js --headless --no-sandbox tests/browser/remote-pairing.electron.cjs
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

async function main() {
  await app.whenReady();
  const read = (file) => readFile(path.resolve(__dirname, "../..", file), "utf8");
  const [html, bridge, encoder, scanner] = await Promise.all([
    read("src/control-window/index.html"),
    read("src/control-window/app-remote-bridge.mjs"),
    read("src/shared/qr.mjs"),
    read("cloud/remote-pwa/public/vendor/jsqr-1.4.0/jsQR.js"),
  ]);
  const dialog = html.match(/<dialog id="mobileRemote"[\s\S]*?<\/dialog>/)[0];
  const install = bridge.slice(bridge.indexOf("export function installMobileRemote")).replace(/^export /, "");
  const win = new BrowserWindow({ show: false, webPreferences: { partition: "qr-test" } });
  const run = (code) => win.webContents.executeJavaScript(code);
  await win.loadURL("data:text/html," + encodeURIComponent('<button id="menuMobileRemote"></button>' + dialog));
  await run(scanner);
  // Use the real dialog, QR encoder and phone decoder. Stand in for the
  // presentation, IPC, and clock so a full expiry takes no wall time.
  await run(`(async () => {
    const { drawQr, encodeQr } = await import("data:text/javascript;base64,${Buffer.from(encoder).toString("base64")}");
    const localStorage = { getItem() { return ""; } };
    const currentScheduleItems = () => [], currentPresentation = () => ({});
    const SCHEDULE_RECHECK_MS = 5000;
    const timers = new Map();
    let id = 0;
    const setTimeout = (fn, delay) => { timers.set(++id, { fn, at: Date.now() + delay }); return id; };
    const clearTimeout = key => timers.delete(key);
    let now = Date.now();
    Date.now = () => now;
    window.advance = (ms, sleep = false) => {
      now += ms;
      if (sleep) return;
      for (const [key, timer] of [...timers]) {
        if (timer.at <= now && timers.delete(key)) timer.fn();
      }
    };
    window.timerCount = () => timers.size;
    window.callbacks = {};
    window.pending = null;
    window.makeStatus = token => ({
      state: "on", devices: [], pairingExpiresAt: now + 300000,
      pairUrl: "https://remote.ems.church/#pair=" + "1".repeat(64) + "." + token.repeat(43)
    });
    window.latest = makeStatus("a");
    window.calls = [];
    ${install}
    installMobileRemote({
      send() {}, on(name, cb) { callbacks[name] = cb; },
      invoke(method) { calls.push(method); return pending?.promise ?? Promise.resolve(latest); }
    });
    const get = id => document.getElementById(id);
    window.update = next => callbacks["remote:status"](null, latest = next);
    window.scan = () => {
      const qr = get("mobileRemoteQr");
      const pixels = qr.getContext("2d").getImageData(0,0,qr.width,qr.height);
      return [qr.hidden ? "" : jsQR(pixels.data, qr.width, qr.height)?.data,
        get("mobileRemoteLink").value, get("mobileRemoteCopy").disabled];
    };
    get("menuMobileRemote").click();
  })()`);
  const verify = async (token) => {
    const url = token ? await run(`makeStatus("${token}").pairUrl`) : "";
    assert.deepEqual(await run("scan()"), [url, url, !url]);
  };
  await verify("a");
  await run("pending = Promise.withResolvers(); advance(300000)");
  await verify("");
  const callsDuringRead = await run("calls.length");
  await run('advance(2000); window.dispatchEvent(new Event("focus"))');
  assert.equal(await run("calls.length"), callsDuringRead);
  await run('update(makeStatus("b")); pending.resolve(makeStatus("a")); pending = null');
  await verify("b");
  // No notification while asleep. Recover the current code on focus.
  await run('advance(310000, true); latest = makeStatus("c"); window.dispatchEvent(new Event("focus"))');
  await verify("c");
  // A missing notification on an open dialog is recovered by a status read.
  await run('advance(300000)');
  await verify("");
  await run('latest = makeStatus("d"); advance(2000)');
  await verify("d");
  // The server consumed the code before its deadline. Closing the dialog
  // should stop fallback reads until the operator opens it again.
  await run('update({...latest, pairUrl:"", pairingExpiresAt:0})');
  await verify("");
  await run(`new Promise(resolve => {
    const dialog = document.getElementById("mobileRemote");
    dialog.addEventListener("close", () => resolve(true), { once: true });
    dialog.close();
  })`);
  const callsAtClose = await run("calls.length");
  await run('latest = makeStatus("e"); advance(5000)');
  assert.equal(await run("calls.length"), callsAtClose);
  await run('document.getElementById("menuMobileRemote").click()');
  await verify("e");
  assert.equal(await run('calls.every(name => name === "remote:get-status")'), true);
  await run('update({state:"off", devices:[], pairUrl:"", pairingExpiresAt:0})');
  await verify("");
  assert.equal(await run("timerCount()"), 0);
  win.destroy();
}

main().then(() => app.exit(0), error => { console.error(error); app.exit(1); });

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { appPageUrl } from "../src/main-process/app-protocol.mjs";

const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");

class Window extends EventEmitter {
  load = Promise.withResolvers();
  sent = [];
  webContents = {
    ipc: new EventEmitter(),
    isDestroyed: () => this.isDestroyed(),
    setWindowOpenHandler() {},
    send: (...args) => this.sent.push(args),
    executeJavaScript: script => this.sent.push(script),
  };
  loadURL(url) { this.url = url; return this.load.promise; }
  isDestroyed() { return !!this.destroyed; }
  destroy() { this.destroyed = true; this.emit("closed"); }
  close() { this.destroy(); }
}

function harness() {
  const state = vm.createContext({
    appPageUrl, path, BrowserWindow: Window, derivedSrcDir: "/derived/src",
    PREFLIGHT_DIALOG_IPC_CHANNEL: "preflight-dialog-response",
    preflightDialogWindow: null,
    isDevMode: false, bindDialogHelp() {}, console: { error() {} },
  });
  vm.runInContext(main.slice(main.indexOf("const pendingDialogLoads ="), main.indexOf("function createHelpWindow(")), state);
  vm.runInContext(main.match(/^function createPreflightDialogWindow\([\s\S]*?^}/m)[0], state);
  return state;
}

test("dialog navigation keeps the latest destination until the page has loaded", async () => {
  const s = harness();
  const win = new Window();
  const loading = s.loadDialogPage(win, "ems-app://app/dialog.html");
  s.sendDialogNavigation(win, "help-section", "first");
  s.sendDialogNavigation(win, "help-section", "second");
  assert.deepEqual(win.sent, []);
  win.load.resolve();
  await loading;
  s.sendDialogNavigation(win, "help-section", "third");
  assert.deepEqual(win.sent, [["help-section", "second"], ["help-section", "third"]]);
});

test("a failed preflight navigation dismisses the modal", async () => {
  const s = harness();
  const answer = s.createPreflightDialogWindow(new Window(), {});
  const win = s.preflightDialogWindow;
  win.load.reject(new Error("load failed"));
  assert.equal(await answer, "dismiss");
  assert.equal(win.isDestroyed(), true);
  assert.equal(s.preflightDialogWindow, null);
});

test("a late load and response cannot affect the replacement preflight dialog", async () => {
  const s = harness();
  const first = s.createPreflightDialogWindow(new Window(), { name: "old" });
  const old = s.preflightDialogWindow;
  old.close();
  assert.equal(await first, "dismiss");
  const second = s.createPreflightDialogWindow(new Window(), { name: "current" });
  const current = s.preflightDialogWindow;
  old.load.resolve();
  current.load.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(old.sent, []);
  assert.equal(current.sent.length, 1);
  assert.match(current.sent[0], /current/);
  old.webContents.ipc.emit(s.PREFLIGHT_DIALOG_IPC_CHANNEL, { sender: old.webContents }, "keep");
  assert.equal(current.isDestroyed(), false);
  current.webContents.ipc.emit(s.PREFLIGHT_DIALOG_IPC_CHANNEL, { sender: current.webContents }, "reload");
  assert.equal(await second, "reload");
  assert.deepEqual(current.webContents.ipc.eventNames(), []);
});

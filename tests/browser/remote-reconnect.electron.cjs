// Run from the repository root with
// node node_modules/electron/cli.js --headless --no-sandbox tests/browser/remote-reconnect.electron.cjs
const assert = require("node:assert/strict");
const { once } = require("node:events");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow } = require("electron");

async function main() {
  await app.whenReady();
  const win = new BrowserWindow({
    show: false, width: 390, height: 844,
    webPreferences: { partition: "remote-test", backgroundThrottling: false },
  });

  // Use the same in-memory desktop as scripts/serve.mjs --demo.
  const root = path.resolve(__dirname, "../../cloud/remote-pwa");
  const assets = pathToFileURL(path.join(root, "public/"));
  const demo = pathToFileURL(path.join(root, "scripts/demo/"));
  const run = (code) => win.webContents.executeJavaScript(code);

  // An already received pairing reply can finish parsing after pagehide.
  // Returning to the page must not install that abandoned identity.
  await win.loadFile(path.join(root, "public/index.html"), {
    hash: "pair=" + "a".repeat(64) + "." + "b".repeat(43),
  });
  const abandoned = await run(`(async () => {
    const late = Promise.withResolvers();
    const calls = [];
    window.fetch = (url, { signal }) => {
      calls.push(signal);
      return late.promise;
    };
    const submit = document.querySelector("#pair-submit");
    submit.click();
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    late.resolve({ ok: true, json: async () => ({ sessionId: "old", deviceId: "old", peerId: "old", deviceSecret: "old" }) });
    await new Promise(resolve => setTimeout(resolve, 0));
    return [calls.length, calls[0]?.aborted, submit.disabled, localStorage.getItem("ems-remote.device.v1") !== null];
  })()`);
  assert.deepEqual(abandoned, [1, true, false, false]);

  const urls = ["api.mjs", "connection.mjs"].map((name) => new URL(name, assets).href);
  win.webContents.session.webRequest.onBeforeRequest({ urls }, ({ url }, respond) => {
    respond({ redirectURL: new URL(path.basename(url), demo).href });
  });
  await win.loadFile(path.join(root, "public/index.html"), { query: { latency: "10" } });

  async function waitFor(selector) {
    const deadline = Date.now() + 5000;
    while (!(await run(`!!document.querySelector(${JSON.stringify(selector)})`))) {
      assert.ok(Date.now() < deadline, `Timed out waiting for ${selector}`);
      await delay(20);
    }
  }
  async function interruptNextPing(closed) {
    // A closed channel fails the send. A stalled one accepts it with no reply.
    await run(`(async () => {
      const { RemoteConnection } = await import("./connection.mjs");
      const send = RemoteConnection.prototype.send;
      RemoteConnection.prototype.send = function (text) {
        if (JSON.parse(text).type !== "ping") return send.call(this, text);
        RemoteConnection.prototype.send = send;
        return ${!closed};
      };
      window.dispatchEvent(new Event("online"));
    })()`);
    await waitFor('#conn-btn[data-state="on"]');
    await waitFor('#schedule .live .item[data-id="song-1"]');
  }
  async function reload() {
    const loaded = once(win.webContents, "did-finish-load");
    win.webContents.reload();
    await loaded;
  }

  await waitFor('#schedule .item[data-id="song-1"]');
  await run('document.querySelector("#up-next").click()');
  await waitFor('#item-page:not([hidden]) .slide-card[aria-current="true"]');
  await run('document.querySelector("#step-next").click()');
  const secondSlide = '#item-page:not([hidden]) .slide-card[data-index="1"][aria-current="true"]';
  await waitFor(secondSlide);
  const length = await run("history.length");

  // Keep the phone active for longer than the idle deadline, then let it
  // go quiet. Count messages on the demo channel, including any extra pings.
  const activity = await run(`(async () => {
    const { RemoteConnection } = await import("./connection.mjs");
    const send = RemoteConnection.prototype.send;
    let pings = 0;
    let steps = 0;
    RemoteConnection.prototype.send = function (text) {
      const msg = JSON.parse(text);
      if (msg.type === "ping") pings++;
      if (msg.type === "slides" && msg.op === "step") steps++;
      return send.call(this, text);
    };
    try {
      for (const button of ["#step-prev", "#step-next"]) {
        document.querySelector(button).click();
        await new Promise(resolve => setTimeout(resolve, 650));
      }
      const activePings = pings;
      await new Promise(resolve => setTimeout(resolve, 800));
      return { steps, activePings, totalPings: pings };
    } finally {
      RemoteConnection.prototype.send = send;
    }
  })()`);
  assert.deepEqual(activity, { steps: 2, activePings: 0, totalPings: 1 });

  // A brief loss of internet access can leave the local channel intact.
  const paused = await run(`(() => {
    window.slideBeforeDrop = document.querySelector('[aria-current="true"]');
    window.dispatchEvent(new Event("offline"));
    const disabled = document.querySelector("#step-next").disabled;
    window.dispatchEvent(new Event("online"));
    return disabled;
  })()`);
  assert.equal(paused, true);
  await waitFor('#conn-btn[data-state="on"]');
  assert.equal(await run("window.slideBeforeDrop.isConnected"), true);
  assert.equal(await run('document.querySelector("#step-next").disabled'), false);

  // A fast link can take longer than its usual 800 ms to wake. Hold both
  // pings, then deliver the first one after a second on the original channel.
  const resumed = await run(`(async () => {
    const { RemoteConnection } = await import("./connection.mjs");
    const { send, setBackgrounded } = RemoteConnection.prototype;
    const transitions = [];
    const pings = [];
    RemoteConnection.prototype.setBackgrounded = function (hidden) {
      transitions.push(hidden);
      setBackgrounded.call(this, hidden);
    };
    RemoteConnection.prototype.send = function (text) {
      if (JSON.parse(text).type !== "ping") return send.call(this, text);
      pings.push(() => send.call(this, text));
      return true;
    };
    try {
      for (const value of ["hidden", "visible"]) {
        Object.defineProperty(document, "visibilityState", { configurable: true, value });
        document.dispatchEvent(new Event("visibilitychange"));
      }
      await new Promise(resolve => setTimeout(resolve, 1050));
      const paused = document.querySelector("#step-next").disabled;
      return { transitions, pings: pings.length, paused, delivered: pings[0]() };
    } finally {
      delete document.visibilityState;
      Object.assign(RemoteConnection.prototype, { send, setBackgrounded });
    }
  })()`);
  assert.deepEqual(resumed, { transitions: [true, false], pings: 2, paused: true, delivered: true });
  await waitFor('#conn-btn[data-state="on"]');
  assert.equal(await run("window.slideBeforeDrop.isConnected"), true);
  assert.equal(await run('document.querySelector("#step-next").disabled'), false);

  await interruptNextPing(false);
  assert.equal(await run("window.slideBeforeDrop.isConnected"), true);
  await interruptNextPing(true);
  await waitFor(secondSlide);
  assert.equal(await run("window.slideBeforeDrop.isConnected"), false);
  assert.equal(await run('document.querySelector("#browse-page").hidden'), true);
  assert.equal(await run("history.length"), length);

  // Going back to the schedule explicitly should survive the next reconnect.
  await run('document.querySelector("#item-back").click()');
  await waitFor("#browse-page:not([hidden])");
  await interruptNextPing(true);
  assert.equal(await run('document.querySelector("#item-page").hidden'), true);

  // Fresh navigation has a saved pairing but no item in browser history.
  await win.loadFile(path.join(root, "public/index.html"), {
    query: { latency: "10", live: "slides-1", slide: "2" },
  });
  await waitFor(secondSlide);
  assert.equal(await run('document.querySelector("#item-title").textContent'), "Sermon slides.pptx");
  assert.equal(await run('document.querySelector("#browse-page").hidden'), true);
  const deckLength = await run("history.length");
  await reload();
  await waitFor(secondSlide);
  assert.equal(await run("history.length"), deckLength);

  await run('document.querySelector("#item-back").click()');
  await waitFor("#browse-page:not([hidden])");
  await reload();
  await waitFor('#schedule .live .item[data-id="slides-1"]');
  assert.equal(await run('document.querySelector("#item-page").hidden'), true);
}

main().then(() => app.quit()).catch((error) => {
  console.error(error);
  app.exit(1);
});

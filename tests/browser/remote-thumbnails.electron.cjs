// node node_modules/electron/cli.js --headless --no-sandbox tests/browser/remote-thumbnails.electron.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow } = require("electron");

async function main() {
  await app.whenReady();
  const win = new BrowserWindow({
    show: false, width: 390, height: 844,
    webPreferences: { partition: "remote-thumbnails", backgroundThrottling: false },
  });
  const root = path.resolve(__dirname, "../../cloud/remote-pwa");
  const assets = pathToFileURL(path.join(root, "public/"));
  const demo = pathToFileURL(path.join(root, "scripts/demo/"));
  const urls = ["api.mjs", "connection.mjs"].map((name) => new URL(name, assets).href);
  win.webContents.session.webRequest.onBeforeRequest({ urls }, ({ url }, respond) => {
    respond({ redirectURL: new URL(path.basename(url), demo).href });
  });
  await win.loadFile(path.join(root, "public/index.html"), { query: { latency: "10" } });

  const run = (code) => win.webContents.executeJavaScript(code);
  async function waitFor(condition) {
    const deadline = Date.now() + 8000;
    while (!await run(condition)) {
      assert.ok(Date.now() < deadline, `Timed out waiting for ${condition}`);
      await delay(20);
    }
  }
  const open = () => run(`document.querySelector('.item[data-id="slides-1"]').click()`);
  const loaded = index => `document.querySelector('.slide-thumbnail[data-index="${index}"] img')?.naturalWidth > 0`;
  await waitFor(`!!document.querySelector('.item[data-id="slides-1"] .thumb img')`);

  // A busy desktop, two transient misses, a missing page and a late response.
  await run(`(async () => {
    const { RemoteConnection } = await import("./connection.mjs");
    const send = RemoteConnection.prototype.send;
    window.reads = {};
    window.held = [];
    window.lists = 0;
    window.missing = true;
    RemoteConnection.prototype.send = function (text) {
      window.host = this;
      const { type, op, itemId, requestId, index = 0 } = JSON.parse(text);
      const fail = code => this.onMessage(JSON.stringify({ v: 1, type: "error", requestId, code }));
      if (type === "slides" && op === "list" && ++window.lists === 1) {
        setTimeout(() => fail("busy"), 10);
        return true;
      }
      if (type === "thumbnail.get" && itemId === "slides-1") {
        if (window.held) {
          window.held.push({ index, release: () => this.send(text) });
          return true;
        }
        reads[index] = (reads[index] || 0) + 1;
        // A different reply type with the same ID must leave the WebP pending.
        if (index === 4) this.onMessage(JSON.stringify({ v: 1, type: "slides.result", requestId,
          op: "list", data: { itemId, kind: "slides", slides: [] } }));
        if ((reads[index] === 1 && [1, 2].includes(index)) || (index === 3 && missing)) {
          setTimeout(() => fail(index === 2 ? "unavailable" : "not_found"), 10);
          return true;
        }
        if (index === 5 && reads[index] === 1) {
          window.lateReply = () => fail("unavailable");
          return true;
        }
      }
      return send.call(this, text);
    };
  })()`);
  await open();
  await waitFor('document.querySelector("#slides-status").textContent.startsWith("Show the presentation")');
  assert.equal(await run("lists"), 2);
  await run('document.querySelector("#arm-show").click()');
  await waitFor("held.length >= 4");
  assert.deepEqual(await run("held.map(req => req.index).sort()"), [1, 2, 3, 4]);
  await run("(() => { const batch = held; window.held = null; batch.reverse().forEach(req => req.release()); })()");
  await waitFor(loaded(4));
  await waitFor(loaded(1));
  await waitFor(loaded(2));
  assert.deepEqual(await run("[reads[1], reads[2], reads[4]]"), [2, 2, 1]);
  await waitFor("reads[3] === 4 && !!window.lateReply");
  await run('document.querySelector(\'.slide-card[data-index="4"]\').click()');
  await delay(650);
  assert.equal(await run("reads[3]"), 4, "rerendering must not restart exhausted retries");

  // Leaving the grid should stop attempts for the missing page, even when
  // the deck stays live. Reopening must allow another try.
  await run('document.querySelector("#item-back").click()');
  await waitFor('document.querySelector("#item-page").hidden');
  await run("lateReply()");
  await delay(650);
  assert.equal(await run("reads[5]"), 1, "a late reply must not restart work for hidden pages");
  await run("window.missing = false");
  await open();
  await waitFor(loaded(3));
  await waitFor(loaded(5));
  assert.deepEqual(await run("[reads[3], reads[4], reads[5]]"), [5, 1, 2]);

  // When reopening a deck on its last page the provisional count can be
  // correct even before the desktop has loaded the file.
  await run(`(() => {
    window.reportPosition = canNext => host.onMessage(JSON.stringify({
      v: 1, type: "presentation.state", revision: canNext ? 10 : 11, scheduleRevision: 1,
      selectedItemId: "slides-1", liveItemId: "slides-1",
      slides: { source: "schedule", itemId: "slides-1", kind: "slides", title: "Deck",
        index: 1, count: 2, canPrev: true, canNext },
    }));
    const send = host.send;
    host.send = function (text) {
      const { type, op, itemId, requestId } = JSON.parse(text);
      if (type !== "slides" || op !== "list") return send.call(this, text);
      this.onMessage(JSON.stringify({ v: 1, type: "slides.result", requestId, op,
        data: { itemId, kind: "slides", unloaded: true, slides: [] } }));
      return true;
    };
    reportPosition(true);
  })()`);
  await waitFor('document.querySelector("#slides-status").textContent.startsWith("Use Previous slide")');
  await run("reportPosition(false)");
  await waitFor('document.querySelectorAll(".slide-card").length === 2');
  await waitFor(loaded(1));

  // A new snapshot invalidates every object URL from the previous session.
  const page = `document.querySelector('.slide-thumbnail[data-index="1"] img')`;
  assert.equal(await run(`${page}.src.startsWith("blob:")`), true);
  await run(`(() => {
    window.oldPage = ${page}.src;
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = url => {
      if (url === oldPage) window.released = true;
      revoke(url);
    };
    host.fail("connection_lost");
  })()`);
  await waitFor(`${loaded(1)} && ${page}.src !== oldPage`);
  assert.equal(await run("window.released"), true);
}

main().then(() => app.quit()).catch((error) => {
  console.error(error);
  app.exit(1);
});

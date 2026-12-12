import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../src/stage-window/stage.mjs", import.meta.url), "utf8");
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function harness() {
  const retained = { promise: Promise.resolve({}), release() {} };
  const s = {
    stageDisposed: false, currentPptxDeck: null, currentPptxKey: "", currentPptxToken: 0,
    currentPptxRetryAt: 0, currentNativeActive: false, currentVideoActive: false,
    localPlayback: null, Date, warnings: [], renders: [], opens: [],
    document: { getElementById: (id) => id === "stageCurrentPptx" ? {} : null },
    cachedDeckSource: () => retained,
    retainDeckSource: () => retained,
  };
  s.console = { warn: (...args) => s.warnings.push(args) };
  s.PptxPlayback = class {
    open(_source, index) { const job = { index, ...deferred() }; s.opens.push(job); return job.promise; }
    renderSlide(index, _clicks, _live, _triggers, isCurrent) {
      const job = { index, isCurrent, ...deferred() }; s.renders.push(job); return job.promise;
    }
    destroy() {}
  };
  vm.createContext(s);
  for (const name of ["clearCurrentPptx", "renderCurrentDeckSlide", "renderCurrentMedia"]) {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"));
    assert.ok(match, name);
    vm.runInContext(match[0], s);
  }
  s.show = (slideIndex, deckKey = "deck") => s.renderCurrentMedia({ kind: "pptx", deckKey, slideIndex });
  s.open = async () => { s.show(0); await flush(); s.opens[0].resolve(); await flush(); };
  return s;
}

test("failed PPTX navigation retries the same requested slide without reopening the deck", async () => {
  const s = harness(); await s.open();
  s.show(2); s.show(2);
  assert.equal(s.renders.length, 1, "pending requests are not duplicated");
  s.renders[0].reject(new Error("transient rendering failure")); await flush();
  assert.equal(s.currentPptxDeck.requestedSlideIndex, 2);
  assert.equal(s.currentPptxDeck.renderedSlideIndex, 0);
  assert.equal(s.warnings.length, 1);
  s.show(2);
  assert.equal(s.renders.length, 2);
  s.renders[1].resolve(); await flush();
  assert.equal(s.currentPptxDeck.renderedSlideIndex, 2);
  s.show(2);
  assert.equal(s.renders.length, 2, "successful navigation is not repeated");
  assert.equal(s.opens.length, 1);
});

test("navigation during opening renders the latest requested PPTX slide", async () => {
  const s = harness(); s.show(0); await flush(); s.show(3);
  s.opens[0].resolve(); await flush();
  assert.equal(s.currentPptxDeck.renderedSlideIndex, 0);
  assert.equal(s.renders[0].index, 3);
  s.renders[0].resolve(); await flush();
  assert.equal(s.currentPptxDeck.renderedSlideIndex, 3);
});

test("superseded and disposed PPTX navigation cannot mark a slide rendered", async () => {
  const s = harness(); await s.open(); s.show(1); s.show(2);
  assert.equal(s.renders[0].isCurrent(), false);
  s.renders[0].resolve(); await flush();
  assert.equal(s.currentPptxDeck.renderedSlideIndex, 0);
  assert.equal(s.currentPptxDeck.renderingSlideIndex, 2);
  s.stageDisposed = true;
  assert.equal(s.renders[1].isCurrent(), false);
  s.renders[1].resolve(); await flush();
  assert.equal(s.currentPptxDeck.renderedSlideIndex, 0);
});

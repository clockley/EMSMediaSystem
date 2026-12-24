import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createBibleUsageReporter } from "../src/shared/bible-usage.mjs";

const workspaceUrl = new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url);
const liveOutputsUrl = new URL("../src/control-window/app-live-outputs.mjs", import.meta.url);
const rendererUrl = new URL("../src/control-window/app-renderer.mjs", import.meta.url);
const shellUrl = new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url);
const bridgeUrl = new URL("../src/control-window/app-remote-bridge.mjs", import.meta.url);

test("renderer unifies FUMS usage reporting and clears dedup state on purge", async () => {
  const [renderer, workspace, shell] = await Promise.all([
    readFile(rendererUrl, "utf8"),
    readFile(workspaceUrl, "utf8"),
    readFile(shellUrl, "utf8"),
  ]);

  assert.match(renderer, /report: reportWebBibleUsage, clear: clearReportedWebBibleViews/);
  assert.match(renderer, /createBibleUsageReporter\(\(event\) => bibleAPI\.reportUsage\(event\)\)/);
  assert.match(workspace, /renderedBibleBrowseView = null;\s*renderedBibleSearchViews = \[\];\s*renderedBiblePreviewView = null;\s*clearReportedWebBibleViews\(\);/);
  assert.match(shell, /reportVisibleBibleWorkspaceUsage\(\);/);
  assert.match(shell, /addEventListener\("visibilitychange", reportVisibleBibleWorkspaceUsage\)/);
});

test("in-flight views coalesce, failed reports retry, and a late rejection cannot undo a purge", async () => {
  const calls = [];
  const { report, clear } = createBibleUsageReporter(event => {
    const pending = Promise.withResolvers();
    calls.push({ pending, event });
    return pending.promise;
  });
  const view = { version: "apibible.test", viewId: "id", displayKind: "preview", reference: " John 3 " };
  const first = report(view);
  assert.equal(await report({ ...view, reference: "John 3" }), false);
  clear();
  const second = report(view);
  calls[0].pending.reject(new Error("old request"));
  assert.equal(await first, false);
  assert.equal(await report(view), false);
  calls[1].pending.resolve({ accepted: false });
  assert.equal(await second, false);
  const third = report(view);
  calls[2].pending.resolve({ accepted: true, queued: true });
  assert.equal(await third, true);
  assert.equal(await report(view), false);
  const live = report({ ...view, displayKind: "live" });
  calls[3].pending.resolve({ accepted: true });
  assert.equal(await live, true);
  assert.equal(calls.length, 4);
});

test("history eviction cannot duplicate an in-flight view or cache an unconfirmed report", async () => {
  const delayed = Promise.withResolvers();
  let calls = 0;
  const { report, clear } = createBibleUsageReporter(({ viewId }) => {
    if (viewId !== "slow") return { accepted: true };
    calls++;
    return calls === 1 ? delayed.promise : undefined;
  });
  const slow = { version: "apibible.test", viewId: "slow" };
  const first = report(slow);
  for (let i = 0; i < 512; i++) await report({ ...slow, viewId: String(i) });
  assert.equal(await report(slow), false);
  assert.equal(calls, 1);
  clear();
  delayed.resolve({ accepted: true });
  assert.equal(await first, true);
  assert.equal(await report(slow), false);
  assert.equal(await report(slow), false);
  assert.equal(calls, 3);
});

test("showing a workspace reports only the text still rendered in visible panels", async () => {
  const workspace = await readFile(workspaceUrl, "utf8");
  const panels = {
    bibleWorkspace: { hidden: true }, biblePreviewPanel: { hidden: true },
    bibleSearchResults: { hidden: false, appendChild() {} },
  };
  const views = [];
  const element = () => ({ dataset: {}, setAttribute() {}, appendChild() {}, addEventListener() {} });
  const c = vm.createContext({
    document: { hidden: false, getElementById: id => panels[id], createElement: element, createDocumentFragment: element },
    bibleDesignerState: { version: "apibible.test" },
    bibleSearchState: { active: true, query: "love" },
    reportWebBibleUsage: event => views.push(event),
    syncBibleSearchResultActiveState() {}, syncBibleSearchControlsFromState() {},
    escapeHtml: text => text,
  });
  for (const name of ["reportVisibleBibleWorkspaceUsage", "isBibleWorkspaceVisible", "reportWebBiblePreviewUsage",
    "bibleSearchResultKey", "renderBibleSearchResults", "renderBibleSearchPlaceholder", "setBibleNavigatorMode",
    "setBibleSearchStatus"]) {
    const fn = workspace.match(new RegExp("^function " + name + "\\([\\s\\S]*?^}", "m"));
    assert.ok(fn, name);
    vm.runInContext(fn[0], c);
  }
  const result = { version: "apibible.test", attribution: { viewId: "first" }, text: "Love" };
  c.reportWebBiblePreviewUsage(result);
  c.renderBibleSearchResults({ results: [result, result] });
  panels.bibleWorkspace.hidden = false;
  c.document.hidden = true;
  c.reportVisibleBibleWorkspaceUsage();
  assert.equal(views.length, 0);
  c.document.hidden = false;
  c.reportVisibleBibleWorkspaceUsage();
  assert.deepEqual(views.map(v => [v.viewId, v.displayKind]), [["first", "search"]]);
  panels.bibleSearchResults.hidden = true;
  panels.biblePreviewPanel.hidden = false;
  c.reportVisibleBibleWorkspaceUsage();
  assert.deepEqual(views.map(v => v.displayKind), ["search", "preview"]);

  c.reportWebBiblePreviewUsage({ ...result, text: "" });
  c.renderBibleSearchResults({ results: [{ ...result, attribution: { viewId: "second" } }] });
  c.bibleSearchState.query = "";
  panels.bibleSearchResults.hidden = false;
  c.setBibleNavigatorMode("search");
  c.reportVisibleBibleWorkspaceUsage();
  assert.equal(views.length, 2, "a placeholder replaces previously hidden search results");
});

test("Bible workspace reports browse, search (deduped by viewId), and preview only when visible", async () => {
  const workspace = await readFile(workspaceUrl, "utf8");

  assert.match(workspace, /function isBibleWorkspaceVisible\(\)/);
  assert.match(workspace, /function reportVisibleBibleWorkspaceUsage\(\)/);
  assert.equal((workspace.match(/function isBibleWorkspaceVisible\(/g) || []).length, 1);
  assert.match(workspace, /displayKind:\s*"browse"/);
  assert.match(workspace, /displayKind:\s*"search"/);
  assert.match(workspace, /displayKind:\s*"preview"/);
  assert.match(workspace, /seenSearchViews\.has\(viewId\)/);
  assert.match(workspace, /remoteBibleChapter[\s\S]*?usage:\s*\{[\s\S]*?viewId:\s*String\(attribution\.viewId\)/);
  assert.match(workspace, /remoteScriptureListSlides[\s\S]*?usage:\s*\{[\s\S]*?viewId:\s*String\(message\.attribution\.viewId\)/);
});

test("stage FUMS reporting keeps viewId out of stageContentCache", async () => {
  const liveOutputs = await readFile(liveOutputsUrl, "utf8");

  assert.match(liveOutputs, /let stageWebBibleUsage = null;/);
  assert.match(
    liveOutputs,
    /message\?\.attribution\?\.viewId\s*&&\s*String\(message\?\.bodyText \|\| message\?\.text \|\| ""\)\.trim\(\)/,
  );
  assert.doesNotMatch(liveOutputs, /stageContentCache:\s*\{[^}]*viewId/);
});

test("remote bridge attaches internal usage metadata only when viewId and text are present", async () => {
  const bridge = await readFile(bridgeUrl, "utf8");
  assert.match(
    bridge,
    /message\?\.attribution\?\.viewId\s*&&\s*view\.text\?\.trim\(\)[\s\S]*?usage:\s*\{[\s\S]*?viewId:\s*String\(message\.attribution\.viewId\)/,
  );
});

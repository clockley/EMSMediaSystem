import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import {
  buildBibleCopyrightEntries,
  filterBibleCopyrightGroups,
  isSafeHttpsUrl,
  publisherHostLabel,
} from "../src/shared/bible-copyright.mjs";

test("isSafeHttpsUrl and publisherHostLabel enforce credential-free HTTPS URLs", () => {
  assert.equal(isSafeHttpsUrl("https://www.lockman.org/nasb/"), "https://www.lockman.org/nasb/");
  assert.equal(publisherHostLabel("https://www.lockman.org/nasb/"), "lockman.org");
  assert.equal(isSafeHttpsUrl("http://lockman.org"), "");
  assert.equal(isSafeHttpsUrl("https://user:pass@lockman.org"), "");
  assert.equal(isSafeHttpsUrl("javascript:alert(1)"), "");
  assert.equal(publisherHostLabel("not-a-url"), "");
});

test("buildBibleCopyrightEntries groups, deduplicates, and preserves full notices and IP-holder links", () => {
  const { groups, entries } = buildBibleCopyrightEntries([
    {
      abbreviation: "KJV",
      version: "King James Version",
      source: "bundled",
      publicDomain: true,
      copyrightInfo: "King James Version (KJV). Public Domain.",
      attribution: {
        abbreviation: "KJV",
        version: "King James Version",
        text: "King James Version (KJV). Public Domain.",
        publicDomain: true,
      },
    },
    {
      abbreviation: "apibible.a556c5305ee15c3f-01",
      version: "Christian Standard Bible",
      source: "api.bible",
      provider: "apibible",
      providerLabel: "API.Bible",
      language: "English",
      infoUrl: "https://bhpublishinggroup.com",
      copyright: "Christian Standard Bible® and CSB® are federally registered trademarks of Holman Bible Publishers.",
      attribution: {
        abbreviation: "CSB",
        version: "Christian Standard Bible",
        text: "Christian Standard Bible® and CSB® are federally registered trademarks of Holman Bible Publishers.",
        infoUrl: "https://bhpublishinggroup.com",
        apiBibleUrl: "https://api.bible",
        publicDomain: false,
      },
    },
    {
      abbreviation: "apibible.a556c5305ee15c3f-01",
      version: "Duplicate CSB",
      source: "api.bible",
    },
    {
      abbreviation: "apibible.1111111111111111-01",
      version: "Unknown Publisher Bible",
      source: "api.bible",
      provider: "apibible",
      attribution: {
        abbreviation: "UPB",
        text: "Copyright © Example Rights Holder.",
        infoUrl: "",
        publicDomain: false,
      },
    },
    {
      abbreviation: "EWB1",
      version: "Plugin Bible",
      source: "ewb",
      copyright: "© Plugin Publisher",
      license: "Used by permission.",
    },
    {
      abbreviation: "BSB",
      version: "Berean Standard Bible",
      source: "bundled",
      infoUrl: "https://berean.bible/terms.htm",
      publicDomain: true,
      attribution: {
        abbreviation: "BSB",
        text: "Berean Standard Bible (BSB). Public Domain.",
        infoUrl: "https://berean.bible/terms.htm",
        publicDomain: true,
      },
    },
  ]);

  assert.equal(entries.length, 5);
  assert.deepEqual(groups.map((g) => g.id), ["web", "plugin", "local"]);

  const csb = groups[0].entries.find((e) => e.displayAbbreviation === "CSB");
  assert.ok(csb);
  assert.deepEqual(csb.links, [
    { label: "bhpublishinggroup.com", url: "https://bhpublishinggroup.com", kind: "publisher" },
    { label: "api.bible", url: "https://api.bible", kind: "provider" },
  ]);

  const unknown = groups[0].entries.find((e) => e.displayAbbreviation === "UPB");
  assert.ok(unknown);
  assert.deepEqual(unknown.links, []);

  const plugin = groups[1].entries[0];
  assert.equal(plugin.notice, "Copyright\n© Plugin Publisher\n\nLicense\nUsed by permission.");

  const bsb = groups[2].entries.find((e) => e.displayAbbreviation === "BSB");
  assert.ok(bsb);
  assert.equal(bsb.publicDomain, true);
  assert.deepEqual(bsb.links, [
    { label: "berean.bible", url: "https://berean.bible/terms.htm", kind: "publisher" },
  ]);

  const filtered = filterBibleCopyrightGroups(groups, "bhpublishinggroup.com");
  assert.deepEqual(filtered.map((g) => g.id), ["web"]);
  assert.deepEqual(filtered[0].entries.map((e) => e.displayAbbreviation), ["CSB"]);
  assert.equal(filterBibleCopyrightGroups(groups, "nonexistent-publisher").length, 0);
});

test("syncBibleVersionAttributionDisplay renders publisher host link and Copyright Page button", async () => {
  const source = await readFile(new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url), "utf8");
  const start = source.indexOf("function bibleAttributionText(");
  const end = source.indexOf("function syncBibleSelectorsFromState(");
  assert.ok(start > 0 && end > start);
  const snippet = source.slice(start, end);

  const makeEl = (tag) => {
    const el = {
      tag,
      style: {},
      children: [],
      listeners: new Map(),
      classList: { toggle() {} },
      appendChild(child) {
        this.children.push(child);
      },
      replaceChildren(...nodes) {
        this.children = [...nodes];
      },
      addEventListener(type, fn) {
        this.listeners.set(type, fn);
      },
    };
    return el;
  };

  const panel = makeEl("div");
  const openedUrls = [];
  const openedPages = [];

  const context = vm.createContext({
    URL,
    console,
    bibleDesignerState: { version: "apibible.a556c5305ee15c3f-01", attribution: null },
    isWebBibleVersion: (v) => String(v).startsWith("apibible."),
    bibleVersionMetadata: () => ({
      source: "api.bible",
      attribution: {
        abbreviation: "CSB",
        text: "Copyright © 2017 Holman Bible Publishers",
        infoUrl: "https://bhpublishinggroup.com",
        apiBibleUrl: "https://api.bible",
      },
    }),
    bibleAPI: {
      openAttributionUrl: async (version, url) => {
        openedUrls.push([version, url]);
      },
      openCopyrightPage: async (version) => {
        openedPages.push(version);
      },
    },
    document: {
      getElementById: () => panel,
      createElement: (tag) => makeEl(tag),
    },
  });

  vm.runInContext(snippet, context);
  context.syncBibleVersionAttributionDisplay();

  assert.equal(panel.hidden, false);
  assert.equal(panel.children.length, 2);
  assert.equal(panel.children[0].textContent, "Copyright © 2017 Holman Bible Publishers");
  const buttons = panel.children[1].children;
  assert.deepEqual(buttons.map((b) => b.textContent), [
    "Publisher (bhpublishinggroup.com)",
    "API.Bible",
    "Copyright Page",
  ]);
  buttons[0].listeners.get("click")();
  buttons[1].listeners.get("click")();
  buttons[2].listeners.get("click")();
  assert.deepEqual(openedUrls, [
    ["apibible.a556c5305ee15c3f-01", "https://bhpublishinggroup.com"],
    ["apibible.a556c5305ee15c3f-01", "https://api.bible"],
  ]);
  assert.deepEqual(openedPages, ["apibible.a556c5305ee15c3f-01"]);
});

test("Copyright Page dialog and IPC wiring are present across main, menus, and preferences", async () => {
  const [mainSrc, htmlSrc, preloadSrc, indexSrc, prefsSrc] = await Promise.all([
    readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/dialogs/copyright.html", import.meta.url), "utf8"),
    readFile(new URL("../src/dialogs/copyright_preload.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/index.html", import.meta.url), "utf8"),
    readFile(new URL("../src/dialogs/preferences_dialog.html", import.meta.url), "utf8"),
  ]);

  assert.match(mainSrc, /function createCopyrightWindow\(/);
  assert.match(mainSrc, /ipcMain\.handle\("open-bible-copyright-window"/);
  assert.match(mainSrc, /isCopyrightSender && method === "bible\.openAttributionUrl"/);
  assert.match(mainSrc, /copyrightWindow\.webContents\.send\("bible-providers-changed"\)/);

  assert.match(htmlSrc, /id="copyrightFilterInput"/);
  assert.match(htmlSrc, /id="copyrightSections"/);
  assert.match(htmlSrc, /default-src 'self'; script-src 'self'/);

  assert.match(preloadSrc, /bible\.getVersions/);
  assert.match(preloadSrc, /bible\.openAttributionUrl/);
  assert.match(preloadSrc, /bible-copyright-focus/);

  assert.match(indexSrc, /id="menuBibleCopyrights"/);
  assert.match(prefsSrc, /id="preferencesOpenBibleCopyrightsBtn"/);
});

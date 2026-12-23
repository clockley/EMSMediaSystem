import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { AuthService } from "../src/main-process/auth_service.mjs";
import { BibleService, WEB_BIBLE_SETTINGS_KEY } from "../src/main-process/bible_service.mjs";

const OPERATOR = { isPrivilegedSender: true };

function createMemorySettings(initial = {}) {
  let state = structuredClone(initial);
  return {
    read: () => state,
    write: async (patch) => {
      state = { ...state, ...structuredClone(patch) };
    },
  };
}

function createFakeLocalProvider({ versions, searchHandler }) {
  const calls = [];
  return {
    id: "local",
    kind: "local",
    displayName: "Local",
    calls,
    async ready() {
      return { ready: true };
    },
    async getVersions() {
      return versions;
    },
    async status() {
      return { providerId: "local", kind: "local", connected: true };
    },
    async call(method, params = []) {
      calls.push([method, params]);
      if (method === "bible.searchText" && searchHandler) {
        return searchHandler(params);
      }
      return { ok: true };
    },
  };
}

function createFakeWebProvider({ versions }) {
  return {
    id: "apibible",
    kind: "web",
    displayName: "API.Bible",
    nativeCredentials: false,
    async getVersions() {
      return versions;
    },
    async status() {
      return { providerId: "apibible", kind: "web", connected: true, versionCount: versions.length };
    },
    async call() {
      return { ok: true };
    },
    async purgeCache() {
      return { purged: true };
    },
  };
}

test("AuthService verify action opens pending verification URL only in privileged Preferences", async () => {
  const opened = [];
  const auth = new AuthService({
    openExternal: async (url) => {
      opened.push(url);
    },
    onChange: async () => {},
    client: {
      async call(method) {
        if (method === "auth.start") {
          return {
            pending: true,
            userCode: "WXYZ-5678",
            verificationUri: "https://accounts.ems.church/device",
            retryAfterMs: 1000,
          };
        }
        if (method === "auth.cancel") {
          return { signedIn: false };
        }
        return { signedIn: false };
      },
      close() {},
    },
  });

  await assert.rejects(() => auth.handle("verify", false), /Preferences/);
  await assert.rejects(() => auth.handle("verify", true), /No active sign-in code/);

  await auth.handle("start", true);
  assert.deepEqual(opened, ["https://accounts.ems.church/device?user_code=WXYZ-5678"]);

  const verifyResult = await auth.handle("verify", true);
  assert.deepEqual(verifyResult, { opened: true });
  assert.deepEqual(opened, [
    "https://accounts.ems.church/device?user_code=WXYZ-5678",
    "https://accounts.ems.church/device?user_code=WXYZ-5678",
  ]);

  await auth.handle("cancel", true);
  await assert.rejects(() => auth.handle("verify", true), /No active sign-in code/);
});

test("BibleService lists, persists, and filters enabled Bible translations", async () => {
  const settings = createMemorySettings();
  let changedCount = 0;
  const localVersions = [
    { abbreviation: "KJV", version: "King James Version" },
    { abbreviation: "ASV", version: "American Standard Version" },
  ];
  const webVersions = [
    {
      abbreviation: "apibible.esv-1",
      version: "English Standard Version",
      source: "api.bible",
      provider: "apibible",
      providerLabel: "API.Bible",
      language: "English",
      attribution: { abbreviation: "ESV" },
    },
    {
      abbreviation: "apibible.esv-2",
      version: "English Standard Version (Catholic)",
      source: "api.bible",
      provider: "apibible",
      providerLabel: "API.Bible",
      language: "English",
      attribution: { abbreviation: "ESV" },
    },
  ];

  const service = new BibleService({
    readSettings: settings.read,
    writeSettings: settings.write,
    onProvidersChanged: () => {
      changedCount++;
    },
    logPurge: async () => {},
  });
  service.registerProvider(createFakeLocalProvider({ versions: localVersions }));
  service.registerProvider(createFakeWebProvider({ versions: webVersions }));

  try {
    // Default: all translations are enabled.
    const initial = await service.handleRpc("bible.getVersions", []);
    assert.deepEqual(
      initial.map((v) => v.abbreviation),
      ["KJV", "ASV", "apibible.esv-1", "apibible.esv-2"],
    );

    // Unprivileged callers cannot list/mutate visibility.
    await assert.rejects(() => service.handleRpc("bible.versions.list", []), /operator window/);
    await assert.rejects(
      () => service.handleRpc("bible.versions.setEnabled", [{ versions: ["ASV"], enabled: false }]),
      /operator window/,
    );

    // Disable both ESV editions and ASV.
    const updated = await service.handleRpc(
      "bible.versions.setEnabled",
      [{ versions: ["ASV", "apibible.esv-1", "apibible.esv-2"], enabled: false }],
      OPERATOR,
    );
    assert.equal(changedCount, 1);
    assert.deepEqual(updated.disabledVersions, ["ASV", "apibible.esv-1", "apibible.esv-2"]);
    assert.deepEqual(
      updated.versions.filter((v) => v.enabled).map((v) => v.key),
      ["KJV"],
    );
    assert.deepEqual(
      (await service.handleRpc("bible.getVersions", [])).map((v) => v.abbreviation),
      ["KJV"],
    );
    assert.deepEqual(settings.read()[WEB_BIBLE_SETTINGS_KEY].disabledVersions, [
      "ASV",
      "apibible.esv-1",
      "apibible.esv-2",
    ]);

    // Single toggle refuses to disable the very last enabled Bible.
    await assert.rejects(
      () => service.handleRpc("bible.versions.setEnabled", [{ versions: ["KJV"], enabled: false }], OPERATOR),
      /At least one Bible translation must stay enabled/,
    );

    // Bulk disable with allowFallback keeps KJV enabled.
    const bulkResult = await service.handleRpc(
      "bible.versions.setEnabled",
      [{ versions: ["KJV", "ASV"], enabled: false, allowFallback: true }],
      OPERATOR,
    );
    assert.equal(bulkResult.keptFallbackVersion, "KJV");
    assert.deepEqual(
      (await service.handleRpc("bible.getVersions", [])).map((v) => v.abbreviation),
      ["KJV"],
    );
  } finally {
    service.close();
  }
});

test("BibleService keeps KJV fallback if only enabled web Bible disconnects and filters All Versions search", async () => {
  const settings = createMemorySettings({
    [WEB_BIBLE_SETTINGS_KEY]: {
      disabledVersions: ["KJV", "ASV"],
    },
  });
  let webConnected = true;
  const localProvider = createFakeLocalProvider({
    versions: [
      { abbreviation: "KJV", version: "King James Version" },
      { abbreviation: "ASV", version: "American Standard Version" },
      { abbreviation: "WEB", version: "World English Bible" },
    ],
    searchHandler: ([scopeVersion]) => {
      if (scopeVersion === "WEB") {
        return { results: [{ version: "WEB", reference: "John 3:16", text: "WEB text" }] };
      }
      return {
        results: [
          { version: "KJV", reference: "John 3:16", text: "KJV text" },
          { version: "ASV", reference: "John 3:16", text: "ASV text" },
          { version: "WEB", reference: "John 3:16", text: "WEB text" },
        ],
      };
    },
  });

  const service = new BibleService({
    readSettings: settings.read,
    writeSettings: settings.write,
    logPurge: async () => {},
  });
  service.registerProvider(localProvider);
  service.registerProvider(
    createFakeWebProvider({
      versions: [],
    }),
  );

  // Override getVersions dynamically to simulate disconnect.
  const webProvider = service.providers.get("apibible");
  webProvider.getVersions = async () =>
    webConnected
      ? [
          {
            abbreviation: "apibible.niv",
            version: "New International Version",
            source: "api.bible",
            provider: "apibible",
            attribution: { abbreviation: "NIV" },
          },
        ]
      : [];

  try {
    // Only WEB (local) and NIV (web) are enabled.
    // All-versions local search should search only the single enabled local Bible (WEB).
    const singleLocalSearch = await service.handleRpc("bible.searchText", ["*", "God", { limit: 10 }]);
    assert.deepEqual(
      singleLocalSearch.results.map((r) => r.version),
      ["WEB"],
    );
    assert.equal(localProvider.calls.at(-1)[1][0], "WEB");

    // Disable WEB as well -> only web Bible (NIV) active -> local "*" search returns empty.
    await service.handleRpc(
      "bible.versions.setEnabled",
      [{ versions: ["WEB"], enabled: false }],
      OPERATOR,
    );
    const noLocalSearch = await service.handleRpc("bible.searchText", ["*", "God", { limit: 10 }]);
    assert.deepEqual(noLocalSearch, { results: [] });

    // Disconnect web Bibles -> KJV fallback stays visible so UI is never empty!
    webConnected = false;
    assert.deepEqual(
      (await service.handleRpc("bible.getVersions", [])).map((v) => v.abbreviation),
      ["KJV"],
    );

    // Enable ASV and KJV while WEB stays disabled -> "*" search filters out WEB.
    await service.handleRpc(
      "bible.versions.setEnabled",
      [{ versions: ["KJV", "ASV"], enabled: true }],
      OPERATOR,
    );
    const filteredSearch = await service.handleRpc("bible.searchText", ["*", "God", { limit: 2 }]);
    assert.deepEqual(
      filteredSearch.results.map((r) => r.version),
      ["KJV", "ASV"],
    );
  } finally {
    service.close();
  }
});

test("Bible workspace deep-link buttons resolve openPreferencesWindow across renderer modules and bundle", async () => {
  const [chromeSrc, rendererSrc, shellSrc, bundleSrc] = await Promise.all([
    readFile(new URL("../src/control-window/app-operator-chrome.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-renderer.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url), "utf8"),
    readFile(new URL("../derived/src/app.min.js", import.meta.url), "utf8"),
  ]);

  assert.match(chromeSrc, /\bopenPreferencesWindow,/);
  assert.match(rendererSrc, /import\s*\{[\s\S]*\bopenPreferencesWindow\b[\s\S]*\}\s*from\s*"\.\/app-operator-chrome\.mjs"/);
  assert.match(rendererSrc, /export\s*\{[\s\S]*\bopenPreferencesWindow\b[\s\S]*\}/);
  assert.match(shellSrc, /import\s*\{[\s\S]*\bopenPreferencesWindow\b[\s\S]*\}\s*from\s*"\.\/app-renderer\.mjs"/);
  assert.doesNotMatch(bundleSrc, /\bopenPreferencesWindow\s*\(/);
});

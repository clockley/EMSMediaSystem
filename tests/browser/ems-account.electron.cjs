// After make dev, run with node node_modules/electron/cli.js --headless --no-sandbox tests/browser/ems-account.electron.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow, ipcMain } = require("electron");

async function check() {
  const dialogs = path.resolve(__dirname, "../../derived/src/dialogs");
  const win = new BrowserWindow({
    show: false, width: 760, height: 820,
    webPreferences: {
      preload: path.join(dialogs, "preferences_dialog_preload.min.mjs"),
      sandbox: false, contextIsolation: true, backgroundThrottling: false, partition: "account-test",
    },
  });

  const actions = [];
  const visibilityCalls = [];
  const allVersions = [
    { key: "KJV", abbreviation: "KJV", version: "King James Version" },
    { key: "ASV", abbreviation: "ASV", version: "American Standard Version" },
    {
      key: "apibible.esv-1",
      abbreviation: "apibible.esv-1",
      version: "English Standard Version",
      source: "api.bible",
      provider: "apibible",
      providerLabel: "API.Bible",
      language: "English",
      attribution: { abbreviation: "ESV" },
    },
    {
      key: "apibible.esv-2",
      abbreviation: "apibible.esv-2",
      version: "English Standard Version (Catholic)",
      source: "api.bible",
      provider: "apibible",
      providerLabel: "API.Bible",
      language: "English",
      attribution: { abbreviation: "ESV" },
    },
    {
      key: "apibible.rvr",
      abbreviation: "apibible.rvr",
      version: "Reina-Valera 1960",
      source: "api.bible",
      provider: "apibible",
      providerLabel: "API.Bible",
      language: "Spanish",
      attribution: { abbreviation: "RVR60" },
    },
  ];
  const disabledSet = new Set();
  const deviceId1 = "11111111-1111-4111-8111-111111111111";
  const deviceId2 = "22222222-2222-4222-8222-222222222222";
  const now = Date.now();
  let pendingList;
  async function holdDeviceList() {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    pendingList = () => {
      const snapshot = structuredClone(accountDevices);
      pendingList = null;
      started.resolve();
      return release.promise.then(() => snapshot);
    };
    win.webContents.send("bible-providers-changed");
    await started.promise;
    return release.resolve;
  }
  let accountDevices = {
    seats: 2,
    removalsUsed: 1,
    removalsLimit: 2,
    removalWindowDays: 30,
    nextRemovalAt: null,
    devices: [
      { deviceId: deviceId1, firstSeen: now - 86_400_000, lastSeen: now, country: "US", current: true },
      { deviceId: deviceId2, firstSeen: now - 172_800_000, lastSeen: now - 3600_000, country: "CA", current: false },
    ],
  };

  function versionsPayload() {
    const enabled = allVersions.filter((v) => !disabledSet.has(v.key));
    const activeKeys = new Set((enabled.length ? enabled : [allVersions[0]]).map((v) => v.key));
    return {
      versions: allVersions.map((v) => ({ ...v, enabled: activeKeys.has(v.key) })),
      disabledVersions: [...disabledSet],
    };
  }

  ipcMain.handle("get-output-hold-preferences", () => ({}));
  ipcMain.handle("bible-rpc", (_event, method, params = []) => {
    if (method === "bible.providers.list") return { providers: [] };
    if (method === "bible.versions.list") return versionsPayload();
    if (method === "bible.devices.list") return pendingList ? pendingList() : structuredClone(accountDevices);
    if (method === "bible.devices.remove") {
      const target = params[1];
      const removedCurrent = target === deviceId1;
      accountDevices = {
        ...accountDevices,
        removalsUsed: accountDevices.removalsUsed + 1,
        nextRemovalAt: now + 86_400_000,
        devices: accountDevices.devices.filter((d) => d.deviceId !== target),
      };
      return { ...structuredClone(accountDevices), removed: true, removedCurrent };
    }
    if (method === "bible.versions.setEnabled") {
      const payload = params[0] || {};
      visibilityCalls.push(payload);
      for (const key of payload.versions || []) {
        if (payload.enabled) disabledSet.delete(key);
        else disabledSet.add(key);
      }
      let keptFallbackVersion = "";
      if (allVersions.every((v) => disabledSet.has(v.key))) {
        if (payload.allowFallback) {
          disabledSet.delete("KJV");
          keptFallbackVersion = "KJV";
        } else {
          throw new Error("At least one Bible translation must stay enabled.");
        }
      }
      const result = versionsPayload();
      return keptFallbackVersion ? { ...result, keptFallbackVersion } : result;
    }
    return { providers: [] };
  });
  ipcMain.handle("ems-account", (_event, action) => {
    actions.push(action);
    switch (action) {
      case "start": return {
        pending: true, userCode: "ABCD-1234", verificationUri: "https://accounts.ems.church/device", retryAfterMs: 1000,
      };
      case "verify": return { opened: true };
      case "poll": return { signedIn: true, email: "person@example.com", webBibles: false };
      case "refresh": return { signedIn: true, email: "person@example.com", webBibles: true };
      case "logout": return { signedIn: false, revoked: true };
      default: return { signedIn: false };
    }
  });

  const run = code => win.webContents.executeJavaScript(code);
  const click = action => run(`document.querySelector('[data-account="${action}"]').click()`);
  async function expect(status, buttons, enabled, { plansPrimary = false, highlightsVisible = null, deviceCardVisible = false } = {}) {
    for (let i = 0; i < 100; i++) {
      const state = await run(`({
        status: document.getElementById("accountStatus").textContent,
        actions: [...document.querySelectorAll("[data-account]")].filter(b => b.checkVisibility()).map(b => b.dataset.account),
        enabled: !document.getElementById("preferencesConnectWebBibleBtn").disabled,
        plansPrimary: document.querySelector('[data-account="plans"]').classList.contains("suggested-action"),
        highlightsVisible: !document.getElementById("accountPlanHighlights").hidden,
        deviceCardVisible: !document.getElementById("accountDeviceFlowCard").hidden,
        deviceCode: document.getElementById("accountDeviceCode").textContent,
      })`);
      if (state.status.includes(status)) {
        assert.deepEqual(state.actions, buttons);
        assert.equal(state.enabled, enabled);
        assert.equal(state.plansPrimary, plansPrimary);
        if (highlightsVisible !== null) assert.equal(state.highlightsVisible, highlightsVisible);
        assert.equal(state.deviceCardVisible, deviceCardVisible);
        if (deviceCardVisible) assert.equal(state.deviceCode, "ABCD-1234");
        return;
      }
      await delay(40);
    }
    throw new Error("Missing account status " + status);
  }

  // Verify default page is General and keyboard tab navigation switches to Bibles.
  await win.loadFile(path.join(dialogs, "preferences_dialog.prod.html"));
  const initialTabs = await run(`({
    generalSelected: document.getElementById("preferencesTab-general").getAttribute("aria-selected"),
    generalVisible: !document.getElementById("preferencesPage-general").hidden,
    biblesHidden: document.getElementById("preferencesPage-bibles").hidden,
  })`);
  assert.deepEqual(initialTabs, { generalSelected: "true", generalVisible: true, biblesHidden: true });

  await run(`document.getElementById("preferencesTab-general").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
  const afterKey = await run(`({
    biblesSelected: document.getElementById("preferencesTab-bibles").getAttribute("aria-selected"),
    biblesVisible: !document.getElementById("preferencesPage-bibles").hidden,
  })`);
  assert.deepEqual(afterKey, { biblesSelected: "true", biblesVisible: true });

  // Account & Plans states.
  await expect("Signed out", ["start", "plans"], false, { highlightsVisible: true });
  await click("start");
  await expect("ABCD-1234", ["cancel"], false, { highlightsVisible: false, deviceCardVisible: true });
  await run(`document.getElementById("accountOpenVerificationBtn").click()`);
  await delay(40);
  await expect("Choose a plan", ["plans", "refresh", "logout"], false, { plansPrimary: true, highlightsVisible: true });
  await click("refresh");
  await expect("Web Bibles included", ["plans", "refresh", "logout"], true, { plansPrimary: false, highlightsVisible: false });
  // Connected Computers section appears with seat badge, "This computer" badge, and Remove cap enforcement.
  for (let i = 0; i < 50; i++) {
    const count = await run(`document.querySelectorAll(".account-device-row").length`);
    if (count === 2) break;
    await delay(40);
  }
  const devicesBefore = await run(`({
    visible: !document.getElementById("preferencesAccountDevicesSection").hidden,
    badge: document.getElementById("preferencesAccountDevicesBadge").textContent,
    rows: document.querySelectorAll(".account-device-row").length,
    currentBadge: document.querySelector('.account-device-row[data-device-id="${deviceId1}"]')?.textContent.includes("This computer"),
    hint: document.getElementById("preferencesAccountDevicesHint").textContent,
  })`);
  assert.equal(devicesBefore.visible, true);
  assert.equal(devicesBefore.badge, "2 of 2 seats");
  assert.equal(devicesBefore.rows, 2);
  assert.equal(devicesBefore.currentBadge, true);
  assert.match(devicesBefore.hint, /1 of 2 removals used in the last 30 days/);

  const releaseOldList = await holdDeviceList();
  await run(`document.querySelector('[data-remove-device="${deviceId2}"]').click()`);
  for (let i = 0; i < 50; i++) {
    if (await run('document.querySelectorAll(".account-device-row").length === 1')) break;
    await delay(40);
  }
  releaseOldList();
  await delay(60);
  const devicesAfter = await run(`({
    badge: document.getElementById("preferencesAccountDevicesBadge").textContent,
    rows: document.querySelectorAll(".account-device-row").length,
    removeDisabled: document.querySelector('[data-remove-device="${deviceId1}"]')?.disabled,
    hint: document.getElementById("preferencesAccountDevicesHint").textContent,
  })`);
  assert.equal(devicesAfter.badge, "1 of 2 seats");
  assert.equal(devicesAfter.rows, 1);
  assert.equal(devicesAfter.removeDisabled, true);
  assert.match(devicesAfter.hint, /2 of 2 removals used in the last 30 days/);

  // Verify over-cap devices keep Remove enabled even when removalsUsed >= removalsLimit.
  accountDevices = {
    seats: 1,
    removalsUsed: 2,
    removalsLimit: 2,
    removalWindowDays: 30,
    nextRemovalAt: now + 86_400_000,
    devices: [
      { deviceId: deviceId1, firstSeen: now - 86_400_000, lastSeen: now, country: "US", current: true },
      { deviceId: deviceId2, firstSeen: now - 172_800_000, lastSeen: now - 3600_000, country: "CA", current: false },
    ],
  };
  await click("refresh");
  for (let i = 0; i < 50; i++) {
    const badge = await run(`document.getElementById("preferencesAccountDevicesBadge").textContent`);
    if (badge === "2 of 1 seats") break;
    await delay(40);
  }
  const overCapState = await run(`({
    badge: document.getElementById("preferencesAccountDevicesBadge").textContent,
    removeDisabled: document.querySelector('[data-remove-device="${deviceId2}"]')?.disabled,
    hint: document.getElementById("preferencesAccountDevicesHint").textContent,
  })`);
  assert.equal(overCapState.badge, "2 of 1 seats");
  assert.equal(overCapState.removeDisabled, false);
  assert.match(overCapState.hint, /Remove 1 unused computer/);

  const releaseBeforeLogout = await holdDeviceList();
  await click("logout");
  await expect("Signed out", ["start", "plans"], false, { highlightsVisible: true });
  releaseBeforeLogout();
  await delay(60);
  assert.equal(await run(`document.getElementById("preferencesAccountDevicesSection").hidden`), true);
  assert.equal(await run(`document.querySelectorAll(".account-device-row").length`), 0);
  assert.deepEqual(actions, ["status", "start", "verify", "poll", "refresh", "refresh", "logout"]);

  // Bible Translations grouping (4 rows: ASV, KJV, ESV [2 editions], RVR60), search filter, toggle, bulk disable fallback, bulk enable.
  for (let i = 0; i < 50; i++) {
    const count = await run(`document.querySelectorAll(".bible-translation-row").length`);
    if (count === 4) break;
    await delay(40);
  }
  const initialSummary = await run(`({
    summary: document.getElementById("preferencesBibleTranslationsSummary").textContent,
    rows: document.querySelectorAll(".bible-translation-row").length,
    esvKeys: document.querySelector('[data-abbreviation="ESV"]')?.dataset.versionKeys,
    languageFilterVisible: !document.getElementById("preferencesBibleLanguageFilter").hidden,
  })`);
  assert.equal(initialSummary.summary, "4 of 4 enabled");
  assert.equal(initialSummary.rows, 4);
  assert.equal(initialSummary.esvKeys, "apibible.esv-1,apibible.esv-2");
  assert.equal(initialSummary.languageFilterVisible, true);

  // Filter by "ESV" and toggle off both editions together.
  await run(`{
    const input = document.getElementById("preferencesBibleSearchInput");
    input.value = "ESV";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }`);
  await delay(40);
  assert.equal(await run(`document.querySelectorAll(".bible-translation-row").length`), 1);
  await run(`document.querySelector('[data-abbreviation="ESV"] input[role="switch"]').click()`);
  await delay(60);
  assert.equal(await run(`document.getElementById("preferencesBibleTranslationsSummary").textContent`), "3 of 4 enabled");
  assert.deepEqual(visibilityCalls.at(-1), {
    versions: ["apibible.esv-1", "apibible.esv-2"],
    enabled: false,
    allowFallback: false,
  });

  // Clear filter and click Disable Shown -> keeps KJV fallback enabled and disables its last switch.
  await run(`{
    const input = document.getElementById("preferencesBibleSearchInput");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }`);
  await delay(40);
  await run(`document.getElementById("preferencesDisableShownBiblesBtn").click()`);
  await delay(80);
  const afterBulkDisable = await run(`({
    summary: document.getElementById("preferencesBibleTranslationsSummary").textContent,
    status: document.getElementById("preferencesBibleTranslationsStatus").textContent,
    kjvDisabled: document.querySelector('[data-abbreviation="KJV"] input[role="switch"]').disabled,
  })`);
  assert.equal(afterBulkDisable.summary, "1 of 4 enabled");
  assert.match(afterBulkDisable.status, /Kept King James Version enabled/);
  assert.equal(afterBulkDisable.kjvDisabled, true);

  // Enable Shown re-enables all 4 rows.
  await run(`document.getElementById("preferencesEnableShownBiblesBtn").click()`);
  await delay(80);
  assert.equal(await run(`document.getElementById("preferencesBibleTranslationsSummary").textContent`), "4 of 4 enabled");

  // Verify deep-link query ?page=bibles&section=plans opens directly to Bibles tab.
  await win.loadFile(path.join(dialogs, "preferences_dialog.prod.html"), {
    query: { page: "bibles", section: "plans" },
  });
  await delay(80);
  assert.equal(await run(`!document.getElementById("preferencesPage-bibles").hidden`), true);
}

app.whenReady().then(check).then(() => {
  console.log("EMS account Preferences passed.");
  app.exit(0);
}, error => {
  console.error(error);
  app.exit(1);
});

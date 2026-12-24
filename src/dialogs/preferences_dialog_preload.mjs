/*
Copyright (C) 2026 Christian Lockley
*/
import { contextBridge, ipcRenderer } from "electron/renderer";
import { localPathToFileUrl } from "../shared/app-media-utils.min.mjs";
import {
  API_BIBLE_PROVIDER_ID,
  bibleVersionOptionLabel,
  isWebBibleVersion,
} from "../shared/bible-providers.mjs";

const PREFERENCES_DIALOG_CLOSE_CHANNEL = "preferences-dialog-close";
const PREFERENCES_PAGES = ["general", "bibles", "outputs"];

function basename(filePath = "") {
  const normalized = String(filePath).replace(/\\/g, "/");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || normalized;
}

function normalizeHexColor(value, fallback = "#000000") {
  const color = String(value || "").trim();
  return /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color) ? color : fallback;
}

function pathToFileUrl(filePath) {
  if (!filePath || typeof filePath !== "string") return "";
  if (/^(file|https?|blob):/i.test(filePath)) return filePath;
  return localPathToFileUrl(filePath);
}

let draft = {
  logoPath: "",
  logoFit: "contain",
  logoBackground: "#000000",
  lowerThirdChromaKeyColor: "#00ff00",
  bibleUiEnabled: true,
  lowerThirdUiEnabled: true,
  switcherConnections: [],
};

function readFormIntoDraft() {
  const fitSelect = document.getElementById("preferencesLogoFit");
  const backgroundInput = document.getElementById("preferencesLogoBackground");
  const lowerThirdChromaKeyInput = document.getElementById("preferencesLowerThirdChromaKey");
  draft.logoFit = fitSelect?.value === "cover" ? "cover" : "contain";
  draft.logoBackground = normalizeHexColor(backgroundInput?.value, "#000000");
  draft.lowerThirdChromaKeyColor = normalizeHexColor(
    lowerThirdChromaKeyInput?.value,
    "#00ff00",
  );
  draft.bibleUiEnabled = document.getElementById("preferencesBibleUiEnabled")?.checked !== false;
  draft.lowerThirdUiEnabled = document.getElementById("preferencesLowerThirdUiEnabled")?.checked !== false;
}

function isVideoLogoPath(filePath = "") {
  return /\.(mp4|webm|mov|m4v)(\?|$)/i.test(String(filePath));
}

function syncLogoPreview() {
  const pathEl = document.getElementById("preferencesLogoPath");
  const preview = document.getElementById("preferencesLogoPreview");
  if (!pathEl || !preview) return;

  const logoPath = String(draft.logoPath || "").trim();
  if (!logoPath) {
    pathEl.textContent = "No logo selected";
    pathEl.classList.add("is-empty");
    pathEl.title = "";
    preview.innerHTML =
      '<span class="preferences-logo-preview__empty">Preview appears here</span>';
    preview.style.backgroundColor = draft.logoBackground;
    preview.setAttribute("aria-hidden", "true");
    return;
  }

  pathEl.textContent = logoPath;
  pathEl.classList.remove("is-empty");
  pathEl.title = logoPath;
  preview.style.backgroundColor = draft.logoBackground;
  preview.setAttribute("aria-hidden", "false");
  preview.innerHTML = "";
  const mediaUrl = pathToFileUrl(logoPath);
  if (isVideoLogoPath(logoPath)) {
    const video = document.createElement("video");
    video.src = mediaUrl;
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.autoplay = true;
    video.style.objectFit = draft.logoFit === "cover" ? "cover" : "contain";
    video.style.maxWidth = "100%";
    video.style.maxHeight = "120px";
    preview.appendChild(video);
    return;
  }
  const img = document.createElement("img");
  img.alt = basename(logoPath);
  img.src = mediaUrl;
  img.style.objectFit = draft.logoFit === "cover" ? "cover" : "contain";
  preview.appendChild(img);
}

function applyDraftToForm() {
  const fitSelect = document.getElementById("preferencesLogoFit");
  const backgroundInput = document.getElementById("preferencesLogoBackground");
  const lowerThirdChromaKeyInput = document.getElementById("preferencesLowerThirdChromaKey");
  const bibleUiInput = document.getElementById("preferencesBibleUiEnabled");
  const lowerThirdUiInput = document.getElementById("preferencesLowerThirdUiEnabled");
  if (fitSelect) fitSelect.value = draft.logoFit === "cover" ? "cover" : "contain";
  if (backgroundInput) {
    backgroundInput.value = normalizeHexColor(draft.logoBackground, "#000000");
  }
  if (lowerThirdChromaKeyInput) {
    lowerThirdChromaKeyInput.value = normalizeHexColor(
      draft.lowerThirdChromaKeyColor,
      "#00ff00",
    );
  }
  if (bibleUiInput) bibleUiInput.checked = draft.bibleUiEnabled !== false;
  if (lowerThirdUiInput) lowerThirdUiInput.checked = draft.lowerThirdUiEnabled !== false;
  renderSwitcherConnections();
  syncLogoPreview();
}

async function loadPreferences() {
  const prefs = await ipcRenderer.invoke("get-output-hold-preferences");
  draft = {
    logoPath: typeof prefs?.logoPath === "string" ? prefs.logoPath : "",
    logoFit: prefs?.logoFit === "cover" ? "cover" : "contain",
    logoBackground: normalizeHexColor(prefs?.logoBackground, "#000000"),
    lowerThirdChromaKeyColor: normalizeHexColor(
      prefs?.lowerThirdChromaKeyColor,
      "#00ff00",
    ),
    bibleUiEnabled: prefs?.bibleUiEnabled !== false,
    lowerThirdUiEnabled: prefs?.lowerThirdUiEnabled !== false,
    switcherConnections: Array.isArray(prefs?.switcherConnections)
      ? prefs.switcherConnections.map((connection) => ({ ...connection }))
      : [],
  };
  applyDraftToForm();
  await updateAccount("status");
}

let accountTimer;
let accountBusy = false;
let webBibleAccess = false;
let pendingUserCode = "";
let copyCodeResetTimer;

let bibleTranslationsBusy = false;
let bibleTranslationsSearch = "";
let bibleTranslationsFilter = "all";
let bibleTranslationsLanguage = "";
let bibleTranslationEntries = [];
let bibleTranslationGroups = [];

let accountDevicesState = null;
let accountDevicesBusy = false;
let accountDevicesGeneration = 0;

function switchPreferencesPage(pageName, { section = "", focusTab = false } = {}) {
  const nextPage = PREFERENCES_PAGES.includes(pageName) ? pageName : "general";
  for (const tab of document.querySelectorAll("[data-preferences-tab]")) {
    const active = tab.dataset.preferencesTab === nextPage;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
    tab.setAttribute("tabindex", active ? "0" : "-1");
    if (active && focusTab) tab.focus();
  }
  for (const page of PREFERENCES_PAGES) {
    const panel = document.getElementById(`preferencesPage-${page}`);
    if (panel) panel.hidden = page !== nextPage;
  }
  if (nextPage === "bibles" && section) {
    const targetId =
      section === "plans"
        ? "preferencesAccountSection"
        : section === "translations"
          ? "preferencesBibleTranslationsSection"
          : section === "connection"
            ? "preferencesWebBibleSection"
            : "";
    const targetEl = targetId ? document.getElementById(targetId) : null;
    if (targetEl) {
      window.requestAnimationFrame(() => {
        targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
        if (section === "translations") {
          document.getElementById("preferencesBibleSearchInput")?.focus({ preventScroll: true });
        }
      });
    }
  }
}

function handlePreferencesTabKeydown(event) {
  const tabs = [...document.querySelectorAll("[data-preferences-tab]")];
  const currentIndex = tabs.indexOf(event.currentTarget);
  if (currentIndex < 0) return;
  let nextIndex = -1;
  if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
  else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = tabs.length - 1;
  else return;
  event.preventDefault();
  switchPreferencesPage(tabs[nextIndex].dataset.preferencesTab, { focusTab: true });
}

function cleanIpcError(error, fallback) {
  const raw = String(error?.message || "").trim();
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/, "").trim();
  return cleaned || fallback;
}

function setAccountBadge(text, variant = "") {
  const badge = document.getElementById("accountPlanBadge");
  if (!badge) return;
  badge.textContent = text;
  badge.classList.remove("is-success", "is-warning", "is-accent");
  if (variant) badge.classList.add(variant);
}

function setBibleTranslationsStatus(message, variant = "") {
  const statusEl = document.getElementById("preferencesBibleTranslationsStatus");
  if (!statusEl) return;
  const text = String(message || "");
  statusEl.textContent = text;
  statusEl.hidden = text === "";
  statusEl.classList.toggle("is-error", variant === "error");
  statusEl.classList.toggle("is-success", variant === "success");
}

function bibleSourceKindForEntry(entry) {
  const key = String(entry?.key || entry?.abbreviation || "").trim();
  const source = String(entry?.source || "").trim();
  const provider = String(entry?.provider || "").trim();
  if (isWebBibleVersion(key) || provider === API_BIBLE_PROVIDER_ID || source === "api.bible") {
    return "web";
  }
  if (source === "ewb") return "installed";
  return "bundled";
}

function bibleSourceLabelForKind(kind) {
  if (kind === "web") return "API.Bible";
  if (kind === "installed") return "Installed";
  return "Bundled";
}

function groupBibleTranslationEntries(rawVersions) {
  const entries = (Array.isArray(rawVersions) ? rawVersions : [])
    .map((entry) => {
      const key = String(typeof entry === "string" ? entry : entry?.key || entry?.abbreviation || "").trim();
      if (!key) return null;
      const obj = typeof entry === "string" ? { abbreviation: entry, version: entry, enabled: true } : entry;
      return { ...obj, key, abbreviation: obj.abbreviation || key, enabled: obj.enabled !== false };
    })
    .filter(Boolean);

  const localAbbreviations = new Set(
    entries
      .filter((v) => !isWebBibleVersion(v.key))
      .map((v) => String(v.attribution?.abbreviation || v.key).toUpperCase()),
  );

  const groupsById = new Map();
  for (const entry of entries) {
    const sourceKind = bibleSourceKindForEntry(entry);
    const pickerLabel = bibleVersionOptionLabel(entry, localAbbreviations);
    const groupId = `${sourceKind}:${pickerLabel}`;
    const displayAbbreviation = String(entry.attribution?.abbreviation || entry.key).trim() || entry.key;
    const name = String(entry.version || entry.name || displayAbbreviation).trim();
    const language = String(entry.language || "").trim();
    if (!groupsById.has(groupId)) {
      groupsById.set(groupId, {
        id: groupId,
        keys: [],
        name,
        displayAbbreviation,
        pickerLabel,
        language,
        sourceKind,
        sourceLabel: bibleSourceLabelForKind(sourceKind),
        enabled: false,
      });
    }
    const group = groupsById.get(groupId);
    group.keys.push(entry.key);
    if (entry.enabled) group.enabled = true;
    if (!group.language && language) group.language = language;
  }

  return [...groupsById.values()].sort((left, right) => {
    const leftWeb = left.sourceKind === "web";
    const rightWeb = right.sourceKind === "web";
    if (leftWeb !== rightWeb) return Number(leftWeb) - Number(rightWeb);
    return (
      left.displayAbbreviation.localeCompare(right.displayAbbreviation, undefined, { sensitivity: "base" }) ||
      left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
    );
  });
}

function filteredBibleTranslationGroups() {
  const query = bibleTranslationsSearch.trim().toLowerCase();
  const language = bibleTranslationsLanguage.trim().toLowerCase();
  return bibleTranslationGroups.filter((group) => {
    if (bibleTranslationsFilter === "enabled" && !group.enabled) return false;
    if (bibleTranslationsFilter === "web" && group.sourceKind !== "web") return false;
    if (bibleTranslationsFilter === "offline" && group.sourceKind === "web") return false;
    if (language && group.language.toLowerCase() !== language) return false;
    if (query) {
      const haystack = `${group.name} ${group.displayAbbreviation} ${group.pickerLabel} ${group.language} ${group.sourceLabel}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

function syncBibleLanguageFilterOptions() {
  const select = document.getElementById("preferencesBibleLanguageFilter");
  if (!select) return;
  const languages = [...new Set(bibleTranslationGroups.map((g) => g.language).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  if (languages.length <= 1) {
    bibleTranslationsLanguage = "";
    select.hidden = true;
    select.replaceChildren(new Option("All languages", ""));
    return;
  }
  const previous = bibleTranslationsLanguage;
  const options = [new Option("All languages", ""), ...languages.map((lang) => new Option(lang, lang))];
  select.replaceChildren(...options);
  bibleTranslationsLanguage = languages.includes(previous) ? previous : "";
  select.value = bibleTranslationsLanguage;
  select.hidden = false;
}

function renderBibleTranslations() {
  const listEl = document.getElementById("preferencesBibleTranslationsList");
  const summaryEl = document.getElementById("preferencesBibleTranslationsSummary");
  const enableBtn = document.getElementById("preferencesEnableShownBiblesBtn");
  const disableBtn = document.getElementById("preferencesDisableShownBiblesBtn");
  if (!listEl) return;

  const totalGroups = bibleTranslationGroups.length;
  const totalEnabledGroups = bibleTranslationGroups.filter((g) => g.enabled).length;
  if (summaryEl) {
    summaryEl.textContent = totalGroups === 0
      ? "0 translations"
      : `${totalEnabledGroups} of ${totalGroups} enabled`;
  }

  for (const pill of document.querySelectorAll("[data-bible-filter]")) {
    const active = pill.dataset.bibleFilter === bibleTranslationsFilter;
    pill.classList.toggle("is-active", active);
    pill.setAttribute("aria-pressed", active ? "true" : "false");
  }

  const visible = filteredBibleTranslationGroups();
  const visibleDisabled = visible.filter((g) => !g.enabled);
  const visibleEnabled = visible.filter((g) => g.enabled);

  if (enableBtn) enableBtn.disabled = bibleTranslationsBusy || visibleDisabled.length === 0;
  if (disableBtn) {
    const cannotDisableAny = visibleEnabled.length === 0 || (totalGroups <= 1 && totalEnabledGroups <= 1);
    disableBtn.disabled = bibleTranslationsBusy || cannotDisableAny;
  }

  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "bible-translations-empty";
    empty.textContent = totalGroups === 0
      ? "No Bible translations are currently available."
      : "No translations match the current filter.";
    listEl.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  visible.forEach((group, index) => {
    const row = document.createElement("div");
    row.className = "preferences-row bible-translation-row";
    row.dataset.versionKeys = group.keys.join(",");
    row.dataset.abbreviation = group.displayAbbreviation;

    const inputId = `bibleTranslationSwitch-${index}`;
    const labelCol = document.createElement("label");
    labelCol.className = "bible-translation-row__label";
    labelCol.htmlFor = inputId;

    const nameEl = document.createElement("span");
    nameEl.className = "bible-translation-row__name";
    nameEl.textContent = group.name;
    nameEl.title = group.name;
    labelCol.appendChild(nameEl);

    const meta = document.createElement("span");
    meta.className = "bible-translation-row__meta";

    const abbrBadge = document.createElement("span");
    abbrBadge.className = "bible-translation-badge bible-translation-badge--accent";
    abbrBadge.textContent = group.displayAbbreviation;
    meta.appendChild(abbrBadge);

    const sourceBadge = document.createElement("span");
    sourceBadge.className = "bible-translation-badge";
    sourceBadge.textContent = group.sourceLabel;
    meta.appendChild(sourceBadge);

    if (group.language) {
      const langBadge = document.createElement("span");
      langBadge.className = "bible-translation-badge";
      langBadge.textContent = group.language;
      meta.appendChild(langBadge);
    }

    if (group.keys.length > 1) {
      const editionsBadge = document.createElement("span");
      editionsBadge.className = "bible-translation-badge";
      editionsBadge.textContent = `${group.keys.length} editions`;
      meta.appendChild(editionsBadge);
    }

    labelCol.appendChild(meta);
    row.appendChild(labelCol);

    const switchLabel = document.createElement("label");
    switchLabel.className = "switch";
    const isLastEnabled = group.enabled && totalEnabledGroups === 1;
    if (isLastEnabled) {
      switchLabel.title = "At least one Bible translation must stay enabled";
    }

    const input = document.createElement("input");
    input.type = "checkbox";
    input.id = inputId;
    input.setAttribute("role", "switch");
    input.checked = group.enabled;
    input.disabled = bibleTranslationsBusy || isLastEnabled;
    input.setAttribute("aria-label", `Enable ${group.name}`);
    input.addEventListener("change", () => {
      void setTranslationKeysEnabled(group.keys, input.checked, { allowFallback: false });
    });

    const track = document.createElement("span");
    track.className = "switch-track";
    const thumb = document.createElement("span");
    thumb.className = "switch-thumb";

    switchLabel.append(input, track, thumb);
    row.appendChild(switchLabel);
    fragment.appendChild(row);
  });

  listEl.replaceChildren(fragment);
}

function applyBibleVersionsPayload(payload) {
  bibleTranslationEntries = Array.isArray(payload?.versions) ? payload.versions : [];
  bibleTranslationGroups = groupBibleTranslationEntries(bibleTranslationEntries);
  syncBibleLanguageFilterOptions();
  renderBibleTranslations();
}

async function loadBibleTranslationsState() {
  try {
    const payload = await ipcRenderer.invoke("bible-rpc", "bible.versions.list", []);
    if (payload && Array.isArray(payload.versions)) {
      applyBibleVersionsPayload(payload);
    } else {
      applyBibleVersionsPayload({ versions: [] });
    }
  } catch (err) {
    setBibleTranslationsStatus(cleanIpcError(err, "Could not load Bible translations."), "error");
    applyBibleVersionsPayload({ versions: [] });
  }
}

async function setTranslationKeysEnabled(keys, enabled, { allowFallback = false } = {}) {
  if (bibleTranslationsBusy || !Array.isArray(keys) || keys.length === 0) return;
  bibleTranslationsBusy = true;
  setBibleTranslationsStatus("");
  renderBibleTranslations();
  try {
    const payload = await ipcRenderer.invoke("bible-rpc", "bible.versions.setEnabled", [
      { versions: keys, enabled, allowFallback },
    ]);
    applyBibleVersionsPayload(payload);
    if (payload?.keptFallbackVersion) {
      const keptEntry = bibleTranslationEntries.find((v) => v.key === payload.keptFallbackVersion);
      const friendlyLabel = String(
        keptEntry?.attribution?.abbreviation || keptEntry?.version || payload.keptFallbackVersion,
      ).trim();
      setBibleTranslationsStatus(`Kept ${friendlyLabel} enabled so at least one Bible remains available.`);
    }
  } catch (err) {
    setBibleTranslationsStatus(cleanIpcError(err, "Could not update Bible translations."), "error");
    await loadBibleTranslationsState();
  } finally {
    bibleTranslationsBusy = false;
    renderBibleTranslations();
  }
}

function formatDeviceTimestamp(value) {
  if (!Number.isFinite(value) || value <= 0) return "Unknown";
  try {
    return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return "Unknown";
  }
}

function setAccountDevicesStatus(message, variant = "") {
  const statusEl = document.getElementById("preferencesAccountDevicesStatus");
  if (!statusEl) return;
  const text = String(message || "");
  statusEl.textContent = text;
  statusEl.hidden = text === "";
  statusEl.classList.toggle("is-error", variant === "error");
  statusEl.classList.toggle("is-success", variant === "success");
}

function renderAccountDevices() {
  const sectionEl = document.getElementById("preferencesAccountDevicesSection");
  const badgeEl = document.getElementById("preferencesAccountDevicesBadge");
  const listEl = document.getElementById("preferencesAccountDevicesList");
  const hintEl = document.getElementById("preferencesAccountDevicesHint");
  if (!sectionEl) return;
  sectionEl.hidden = !webBibleAccess;
  if (!webBibleAccess) {
    listEl?.replaceChildren();
    if (hintEl) hintEl.textContent = "";
    if (badgeEl) {
      badgeEl.textContent = "Loading…";
      badgeEl.classList.remove("is-warning");
    }
    return;
  }

  if (!accountDevicesState) {
    if (badgeEl) badgeEl.textContent = "Unavailable";
    if (hintEl) hintEl.textContent = "";
    if (listEl) {
      const empty = document.createElement("div");
      empty.className = "account-devices-empty";
      empty.textContent = "Enrolled computers could not be loaded.";
      listEl.replaceChildren(empty);
    }
    return;
  }

  const devices = Array.isArray(accountDevicesState.devices) ? accountDevicesState.devices : [];
  const seats = Number(accountDevicesState.seats) || 0;
  const removalsUsed = Number(accountDevicesState.removalsUsed) || 0;
  const removalsLimit = Number(accountDevicesState.removalsLimit) || 0;
  const removalWindowDays = Number(accountDevicesState.removalWindowDays) || 30;
  const nextRemovalAt = Number(accountDevicesState.nextRemovalAt) || 0;
  const overCap = seats > 0 && devices.length > seats;
  const limitReached = removalsUsed >= removalsLimit;
  const removalBlocked = !overCap && limitReached;

  if (badgeEl) {
    badgeEl.textContent = `${devices.length} of ${seats} seats`;
    badgeEl.classList.toggle("is-warning", seats > 0 && devices.length >= seats);
  }
  if (hintEl) {
    const base = `${removalsUsed} of ${removalsLimit} removals used in the last ${removalWindowDays} days.`;
    if (overCap) {
      const excess = devices.length - seats;
      const noun = excess === 1 ? "computer" : "computers";
      hintEl.textContent = `Plan limit exceeded. Remove ${excess} unused ${noun} to restore full access. ${base}`;
    } else if (limitReached && nextRemovalAt > 0) {
      hintEl.textContent = `${base} Next removal available ${formatDeviceTimestamp(nextRemovalAt)}.`;
    } else {
      hintEl.textContent = base;
    }
  }
  if (!listEl) return;
  if (devices.length === 0) {
    const empty = document.createElement("div");
    empty.className = "account-devices-empty";
    empty.textContent = "No computers are currently enrolled.";
    listEl.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const device of devices) {
    const row = document.createElement("div");
    row.className = "preferences-row account-device-row";
    row.dataset.deviceId = device.deviceId;

    const info = document.createElement("div");
    info.className = "account-device-row__info";

    const title = document.createElement("div");
    title.className = "account-device-row__title";
    const name = document.createElement("span");
    name.textContent = `Computer ${String(device.deviceId || "").slice(0, 8)}`;
    title.appendChild(name);

    if (device.current) {
      const currentBadge = document.createElement("span");
      currentBadge.className = "preferences-badge is-accent";
      currentBadge.textContent = "This computer";
      title.appendChild(currentBadge);
    }
    if (device.country) {
      const countryBadge = document.createElement("span");
      countryBadge.className = "bible-translation-badge";
      countryBadge.textContent = String(device.country).toUpperCase();
      title.appendChild(countryBadge);
    }

    const meta = document.createElement("div");
    meta.className = "account-device-row__meta";
    meta.textContent = `Last active ${formatDeviceTimestamp(device.lastSeen)} · Added ${formatDeviceTimestamp(device.firstSeen)}`;

    info.append(title, meta);

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "pill-button destructive-action";
    removeBtn.dataset.removeDevice = String(device.deviceId || "");
    removeBtn.textContent = "Remove";
    removeBtn.disabled = accountDevicesBusy || removalBlocked;
    if (removalBlocked) {
      removeBtn.title = "Removal limit reached for the current window.";
    }

    row.append(info, removeBtn);
    fragment.appendChild(row);
  }
  listEl.replaceChildren(fragment);
}

async function loadAccountDevices() {
  if (!webBibleAccess) {
    accountDevicesGeneration++;
    accountDevicesBusy = false;
    accountDevicesState = null;
    setAccountDevicesStatus("");
    renderAccountDevices();
    return;
  }
  // A removal returns its own updated list. Ignore the provider notification
  // it sends while the IPC response is still in flight.
  if (accountDevicesBusy) return;
  const generation = ++accountDevicesGeneration;
  try {
    const result = await ipcRenderer.invoke("bible-rpc", "bible.devices.list", ["apibible"]);
    if (generation !== accountDevicesGeneration) return;
    accountDevicesState = result && typeof result === "object" ? result : null;
    setAccountDevicesStatus("");
    renderAccountDevices();
  } catch (err) {
    if (generation !== accountDevicesGeneration) return;
    accountDevicesState = null;
    setAccountDevicesStatus(cleanIpcError(err, "Could not load enrolled computers."), "error");
    renderAccountDevices();
  }
}

async function removeAccountDevice(deviceId) {
  const target = String(deviceId || "").trim();
  if (!webBibleAccess || accountDevicesBusy || !target) return;
  const generation = ++accountDevicesGeneration;
  accountDevicesBusy = true;
  setAccountDevicesStatus("");
  renderAccountDevices();
  try {
    const result = await ipcRenderer.invoke("bible-rpc", "bible.devices.remove", ["apibible", target]);
    if (generation !== accountDevicesGeneration) return;
    if (result?.removed !== true || !Array.isArray(result.devices)) throw new Error("Could not confirm computer removal.");
    accountDevicesState = result;
    if (result?.removedCurrent) {
      setAccountDevicesStatus("Removed this computer from your EMS account.");
      void loadWebBibleProviderState();
      void loadBibleTranslationsState();
    } else {
      setAccountDevicesStatus("Computer removed.", "success");
      if (!result.devices.some(device => device.current) && result.devices.length < result.seats) {
        // An installation previously blocked by the seat cap may now enroll.
        // Its new registration was absent from the removal response.
        void loadWebBibleProviderState().then(() => {
          if (generation === accountDevicesGeneration) void loadAccountDevices();
        });
      }
    }
  } catch (err) {
    if (generation !== accountDevicesGeneration) return;
    setAccountDevicesStatus(cleanIpcError(err, "Could not remove computer."), "error");
  } finally {
    if (generation === accountDevicesGeneration) {
      accountDevicesBusy = false;
      renderAccountDevices();
    }
  }
}

async function refreshBibleProvidersAndTranslations() {
  await Promise.all([loadWebBibleProviderState(), loadBibleTranslationsState(), loadAccountDevices()]);
}

async function copyPendingDeviceCode() {
  if (!pendingUserCode) return;
  const button = document.getElementById("accountCopyCodeBtn");
  try {
    await navigator.clipboard.writeText(pendingUserCode);
    if (button) button.textContent = "Copied";
    clearTimeout(copyCodeResetTimer);
    copyCodeResetTimer = setTimeout(() => {
      if (button) button.textContent = "Copy Code";
    }, 1500);
  } catch {
    const status = document.getElementById("accountStatus");
    if (status) status.textContent = `Copy failed. Verification code: ${pendingUserCode}`;
  }
}

async function openPendingVerificationBrowser() {
  const status = document.getElementById("accountStatus");
  try {
    await ipcRenderer.invoke("ems-account", "verify");
  } catch (error) {
    if (status) {
      status.textContent = cleanIpcError(error, "Could not open the verification page.");
      status.classList.add("is-error");
    }
  }
}

async function updateAccount(action) {
  if (accountBusy) return;
  accountBusy = true;
  if (action === "logout" || action === "start") {
    webBibleAccess = false;
    document.getElementById("preferencesConnectWebBibleBtn").disabled = true;
    void loadAccountDevices();
  }
  const status = document.getElementById("accountStatus");
  const deviceCard = document.getElementById("accountDeviceFlowCard");
  const deviceCodeEl = document.getElementById("accountDeviceCode");
  const highlights = document.getElementById("accountPlanHighlights");
  const plansBtn = document.querySelector('[data-account="plans"]');
  const buttons = document.querySelectorAll("[data-account]");
  const show = (...actions) => {
    for (const button of buttons) button.hidden = !actions.includes(button.dataset.account);
  };
  for (const button of buttons) button.disabled = true;
  clearTimeout(accountTimer);
  try {
    const state = await ipcRenderer.invoke("ems-account", action);
    if (action === "plans") return;
    status.classList.remove("is-error");
    if (state.pending) {
      pendingUserCode = state.userCode;
      status.textContent = `Confirm code ${state.userCode} at ${state.verificationUri} in your browser.`;
      setAccountBadge("Waiting for browser", "is-accent");
      if (deviceCodeEl) deviceCodeEl.textContent = state.userCode;
      if (deviceCard) deviceCard.hidden = false;
      if (highlights) highlights.hidden = true;
      show("cancel");
      accountTimer = setTimeout(() => void updateAccount("poll"), Math.max(1000, state.retryAfterMs));
      return;
    }
    pendingUserCode = "";
    if (deviceCard) deviceCard.hidden = true;
    if (state.signedIn) {
      const plan = state.webBibles ? "Web Bibles included." : "Choose a plan with Web Bibles, then refresh access.";
      status.textContent = `Signed in${state.email ? " as " + state.email : ""}. ${plan}`;
      setAccountBadge(state.webBibles ? "Web Bibles active" : "Plan required", state.webBibles ? "is-success" : "is-warning");
      if (highlights) highlights.hidden = Boolean(state.webBibles);
      if (plansBtn) {
        plansBtn.textContent = state.webBibles ? "Manage Plan" : "View Plans";
        plansBtn.classList.toggle("suggested-action", !state.webBibles);
      }
      show("plans", "refresh", "logout");
    } else {
      status.textContent = state.revoked === false
        ? "Signed out on this computer. EMS could not confirm revocation with Clerk."
        : "Signed out.";
      setAccountBadge("Signed out");
      if (highlights) highlights.hidden = false;
      if (plansBtn) {
        plansBtn.textContent = "View Plans";
        plansBtn.classList.remove("suggested-action");
      }
      show("start", "plans");
    }
    webBibleAccess = state.webBibles === true;
    document.getElementById("preferencesConnectWebBibleBtn").disabled = !webBibleAccess;
    void refreshBibleProvidersAndTranslations();
  } catch (error) {
    pendingUserCode = "";
    if (deviceCard) deviceCard.hidden = true;
    if (highlights) highlights.hidden = false;
    setAccountBadge("Status unavailable", "is-warning");
    status.textContent = cleanIpcError(error, "Could not check your EMS account.");
    status.classList.add("is-error");
    show("start", "plans", "refresh", "logout");
  } finally {
    for (const button of buttons) button.disabled = false;
    accountBusy = false;
  }
}

function setWebBibleStatus(message, variant = "") {
  const statusEl = document.getElementById("preferencesWebBibleStatus");
  if (!statusEl) return;
  const text = String(message || "");
  statusEl.textContent = text;
  statusEl.hidden = text === "";
  statusEl.classList.toggle("is-error", variant === "error");
  statusEl.classList.toggle("is-success", variant === "success");
}

function applyWebBibleProviderState(info) {
  const deviceEl = document.getElementById("preferencesWebBibleDeviceId");
  const originEl = document.getElementById("preferencesWebBibleOrigin");
  const disconnectBtn = document.getElementById("preferencesDisconnectWebBibleBtn");
  const connectBtn = document.getElementById("preferencesConnectWebBibleBtn");
  const apiBible = Array.isArray(info?.providers)
    ? info.providers.find((p) => p?.providerId === "apibible")
    : null;

  if (deviceEl) {
    deviceEl.textContent = apiBible?.deviceId || info?.deviceId || "Unavailable";
  }
  if (originEl && !originEl.dataset.dirty) {
    originEl.value = apiBible?.origin || info?.defaultOrigin || "https://bible-api.ems.church";
  }
  const connected = Boolean(apiBible?.connected);
  const configured = Boolean(apiBible?.configured || connected);
  if (disconnectBtn) disconnectBtn.hidden = !configured || Boolean(apiBible?.disabled);
  if (connectBtn) connectBtn.textContent = configured ? "Reconnect" : "Connect";
  if (!webBibleAccess) {
    setWebBibleStatus("Sign in with a plan that includes Web Bibles to connect.");
  } else if (apiBible?.lastError) {
    setWebBibleStatus(apiBible.lastError, "error");
  } else if (connected) {
    const count = Number(apiBible?.versionCount) || 0;
    const label = count === 1 ? "1 translation active" : `${count} translations active`;
    setWebBibleStatus(`Connected to ${apiBible.origin} (${label}).`, "success");
  } else if (configured) {
    setWebBibleStatus("Saved credentials could not reach Worker. Click Reconnect to retry.", "error");
  } else {
    setWebBibleStatus(apiBible?.disabled ? "Automatic connection disabled. Click Connect to enable." : "Not connected. Click Connect to retry automatic registration.");
  }
}

async function loadWebBibleProviderState() {
  try {
    const info = await ipcRenderer.invoke("bible-rpc", "bible.providers.list", []);
    applyWebBibleProviderState(info);
  } catch (err) {
    setWebBibleStatus(cleanIpcError(err, "Could not query Web Bible sidecar."), "error");
  }
}

async function connectWebBibleProvider() {
  const originEl = document.getElementById("preferencesWebBibleOrigin");
  const connectBtn = document.getElementById("preferencesConnectWebBibleBtn");
  if (connectBtn?.disabled) return;
  if (connectBtn) connectBtn.disabled = true;
  setWebBibleStatus("Connecting to ems.church Bible Worker…");
  try {
    const origin = (originEl?.value || "https://bible-api.ems.church").trim();
    const info = await ipcRenderer.invoke("bible-rpc", "bible.providers.configure", [
      "apibible",
      { origin },
    ]);
    if (originEl) delete originEl.dataset.dirty;
    applyWebBibleProviderState(info);
    void loadBibleTranslationsState();
    void loadAccountDevices();
  } catch (err) {
    setWebBibleStatus(cleanIpcError(err, "Could not connect to Bible Worker."), "error");
  } finally {
    if (connectBtn) connectBtn.disabled = !webBibleAccess;
  }
}

async function disconnectWebBibleProvider() {
  const disconnectBtn = document.getElementById("preferencesDisconnectWebBibleBtn");
  if (disconnectBtn?.disabled) return;
  if (disconnectBtn) disconnectBtn.disabled = true;
  try {
    const info = await ipcRenderer.invoke("bible-rpc", "bible.providers.configure", ["apibible", null]);
    applyWebBibleProviderState(info);
    void loadBibleTranslationsState();
    void loadAccountDevices();
  } catch (err) {
    setWebBibleStatus(cleanIpcError(err, "Could not disconnect Bible Worker."), "error");
  } finally {
    if (disconnectBtn) disconnectBtn.disabled = false;
  }
}

async function purgeWebBibleCache() {
  try {
    const result = await ipcRenderer.invoke("bible-rpc", "bible.providers.purgeCache", ["apibible"]);
    if (!result?.purged) throw new Error("Web Bible purge was not confirmed.");
    await loadWebBibleProviderState();
    setWebBibleStatus("Cleared API.Bible content on this desktop. Verify paired phones and live displays.", "success");
  } catch (err) {
    setWebBibleStatus(cleanIpcError(err, "Could not clear Web Bible cache."), "error");
  }
}

async function copyWebBibleDeviceId() {
  const text = document.getElementById("preferencesWebBibleDeviceId")?.textContent?.trim() || "";
  if (!text || text === "Loading…" || text === "Unavailable") return;
  try {
    await navigator.clipboard.writeText(text);
    setWebBibleStatus("Copied EMS Device ID to clipboard.", "success");
  } catch {
    setWebBibleStatus("Select the Device ID above and press Ctrl+C.", "");
  }
}

async function closeDialog() {
  const rows = [...document.querySelectorAll(".switcher-connection-row")];
  for (const row of rows) await updateSwitcherConnection(row);
  ipcRenderer.send(PREFERENCES_DIALOG_CLOSE_CHANNEL);
}

async function savePreferences() {
  readFormIntoDraft();
  await ipcRenderer.invoke("save-output-hold-preferences", { ...draft });
}

function createTextInput({ value, placeholder, label, field }) {
  const input = document.createElement("input");
  input.type = "text";
  input.value = value || "";
  input.placeholder = placeholder;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", label);
  input.dataset.field = field;
  return input;
}

function renderSwitcherConnections() {
  const container = document.getElementById("preferencesSwitcherConnections");
  if (!container) return;
  container.replaceChildren();
  if (draft.switcherConnections.length === 0) {
    const empty = document.createElement("div");
    empty.className = "switcher-connections-empty";
    empty.textContent = "No switchers configured";
    container.appendChild(empty);
    return;
  }

  for (const connection of draft.switcherConnections) {
    const row = document.createElement("div");
    row.className = "switcher-connection-row";
    row.dataset.connectionId = connection.id;

    const fields = document.createElement("div");
    fields.className = "switcher-connection-fields";
    fields.append(
      createTextInput({ value: connection.name, placeholder: "Switcher name", label: "Switcher name", field: "name" }),
      createTextInput({ value: connection.host, placeholder: "192.168.1.240", label: `${connection.name} IP address`, field: "host" }),
    );

    const actions = document.createElement("div");
    actions.className = "switcher-connection-actions";
    const enabled = document.createElement("label");
    enabled.className = "switch";
    enabled.title = "Enable this switcher";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = connection.enabled !== false;
    checkbox.dataset.field = "enabled";
    const track = document.createElement("span");
    track.className = "switch-track";
    const thumb = document.createElement("span");
    thumb.className = "switch-thumb";
    enabled.append(checkbox, track, thumb);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "pill-button";
    remove.dataset.action = "remove";
    remove.textContent = "Remove";
    actions.append(enabled, remove);

    const status = document.createElement("p");
    status.className = "preferences-inline-status";
    status.dataset.role = "status";
    status.setAttribute("role", "status");
    status.hidden = true;
    row.append(fields, actions, status);
    container.appendChild(row);
  }
}

function setSwitcherStatus(row, message, variant = "") {
  const status = row?.querySelector('[data-role="status"]');
  if (!status) return;
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle("is-error", variant === "error");
  status.classList.toggle("is-success", variant === "success");
}

async function updateSwitcherConnection(row) {
  const id = row?.dataset.connectionId;
  const current = draft.switcherConnections.find((connection) => connection.id === id);
  if (!id || !current) return;
  const name = row.querySelector('[data-field="name"]')?.value || "";
  const host = row.querySelector('[data-field="host"]')?.value || "";
  const enabled = row.querySelector('[data-field="enabled"]')?.checked !== false;
  try {
    const saved = await ipcRenderer.invoke("switcher-connections:update", id, { name, host, enabled });
    Object.assign(current, saved);
    setSwitcherStatus(row, host.trim() ? "Saved" : "Add an IP address to use this switcher", host.trim() ? "success" : "");
  } catch (error) {
    setSwitcherStatus(row, error?.message || "Could not save switcher", "error");
  }
}

async function addSwitcherConnection() {
  const button = document.getElementById("preferencesAddAtemBtn");
  const status = document.getElementById("preferencesSwitcherConnectionsStatus");
  if (button?.disabled) return;
  if (button) button.disabled = true;
  if (status) {
    status.textContent = "";
    status.hidden = true;
    status.classList.remove("is-error");
  }
  try {
    const connection = await ipcRenderer.invoke("switcher-connections:add", {});
    if (!connection?.id) throw new Error("The switcher registry returned an invalid entry");
    draft.switcherConnections.push(connection);
    renderSwitcherConnections();
    const row = document.querySelector(`[data-connection-id="${connection.id}"]`);
    row?.querySelector('[data-field="name"]')?.focus();
  } catch (error) {
    console.error("Could not add ATEM switcher:", error);
    if (status) {
      status.textContent = error?.message || "Could not add the ATEM switcher";
      status.hidden = false;
      status.classList.add("is-error");
    }
  } finally {
    if (button) button.disabled = false;
  }
}

async function removeSwitcherConnection(row) {
  const id = row?.dataset.connectionId;
  if (!id) return;
  await ipcRenderer.invoke("switcher-connections:remove", id);
  draft.switcherConnections = draft.switcherConnections.filter((connection) => connection.id !== id);
  renderSwitcherConnections();
}

async function browseLogo() {
  const result = await ipcRenderer.invoke("show-logo-file-dialog");
  if (result?.canceled || !result?.filePath) return;
  draft.logoPath = result.filePath;
  syncLogoPreview();
  await savePreferences();
}

async function clearLogo() {
  draft.logoPath = "";
  syncLogoPreview();
  await savePreferences();
}

function setClearSongsStatus(message, variant = "") {
  const statusEl = document.getElementById("preferencesClearSongsStatus");
  if (!statusEl) return;
  const text = String(message || "");
  statusEl.textContent = text;
  statusEl.hidden = text === "";
  statusEl.classList.toggle("is-error", variant === "error");
  statusEl.classList.toggle("is-success", variant === "success");
}

async function clearSongsDatabase() {
  const button = document.getElementById("preferencesClearSongsBtn");
  if (button?.disabled) return;
  if (button) button.disabled = true;
  setClearSongsStatus("Clearing songs database…");
  try {
    const result = await ipcRenderer.invoke("clear-songs-database");
    if (result?.cleared) {
      setClearSongsStatus("Songs database cleared. Ready to load new songs.", "success");
    } else {
      setClearSongsStatus("");
    }
  } catch (error) {
    console.error("Failed to clear songs database:", error);
    setClearSongsStatus("Could not clear the songs database.", "error");
  } finally {
    if (button) button.disabled = false;
  }
}

function wirePreferencesDialog() {
  document.getElementById("preferencesBrowseLogoBtn")?.addEventListener("click", () => {
    void browseLogo().catch(console.error);
  });
  document.getElementById("preferencesClearLogoBtn")?.addEventListener("click", () => {
    void clearLogo().catch(console.error);
  });
  document.getElementById("preferencesClearSongsBtn")?.addEventListener("click", () => {
    void clearSongsDatabase().catch(console.error);
  });
  document.getElementById("preferencesCloseButton")?.addEventListener("click", () => {
    void closeDialog().catch(console.error);
  });
  document.getElementById("preferencesLogoFit")?.addEventListener("change", () => {
    readFormIntoDraft();
    syncLogoPreview();
    void savePreferences().catch(console.error);
  });
  document.getElementById("preferencesLogoBackground")?.addEventListener("input", () => {
    readFormIntoDraft();
    syncLogoPreview();
  });
  document.getElementById("preferencesLogoBackground")?.addEventListener("change", () => {
    void savePreferences().catch(console.error);
  });
  document.getElementById("preferencesLowerThirdChromaKey")?.addEventListener("change", () => {
    void savePreferences().catch(console.error);
  });
  document.getElementById("preferencesBibleUiEnabled")?.addEventListener("change", () => {
    void savePreferences().catch(console.error);
  });
  document.getElementById("preferencesLowerThirdUiEnabled")?.addEventListener("change", () => {
    void savePreferences().catch(console.error);
  });
  document.getElementById("accountActions")?.addEventListener("click", (event) => {
    const button = event.target?.closest?.("[data-account]");
    if (button?.dataset?.account) void updateAccount(button.dataset.account);
  });
  document.getElementById("accountCopyCodeBtn")?.addEventListener("click", () => {
    void copyPendingDeviceCode().catch(console.error);
  });
  document.getElementById("accountOpenVerificationBtn")?.addEventListener("click", () => {
    void openPendingVerificationBrowser().catch(console.error);
  });
  for (const tab of document.querySelectorAll("[data-preferences-tab]")) {
    tab.addEventListener("click", () => {
      switchPreferencesPage(tab.dataset.preferencesTab);
    });
    tab.addEventListener("keydown", handlePreferencesTabKeydown);
  }
  document.getElementById("preferencesBibleSearchInput")?.addEventListener("input", (event) => {
    bibleTranslationsSearch = String(event.target?.value || "");
    renderBibleTranslations();
  });
  for (const pill of document.querySelectorAll("[data-bible-filter]")) {
    pill.addEventListener("click", () => {
      bibleTranslationsFilter = pill.dataset.bibleFilter || "all";
      renderBibleTranslations();
    });
  }
  document.getElementById("preferencesBibleLanguageFilter")?.addEventListener("change", (event) => {
    bibleTranslationsLanguage = String(event.target?.value || "");
    renderBibleTranslations();
  });
  document.getElementById("preferencesEnableShownBiblesBtn")?.addEventListener("click", () => {
    const keys = filteredBibleTranslationGroups()
      .filter((group) => !group.enabled)
      .flatMap((group) => group.keys);
    void setTranslationKeysEnabled(keys, true);
  });
  document.getElementById("preferencesDisableShownBiblesBtn")?.addEventListener("click", () => {
    const keys = filteredBibleTranslationGroups()
      .filter((group) => group.enabled)
      .flatMap((group) => group.keys);
    void setTranslationKeysEnabled(keys, false, { allowFallback: true });
  });
  ipcRenderer.on("preferences-navigate", (_event, target) => {
    switchPreferencesPage(target?.page || "bibles", { section: target?.section || "" });
  });
  ipcRenderer.on("bible-providers-changed", () => {
    // The account action will refresh with its new permissions when it returns.
    if (accountBusy) return;
    void refreshBibleProvidersAndTranslations();
  });
  document.getElementById("preferencesWebBibleOrigin")?.addEventListener("input", (event) => {
    if (event.target) event.target.dataset.dirty = "1";
  });
  document.getElementById("preferencesConnectWebBibleBtn")?.addEventListener("click", () => {
    void connectWebBibleProvider().catch(console.error);
  });
  document.getElementById("preferencesDisconnectWebBibleBtn")?.addEventListener("click", () => {
    void disconnectWebBibleProvider().catch(console.error);
  });
  document.getElementById("preferencesPurgeWebBibleCacheBtn")?.addEventListener("click", () => {
    void purgeWebBibleCache().catch(console.error);
  });
  document.getElementById("preferencesOpenBibleCopyrightsBtn")?.addEventListener("click", () => {
    void ipcRenderer.invoke("open-bible-copyright-window").catch(console.error);
  });
  document.getElementById("preferencesCopyWebBibleDeviceBtn")?.addEventListener("click", () => {
    void copyWebBibleDeviceId().catch(console.error);
  });
  document.getElementById("preferencesAccountDevicesList")?.addEventListener("click", (event) => {
    const button = event.target?.closest?.("[data-remove-device]");
    if (!button || button.disabled) return;
    void removeAccountDevice(button.dataset.removeDevice).catch(console.error);
  });
  document.getElementById("preferencesAddAtemBtn")?.addEventListener("click", () => {
    void addSwitcherConnection();
  });
  document.getElementById("preferencesSwitcherConnections")?.addEventListener("change", (event) => {
    const row = event.target?.closest?.(".switcher-connection-row");
    void updateSwitcherConnection(row).catch(console.error);
  });
  document.getElementById("preferencesSwitcherConnections")?.addEventListener("input", (event) => {
    const row = event.target?.closest?.(".switcher-connection-row");
    setSwitcherStatus(row, "");
  });
  document.getElementById("preferencesSwitcherConnections")?.addEventListener("click", (event) => {
    const button = event.target?.closest?.('[data-action="remove"]');
    if (!button) return;
    const row = button.closest(".switcher-connection-row");
    void removeSwitcherConnection(row).catch(console.error);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      void closeDialog().catch(console.error);
    }
  });
}

contextBridge.exposeInMainWorld("preferencesDialog", {
  load: loadPreferences,
});

function initPreferencesDialog() {
  wirePreferencesDialog();
  const params = new URLSearchParams(window.location.search);
  const requestedSection = params.get("section") || "";
  const requestedPage = params.get("page") || (requestedSection ? "bibles" : "general");
  switchPreferencesPage(requestedPage, { section: requestedSection });
  void loadPreferences().catch(console.error);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initPreferencesDialog, { once: true });
} else {
  initPreferencesDialog();
}

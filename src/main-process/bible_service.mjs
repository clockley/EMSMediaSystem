/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { randomUUID } from "node:crypto";
import {
  API_BIBLE_PROVIDER_ID,
  DEFAULT_EMS_BIBLE_WORKER_ORIGIN,
  LOCAL_BIBLE_PROVIDER_ID,
  parseBibleProviderVersion,
  registerKnownWebBibleProviderId,
} from "../shared/bible-providers.mjs";

export const WEB_BIBLE_SETTINGS_KEY = "webBibleProviders";
const PURGE_CHECK_MS = 5 * 60_000;
const MAX_RESIDENCE_MS = 6 * 60 * 60_000;
const WEB_VERSIONS_CACHE_TTL_MS = 5 * 60_000;
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

// Unverified metadata is only used for renewal scheduling and routing; the Worker verifies the signature.
function isSafeHttpsAttributionUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!/^https:\/\/[^\s]+$/i.test(trimmed)) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? trimmed : "";
  } catch {
    return "";
  }
}

function signedTokenMetadata(token) {
  if (!/^ems[23]_[A-Za-z0-9_-]{75}$/.test(token)) return null;
  const bytes = Buffer.from(token.slice(5), "base64url");
  if (bytes.length !== 56) return null;
  const hex = bytes.subarray(0, 16).toString("hex");
  const deviceId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const expiresAt = Number(bytes.readBigUInt64BE(16)) * 1000;
  return Number.isSafeInteger(expiresAt) ? { deviceId, expiresAt } : null;
}

const READ_RPC_METHODS = new Set([
  "bible.ready",
  "bible.getVersions",
  "bible.hasEasyWorshipInstallation",
  "bible.getText",
  "bible.getBookInfo",
  "bible.getChapterInfo",
  "bible.resolveReference",
  "bible.getPassage",
  "bible.getBookMetadata",
  "bible.searchText",
  "bible.suggestReferences",
]);

const CONTROL_RPC_METHODS = new Set([
  "bible.reportUsage",
  "bible.openAttributionUrl",
  "bible.providers.list",
  "bible.providers.configure",
  "bible.providers.purgeCache",
  "bible.devices.list",
  "bible.devices.remove",
  "bible.versions.list",
  "bible.versions.setEnabled",
]);

function versionKeyOf(entry) {
  return String(typeof entry === "string" ? entry : entry?.abbreviation || "").trim();
}

export function createLocalBibleProvider(bibleRpcClient) {
  return {
    id: LOCAL_BIBLE_PROVIDER_ID,
    kind: "local",
    displayName: "Installed & Bundled Bibles",
    async ready() {
      return bibleRpcClient.call("bible.ready");
    },
    async getVersions() {
      const raw = await bibleRpcClient.call("bible.getVersions");
      if (Array.isArray(raw)) return raw;
      if (raw && typeof raw === "object") return Object.values(raw);
      return [];
    },
    async status() {
      return {
        providerId: LOCAL_BIBLE_PROVIDER_ID,
        kind: "local",
        displayName: "Installed & Bundled Bibles",
        connected: true,
      };
    },
    async call(method, params = []) {
      return bibleRpcClient.call(method, params);
    },
    close() {
      bibleRpcClient?.close?.();
    },
  };
}

export function createSidecarWebBibleProvider({
  providerId = API_BIBLE_PROVIDER_ID,
  displayName = "API.Bible (ems.church)",
  defaultOrigin = DEFAULT_EMS_BIBLE_WORKER_ORIGIN,
  webBibleRpcClient,
}) {
  registerKnownWebBibleProviderId(providerId);
  return {
    id: providerId,
    kind: "web",
    nativeCredentials: true,
    displayName,
    defaultOrigin,
    async ready() {
      if (!webBibleRpcClient?.isAvailable?.()) return { ready: false };
      return webBibleRpcClient.ready();
    },
    async getVersions({ isConfigured }) {
      if (!isConfigured || !webBibleRpcClient?.isAvailable?.()) return [];
      const list = await webBibleRpcClient.call("bible.getVersions", [providerId]);
      return Array.isArray(list) ? list.filter((v) => v?.provider === providerId) : [];
    },
    async status({ deviceId, isConfigured }) {
      if (!webBibleRpcClient?.isAvailable?.()) {
        return {
          providerId,
          kind: "web",
          displayName,
          defaultOrigin,
          origin: defaultOrigin,
          deviceId,
          connected: false,
          configured: Boolean(isConfigured),
          sidecarAvailable: false,
          versionCount: 0,
          cacheEntries: 0,
          pendingViews: 0,
          lastError: "Web Bible sidecar binary is not built.",
        };
      }
      if (!isConfigured) {
        return {
          providerId,
          kind: "web",
          displayName,
          defaultOrigin,
          origin: defaultOrigin,
          deviceId,
          connected: false,
          configured: false,
          sidecarAvailable: true,
          versionCount: 0,
          cacheEntries: 0,
          pendingViews: 0,
        };
      }
      const statuses = await webBibleRpcClient.call("webBible.listProviders", []);
      const match = Array.isArray(statuses)
        ? statuses.find((entry) => entry?.providerId === providerId)
        : null;
      return {
        providerId,
        kind: "web",
        displayName,
        defaultOrigin,
        origin: defaultOrigin,
        deviceId,
        connected: Boolean(match?.connected),
        configured: true,
        sidecarAvailable: true,
        versionCount: Number(match?.versionCount) || 0,
        cacheEntries: Number(match?.cacheEntries) || 0,
        pendingViews: Number(match?.pendingViews) || 0,
        ...(match?.lastError ? { lastError: String(match.lastError) } : {}),
      };
    },
    async configure(runtimeConfigOrNull, rawCall = null) {
      const invoke = rawCall || ((method, params) => webBibleRpcClient.call(method, params, { skipSeed: true }));
      return invoke("webBible.configureProvider", [providerId, runtimeConfigOrNull]);
    },
    async purgeCache() {
      // An absent process has no cache. Starting a session would seed it again.
      if (webBibleRpcClient?.child === null) return { purged: true };
      if (!webBibleRpcClient?.isAvailable?.()) return { purged: false };
      return webBibleRpcClient.call("webBible.purgeCache", [providerId], { skipSeed: true });
    },
    async reportUsage(event) {
      return webBibleRpcClient.call("bible.reportUsage", [event]);
    },
    async call(method, params = []) {
      return webBibleRpcClient.call(method, params);
    },
    close() {
      // Lifecycle owned by webBibleRpcClient across all web providers.
    },
  };
}

export class BibleService {
  constructor({
    bibleRpcClient,
    webBibleRpcClient = null,
    getWebBibleGrant,
    readSettings = () => ({}),
    writeSettings = async () => {},
    safeStorage = null,
    openExternal = async () => {},
    onProvidersChanged = () => {},
    onCachePurge = async () => {},
    logPurge = async () => {},
    platform = process.platform,
  }) {
    this.bibleRpcClient = bibleRpcClient;
    this.webBibleRpcClient = webBibleRpcClient;
    this.getWebBibleGrant = getWebBibleGrant;
    this.readSettings = readSettings;
    this.writeSettings = writeSettings;
    this.safeStorage = safeStorage;
    this.openExternal = openExternal;
    this.onProvidersChanged = onProvidersChanged;
    this.onCachePurge = onCachePurge;
    this.logPurge = logPurge;
    this.purgeGeneration = 0;
    this.purgeRevision = null;
    this.purgeDeadline = 0;
    this.platform = platform;
    this.providers = new Map();
    this.allowedAttributionUrls = new Map();
    this.connectionErrors = new Map();
    this.retryAfter = new Map();
    this.credentialGeneration = 0;
    this.accountGeneration = 0;
    this.providerOperation = Promise.resolve();
    this.settingsOperation = Promise.resolve();
    this.webVersionsCache = new Map();
    this.webVersionsRefresh = null;
    this.webVersionsRefreshToken = 0;

    if (this.webBibleRpcClient && !this.webBibleRpcClient.onSessionStart) {
      this.webBibleRpcClient.onSessionStart = (rawCall) => this.seedWebProviders(rawCall);
    }

    if (bibleRpcClient) {
      this.registerProvider(createLocalBibleProvider(bibleRpcClient));
    }
    if (webBibleRpcClient) {
      this.registerProvider(
        createSidecarWebBibleProvider({
          providerId: API_BIBLE_PROVIDER_ID,
          webBibleRpcClient,
        }),
      );
    }
  }

  registerProvider(provider) {
    if (!provider?.id) throw new TypeError("Bible provider requires an id");
    if (provider.kind === "web") registerKnownWebBibleProviderId(provider.id);
    this.providers.set(provider.id, provider);
    return this;
  }

  readStoredWebSettings() {
    const all = this.readSettings() || {};
    const raw = all[WEB_BIBLE_SETTINGS_KEY];
    return raw && typeof raw === "object" ? raw : {};
  }

  async ensureDeviceId() {
    return this.serializeSettingsOperation(async () => {
      const current = this.readStoredWebSettings();
      if (typeof current.deviceId === "string" && UUID_PATTERN.test(current.deviceId)) {
        return current.deviceId.toLowerCase();
      }
      const deviceId = randomUUID().toLowerCase();
      await this.writeSettings({
        [WEB_BIBLE_SETTINGS_KEY]: {
          ...current,
          deviceId,
          providers: current.providers && typeof current.providers === "object" ? current.providers : {},
        },
      });
      return deviceId;
    });
  }

  isSecureStorageAvailable() {
    if (!this.safeStorage) return false;
    try {
      const available =
        typeof this.safeStorage.isEncryptionAvailable === "function"
          ? this.safeStorage.isEncryptionAvailable()
          : false;
      if (!available) return false;
      if (
        this.platform === "linux" &&
        typeof this.safeStorage.getSelectedStorageBackend === "function" &&
        this.safeStorage.getSelectedStorageBackend() === "basic_text"
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  decryptSecretObject(encoded) {
    if (!this.isSecureStorageAvailable()) {
      throw new Error("Unlock the OS keyring to migrate previously saved Web Bible credentials.");
    }
    const plain = this.safeStorage.decryptString(Buffer.from(encoded, "base64"));
    return JSON.parse(plain);
  }

  async seedWebProviders(rawCall) {
    await this.serializeProviderOperation(async () => {
      for (const provider of this.providers.values()) {
        if (!provider.nativeCredentials || this.readStoredWebSettings().providers?.[provider.id]?.disabled) continue;
        await this.connectWebProvider(provider, {}, { rawCall }).catch(() => {});
      }
    });
  }

  serializeProviderOperation(operation) {
    const task = this.providerOperation.then(operation);
    this.providerOperation = task.catch(() => {});
    return task;
  }

  serializeSettingsOperation(operation) {
    const task = this.settingsOperation.then(operation);
    this.settingsOperation = task.catch(() => {});
    return task;
  }

  async saveProviderRecord(providerId, record) {
    return this.serializeSettingsOperation(async () => {
      const stored = this.readStoredWebSettings();
      await this.writeSettings({
        [WEB_BIBLE_SETTINGS_KEY]: {
          ...stored,
          providers: { ...stored.providers, [providerId]: record },
        },
      });
    });
  }

  async authorizeWebBible(origin, invoke) {
    const generation = this.purgeGeneration;
    const account = this.accountGeneration;
    const { token } = await this.getWebBibleGrant(origin);
    if (account !== this.accountGeneration || generation !== this.purgeGeneration || this.closed) {
      throw new Error("Web Bible cache was cleared.");
    }
    await invoke("webBible.setAccess", [API_BIBLE_PROVIDER_ID, token]);
    if (account !== this.accountGeneration || this.closed) throw new Error("Web Bible account changed.");
  }

  async accountChanged(hasAccess) {
    if (hasAccess && this.connectionErrors.has(API_BIBLE_PROVIDER_ID)) {
      // A signed-out startup may have found saved device metadata without
      // ever configuring the provider. Seed the next process on sign-in.
      this.webBibleRpcClient.stop();
    }
    if (!hasAccess) {
      // Discard in-flight reads, the short-lived grant and all cached Scripture.
      this.accountGeneration++;
      this.webBibleRpcClient.stop();
      if (this.purgeDeadline) await this.purgeProviderCache(API_BIBLE_PROVIDER_ID, "account");
    }
    this.webVersionsRefreshToken += 1;
    this.webVersionsRefresh = null;
    this.clearWebVersionsCache(API_BIBLE_PROVIDER_ID);
    this.connectionErrors.delete(API_BIBLE_PROVIDER_ID);
    this.retryAfter.delete(API_BIBLE_PROVIDER_ID);
    this.onProvidersChanged();
  }

  async connectWebProvider(provider, input, { rawCall, rejectedDeviceId } = {}) {
    const invoke = rawCall || ((method, params) => this.webBibleRpcClient.call(method, params, { skipSeed: true }));
    const account = this.accountGeneration;
    try {
      // The local ID scopes keyring entries; the server-issued ID identifies API requests.
      const localId = await this.ensureDeviceId();
      const record = this.readStoredWebSettings().providers?.[provider.id] || {};
      // The provider owns the endpoint. Older settings and IPC calls may still include an origin.
      const origin = provider.defaultOrigin;
      await this.authorizeWebBible(origin, invoke);
      const saved = record.encrypted
        ? this.decryptSecretObject(record.encrypted)
        : await invoke("webBible.credentials.get", [provider.id, localId]);
      let token = typeof input.token === "string" ? input.token.trim() : "";
      const suppliedToken = Boolean(token);
      if (!token && saved?.origin === origin) token = saved.token;
      const signed = signedTokenMetadata(token);
      if (signed && signed.deviceId === rejectedDeviceId) token = "";
      let deviceId = signed?.deviceId || record.deviceId || localId;
      let expiresAt = signed?.expiresAt || 0;
      let changed = suppliedToken || Boolean(record.encrypted);
      let enrolled;

      if (!token || (expiresAt && expiresAt <= Date.now() + 5 * 60_000)) {
        const renewal = token && expiresAt > Date.now() ? { token, deviceId } : {};
        try {
          enrolled = await invoke("webBible.enrollProvider", [provider.id, { origin, ...renewal }]);
        } catch (error) {
          if (error.code !== -32001 || !renewal.token) throw error;
          enrolled = await invoke("webBible.enrollProvider", [provider.id, { origin }]);
        }
        token = enrolled.token;
        deviceId = enrolled.deviceId;
        expiresAt = enrolled.expiresAt;
        changed = true;
      }
      if (!TOKEN_PATTERN.test(token) || !UUID_PATTERN.test(deviceId)) {
        throw new Error("Invalid Web Bible device credentials.");
      }
      // Preserve enrolled credentials even if translations are not enabled yet.
      let status;
      if (suppliedToken) status = await provider.configure({ origin, token, deviceId }, invoke);
      if (changed) await invoke("webBible.credentials.set", [provider.id, localId, { origin, token }]);
      await this.saveProviderRecord(provider.id, { keyring: true, deviceId, expiresAt });
      if (!suppliedToken) {
        try {
          status = await provider.configure({ origin, token, deviceId }, invoke);
        } catch (error) {
          if (error.code !== -32001 || !signed || enrolled) throw error;
          // Replace a rejected saved token once, including after a country change.
          enrolled = await invoke("webBible.enrollProvider", [provider.id, { origin }]);
          await invoke("webBible.credentials.set", [provider.id, localId, { origin, token: enrolled.token }]);
          await this.saveProviderRecord(provider.id, {
            keyring: true, deviceId: enrolled.deviceId, expiresAt: enrolled.expiresAt,
          });
          status = await provider.configure({ origin, token: enrolled.token, deviceId: enrolled.deviceId }, invoke);
        }
      }
      if (provider.id === API_BIBLE_PROVIDER_ID) {
        this.purgeRevision ??= status?.purgeRevision;
        this.watchWebCache();
      }
      this.credentialGeneration += 1;
      this.connectionErrors.delete(provider.id);
      this.retryAfter.delete(provider.id);
      if (provider.nativeCredentials) {
        const loaded = await invoke("bible.getVersions", [provider.id]).catch(() => null);
        if (
          Array.isArray(loaded) &&
          !this.closed &&
          account === this.accountGeneration &&
          !this.purging &&
          !this.purgeRetry
        ) {
          this.setCachedWebVersions(provider.id, loaded.filter((v) => v?.provider === provider.id));
        }
      }
    } catch (error) {
      if (this.closed || account !== this.accountGeneration) throw error;
      if (error.code === -32004 || error.code === -32005) {
        await this.dropDeviceAccess(provider, invoke, error);
        throw error;
      }
      this.connectionErrors.set(provider.id, error?.message || "Could not connect to Web Bible.");
      this.retryAfter.set(provider.id, Date.now() + 60_000);
      this.clearWebVersionsCache(provider.id);
      await provider.configure(null, invoke).catch(() => {});
      throw error;
    }
  }

  // Called inside the provider queue, including during startup and renewal.
  // A full plan can recover with the saved credential. Removal revokes it.
  async dropDeviceAccess(provider, invoke, error = null) {
    const removed = error?.code !== -32005;
    const current = this.readStoredWebSettings().providers?.[provider.id];
    this.credentialGeneration++;
    this.clearWebVersionsCache(provider.id);
    if (error) this.connectionErrors.set(provider.id, error.message);
    else this.connectionErrors.delete(provider.id);
    if (removed) this.retryAfter.delete(provider.id);
    else this.retryAfter.set(provider.id, Date.now() + 60_000);

    // Disconnect already clears the sidecar cache. Start blanking displays
    // immediately, without queuing a second mutation behind this one.
    const disconnect = provider.configure(null, invoke);
    if (provider.id === API_BIBLE_PROVIDER_ID && this.purgeDeadline && !this.purging) {
      await this.purgeProviderCache(provider.id, removed ? "removed" : "seat-limit", { disconnect })
        .catch(() => {});
    } else {
      await disconnect.catch(() => this.webBibleRpcClient.stop());
    }
    if (removed && !current?.disabled) {
      const localId = await this.ensureDeviceId();
      await invoke("webBible.credentials.delete", [provider.id, localId]).catch(() => {
        this.connectionErrors.set(provider.id, "Computer removed. Could not delete the saved Web Bible credential.");
      });
      await this.saveProviderRecord(provider.id, { disabled: true });
    }
    this.onProvidersChanged();
  }

  async prepareWebProviders() {
    if (!this.webBibleRpcClient?.isAvailable?.()) return;
    await this.webBibleRpcClient.ready();
    await this.serializeProviderOperation(async () => {
      for (const provider of this.providers.values()) {
        const record = this.readStoredWebSettings().providers?.[provider.id];
        if (!provider.nativeCredentials || record?.disabled) continue;
        if ((this.retryAfter.get(provider.id) || 0) > Date.now()) continue;
        if (!record?.keyring || this.connectionErrors.has(provider.id) ||
            (record.expiresAt && record.expiresAt <= Date.now() + 5 * 60_000)) {
          await this.connectWebProvider(provider, {}).catch(() => {});
        }
      }
    });
  }

  async withCredentialRecovery(provider, request, afterRecovery = request, reporting = false) {
    if (!provider.nativeCredentials) return request();
    const record = this.readStoredWebSettings().providers?.[provider.id];
    const generation = this.purgeGeneration;
    const credentialGeneration = this.credentialGeneration;
    const account = this.accountGeneration;
    try {
      if (!reporting) {
        await this.authorizeWebBible(provider.defaultOrigin,
          (method, params) => this.webBibleRpcClient.call(method, params));
        if (generation !== this.purgeGeneration) throw new Error("Web Bible cache was cleared.");
      }
      return await request();
    } catch (error) {
      if (this.closed || account !== this.accountGeneration) throw error;
      if ([-32002, -32003].includes(error.code) && this.purgeDeadline) await this.accountChanged(false);
      if (error.code === -32004 || error.code === -32005) {
        await this.serializeProviderOperation(async () => {
          // Multiple reads can fail on one credential while a reconnect is in flight.
          if (this.closed || account !== this.accountGeneration || credentialGeneration !== this.credentialGeneration) return;
          const invoke = (method, params) => this.webBibleRpcClient.call(method, params, { skipSeed: true });
          await this.dropDeviceAccess(provider, invoke, error);
        });
        throw error;
      }
      if (error.code !== -32001 || !afterRecovery) throw error;
      // The replacement credential can have a different territorial catalog.
      this.clearWebVersionsCache(provider.id);
      if (!record?.expiresAt) throw error;
      await this.serializeProviderOperation(async () => {
        const current = this.readStoredWebSettings().providers?.[provider.id];
        if (this.closed || account !== this.accountGeneration || generation !== this.purgeGeneration || !current?.expiresAt ||
            this.connectionErrors.has(provider.id)) throw error;
        // Concurrent reads can all receive a 401 for the same credential generation.
        if (this.credentialGeneration === credentialGeneration) {
          await this.connectWebProvider(provider, {}, { rejectedDeviceId: record.deviceId });
        }
      });
      if (generation !== this.purgeGeneration) throw new Error("Web Bible cache was cleared.");
      return this.withCredentialRecovery(provider, afterRecovery, null, reporting);
    }
  }

  forgetAttributionUrls(providerId) {
    for (const key of this.allowedAttributionUrls.keys()) {
      if (parseBibleProviderVersion(key).providerId === providerId) this.allowedAttributionUrls.delete(key);
    }
  }

  addVersionAttributionUrls(versions) {
    for (const entry of versions) {
      if (!entry || typeof entry !== "object") continue;
      const key = String(entry.abbreviation || "").trim();
      if (!key) continue;
      const urls = new Set();
      for (const candidate of [
        entry.infoUrl,
        entry.attribution?.infoUrl,
        entry.attribution?.apiBibleUrl,
      ]) {
        const safeUrl = isSafeHttpsAttributionUrl(candidate);
        if (safeUrl) {
          urls.add(safeUrl);
        }
      }
      if (entry.source === "api.bible" || entry.provider === API_BIBLE_PROVIDER_ID) {
        urls.add("https://api.bible");
      }
      if (urls.size > 0) {
        this.allowedAttributionUrls.set(key, urls);
      }
    }
  }

  rememberVersionAttributionUrls(versions) {
    this.allowedAttributionUrls.clear();
    this.addVersionAttributionUrls(versions);
  }

  setCachedWebVersions(providerId, versions) {
    const list = Array.isArray(versions) ? versions : [];
    this.webVersionsCache.set(providerId, {
      versions: list,
      expiresAt: Date.now() + WEB_VERSIONS_CACHE_TTL_MS,
    });
    this.forgetAttributionUrls(providerId);
    this.addVersionAttributionUrls(list);
    if (providerId === API_BIBLE_PROVIDER_ID && list.length > 0) {
      this.watchWebCache();
    }
  }

  clearWebVersionsCache(providerId = null) {
    if (providerId) {
      this.webVersionsCache.delete(providerId);
      this.forgetAttributionUrls(providerId);
      return;
    }
    const ids = new Set(this.webVersionsCache.keys());
    for (const provider of this.providers.values()) {
      if (provider.kind === "web") ids.add(provider.id);
    }
    this.webVersionsCache.clear();
    for (const id of ids) this.forgetAttributionUrls(id);
  }

  webVersionsSignature() {
    const parts = [];
    for (const provider of this.providers.values()) {
      if (provider.kind !== "web") continue;
      const cached = this.webVersionsCache.get(provider.id);
      if (!cached?.versions?.length) continue;
      const keys = cached.versions.map(versionKeyOf).filter(Boolean).sort();
      parts.push(`${provider.id}:${keys.join(",")}`);
    }
    parts.sort();
    return parts.join("|");
  }

  isWebProviderCacheFresh(provider, record, now = Date.now()) {
    if (provider.nativeCredentials && record?.disabled) return true;
    const cached = this.webVersionsCache.get(provider.id);
    if (!cached || cached.expiresAt <= now) return false;
    if (provider.nativeCredentials) {
      if (!record?.keyring) return false;
      if (this.connectionErrors.has(provider.id)) return false;
      if (record.expiresAt && record.expiresAt <= now + 5 * 60_000) return false;
    }
    return true;
  }

  needsWebVersionsRefresh(now = Date.now()) {
    if (this.closed || this.purging || this.purgeRetry) return false;
    const stored = this.readStoredWebSettings();
    const providerRecords = stored.providers && typeof stored.providers === "object" ? stored.providers : {};
    for (const provider of this.providers.values()) {
      if (provider.kind !== "web") continue;
      const record = providerRecords[provider.id];
      if (provider.nativeCredentials) {
        if (!this.webBibleRpcClient?.isAvailable?.()) continue;
        if (record?.disabled) continue;
        if ((this.retryAfter.get(provider.id) || 0) > now) continue;
      }
      if (!this.isWebProviderCacheFresh(provider, record, now)) {
        return true;
      }
    }
    return false;
  }

  async waitForWebVersions() {
    return this.webVersionsRefresh ? await this.webVersionsRefresh : false;
  }

  refreshWebVersions({ force = false } = {}) {
    if (this.closed || this.purging || this.purgeRetry) return Promise.resolve(false);
    if (this.webVersionsRefresh && !force) return this.webVersionsRefresh;
    if (!force && !this.needsWebVersionsRefresh()) return Promise.resolve(false);

    const generation = this.purgeGeneration;
    const account = this.accountGeneration;
    const token = ++this.webVersionsRefreshToken;
    const beforeSig = this.webVersionsSignature();
    const isCurrent = () =>
      !this.closed &&
      generation === this.purgeGeneration &&
      account === this.accountGeneration &&
      token === this.webVersionsRefreshToken &&
      !this.purging &&
      !this.purgeRetry;

    let task;
    task = (async () => {
      await this.prepareWebProviders().catch(() => {});
      if (!isCurrent()) return false;
      const stored = this.readStoredWebSettings();
      const providerRecords = stored.providers && typeof stored.providers === "object" ? stored.providers : {};
      const now = Date.now();

      await Promise.all(
        [...this.providers.values()]
          .filter((p) => p.kind === "web")
          .map(async (provider) => {
            const record = providerRecords[provider.id];
            const isConfigured = Boolean(record?.keyring || record?.encrypted);
            if (provider.nativeCredentials && (record?.disabled || !isConfigured)) {
              if (isCurrent()) this.clearWebVersionsCache(provider.id);
              return;
            }
            if (!force && provider.nativeCredentials && this.isWebProviderCacheFresh(provider, record, now)) {
              return;
            }
            try {
              const list = await this.withCredentialRecovery(provider, () => provider.getVersions({ isConfigured }));
              if (!isCurrent()) return;
              this.setCachedWebVersions(provider.id, Array.isArray(list) ? list : []);
              this.retryAfter.delete(provider.id);
            } catch (err) {
              console.warn(`[bible-service] Failed to load versions from ${provider.id}:`, err?.message || err);
              if (!isCurrent()) return;
              this.clearWebVersionsCache(provider.id);
              if (provider.nativeCredentials && !this.readStoredWebSettings().providers?.[provider.id]?.disabled) {
                this.retryAfter.set(provider.id, Date.now() + 60_000);
              }
            }
          }),
      );

      if (!isCurrent()) return false;
      if (this.webVersionsSignature() !== beforeSig) {
        this.onProvidersChanged();
        return true;
      }
      return false;
    })().finally(() => {
      if (this.webVersionsRefresh === task) {
        this.webVersionsRefresh = null;
      }
    });

    this.webVersionsRefresh = task;
    return task;
  }

  readDisabledVersionSet() {
    const raw = this.readStoredWebSettings().disabledVersions;
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.map((entry) => String(entry || "").trim()).filter(Boolean));
  }

  effectiveEnabledVersions(all, disabledSet) {
    if (!disabledSet || disabledSet.size === 0 || all.length === 0) return all;
    const enabled = all.filter((entry) => !disabledSet.has(versionKeyOf(entry)));
    if (enabled.length > 0) return enabled;
    const kjvFallback = all.find((entry) => versionKeyOf(entry).toUpperCase() === "KJV");
    return [kjvFallback ?? all[0]];
  }

  async collectAllVersions({ waitForWeb = false } = {}) {
    const generation = this.purgeGeneration;
    const localProvider = this.providers.get(LOCAL_BIBLE_PROVIDER_ID);
    const localVersions = localProvider ? await localProvider.getVersions() : [];
    if (this.purging || this.purgeRetry || generation !== this.purgeGeneration) {
      this.rememberVersionAttributionUrls(localVersions);
      return localVersions;
    }

    const refresh = this.refreshWebVersions({ force: waitForWeb });
    if (waitForWeb) {
      await refresh.catch(() => {});
    } else {
      refresh.catch(() => {});
    }

    if (generation !== this.purgeGeneration || this.purging || this.purgeRetry) {
      this.rememberVersionAttributionUrls(localVersions);
      return localVersions;
    }

    const stored = this.readStoredWebSettings();
    const providerRecords = stored.providers && typeof stored.providers === "object" ? stored.providers : {};
    const combined = [...localVersions];
    const seenKeys = new Set(localVersions.map(versionKeyOf));
    for (const provider of this.providers.values()) {
      if (provider.kind !== "web") continue;
      if (provider.nativeCredentials && providerRecords[provider.id]?.disabled) continue;
      const cached = this.webVersionsCache.get(provider.id);
      if (!cached?.versions?.length) continue;
      for (const version of cached.versions) {
        const key = versionKeyOf(version);
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        combined.push(version);
        if (version.provider === API_BIBLE_PROVIDER_ID) this.watchWebCache();
      }
    }
    this.rememberVersionAttributionUrls(combined);
    return combined;
  }

  async getVersions() {
    return this.effectiveEnabledVersions(await this.collectAllVersions(), this.readDisabledVersionSet());
  }

  async listVersions() {
    const all = await this.collectAllVersions();
    const disabled = this.readDisabledVersionSet();
    const activeKeys = new Set(this.effectiveEnabledVersions(all, disabled).map(versionKeyOf));
    const versions = all
      .map((entry) => {
        const key = versionKeyOf(entry);
        if (!key) return null;
        return {
          ...(typeof entry === "string" ? { abbreviation: entry, version: entry } : entry),
          key,
          enabled: activeKeys.has(key),
        };
      })
      .filter(Boolean);
    return {
      versions,
      disabledVersions: [...disabled],
      webLoading: Boolean(this.webVersionsRefresh),
    };
  }

  async setVersionsEnabled(payload) {
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid Bible translation visibility update.");
    }
    const all = await this.collectAllVersions();
    const allKeys = all.map(versionKeyOf).filter(Boolean);
    // Visibility and credentials share one settings record, serialized on the
    // dedicated settings queue so slow Web Bible network I/O never blocks local toggles.
    const keptFallbackVersion = await this.serializeSettingsOperation(() => this.saveVersionVisibility(payload, allKeys));
    this.onProvidersChanged();
    const result = await this.listVersions();
    return keptFallbackVersion ? { ...result, keptFallbackVersion } : result;
  }

  async saveVersionVisibility(payload, allKeys) {
    const nextDisabled = new Set(this.readDisabledVersionSet());

    if (Array.isArray(payload.disabledVersions)) {
      nextDisabled.clear();
      for (const entry of payload.disabledVersions) {
        const key = String(entry || "").trim();
        if (key) nextDisabled.add(key);
      }
    } else if (Array.isArray(payload.versions) && typeof payload.enabled === "boolean") {
      const targetKeys = payload.versions.map((v) => String(v || "").trim()).filter(Boolean);
      for (const key of targetKeys) {
        if (payload.enabled) nextDisabled.delete(key);
        else nextDisabled.add(key);
      }
    } else {
      throw new Error("Invalid Bible translation visibility update.");
    }

    let keptFallbackVersion = "";
    if (allKeys.length > 0 && allKeys.every((key) => nextDisabled.has(key))) {
      if (payload.allowFallback === true || Array.isArray(payload.disabledVersions)) {
        const requestedKeep = typeof payload.keepVersion === "string" ? payload.keepVersion.trim() : "";
        const kjvKey = allKeys.find((key) => key.toUpperCase() === "KJV");
        const fallbackKey = (requestedKeep && allKeys.includes(requestedKeep) ? requestedKeep : "") ||
          kjvKey ||
          allKeys[0];
        nextDisabled.delete(fallbackKey);
        keptFallbackVersion = fallbackKey;
      } else {
        throw new Error("At least one Bible translation must stay enabled.");
      }
    }

    const stored = this.readStoredWebSettings();
    await this.writeSettings({
      [WEB_BIBLE_SETTINGS_KEY]: {
        ...stored,
        disabledVersions: [...nextDisabled].sort(),
      },
    });
    return keptFallbackVersion;
  }

  async listProviders() {
    await this.prepareWebProviders().catch(() => {});
    const deviceId = await this.ensureDeviceId();
    const stored = this.readStoredWebSettings();
    const providerRecords = stored.providers && typeof stored.providers === "object" ? stored.providers : {};

    const statuses = [];
    for (const provider of this.providers.values()) {
      const record = providerRecords[provider.id];
      const isConfigured = Boolean(record?.keyring || record?.encrypted);
      try {
        statuses.push(
          { ...await provider.status({
            deviceId: record?.deviceId || deviceId,
            isConfigured,
          }),
            disabled: Boolean(record?.disabled),
            ...(this.connectionErrors.has(provider.id) ? { lastError: this.connectionErrors.get(provider.id) } : {}),
          },
        );
      } catch (err) {
        statuses.push({
          providerId: provider.id,
          kind: provider.kind,
          displayName: provider.displayName,
          defaultOrigin: provider.defaultOrigin || DEFAULT_EMS_BIBLE_WORKER_ORIGIN,
          origin: provider.defaultOrigin || DEFAULT_EMS_BIBLE_WORKER_ORIGIN,
          deviceId,
          connected: false,
          configured: isConfigured,
          disabled: Boolean(record?.disabled),
          lastError: err?.message || "Could not read provider status.",
        });
      }
    }
    return {
      deviceId,
      defaultOrigin: DEFAULT_EMS_BIBLE_WORKER_ORIGIN,
      providers: statuses,
    };
  }

  async configureProvider(providerId, input) {
    const provider = this.providers.get(providerId);
    if (!provider || provider.kind !== "web") {
      throw new Error(`Unknown web Bible provider: ${providerId}`);
    }
    if (input !== null && (!input || typeof input !== "object")) {
      throw new Error("Invalid Web Bible configuration.");
    }
    // Finish startup outside the mutation queue to avoid a seed/mutation deadlock.
    await this.webBibleRpcClient.ready();
    this.webVersionsRefreshToken += 1;
    this.webVersionsRefresh = null;
    await this.serializeProviderOperation(async () => {
      if (input === null) {
        const localId = await this.ensureDeviceId();
        await this.webBibleRpcClient.call("webBible.credentials.delete", [providerId, localId], { skipSeed: true });
        await provider.configure(null);
        await this.saveProviderRecord(providerId, { disabled: true });
        this.credentialGeneration++;
        this.clearWebVersionsCache(providerId);
        this.connectionErrors.delete(providerId);
        this.retryAfter.delete(providerId);
      } else {
        await this.connectWebProvider(provider, input);
      }
    });
    if (input === null && providerId === API_BIBLE_PROVIDER_ID) {
      await this.purgeProviderCache(providerId, "disconnect");
    }
    this.onProvidersChanged();
    return this.listProviders();
  }

  async listAccountDevices(providerId = API_BIBLE_PROVIDER_ID) {
    return this.manageAccountDevices(providerId);
  }

  async removeAccountDevice(providerId = API_BIBLE_PROVIDER_ID, deviceId) {
    const targetId = typeof deviceId === "string" ? deviceId.trim().toLowerCase() : "";
    if (!UUID_PATTERN.test(targetId)) throw new Error("Invalid EMS device ID.");
    return this.manageAccountDevices(providerId, targetId);
  }

  async manageAccountDevices(providerId, targetId = null) {
    const provider = this.providers.get(providerId);
    if (!provider || provider.kind !== "web" || !provider.nativeCredentials) {
      throw new Error(`Unknown web Bible provider: ${providerId}`);
    }
    if (!this.webBibleRpcClient?.isAvailable?.()) {
      throw new Error("Web Bible sidecar binary is not built.");
    }
    const account = this.accountGeneration;
    // Startup seeds providers through the same queue. Wait for it outside.
    await this.webBibleRpcClient.ready();
    return this.serializeProviderOperation(async () => {
      if (this.closed || account !== this.accountGeneration) throw new Error("Web Bible account changed.");
      const invoke = (method, params) => this.webBibleRpcClient.call(method, params, { skipSeed: true });
      const origin = provider.defaultOrigin;
      await this.authorizeWebBible(origin, invoke);
      const result = targetId
        ? await invoke("webBible.removeDevice", [provider.id, origin, targetId])
        : await invoke("webBible.listDevices", [provider.id, origin]);
      if (this.closed || account !== this.accountGeneration) throw new Error("Web Bible account changed.");
      if (targetId && result?.removedCurrent === true) {
        await this.dropDeviceAccess(provider, invoke);
      } else if (targetId) {
        // A seat may have opened. Keep the failure marker so a disconnected
        // provider with saved credentials gets probed on the next refresh.
        this.retryAfter.delete(provider.id);
        this.onProvidersChanged();
      }
      return result;
    });
  }

  // The first delivery starts a fixed window. Cache hits, health checks and
  // credential renewals must never prolong already projected Scripture.
  watchWebCache() {
    if (this.purgeDeadline || this.purging || this.purgeRetry || this.closed) return;
    this.purgeDeadline = Date.now() + MAX_RESIDENCE_MS;
    this.purgeTimer = setInterval(() => this.checkWebCache(), PURGE_CHECK_MS);
    this.purgeTimer.unref();
  }

  async checkWebCache() {
    if (!this.purgeDeadline || this.closed) return;
    const generation = this.purgeGeneration;
    let reason = "expiry";
    if (Date.now() < this.purgeDeadline) {
      try {
        const origin = this.providers.get(API_BIBLE_PROVIDER_ID).defaultOrigin;
        try {
          await this.getWebBibleGrant(origin);
        } catch (error) {
          if ([-32002, -32003].includes(error.code)) {
            if (generation === this.purgeGeneration) await this.accountChanged(false);
            return;
          }
          // A temporary account outage must not prevent a takedown check.
        }
        const res = await fetch(origin + "/v1/health", {
          cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (generation !== this.purgeGeneration || this.closed || !data.ok ||
            !/^[a-f0-9]{64}$/.test(data.purgeRevision)) return;
        if (!data.disabled && data.purgeRevision === this.purgeRevision) return;
        this.purgeRevision = data.purgeRevision;
        reason = data.disabled ? "termination" : "revision";
      } catch {
        return; // An outage cannot move the fixed deadline.
      }
    }
    await this.purgeProviderCache(API_BIBLE_PROVIDER_ID, reason).catch(() => {
      console.error("[bible-service] Web Bible purge incomplete. Check the removal log.");
    });
  }

  async purgeProviderCache(providerId = API_BIBLE_PROVIDER_ID, reason = "operator", { disconnect } = {}) {
    const targets = [...this.providers.values()].filter(p => p.kind === "web" && (!providerId || p.id === providerId));
    if (!targets.length) {
      throw new Error(`Unknown web Bible provider: ${providerId}`);
    }
    if (this.purging) return this.purging;
    const api = targets.some(p => p.id === API_BIBLE_PROVIDER_ID);
    if (api) {
      clearInterval(this.purgeTimer);
      clearTimeout(this.purgeRetry);
      this.purgeRetry = null;
      this.purgeDeadline = 0;
    }
    this.purgeGeneration++;
    this.webVersionsRefreshToken += 1;
    this.webVersionsRefresh = null;
    for (const provider of targets) this.clearWebVersionsCache(provider.id);
    const startedAt = new Date().toISOString();
    // Never wait for the sidecar (possibly stalled on network I/O) to blank displays.
    this.purging = Promise.allSettled([
      ...targets.map(async provider => {
        if (disconnect && provider.id === providerId) return disconnect;
        // Finish any credential refresh before clearing the catalog it loaded.
        const result = provider.nativeCredentials
          ? await this.serializeProviderOperation(() => provider.purgeCache())
          : await provider.purgeCache?.();
        if (!result?.purged) throw new Error("Sidecar purge unconfirmed");
      }),
      ...(api ? [Promise.resolve().then(() => this.onCachePurge())] : []),
    ]).then(async results => {
      const sidecar = results.slice(0, targets.length).every(r => r.status === "fulfilled");
      if (!sidecar) this.webBibleRpcClient?.stop?.();
      const reply = api ? results.at(-1) : null;
      const confirmed = surface => !api || (reply.status === "fulfilled" && reply.value?.[surface] === true);
      const operator = confirmed("operator"), remote = confirmed("remote"), live = confirmed("live");
      const complete = sidecar && operator && remote && live;
      if (api && !complete && !this.closed) {
        // Keep web reads locked until the failed cleanup has been retried.
        this.purgeRetry = setTimeout(() => {
          this.purgeProviderCache(API_BIBLE_PROVIDER_ID, "retry").catch(() => {
            console.error("[bible-service] Web Bible purge retry incomplete.");
          });
        }, 60_000);
        this.purgeRetry.unref();
      }
      await this.logPurge({ startedAt, finishedAt: new Date().toISOString(), reason, sidecar, operator, remote, live });
      if (!complete) throw new Error("Web Bible purge incomplete. Check the removal log.");
      return { purged: true };
    }).finally(() => { this.purging = null; });
    return this.purging;
  }

  async reportUsage(payload) {
    if (!payload || typeof payload !== "object") return { accepted: false };
    const viewId = typeof payload.viewId === "string" ? payload.viewId.trim() : "";
    if (!viewId) return { accepted: false };
    const version = typeof payload.version === "string" ? payload.version.trim() : "";
    const parsed = parseBibleProviderVersion(version);
    if (!parsed.isWeb) return { accepted: false };
    const provider = this.providers.get(parsed.providerId);
    if (!provider || typeof provider.reportUsage !== "function" || this.purging || this.purgeRetry) {
      return { accepted: false };
    }
    // Reconnect for subsequent reads, but never replay a device-bound receipt.
    return this.withCredentialRecovery(provider, () => provider.reportUsage({
      version,
      viewId,
      displayKind: typeof payload.displayKind === "string" ? payload.displayKind.slice(0, 32) : "live",
      reference: typeof payload.reference === "string" ? payload.reference.slice(0, 160) : "",
    }), () => ({ accepted: false }), true);
  }

  async openAttributionUrl(version, rawUrl) {
    const url = isSafeHttpsAttributionUrl(rawUrl);
    if (!url) {
      throw new Error("Invalid attribution URL.");
    }
    const versionKey = typeof version === "string" ? version.trim() : "";
    if (!this.allowedAttributionUrls.has(versionKey)) {
      await this.collectAllVersions({ waitForWeb: parseBibleProviderVersion(versionKey).isWeb }).catch(() => []);
    }
    const allowedForVersion = this.allowedAttributionUrls.get(versionKey);
    const allowedAnywhere =
      url === "https://api.bible" ||
      url === "https://api.bible/" ||
      Boolean(allowedForVersion?.has(url)) ||
      [...this.allowedAttributionUrls.values()].some((set) => set.has(url));
    if (!allowedAnywhere) {
      throw new Error("Attribution URL does not match any active Bible translation.");
    }
    await this.openExternal(url);
    return { opened: true };
  }

  resolveProviderForVersion(version) {
    const parsed = parseBibleProviderVersion(version);
    const provider = this.providers.get(parsed.providerId);
    if (!provider) {
      throw new Error(`Bible provider unavailable: ${parsed.providerId}`);
    }
    return { provider, parsed };
  }

  async callVersionProvider(version, method, params) {
    const { provider } = this.resolveProviderForVersion(version);
    if (provider.nativeCredentials) {
      const generation = this.purgeGeneration;
      await this.prepareWebProviders();
      // A read waiting for enrollment must not repopulate a freshly purged sidecar.
      if (generation !== this.purgeGeneration) throw new Error("Web Bible cache was cleared.");
      return this.withCredentialRecovery(provider, () => provider.call(method, params));
    }
    return provider.call(method, params);
  }

  async handleRpc(method, params = [], options = {}) {
    if (this.purgeDeadline && Date.now() >= this.purgeDeadline) await this.checkWebCache();
    const webRead = READ_RPC_METHODS.has(method) && Array.isArray(params) &&
      parseBibleProviderVersion(params[0]).providerId === API_BIBLE_PROVIDER_ID;
    if (!webRead) return this.dispatchRpc(method, params, options);
    if (this.purging || this.purgeRetry) throw new Error("Web Bible cache is being cleared.");
    const generation = this.purgeGeneration;
    const result = await this.dispatchRpc(method, params, options);
    if (generation !== this.purgeGeneration) throw new Error("Web Bible cache was cleared.");
    this.watchWebCache();
    return result;
  }

  async dispatchRpc(method, params, { isPrivilegedSender = false }) {
    if (typeof method !== "string" || (!READ_RPC_METHODS.has(method) && !CONTROL_RPC_METHODS.has(method))) {
      throw new Error("Invalid Bible RPC method");
    }
    if (!Array.isArray(params)) {
      throw new Error("Invalid Bible RPC params");
    }
    if (CONTROL_RPC_METHODS.has(method) && !isPrivilegedSender) {
      throw new Error("Bible provider management requires the operator window");
    }

    switch (method) {
      case "bible.ready":
        return this.providers.get(LOCAL_BIBLE_PROVIDER_ID)?.ready() ?? { ready: true };
      case "bible.hasEasyWorshipInstallation":
        return this.providers.get(LOCAL_BIBLE_PROVIDER_ID)?.call(method, []) ?? false;
      case "bible.getVersions":
        return this.getVersions();
      case "bible.versions.list":
        return this.listVersions();
      case "bible.versions.setEnabled":
        return this.setVersionsEnabled(params[0]);
      case "bible.providers.list":
        return this.listProviders();
      case "bible.providers.configure":
        return this.configureProvider(String(params[0] || API_BIBLE_PROVIDER_ID), params[1] ?? null);
      case "bible.providers.purgeCache":
        return this.purgeProviderCache(params[0] ? String(params[0]) : "");
      case "bible.devices.list":
        return this.listAccountDevices(String(params[0] || API_BIBLE_PROVIDER_ID));
      case "bible.devices.remove":
        return this.removeAccountDevice(String(params[0] || API_BIBLE_PROVIDER_ID), params[1]);
      case "bible.reportUsage":
        return this.reportUsage(params[0]);
      case "bible.openAttributionUrl":
        return this.openAttributionUrl(params[0], params[1]);
      case "bible.suggestReferences": {
        const version = params.length > 1 ? String(params[0] || "KJV") : "KJV";
        return this.callVersionProvider(version, method, params.length > 1 ? params : [version, params[0] ?? ""]);
      }
      case "bible.searchText": {
        const scopeVersion = String(params[0] || "*");
        if (scopeVersion === "*" || scopeVersion === "" || scopeVersion.toUpperCase() === "ALL") {
          const localProvider = this.providers.get(LOCAL_BIBLE_PROVIDER_ID);
          const disabled = this.readDisabledVersionSet();
          if (disabled.size === 0) {
            return localProvider.call(method, params);
          }
          const localVersions = await localProvider.getVersions();
          const localKeys = localVersions.map(versionKeyOf).filter(Boolean);
          let enabledLocalKeys = localKeys.filter((key) => !disabled.has(key));
          if (enabledLocalKeys.length === localKeys.length) {
            return localProvider.call(method, params);
          }
          if (enabledLocalKeys.length === 0) {
            const hasActiveWeb = (await this.getVersions()).some((v) =>
              parseBibleProviderVersion(versionKeyOf(v)).isWeb,
            );
            if (hasActiveWeb) return { results: [] };
            enabledLocalKeys = this.effectiveEnabledVersions(localVersions, disabled).map(versionKeyOf);
          }
          if (enabledLocalKeys.length === 1) {
            return localProvider.call(method, [enabledLocalKeys[0], ...params.slice(1)]);
          }
          const rawOptions = params[2];
          const requestedLimit = Number(rawOptions?.limit) > 0 ? Number(rawOptions.limit) : 40;
          const expandedParams =
            rawOptions && typeof rawOptions === "object"
              ? [params[0], params[1], { ...rawOptions, limit: Math.min(200, requestedLimit * 3) }]
              : params;
          const response = await localProvider.call(method, expandedParams);
          if (!Array.isArray(response?.results)) return response;
          const enabledSet = new Set(enabledLocalKeys);
          const filtered = response.results
            .filter((entry) => enabledSet.has(String(entry?.version || "").trim()))
            .slice(0, requestedLimit);
          return { ...response, results: filtered };
        }
        return this.callVersionProvider(scopeVersion, method, params);
      }
      default: {
        const version = String(params[0] || "KJV");
        return this.callVersionProvider(version, method, params);
      }
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.purgeTimer);
    clearTimeout(this.purgeRetry);
    for (const provider of this.providers.values()) {
      provider.close?.();
    }
    this.webBibleRpcClient?.close?.();
  }
}

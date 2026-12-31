import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createSerializedAsyncQueue } from "../shared/async-operation-ownership.mjs";
import { importThemeAsset, resolveManagedThemeAsset } from "../shared/theme-assets.mjs";
import { ThemeLibrary } from "../shared/theme-manager.mjs";
import { exportThemePack, importThemePack } from "../shared/theme-pack.mjs";
import { EMS_SAFE_DEFAULT_THEME } from "../shared/theme-resolver.mjs";

function stripThemeRuntimeAssetUrls(theme) {
  const copy = structuredClone(theme);
  for (const asset of copy.assets || []) delete asset.assetUrl;
  for (const profiles of Object.values(copy.profiles || {})) {
    for (const profile of Object.values(profiles || {})) {
      if (profile?.canvas?.background) delete profile.canvas.background.assetUrl;
      if (profile?.backdrop?.background) delete profile.backdrop.background.assetUrl;
    }
  }
  return copy;
}

async function hydrateThemeAssetUrls(library, theme) {
  const themeDir = library.themeDir(theme.id);
  const assets = await Promise.all(theme.assets.map(async asset => {
    const managedPath = await resolveManagedThemeAsset(themeDir, asset);
    return managedPath ? { ...asset, assetUrl: pathToFileURL(managedPath).href } : asset;
  }));
  return { ...theme, assets };
}

// One queue covers entire library operations, including rollback and pruning.
// Even list() can rebuild the index, and exports need a consistent asset set.
export function createThemeLibraryWorker(getContext) {
  let library;
  const queue = createSerializedAsyncQueue();
  const pendingAssets = new Map();

  async function execute(action, payload) {
    if (!library) {
      const { rootDir, drafts = [] } = (await getContext()) ?? {};
      if (!rootDir) throw new Error("Theme library root is unavailable");
      const store = new ThemeLibrary(rootDir);
      const recovering = new Map(drafts.map(draft => [
        path.resolve(store.themeDir(draft.themeId), draft.path), draft,
      ]));
      library = await store.init({
        // Only recover orphans. A save may have committed just before the
        // previous worker exited, without its reply reaching the editor.
        keepDraft(themeId, file) {
          const resolved = path.resolve(file);
          const draft = recovering.get(resolved);
          if (draft?.themeId !== themeId) return false;
          pendingAssets.set(resolved, draft);
          return true;
        },
      });
    }
    const { id, senderId } = payload;
    switch (action) {
      case "listThemes":
        return Promise.all((await library.list()).map(async item => ({
          ...item, source: "user", theme: await hydrateThemeAssetUrls(library, await library.get(item.id)),
        })));
      case "getTheme":
        return hydrateThemeAssetUrls(library, await library.get(id));
      case "saveTheme": {
        const theme = stripThemeRuntimeAssetUrls(payload.theme);
        if (theme.id === EMS_SAFE_DEFAULT_THEME.id) throw new Error("Built-in themes cannot be modified");
        const saved = await library.save(theme, {
          keepDraft(themeId, file) {
            const pending = pendingAssets.get(file);
            return pending?.themeId === themeId && pending.senderId !== senderId;
          },
        });
        // save() has pruned discarded assets. A committed asset no longer
        // belongs to a window, even if another editor made the save.
        const committed = new Set(saved.theme.assets.map(asset => asset.path));
        for (const [file, pending] of pendingAssets) {
          if (pending.themeId === theme.id && (pending.senderId === senderId || committed.has(pending.path))) {
            pendingAssets.delete(file);
          }
        }
        return { ...saved, theme: await hydrateThemeAssetUrls(library, saved.theme), source: "user" };
      }
      case "duplicateTheme":
        if (id !== EMS_SAFE_DEFAULT_THEME.id) return library.duplicate(id);
        return library.save({
          ...structuredClone(EMS_SAFE_DEFAULT_THEME),
          id: `theme_${randomUUID().replace(/-/g, "")}`,
          name: `${EMS_SAFE_DEFAULT_THEME.name} Copy`,
          baseThemeId: null,
        });
      case "deleteTheme":
        if (id === EMS_SAFE_DEFAULT_THEME.id) throw new Error("Built-in themes cannot be deleted");
        await library.delete(id);
        for (const [file, pending] of pendingAssets) {
          if (pending.themeId === id) pendingAssets.delete(file);
        }
        return { ok: true };
      case "importThemeAsset": {
        if (id === EMS_SAFE_DEFAULT_THEME.id) throw new Error("Built-in themes cannot be modified");
        const dir = library.themeDir(id);
        const asset = await importThemeAsset(payload.sourcePath, path.join(dir, "assets"), { type: "image" });
        const file = await resolveManagedThemeAsset(dir, asset);
        if (!file) throw new Error("Imported theme asset is unavailable");
        pendingAssets.set(file, { senderId, themeId: id, path: asset.path });
        return { ...asset, assetUrl: pathToFileURL(file).href };
      }
      case "discardThemeAssets":
        for (const [file, pending] of pendingAssets) {
          if (pending.senderId !== senderId) continue;
          try {
            await rm(file, { force: true });
            pendingAssets.delete(file);
          } catch (error) {
            console.error("Failed to remove discarded theme asset:", error);
          }
        }
        return { ok: true };
      case "importThemePack":
        return importThemePack(payload.filePath, library, { conflict: "copy" });
      case "exportThemePack": {
        const theme = id === EMS_SAFE_DEFAULT_THEME.id ? EMS_SAFE_DEFAULT_THEME : await library.get(id);
        await exportThemePack({
          theme, themeDir: library.themeDir(id), destination: payload.destination, app: payload.app,
        });
        return { ok: true };
      }
      default:
        throw new Error(`Unknown theme operation: ${action}`);
    }
  }

  return (action, payload = {}) => queue.run(() => execute(action, payload));
}

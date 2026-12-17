/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { isAbsolute } from "node:path";
import { stat as statFile } from "node:fs/promises";

// Only main resolves scheduled paths. The Go sidecar handles image bytes,
// including slide rendering, WebP encoding and the per-page cache.
export function createRemoteThumbnailService({
  resolveLocalPath,
  generateVideoPoster,
  posterOptions,
  stat = statFile,
  cacheLimit = 120,
}) {
  const posters = new Map();
  const inflight = new Map();
  let generation = 0;

  async function preparePoster(key, metadata, epoch) {
    let imagePath = posters.get(key);
    if (!imagePath || !await stat(imagePath).then(info => info.isFile(), () => false)) {
      if (epoch !== generation) return null;
      const poster = await generateVideoPoster(metadata.sourcePath, posterOptions);
      if (!poster?.ok || typeof poster.output !== "string" || !isAbsolute(poster.output)) return null;
      imagePath = poster.output;
    }
    if (epoch !== generation) return null;
    posters.delete(key);
    posters.set(key, imagePath);
    while (posters.size > cacheLimit) posters.delete(posters.keys().next().value);
    return { ...metadata, imagePath };
  }

  return {
    clear() {
      generation++;
      posters.clear();
      inflight.clear();
    },
    async get(source) {
      const epoch = generation;
      const kind = source?.kind;
      if (!["image", "video", "slides"].includes(kind) || typeof source.path !== "string") return null;
      const sourcePath = resolveLocalPath(source.path);
      if (!sourcePath || !isAbsolute(sourcePath)) return null;
      const info = await stat(sourcePath, { bigint: true }).catch(() => null);
      if (epoch !== generation || !info?.isFile?.()) return null;
      const metadata = { sourcePath, version: `${info.mtimeNs}:${info.size}` };
      if (kind === "slides") return /\.pptx?$/i.test(sourcePath) ? { ...metadata, slideSource: true } : null;
      if (kind === "image") return { ...metadata, imagePath: sourcePath };

      const key = JSON.stringify([sourcePath, metadata.version]);
      let pending = inflight.get(key);
      if (!pending) {
        pending = preparePoster(key, metadata, epoch)
          .catch(() => null)
          .finally(() => {
            if (inflight.get(key) === pending) inflight.delete(key);
          });
        inflight.set(key, pending);
      }
      return pending;
    },
  };
}

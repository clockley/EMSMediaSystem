/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { isAbsolute } from "node:path";
import { stat as statFile } from "node:fs/promises";

// Main resolves scheduled paths. Go caches the WebP thumbnails produced
// by the Rust renderer.
export function createRemoteThumbnailService({
  resolveLocalPath,
  generateVideoPoster,
  posterOptions,
  stat = statFile,
}) {
  // The media library owns the poster cache. Only coalesce active requests here.
  const inflight = new Map();
  let generation = 0;

  async function preparePoster(metadata, epoch) {
    const poster = await generateVideoPoster(metadata.sourcePath, posterOptions);
    if (epoch !== generation || !poster?.ok || typeof poster.output !== "string" || !isAbsolute(poster.output)) return null;
    return { ...metadata, imagePath: poster.output };
  }

  return {
    clear() {
      generation++;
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
        pending = preparePoster(metadata, epoch)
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

/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import yauzl from "yauzl";
import { buffer } from "node:stream/consumers";
import { isAbsolute } from "node:path";
import { REMOTE_THUMBNAIL_MAX_BYTES, THUMBNAIL_BOX, THUMBNAIL_QUALITY } from "../shared/remote-schedule.mjs";
import { stat as statFile } from "node:fs/promises";

// Prepare approved files for the Go sidecar. Keep completed renderer jobs and
// posters available to retries when the original RPC times out.

export { THUMBNAIL_BOX, THUMBNAIL_QUALITY };
const CACHE_LIMIT = 120;

// Finish the ZIP iterator (and release its file descriptor) before handing
// the image to a renderer that may be starting up or recovering from a crash.
async function readEmbeddedCover(localPath) {
  const archive = await yauzl.openPromise(localPath);
  for await (const entry of archive.eachEntry()) {
    if (!/^docProps\/thumbnail\.(?:jpe?g|png)$/i.test(entry.fileName)) continue;
    if (entry.uncompressedSize > 2 * 1024 * 1024) return null;
    return await buffer(await archive.openReadStreamPromise(entry));
  }
  return null;
}

export function createRemoteThumbnailService({
  resolveLocalPath,
  renderImage,
  generateVideoPoster,
  renderPowerPointSlide,
  encodePowerPointCover,
  posterOptions,
  stat = statFile,
  cacheLimit = CACHE_LIMIT,
}) {
  const cache = new Map(); // Completed preparations in recency order
  const inflight = new Map();
  let generation = 0;

  async function render(kind, localPath, index, goEncode) {
    if (kind === "slides") {
      if (!/\.pptx?$/i.test(localPath)) return null;
      if (renderPowerPointSlide) {
        try {
          const rendered = await renderPowerPointSlide(localPath, index);
          if (rendered?.length && rendered.length <= REMOTE_THUMBNAIL_MAX_BYTES) return rendered;
        } catch { /* Older files may still contain a usable first-page cover. */ }
      }
      if (index !== 0 || !encodePowerPointCover || !/\.pptx$/i.test(localPath)) return null;
      const bytes = await readEmbeddedCover(localPath);
      if (!bytes) return null;
      const cover = await encodePowerPointCover(bytes);
      return cover?.length && cover.length <= REMOTE_THUMBNAIL_MAX_BYTES ? cover : null;
    }
    let imagePath = localPath;
    if (kind === "video") {
      const poster = await generateVideoPoster(localPath, posterOptions);
      if (!poster?.ok || typeof poster.output !== "string" || !isAbsolute(poster.output)) return null;
      imagePath = poster.output;
    }
    return goEncode ? { imagePath } : renderImage(imagePath);
  }

  async function prepare(key, metadata, kind, index, goEncode, epoch) {
    const hit = cache.get(key);
    if (hit && (!hit.imagePath || await stat(hit.imagePath).then(info => info.isFile(), () => false))) {
      if (epoch !== generation) return null;
      remember(key, hit);
      return hit;
    }
    if (epoch !== generation) return null;
    const result = await render(kind, metadata.sourcePath, index, goEncode);
    if (!result || epoch !== generation) return null;
    const prepared = result.imagePath ? { ...metadata, imagePath: result.imagePath } : { ...metadata, data: result };
    remember(key, prepared);
    return prepared;
  }

  function remember(key, result) {
    cache.delete(key);
    cache.set(key, result);
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
  }

  return {
    clear() {
      generation++;
      cache.clear();
      inflight.clear();
    },
    /** Prepare a Go-decodable file or request a finished JPEG from the hidden renderer. */
    async get(source, index = 0, goEncode = false, directSlides = false) {
      const epoch = generation;
      const kind = source?.kind;
      if ((kind !== "image" && kind !== "video" && kind !== "slides") || typeof source?.path !== "string") return null;
      const localPath = resolveLocalPath(source.path);
      if (!localPath) return null;
      let info;
      try {
        info = await stat(localPath, { bigint: true });
      } catch {
        return null;
      }
      if (epoch !== generation || !info?.isFile?.()) return null;
      const version = `${info.mtimeNs}:${info.size}`;
      const metadata = { sourcePath: localPath, version };
      if (goEncode && directSlides && kind === "slides" && /\.pptx?$/i.test(localPath)) {
        return { ...metadata, slideSource: true };
      }
      if (goEncode && kind === "image") return { ...metadata, imagePath: localPath };
      const key = JSON.stringify([kind, localPath, version, index, goEncode]);
      let pending = inflight.get(key);
      if (!pending) {
        pending = prepare(key, metadata, kind, index, goEncode, epoch)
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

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

// Cache remote JPEGs by file version and slide. The thumbnail renderer
// supplies finished PowerPoint JPEGs, including embedded cover previews.

export { THUMBNAIL_BOX, THUMBNAIL_QUALITY };
const CACHE_LIMIT = 120;

function fitInside(size, box) {
  if (!size || !(size.width > 0) || !(size.height > 0)) return null;
  const scale = Math.min(box.width / size.width, box.height / size.height, 1);
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}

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
  nativeImage,
  generateVideoPoster,
  renderPowerPointSlide,
  encodePowerPointCover,
  posterOptions,
  stat = statFile,
  cacheLimit = CACHE_LIMIT,
}) {
  const cache = new Map(); // key -> Buffer, insertion order = recency
  const inflight = new Map(); // key -> Promise<Buffer|null>

  function encode(image) {
    if (!image || image.isEmpty()) return null;
    let target = fitInside(image.getSize(), THUMBNAIL_BOX);
    while (target) {
      const bytes = image.resize({ ...target, quality: "good" }).toJPEG(THUMBNAIL_QUALITY);
      if (!bytes?.length) return null;
      if (bytes.length <= REMOTE_THUMBNAIL_MAX_BYTES) return Buffer.from(bytes);
      if (target.width === 1 && target.height === 1) return null;
      target = {
        width: Math.max(1, Math.floor(target.width / 2)),
        height: Math.max(1, Math.floor(target.height / 2)),
      };
    }
    return null;
  }

  async function render(kind, localPath, index) {
    if (kind === "slides") {
      if (!/\.pptx$/i.test(localPath)) return null;
      if (renderPowerPointSlide) {
        try {
          const rendered = await renderPowerPointSlide(localPath, index);
          if (rendered?.length && rendered.length <= REMOTE_THUMBNAIL_MAX_BYTES) return rendered;
        } catch { /* Older files may still contain a usable first-page cover. */ }
      }
      if (index !== 0 || !encodePowerPointCover) return null;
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
    return encode(nativeImage.createFromPath(imagePath));
  }

  function remember(key, bytes) {
    cache.set(key, bytes);
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
  }

  return {
    /** Resolves to { data: Buffer } or null when no thumbnail can be made. */
    async get(source, index = 0) {
      const kind = source?.kind;
      if ((kind !== "image" && kind !== "video" && kind !== "slides") || typeof source?.path !== "string") return null;
      const localPath = resolveLocalPath(source.path);
      if (!localPath) return null;
      let info;
      try {
        info = await stat(localPath);
      } catch {
        return null;
      }
      if (!info?.isFile?.()) return null;
      const key = `${kind}\u0000${localPath}\u0000${info.mtimeMs}\u0000${info.size}\u0000${index}`;
      if (cache.has(key)) {
        const hit = cache.get(key);
        cache.delete(key);
        cache.set(key, hit);
        return { data: hit };
      }
      let pending = inflight.get(key);
      if (!pending) {
        pending = render(kind, localPath, index)
          .catch(() => null)
          .finally(() => inflight.delete(key));
        inflight.set(key, pending);
      }
      const bytes = await pending;
      if (!bytes) return null;
      remember(key, bytes);
      return { data: bytes };
    },
  };
}

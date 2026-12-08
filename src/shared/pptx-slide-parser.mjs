import { planSlideAssets } from "ooxml-core/pptx/editor/loader/lazy-image-resolution";
import { resolveMediaUrls, resolveSlideAssets } from "ooxml-ui/pptx/loader";
import { readSelectedEntry } from "./pptx-selected-entry.mjs";

export const playbackLoadOptions = { slideIndices: [], allowExternalImages: false, readSelectedEntry };
export const thumbnailLoadOptions = { ...playbackLoadOptions, thumbnailOnly: true };

// Resolve media and read picture parts under the parser lease. The only work
// allowed past the handoff is an independent raster job (and the existing
// sibling-image fallback if the converter returns null).
async function prepareThumbnailAssets(handler, parsed, urls, width, replay) {
  const plan = planSlideAssets(parsed);
  const mediaDataUrls = await resolveMediaUrls(handler, parsed, urls, plan.mediaElements);
  if (!Array.from(plan.paths).some(path => /\.[ew]mf$/i.test(path))) {
    const slides = await plan.resolveImages(path => handler.getImageData(path, width));
    return {slides, mediaDataUrls};
  }
  const images = new Map();
  let handedOff = false;
  await Promise.all(Array.from(plan.paths, async path => {
    if (!/\.[ew]mf$/i.test(path)) {
      images.set(path, await handler.getImageData(path, width).catch(() => undefined));
      return;
    }
    const key = JSON.stringify([path, width]);
    const shared = replay.pending.get(key);
    if (shared) {
      shared.owners.add(replay.owner);
      images.set(path, shared.image);
      handedOff = true;
      return;
    }
    const ready = Promise.withResolvers();
    const owners = new Set([replay.owner]);
    const owner = {
      signal: replay.owner.signal,
      createUrl: replay.owner.createUrl,
      get priority() {
        let highest = 0;
        for (const slide of owners) highest = Math.max(highest, slide.priority);
        return highest;
      },
    };
    const image = handler.getImageData(path, width, (bytes, mime, w, h) => {
      const result = replay.render(bytes, mime, w, h, owner);
      handedOff = true;
      ready.resolve();
      return result;
    }).catch(() => undefined).finally(() => {
      ready.resolve();
      replay.pending.delete(key);
    });
    replay.pending.set(key, {image, owners});
    images.set(path, image);
    await ready.promise;
  }));
  if (handedOff) replay.prepared();
  const slides = await plan.resolveImages(path => images.get(path));
  return {slides, mediaDataUrls};
}

export async function parseDeckSlide(handler, index, blobUrls, width, replay) {
  const parsed = await handler.loadAdditionalSlides([index], width);
  if (!parsed.length) throw new RangeError(`Slide ${index} does not exist`);
  const urls = [];
  try {
    const resolved = replay
      ? await prepareThumbnailAssets(handler, parsed, urls, width, replay)
      : await resolveSlideAssets(handler, parsed, urls, width);
    for (const url of urls) blobUrls.push(url);
    return { slide: resolved.slides[0], mediaDataUrls: resolved.mediaDataUrls };
  } catch (error) {
    for (const url of urls) URL.revokeObjectURL(url);
    throw error;
  }
}

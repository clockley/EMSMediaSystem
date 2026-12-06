import { resolveSlideAssets } from "ooxml-ui/pptx/loader";
import { readSelectedEntry } from "./pptx-selected-entry.mjs";

export const thumbnailLoadOptions = { slideIndices: [], thumbnailOnly: true, readSelectedEntry };

export async function parseThumbnailSlide(handler, index, blobUrls, width) {
  const parsed = await handler.loadAdditionalSlides([index]);
  if (!parsed.length) throw new RangeError(`Slide ${index} does not exist`);
  const urls = [];
  try {
    const resolved = await resolveSlideAssets(handler, parsed, urls, width);
    for (const url of urls) blobUrls.push(url);
    return { slide: resolved.slides[0], mediaDataUrls: resolved.mediaDataUrls };
  } catch (error) {
    for (const url of urls) URL.revokeObjectURL(url);
    throw error;
  }
}

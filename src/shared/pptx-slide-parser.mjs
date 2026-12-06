import { resolveSlideAssets } from "ooxml-ui/pptx/loader";
import { readSelectedEntry } from "./pptx-selected-entry.mjs";

export const playbackLoadOptions = { slideIndices: [], allowExternalImages: false, readSelectedEntry };
export const thumbnailLoadOptions = { ...playbackLoadOptions, thumbnailOnly: true };

export async function parseDeckSlide(handler, index, blobUrls, width) {
  const parsed = await handler.loadAdditionalSlides([index], width);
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

import { classifyQueueMediaType, isBiblePath, isSongPath } from "../shared/app-media-utils.mjs";

export function isImg(pathname) {
  return classifyQueueMediaType(pathname) === "image";
}

export function isLiveStream(mediaFile) {
  if (
    mediaFile === undefined ||
    mediaFile === null ||
    isBiblePath(mediaFile) ||
    isSongPath(mediaFile)
  ) {
    return false;
  }
  return /(?:\.m3u8(?:[?#]|$)|\.mpd(?:[?#]|$)|youtube\.com|videoplayback|youtu\.be)/i.test(
    String(mediaFile),
  );
}

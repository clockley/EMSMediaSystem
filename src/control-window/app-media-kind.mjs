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

export function isNetworkStreamSource(source) {
  if (source === undefined || source === null || isBiblePath(source) || isSongPath(source)) {
    return false;
  }
  const text = String(source).trim();
  if (!text) return false;
  if (isLiveStream(text)) return true;
  try {
    const url = new URL(text);
    return ["http:", "https:", "rtsp:", "rtmp:"].includes(url.protocol);
  } catch {
    return false;
  }
}

export function isHlsNetworkSource(url) {
  return /\.m3u8(?:[?#]|$)/i.test(String(url || ""));
}

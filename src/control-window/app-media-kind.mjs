import { classifyQueueMediaType, isBiblePath, isRemoteMediaPath, isSongPath } from "../shared/app-media-utils.mjs";

export function isImg(pathname) {
  return classifyQueueMediaType(pathname) === "image";
}

export function isLiveStream(mediaFile) {
  if (
    mediaFile === undefined ||
    mediaFile === null ||
    isBiblePath(mediaFile) ||
    isSongPath(mediaFile) ||
    isImg(mediaFile)
  ) {
    return false;
  }
  // A downloaded videoplayback.mp4 is a seekable file, even when its name
  // or parent directory still contains part of the original URL.
  return /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(mediaFile) ||
    (isRemoteMediaPath(mediaFile) && /(?:youtube\.com|videoplayback|youtu\.be)/i.test(mediaFile));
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

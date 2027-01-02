
export function preflightWarningFingerprint(result) {
  if (!result || typeof result !== "object") return "";
  if (
    typeof result.currentFileHash === "string" &&
    result.currentFileHash.length > 0
  ) {
    return `${result.currentFileHashAlg || "xxh3-64"}:${result.currentFileHash}`;
  }
  const size = Number.isFinite(result.currentSizeBytes)
    ? String(result.currentSizeBytes)
    : "";
  const modified =
    typeof result.currentModifiedTime === "string" && result.currentModifiedTime.length > 0
      ? result.currentModifiedTime
      : Number.isFinite(result.currentMtimeMs)
        ? String(result.currentMtimeMs)
        : "";
  return size || modified ? `meta:${size}:${modified}` : "";
}

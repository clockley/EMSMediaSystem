import { createHash } from "crypto";
import path from "path";
import { isValidMediaFileHash } from "../shared/media-file-hash.mjs";

// Main resolves ems-media URLs before handing the compact pin to the worker.
// Raw queue entries may instead carry the original path on the live source.
export function queueItemOriginalPathForStaging(item) {
  for (const candidate of [
    item?.resolvedOriginalFsPath,
    item?.liveSource?.originalPath,
    item?.originalPath,
    item?.path,
  ]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return "";
}

// The recovery slot owns pins independently of the project it copies.
export function autosaveStagingGuid(projectPath) {
  const hex = createHash("sha256").update(path.resolve(projectPath)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function normalizeSnapshotId(value) {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  return isValidMediaFileHash(id) ? id : "";
}

export function stagedMediaPathForSnapshot(stagingDir, sourcePath, snapshotId) {
  const ext = path.extname(sourcePath || "").toLowerCase();
  return path.join(stagingDir, `${snapshotId}${ext}`);
}

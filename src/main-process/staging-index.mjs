import { createHash } from "crypto";
import path from "path";
import { isValidMediaFileHash } from "../shared/media-file-hash.mjs";

const PROJECT_GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function normalizeProjectGuid(value) {
  const guid = typeof value === "string" ? value.trim().toLowerCase() : "";
  return PROJECT_GUID_RE.test(guid) ? guid : "";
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

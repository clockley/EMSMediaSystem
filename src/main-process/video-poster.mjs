/* Copyright (C) 2026 Christian Lockley — GPL-3.0-or-later */

export async function generateVideoPoster(
  filePath,
  { mediaLibrary, size = 512, platform = process.platform, timeoutMs = 15_000 } = {},
) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { ok: false, code: "invalid_request" };
  }
  if (platform !== "linux" && platform !== "win32") {
    return { ok: false, code: "unsupported_platform" };
  }
  if (typeof mediaLibrary?.generateVideoPoster !== "function") {
    return { ok: false, code: "sidecar_unavailable" };
  }
  try {
    const result = await mediaLibrary.generateVideoPoster(filePath, { size, timeoutMs });
    return result ?? { ok: false, code: "invalid_response", message: "Poster sidecar returned no response" };
  } catch (error) {
    return { ok: false, code: "sidecar_unavailable", message: error?.message || String(error) };
  }
}

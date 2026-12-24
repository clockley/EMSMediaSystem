/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

// Repaints and connection notifications can arrive while a report is in flight.
// Keep accepted (including queued) reports, but allow a later display to retry
// a failed submission. Reporting must never interrupt a presentation or RPC.
export function createBibleUsageReporter(send) {
  const pending = new Map();
  const accepted = new Set();

  async function report({ version, viewId, displayKind = "live", reference = "" }) {
    const event = {
      version: String(version || "").trim(),
      viewId: String(viewId || "").trim(),
      displayKind: String(displayKind || "").trim() || "live",
      reference: String(reference || "").trim(),
    };
    if (typeof send !== "function" || !event.viewId || !event.version) return false;
    const key = JSON.stringify(event);
    if (pending.has(key) || accepted.has(key)) return false;
    pending.set(key, event);
    try {
      const result = await send(event);
      if (result?.accepted !== true) return false;
      // A purge may have cleared this attempt and started another one.
      if (pending.get(key) === event) {
        if (accepted.size >= 512) accepted.delete(accepted.values().next().value);
        accepted.add(key);
      }
      return true;
    } catch {
      // The provider may have disconnected or the receipt may have expired.
      return false;
    } finally {
      if (pending.get(key) === event) pending.delete(key);
    }
  }

  return { report, clear() { pending.clear(); accepted.clear(); } };
}

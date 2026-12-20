/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

// The sidecar can split a lookup across frames. Live state fits a single
// frame, including both the scripture and slides copies of the current text.
export const SCRIPTURE_RESULT_BYTES_MAX = 256 * 1024;
const LIVE_CONTENT_BYTES_MAX = 44 * 1024;
const encoder = new TextEncoder();

// Reject unsafe input as a unit. Whitespace, combining marks, joiners and
// direction marks can be significant in Scripture and publisher notices.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\ud800-\udfff\ufffd]/u;

export function scriptureString(value) {
  if (typeof value !== "string" || value.length > SCRIPTURE_RESULT_BYTES_MAX || UNSAFE.test(value)) {
    throw new TypeError("Invalid Scripture content");
  }
  return value;
}

export function scriptureCredit(raw) {
  const credit = scriptureString(raw.credit ?? "");
  if (raw.requiresAttribution && !credit.trim()) throw new TypeError("Missing Scripture credit");
  return credit;
}

// Preflight the unbounded fields before serializing. The final UTF-8 count
// also includes the metadata and JSON escapes, such as quotes in a verse.
export function boundedScriptureResult(data) {
  const rows = data.verses ?? data.slides;
  const units = rows.reduce((sum, row) => sum + row.text.length, data.credit.length);
  if (units > SCRIPTURE_RESULT_BYTES_MAX || encoder.encode(JSON.stringify(data)).length > SCRIPTURE_RESULT_BYTES_MAX) {
    throw new RangeError("Scripture exceeds remote lookup limit");
  }
  return data;
}

export function liveScriptureContent(raw) {
  const unavailable = { text: "", textUnavailable: true };
  if (raw.textUnavailable) return unavailable;
  try {
    const text = scriptureString(raw.text ?? "");
    const credit = scriptureCredit(raw);
    const content = { text, ...(credit && { credit }) };
    if (encoder.encode(JSON.stringify(content)).length > LIVE_CONTENT_BYTES_MAX) return unavailable;
    return content;
  } catch {
    return unavailable;
  }
}

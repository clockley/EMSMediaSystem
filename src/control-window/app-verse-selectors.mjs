import { normalizeScriptureReference } from "../shared/app-bible-reference-utils.mjs";

export function verseNumbersFromSelector(selector, maxVerse) {
  const selected = [];
  const seen = new Set();
  String(selector || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .forEach((part) => {
      const [rawStart, rawEnd] = part.split("-");
      const start = Number.parseInt(rawStart, 10);
      const end = Number.parseInt(rawEnd, 10);
      if (!Number.isFinite(start) || start < 1) return;
      const rangeEnd =
        Number.isFinite(end) && end > 0
          ? end
          : start;
      const from = Math.max(1, Math.min(start, rangeEnd));
      const to = Math.min(maxVerse, Math.max(start, rangeEnd));
      for (let verseNumber = from; verseNumber <= to; verseNumber += 1) {
        if (!seen.has(verseNumber)) {
          seen.add(verseNumber);
          selected.push(verseNumber);
        }
      }
    });
  return selected;
}

export function verseSelectorFromReference(reference) {
  const verseToken = normalizeScriptureReference(reference)
    .split(/\s+/)
    .find((token) => token.includes(":"));
  return verseToken ? verseToken.split(":").slice(1).join(":") : "";
}

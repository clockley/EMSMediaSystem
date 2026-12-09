/**
 * Pure lyrics editing over ems.song.v1, not the illustrative IR in the editor spec.
 * Keep the returned document alongside the text: text alone cannot carry styles,
 * translations, annotations, IDs, or presentation overrides.
 *
 * Source ranges are half-open UTF-16 offsets into the ORIGINAL text (including
 * CRLF). Line numbers are one-based. No source metadata is added to the song AST.
 * Hard empty lines are spacers; -- and legacy --- are manual slide breaks.
 * Standard headings also accept legacy [Verse 1]; other [Label] headings are
 * custom sections. Recognition is whole-line only. A backslash escapes
 * a literal heading/break/backslash. A lone backslash is a soft empty lyric line;
 * U+2028 represents a soft newline inside one canonical block. {} explicitly
 * starts an unlabeled section. These last three forms are editor extensions.
 * Brace labels escape backslashes/braces and encode newlines as \\n, \\r, \\u2028.
 */

const STANDARD = /^(verse|chorus|pre-chorus|bridge|tag|intro|outro|interlude)(?:\s+(\d+))?$/i;
const PREFIXES = {
  verse: "V", chorus: "C", "pre-chorus": "P", bridge: "B",
  tag: "T", intro: "I", outro: "O", interlude: "IL",
};
const clone = (value) => structuredClone(value);
const key = (value) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const blockText = (block) => (block.primary?.segments || []).map((run) => run.text).join("");
const displayText = (block) => block.type === "spacer" ? "" : blockText(block).replace(/\r\n?|\u2028/g, "\n");
const blockKey = (block) => JSON.stringify([block.type === "spacer", displayText(block)]);
const contentKey = (section) => JSON.stringify(section.blocks.map(blockKey));
const isBreakMarker = (text) => /^--(?:-)?$/.test(text.trim());

function escapeLabel(label) {
  const escapes = { "\\": "\\\\", "{": "\\{", "}": "\\}", "\n": "\\n", "\r": "\\r", "\u2028": "\\u2028" };
  return label.replace(/[\\{}\r\n\u2028]/g, (character) => escapes[character]);
}

function unescapeLabel(label) {
  const escapes = { n: "\n", r: "\r", u2028: "\u2028", "\\": "\\", "{": "{", "}": "}" };
  return label.replace(/\\(u2028|[nr\\{}])/g, (_, escaped) => escapes[escaped]);
}

function heading(text) {
  const trimmed = text.trim();
  const bracket = /^\[([^\[\]\r\n\u2028]+)\]$/.exec(trimmed);
  const label = bracket ? bracket[1].trim() : trimmed;
  const standard = !/[\r\n\u2028]/.test(label) && STANDARD.exec(label);
  if (standard && (!standard[2] || (Number.isSafeInteger(+standard[2]) && +standard[2] > 0))) {
    return {
      kind: standard[1].toLowerCase(), label,
      ...(standard[2] ? { number: +standard[2] } : {}),
    };
  }
  if (bracket && label) return { kind: "custom", label };
  const custom = /^\{((?:\\[^\r\n]|[^{}\\\r\n])*)\}$/.exec(trimmed);
  if (custom) {
    const value = unescapeLabel(custom[1].trim());
    return { kind: value ? "custom" : "unlabeled", label: value };
  }
  return null;
}

function sectionHeading(section, index) {
  const label = section.label ?? (PREFIXES[section.kind]
    ? `${section.kind}${section.number ? ` ${section.number}` : ""}` : "");
  if (!label && section.kind === "unlabeled" && index === 0 &&
    section.blocks?.length && section.blocks[0].type !== "spacer") return null;
  if (PREFIXES[section.kind] && heading(label)?.kind === section.kind) return label;
  return `{${escapeLabel(label)}}`;
}

function headingKey(section) {
  const title = heading(section.headingText ?? sectionHeading(section, 0) ?? "{}");
  return JSON.stringify([title?.kind, key(title?.label)]);
}

function escapedText(text) {
  const soft = text.replace(/\r\n?|\n/g, "\u2028");
  return !soft.trim() || soft.startsWith("\\") || heading(soft) || isBreakMarker(soft)
    ? `\\${soft}` : soft;
}

function linesOf(text) {
  const lines = [];
  const pattern = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let match;
  while ((match = pattern.exec(text)) && match[0]) {
    lines.push({ text: match[1], start: match.index, end: match.index + match[1].length,
      line: lines.length + 1 });
  }
  return lines;
}

function diagnostic(code, severity, message, source = {}, extra = {}) {
  return { code, severity, message, ...source, ...extra };
}

function allocator(song) {
  const used = new Set([song.id]);
  for (const section of song.sections || []) {
    used.add(section.id);
    for (const block of section.blocks || []) used.add(block.id);
  }
  return (stem) => {
    let id = stem;
    let suffix = 2;
    while (used.has(id)) id = `${stem}_${suffix++}`;
    used.add(id);
    return id;
  };
}

// Match unchanged identities before substitutions so insertions cannot steal IDs.
// A same-sized unmatched remainder represents edits/renames, not new identities.
function matchItems(next, previous, keys) {
  const matches = new Map();
  const used = new Set();
  for (const getKey of keys) {
    next.forEach((item, index) => {
      if (matches.has(index)) return;
      const value = getKey(item);
      const oldIndex = previous.findIndex((old, i) => !used.has(i) && getKey(old) === value);
      if (oldIndex >= 0) {
        matches.set(index, previous[oldIndex]);
        used.add(oldIndex);
      }
    });
  }
  const remaining = previous.filter((_, index) => !used.has(index));
  const indices = next.map((_, index) => index).filter((index) => !matches.has(index));
  if (remaining.length === indices.length) {
    indices.forEach((index, i) => matches.set(index, remaining[i]));
  }
  return matches;
}

function editSegments(segments, text) {
  const oldText = segments.map((segment) => segment.text).join("");
  if (oldText === text) return clone(segments);
  // Work in code points so a shared surrogate is never mistaken for unchanged text.
  const oldParts = oldText.match(/\r\n|[\s\S]/gu) || [];
  const oldPoints = oldParts.map((part) => /^[\r\n\u2028]+$/.test(part) ? "\n" : part);
  const newPoints = Array.from(text);
  let prefix = 0;
  let suffix = 0;
  while (prefix < Math.min(oldPoints.length, newPoints.length) && oldPoints[prefix] === newPoints[prefix]) prefix++;
  while (suffix < Math.min(oldPoints.length, newPoints.length) - prefix &&
    oldPoints[oldPoints.length - 1 - suffix] === newPoints[newPoints.length - 1 - suffix]) suffix++;
  const start = oldParts.slice(0, prefix).join("").length;
  const end = oldParts.slice(0, oldParts.length - suffix).join("").length;
  const inserted = newPoints.slice(prefix, newPoints.length - suffix).join("");
  const result = [];
  let offset = 0;
  let template = segments[0] || { type: "text", text: "" };
  const tail = [];
  for (const segment of segments) {
    const limit = offset + segment.text.length;
    if (offset <= start && start < limit) template = segment;
    if (start === oldText.length) template = segment;
    if (offset < start) result.push({ ...clone(segment), text: segment.text.slice(0, start - offset) });
    if (limit > end) tail.push({ ...clone(segment), text: segment.text.slice(Math.max(0, end - offset)) });
    offset = limit;
  }
  if (inserted) result.push({ ...clone(template), text: inserted });
  result.push(...tail);
  return result.length ? result : [{ ...clone(template), text: "" }];
}

function breakBlockId(entry) {
  return typeof entry === "string" ? entry : entry?.afterBlockId || entry?.blockId || entry?.after;
}

function breakAfterIds(song, section) {
  const ids = new Set();
  const blockIds = new Set((section.blocks || []).map((block) => block.id));
  for (const entry of [...(song.presentation?.manualBreaks || []), ...(section.manualBreaks || [])]) {
    const id = breakBlockId(entry);
    if (blockIds.has(id) && (!entry?.sectionId || entry.sectionId === section.id)) {
      ids.add(id);
    }
  }
  (section.blocks || []).forEach((block, index, blocks) => {
    if (block.manualBreakAfter) ids.add(block.id);
    if (block.manualBreakBefore && index > 0) ids.add(blocks[index - 1].id);
  });
  return ids;
}

function renderText(song) {
  const lines = [];
  (song.sections || []).forEach((section, index) => {
    const title = sectionHeading(section, index);
    if (title !== null) lines.push(title);
    const breaks = breakAfterIds(song, section);
    for (const block of section.blocks || []) {
      lines.push(block.type === "spacer" ? "" : escapedText(blockText(block)));
      if (breaks.has(block.id)) lines.push("--");
    }
  });
  return lines.join("\n") + (lines.length && lines.at(-1) === "" ? "\n" : "");
}

/**
 * Serialize a canonical song to an editor document. The returned shape is
 * {text, song, sourceMap, diagnostics, valid}; all values are detached from input.
 * sourceMap contains heading/block/break records with sectionId, optional blockId,
 * start/end/line and contentStart (after an escape). Pass this document back as
 * parseSongEditorDocument(text, {previousDocument}) to preserve non-text AST data.
 * With {previousDocument}, unchanged songs retain their exact original input.
 * A plain-text-lossy warning explicitly describes the limits of text-only export.
 * @param {object} song Canonical ems.song.v1 AST.
 * @param {{previousDocument?: object}} [options]
 * @returns {object} Editor document, not a plain string.
 */
export function serializeSongEditorDocument(song, { previousDocument } = {}) {
  const text = previousDocument && JSON.stringify(previousDocument.song) === JSON.stringify(song)
    ? previousDocument.text : renderText(song);
  const document = parseSongEditorDocument(text, { song });
  // Serialization must never normalize away fields absent from the text grammar.
  document.song = clone(song);
  document.diagnostics.push(diagnostic("plain-text-lossy", "warning",
    "Text alone does not preserve AST IDs, formatting, translations, annotations, or presentation settings; retain the editor document."));
  return document;
}

/**
 * Parse lyrics into the canonical schema while retaining existing song metadata.
 * Supply {song} for an existing AST, or {previousDocument} for subsequent edits.
 * Matching uses heading+content, heading, then content (ignoring legacy heading
 * delimiters), and exact displayed line text, before ordered
 * substitutions of equally sized unmatched remainders. Thus ordinary renames,
 * line edits, reorders and insertions retain IDs without assigning deleted IDs to
 * newly inserted content. Ambiguous wholesale rewrites have no intrinsic identity.
 * Unchanged runs are retained; replacement text inherits its first affected run.
 * Blank input yields no sections. Diagnostics never discard literal lyric text.
 * Existing playOrder/arrangements stay intact; dangling references are errors.
 * @param {string} text Original input, preserved verbatim on the document.
 * @param {{song?: object, previousDocument?: object, id?: string, title?: string, lang?: string}} [options]
 * @returns {{text: string, song: object, sourceMap: object[], diagnostics: object[], valid: boolean}}
 */
export function parseSongEditorDocument(text, options = {}) {
  if (typeof text !== "string") throw new TypeError("Lyrics must be a string");
  const original = options.previousDocument?.song || options.song || {
    schema: "ems.song.v1", id: options.id || "song_editor", title: options.title || "", sections: [],
  };
  const song = clone(original);
  const lang = options.lang || song.languages?.find((language) => language.default)?.id ||
    song.languages?.[0]?.id || "en";
  const diagnostics = [];
  const sourceMap = [];
  const drafts = [];
  let current;
  for (const source of linesOf(text)) {
    const escaped = source.text.startsWith("\\");
    const title = !escaped && heading(source.text);
    const record = { start: source.start, end: source.end, line: source.line,
      contentStart: source.start + (escaped ? 1 : 0) };
    if (title) {
      current = { ...title, headingText: source.text, blocks: [], records: [{ ...record, type: "heading" }] };
      drafts.push(current);
      continue;
    }
    const isBreak = !escaped && isBreakMarker(source.text);
    if (!current && (!source.text.trim() || isBreak)) {
      if (isBreak) diagnostics.push(diagnostic("orphan-break", "warning", "A break before any lyrics has no effect.", record));
      continue;
    }
    if (!current) {
      current = { kind: "unlabeled", label: "", blocks: [], records: [] };
      drafts.push(current);
    }
    if (isBreak) {
      const last = current.blocks.at(-1);
      if (last) {
        last.manualBreakAfter = true;
        current.records.push({ ...record, type: "break", blockIndex: current.blocks.length - 1 });
      } else diagnostics.push(diagnostic("orphan-break", "warning", "A break before any lyrics has no effect.", record));
      continue;
    }
    const value = (escaped ? source.text.slice(1) : source.text).replace(/\u2028/g, "\n");
    const type = !escaped && !value.trim() ? "spacer" : "lyricLine";
    current.blocks.push({ type, primary: { lang, segments: [{ type: "text", text: type === "spacer" ? "" : value }] } });
    current.records.push({ ...record, type: "block", blockIndex: current.blocks.length - 1 });
    if (!escaped && /^[{}]|[{}]$/.test(source.text.trim())) {
      diagnostics.push(diagnostic("malformed-heading", "warning", "Malformed custom heading retained as literal lyrics.", record));
    }
  }

  const sectionMatches = matchItems(drafts, original.sections || [], [
    (section) => JSON.stringify([headingKey(section), contentKey(section)]),
    headingKey,
    contentKey,
  ]);
  const nextId = allocator(original);
  const labels = new Map();
  song.sections = drafts.map((draft, index) => {
    const previous = sectionMatches.get(index);
    const unchangedHeading = previous && headingKey(previous) === headingKey(draft);
    const section = previous ? clone(previous) : { id: nextId("section"), kind: draft.kind };
    if (!unchangedHeading) {
      section.kind = draft.kind;
      section.label = draft.label;
      if (draft.number) section.number = draft.number;
      else delete section.number;
    }
    const matches = matchItems(draft.blocks, previous?.blocks || [], [blockKey]);
    const oldBreaks = breakAfterIds(original, previous || { blocks: [] });
    const newBreaks = new Set();
    section.blocks = draft.blocks.map((block, blockIndex) => {
      const old = matches.get(blockIndex);
      const next = old ? clone(old) : { ...clone(block), id: nextId("block") };
      if (old && (old.type === "spacer") !== (block.type === "spacer")) next.type = block.type;
      // Display normalization must not rewrite hidden spacer content or split
      // styled CRLF/U+2028 runs when the operator has not changed this line.
      if (!old || blockKey(old) !== blockKey(block)) {
        next.primary = { ...(next.primary || {}), lang: next.primary?.lang || lang,
          segments: editSegments(next.primary?.segments || [], blockText(block)) };
      }
      if (block.manualBreakAfter) newBreaks.add(next.id);
      return next;
    });
    const movedBlocks = previous && previous.blocks.some((block, i) => block.id !== section.blocks[i]?.id);
    if (oldBreaks.size !== newBreaks.size || [...oldBreaks].some((id) => !newBreaks.has(id)) ||
      (movedBlocks && oldBreaks.size > 0)) {
      delete section.manualBreaks;
      for (const block of section.blocks) {
        delete block.manualBreakBefore;
        delete block.manualBreakAfter;
        if (newBreaks.has(block.id)) block.manualBreakAfter = true;
      }
    }
    for (const record of draft.records) {
      const { blockIndex, ...range } = record;
      sourceMap.push({ ...range, sectionId: section.id,
        ...(blockIndex !== undefined ? { blockId: section.blocks[blockIndex].id } : {}) });
    }
    const label = key(draft.label);
    if (label && labels.has(label)) {
      diagnostics.push(diagnostic("duplicate-label", "warning", `Duplicate section label: ${draft.label}`,
        draft.records[0], { sectionId: section.id, relatedSectionId: labels.get(label) }));
    } else if (label) labels.set(label, section.id);
    return section;
  });
  if (song.presentation?.manualBreaks) {
    // Retain only global breaks still represented in the edited document.
    song.presentation.manualBreaks = song.presentation.manualBreaks.filter((entry) => {
      const blockId = breakBlockId(entry);
      if (!blockId) return song.sections.some((section) => section.id === entry?.sectionId);
      return sourceMap.some((record) => record.type === "break" &&
        (!entry?.sectionId || record.sectionId === entry.sectionId) && record.blockId === blockId);
    });
  }
  for (const [name, entries] of [
    ["playOrder", song.playOrder],
    ...(song.arrangements || []).map((arrangement) => [`arrangements.${arrangement.id}`, arrangement.sequence]),
  ]) {
    if (entries) diagnostics.push(...validateSongEditorArrangement(entries, song).diagnostics.map((item) => ({ ...item, path: name })));
  }
  return { text, song, sourceMap, diagnostics, valid: !diagnostics.some((item) => item.severity === "error") };
}

function aliasIndex(song) {
  const aliases = new Map();
  const add = (alias, section) => {
    const normalized = key(alias);
    if (!normalized) return;
    if (!aliases.has(normalized)) aliases.set(normalized, new Set());
    aliases.get(normalized).add(section.id);
  };
  for (const section of song.sections || []) {
    const label = section.label || sectionHeading(section, 0) || "";
    add(label, section);
    add(`{${label}}`, section);
    const role = PREFIXES[section.kind];
    if (!role) continue;
    const number = section.number || heading(label)?.number || 1;
    add(role, section);
    add(`${role}${number}`, section);
    add(`${section.kind} ${number}`, section);
    if (section.kind === "verse") add(String(number), section);
  }
  return aliases;
}

/**
 * Parse comma-separated aliases to canonical {id, sectionId, enabled} entries.
 * Accepted aliases: full labels, exact IDs, V1/1, C/C1, P1, B, T, I, O and IL;
 * custom labels may be braced (including commas). Matching is case-insensitive
 * except exact IDs. Multiple candidates are errors, never first-match wins.
 * TITLE/BLANK are reserved editor-only {id, target: {kind}, enabled} entries;
 * materialize these pseudo-sections before handing entries to the slide compiler.
 * Invalid tokens remain as {id, reference, target: null, enabled} for correction.
 * Returns {entries, diagnostics, valid}; ranges refer to the arrangement text.
 * {previousEntries} retains occurrence IDs and extension fields when possible.
 * @param {string} text
 * @param {object} song
 * @param {{previousEntries?: object[]}} [options]
 * @returns {object}
 */
export function parseSongEditorArrangement(text, song, { previousEntries = [] } = {}) {
  if (typeof text !== "string") throw new TypeError("Arrangement must be a string");
  const aliases = aliasIndex(song);
  const diagnostics = [];
  const entries = [];
  if (!text.trim()) return { entries, diagnostics, valid: true };
  const tokens = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i <= text.length; i++) {
    if (text[i] === "{") depth++;
    if (text[i] === "}") depth--;
    if (i === text.length || (text[i] === "," && depth <= 0)) {
      tokens.push({ value: text.slice(start, i).trim(), start, end: i });
      start = i + 1;
    }
  }
  const identity = (entry) => entry.sectionId ? `section:${entry.sectionId}`
    : entry.target?.kind ? `pseudo:${entry.target.kind}` : `reference:${entry.reference}`;
  const usedPrevious = new Set();
  const usedIds = new Set(previousEntries.map((entry) => entry.id).filter(Boolean));
  const assignedIds = new Set();
  for (const token of tokens) {
    const reference = token.value;
    let entry;
    let candidates = [];
    if (/^(title|blank)$/i.test(reference)) entry = { target: { kind: reference.toLowerCase() } };
    else {
      candidates = (song.sections || []).filter((section) => section.id === reference).map((section) => section.id);
      if (!candidates.length) candidates = [...(aliases.get(key(reference)) || [])];
      if (candidates.length === 1) entry = { sectionId: candidates[0] };
    }
    if (!entry) {
      entry = { reference, target: null };
      diagnostics.push(diagnostic(candidates.length > 1 ? "ambiguous-reference" : "unresolved-reference", "error",
        candidates.length > 1 ? `Ambiguous arrangement reference: ${reference}` : `Unknown arrangement reference: ${reference || "(empty)"}`,
        { start: token.start, end: token.end }, { reference, candidates, entryIndex: entries.length }));
    }
    const oldIndex = previousEntries.findIndex((old, i) => !usedPrevious.has(i) && identity(old) === identity(entry));
    const old = previousEntries[oldIndex];
    if (old) usedPrevious.add(oldIndex);
    let id = old?.id;
    if (!id || assignedIds.has(id)) {
      let suffix = entries.length + 1;
      do { id = `entry_${suffix++}`; } while (usedIds.has(id) || assignedIds.has(id));
    }
    assignedIds.add(id);
    entries.push({ ...clone(old || {}), ...entry, id, enabled: old?.enabled !== false });
  }
  return { entries, diagnostics, valid: diagnostics.length === 0 };
}

/**
 * Validate canonical playOrder/arrangement.sequence entries (including string
 * section IDs), or the editor-only pseudo entries returned by the parser.
 * References are IDs here, never aliases, so renaming cannot retarget an entry.
 * Disabled dangling entries still block publication. Does not modify inputs.
 * @param {Array<string|object>} entries
 * @param {object} song
 * @returns {{valid: boolean, diagnostics: object[]}}
 */
export function validateSongEditorArrangement(entries, song) {
  const diagnostics = [];
  const ids = new Set((song.sections || []).map((section) => section.id));
  const occurrences = new Set();
  for (const [entryIndex, entry] of entries.entries()) {
    const sectionId = typeof entry === "string" ? entry : entry?.sectionId;
    const pseudo = !sectionId && ["title", "blank"].includes(entry?.target?.kind);
    if (!pseudo && (!sectionId || !ids.has(sectionId))) {
      diagnostics.push(diagnostic("unresolved-reference", "error", `Missing arrangement section: ${sectionId || entry?.reference || "(empty)"}`,
        {}, { entryIndex, sectionId }));
    }
    if (entry?.id && occurrences.has(entry.id)) {
      diagnostics.push(diagnostic("duplicate-entry-id", "error", `Duplicate arrangement occurrence ID: ${entry.id}`, {}, { entryIndex, entryId: entry.id }));
    }
    if (entry?.id) occurrences.add(entry.id);
  }
  return { valid: diagnostics.length === 0, diagnostics };
}

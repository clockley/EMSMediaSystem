/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import {
  normalizeScriptureReference, parseScriptureReference, scriptureDisplayReference,
} from "../shared/app-bible-reference-utils.mjs";
import { bibleUriPrefix, isBiblePath } from "../shared/app-media-utils.mjs";
import { isWebBibleVersion } from "../shared/bible-providers.mjs";

const bibleVersionMetadataByKey = new Map();

function bibleQueueItemDisplayNames(item) {
  const bible = item?.bible || {};
  // item.path is the identity of a scheduled scripture, so the reference it
  // encodes decides the label. Verse metadata stored on the entry can describe a
  // wider passage than this row, which would otherwise label sibling rows alike.
  const pathEntry = parseBibleQueuePath(item?.path);
  const reference = normalizeScriptureReference(pathEntry?.reference || bible.reference);
  const parsedReference = parseScriptureReference(reference);
  const book = String(parsedReference.book || bible.book || "").trim();
  const chapter = Number.isFinite(parsedReference.chapter)
    ? parsedReference.chapter
    : Number.isFinite(bible.chapter)
      ? bible.chapter
      : null;
  let fullReference = reference || "Bible";
  if (book && chapter && !parsedReference.verseSelector) {
    fullReference = referenceForBibleVerseNumbers(book, chapter, bibleSelectedVersesForEntry(bible));
  }
  // Keep short names like John readable and save space for longer books.
  const abbreviation = String(bible.bookAbbreviation || "").trim();
  const shortenBook = book.length > 8 && abbreviation && abbreviation.length < book.length &&
    String(bible.book || "").trim().toLowerCase() === book.toLowerCase();
  const shortReference = shortenBook
    ? abbreviation + fullReference.slice(book.length)
    : fullReference;

  // Reopened projects store the version key only. Fresh entries can also
  // supply their translation directly while the version list is loading.
  const version = String(pathEntry?.version || bible.version || "").trim();
  const metadata = bibleVersionMetadataByKey.get(version);
  const saved = bible.version === version ? bible.attribution : null;
  const official = [metadata?.attribution?.abbreviation, saved?.abbreviation]
    .find(value => value && value !== version);
  const name = [metadata?.version, saved?.version].find(value => value && value !== version);
  const translation = isWebBibleVersion(version)
    ? official || name || metadata?.providerLabel || "API.Bible"
    : scriptureDisplayReference("", version, { abbreviation: official });
  const fullTranslation = name && translation && name !== translation
    ? `${name} (${translation})`
    : translation;
  return {
    label: [shortReference, translation].filter(Boolean).join(" · "),
    title: [fullReference, fullTranslation].filter(Boolean).join(" · "),
  };
}

function referenceForBibleVerseNumbers(book, chapter, selectedVerses) {
  if (!Array.isArray(selectedVerses) || selectedVerses.length === 0) {
    return `${book} ${chapter}`;
  }
  const ranges = [];
  let start = selectedVerses[0];
  let previous = selectedVerses[0];
  for (let index = 1; index < selectedVerses.length; index += 1) {
    const verse = selectedVerses[index];
    if (verse === previous + 1) {
      previous = verse;
      continue;
    }
    ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
    start = verse;
    previous = verse;
  }
  ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
  return `${book} ${chapter}:${ranges.join(",")}`;
}

function bibleSelectedVersesForEntry(entry = {}) {
  const explicit = normalizedProjectBibleSelectedVerses(entry.selectedVerses);
  if (explicit.length > 0) return explicit;
  const start = Number.isFinite(entry.verse) && entry.verse > 0 ? Math.trunc(entry.verse) : 0;
  const end =
    Number.isFinite(entry.verseEnd) && entry.verseEnd > start
      ? Math.trunc(entry.verseEnd)
      : start;
  if (start <= 0) return [];
  const verses = [];
  for (let verseNumber = start; verseNumber <= end; verseNumber += 1) {
    verses.push(verseNumber);
  }
  return verses;
}

function parseBibleQueuePath(filePath) {
  if (!isBiblePath(filePath)) return null;
  try {
    const payload = decodeURIComponent(filePath.slice(bibleUriPrefix.length));
    const separatorIndex = payload.indexOf(":");
    if (separatorIndex < 0) {
      return {
        version: "KJV",
        reference: payload,
      };
    }
    return {
      version: payload.slice(0, separatorIndex) || "KJV",
      reference: payload.slice(separatorIndex + 1),
    };
  } catch {
    return null;
  }
}

function normalizedProjectBibleSelectedVerses(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const result = [];
  values.forEach((value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return;
    const verseNumber = Math.trunc(n);
    if (verseNumber <= 0 || seen.has(verseNumber)) return;
    seen.add(verseNumber);
    result.push(verseNumber);
  });
  return result;
}

export {
  bibleQueueItemDisplayNames, bibleSelectedVersesForEntry, bibleVersionMetadataByKey,
  normalizedProjectBibleSelectedVerses, parseBibleQueuePath, referenceForBibleVerseNumbers,
};

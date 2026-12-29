/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { bibleChapterNumbers, selectBibleVerseRows } from "../shared/app-bible-reference-utils.mjs";
import {
  bibleVersionOptionLabel,
  isWebBibleVersion,
  MAX_WEB_BIBLE_SELECTED_VERSES,
} from "../shared/bible-providers.mjs";

function bookForPassage(books, name, source) {
  // Local IDs are shared across translations. Web IDs are positions in each
  // edition's catalog, so use the book code instead, even for translated names.
  if (source?.code && books[0]?.code) return books.find(book => book.code === source.code);
  if (source?.id && !source.code && !books[0]?.code) return books.find(book => book.id === source.id);
  const exact = books.find(book => book.name === name);
  if (exact) return exact;
  const matches = books.filter(book =>
    (book.code && source?.aliases?.includes(book.code.toLowerCase())) ||
    (source?.code && book.aliases?.includes(source.code.toLowerCase())) ||
    book.aliases?.includes(name.toLowerCase()));
  return matches.length === 1 ? matches[0] : null;
}

async function checkPassageWithCatalog(api, catalog, metadata, passage, source, isCurrent, onTarget) {
  const { book, chapter, selectedVerses, verseSelector } = passage;
  if (!isCurrent()) return null;
  const version = metadata.abbreviation;
  const web = isWebBibleVersion(version);
  if (web && selectedVerses.length > MAX_WEB_BIBLE_SELECTED_VERSES) return null;
  if (catalog?.error || catalog?.version !== version || !catalog.books?.length) return null;
  try {
    const target = bookForPassage(catalog.books, book, source);
    onTarget?.(target);
    if (!target || !bibleChapterNumbers(target).includes(chapter)) return { target, match: null };
    const reference = `${target.name} ${chapter}${verseSelector ? ":" + verseSelector : ""}`;
    const result = web
      ? await api.resolveReference(version, reference)
      : await api.getPassage(version, reference);
    if (!isCurrent()) return null;
    if (result?.error || result?.version !== version || result.book !== target.name ||
        result.chapter !== chapter || !result.reference) return { target, match: null };
    const available = result.selectedVerses ?? [];
    if (!Array.isArray(available) || available.length !== selectedVerses.length ||
        !selectedVerses.every(number => available.includes(number))) return { target, match: null };
    if (!web && (!result.text?.trim() || (selectedVerses.length &&
        !selectBibleVerseRows({ verseRows: result.verses }, selectedVerses).length))) {
      return { target, match: null };
    }
    return {
      target,
      match: {
        metadata,
        entry: {
          version, reference: result.reference, book: target.name, chapter,
          bookAbbreviation: result.bookAbbreviation || target.abbreviation || "",
          verse: result.verse || 0, verseEnd: result.verseEnd || 0,
          verseSelector: result.verseSelector || "", selectedVerses: available,
        },
      },
    };
  } catch {
    // A failed chapter read cannot establish coverage for this edition.
    return null;
  }
}

async function checkBiblePassageVersion(api, metadata, passage, source, isCurrent, onTarget) {
  if (!isCurrent()) return null;
  const version = metadata.abbreviation;
  const web = isWebBibleVersion(version);
  if (web && passage.selectedVerses.length > MAX_WEB_BIBLE_SELECTED_VERSES) return null;
  try {
    const catalog = await api.getBookMetadata(version);
    if (!isCurrent()) return null;
    return await checkPassageWithCatalog(api, catalog, metadata, passage, source, isCurrent, onTarget);
  } catch {
    // A failed catalog or chapter read cannot establish coverage for this edition.
    return null;
  }
}

// Check only on demand. The web resolver checks actual rows without creating
// a display receipt. Local passages can contain gaps or empty placeholder rows.
export async function* biblePassageVersions(api, versions, passage, isCurrent = () => true) {
  let source;
  const current = versions.find(v => v.abbreviation === passage.version);
  const ordered = current ? [current, ...versions.filter(v => v !== current)] : versions;
  for (const metadata of ordered) {
    if (!isCurrent()) return;
    const checked = await checkBiblePassageVersion(
      api,
      metadata,
      passage,
      source,
      isCurrent,
      metadata.abbreviation === passage.version ? target => { source = target; } : undefined,
    );
    if (!isCurrent()) return;
    if (checked?.match) yield checked.match;
  }
}

function versionLabels(versions) {
  const local = new Set(versions.filter(v => !isWebBibleVersion(v.abbreviation))
    .map(v => (v.attribution?.abbreviation || v.abbreviation).toUpperCase()));
  const labels = new Map();
  // Number colliding editions in catalog order, even if a sibling lacks this verse.
  for (const [label, editions] of Map.groupBy(versions, v => bibleVersionOptionLabel(v, local))) {
    editions.forEach((metadata, i) => {
      labels.set(metadata, editions.length === 1 ? label : `${label} · Edition ${i + 1}`);
    });
  }
  return labels;
}

export function chooseBiblePassageVersion(api, initialVersions, passageOrPassages, { concurrency = 4, pendingCatalog = null, label = "" } = {}) {
  const isMulti = Array.isArray(passageOrPassages);
  const targetPassages = isMulti ? passageOrPassages : [passageOrPassages];
  const commonVersion = targetPassages.length > 0 &&
    targetPassages.every(p => p.version === targetPassages[0].version)
    ? targetPassages[0].version
    : null;

  const dialog = document.createElement("dialog");
  dialog.id = "biblePassageVersionDialog";
  dialog.className = "adw-dialog bible-passage-versions";
  dialog.setAttribute("aria-labelledby", "biblePassageVersionTitle");
  dialog.innerHTML = `
    <form method="dialog" class="adw-dialog__surface">
      <header class="adw-dialog__header">
        <button type="button" class="adw-dialog__button">Cancel</button>
        <h2 class="adw-dialog__title" id="biblePassageVersionTitle">Change Version</h2>
        <button type="submit" class="adw-dialog__button adw-dialog__button--suggested" value="change" disabled>Change</button>
      </header>
      <div class="adw-dialog__body">
        <strong id="biblePassageReference"></strong>
        <div role="radiogroup" aria-labelledby="biblePassageReference"></div>
        <div role="status">Checking versions…</div>
      </div>
    </form>`;
  const list = dialog.querySelector('[role="radiogroup"]');
  const status = dialog.querySelector('[role="status"]');
  const change = dialog.querySelector('[type="submit"]');
  dialog.querySelector("strong").textContent = label ||
    (isMulti ? `${targetPassages.length} readings` : targetPassages[0].reference);
  dialog.querySelector('[type="button"]').onclick = () => dialog.close();

  let catalog = [...initialVersions];
  let labels = versionLabels(catalog);
  const entries = new Map();
  const rows = new Map();
  const rowVersion = new WeakMap();
  const checked = new Set();
  const pendingQueue = [];
  const catalogCache = new Map();
  const sourceBooks = new Map();
  const sourceKey = p => `${p.version}\u0000${p.book}`;
  let sourcePromise = null;
  let sourcePending = false;
  let sourcesPreloaded = false;
  let activeWorkers = 0;
  let catalogLoading = Boolean(pendingCatalog);
  const workerLimit = Math.max(1, Number(concurrency) || 1);

  const getCatalog = version => {
    if (!catalogCache.has(version)) {
      catalogCache.set(
        version,
        Promise.resolve().then(() => api.getBookMetadata(version)).catch(() => null),
      );
    }
    return catalogCache.get(version);
  };

  const selected = () => entries.get(list.querySelector(":checked")?.value);
  const syncSubmit = () => {
    const hit = selected();
    change.disabled = !hit || (commonVersion !== null && hit.version === commonVersion);
  };
  list.onchange = syncSubmit;

  const syncStatus = () => {
    if (!dialog.open) return;
    const hasAlternative = commonVersion !== null
      ? [...entries.keys()].some(key => key !== commonVersion)
      : entries.size > 0;
    const busy = sourcePending || activeWorkers > 0 || pendingQueue.length > 0 || catalogLoading;
    if (busy) {
      status.textContent = hasAlternative ? "Checking more versions…" : "Checking versions…";
    } else {
      status.textContent = hasAlternative
        ? ""
        : isMulti
          ? "No shared versions are available for all selected readings."
          : "No other versions are available for this passage.";
    }
  };

  const versionRank = version => {
    if (commonVersion !== null && version === commonVersion) return -1;
    const index = catalog.findIndex(m => m.abbreviation === version);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };

  const setRowText = (nameEl, metadata) => {
    const labelText = labels.get(metadata) ?? metadata.abbreviation;
    nameEl.textContent = labelText;
    if (metadata.version && metadata.version !== labelText) {
      const description = document.createElement("small");
      description.textContent = metadata.version;
      nameEl.append(description);
    }
  };

  const sortPendingQueue = () => {
    pendingQueue.sort((left, right) => {
      const leftCurrent = commonVersion !== null && left.abbreviation === commonVersion;
      const rightCurrent = commonVersion !== null && right.abbreviation === commonVersion;
      if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1;
      const leftWeb = isWebBibleVersion(left.abbreviation);
      const rightWeb = isWebBibleVersion(right.abbreviation);
      if (leftWeb !== rightWeb) return Number(leftWeb) - Number(rightWeb);
      return catalog.indexOf(left) - catalog.indexOf(right);
    });
  };

  const upsertRow = (version, value) => {
    if (!dialog.open) return;
    const metadata = catalog.find(m => m.abbreviation === version);
    if (!metadata) return;
    entries.set(version, value);
    const existing = rows.get(version);
    if (existing) {
      existing.metadata = metadata;
      setRowText(existing.name, metadata);
      syncSubmit();
      syncStatus();
      return;
    }
    const row = document.createElement("label");
    rowVersion.set(row, version);
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "version";
    radio.value = version;
    radio.checked = commonVersion !== null && version === commonVersion;
    const name = document.createElement("span");
    setRowText(name, metadata);
    row.append(radio, name);
    const rank = versionRank(version);
    const before = [...list.children].find(child => versionRank(rowVersion.get(child)) > rank) || null;
    list.insertBefore(row, before);
    rows.set(version, { row, name, radio, metadata });
    if (entries.size === 1 && !list.contains(document.activeElement)) radio.focus();
    syncSubmit();
    syncStatus();
  };

  const probeVersion = async metadata => {
    const version = metadata.abbreviation;
    const isCurrent = () => dialog.open && catalog.some(m => m.abbreviation === version);
    if (!isCurrent()) return;
    if (targetPassages.some(p => isWebBibleVersion(version) && p.selectedVerses.length > MAX_WEB_BIBLE_SELECTED_VERSES)) {
      return;
    }
    const bookCatalog = await getCatalog(version);
    if (!isCurrent() || bookCatalog?.error || bookCatalog?.version !== version || !bookCatalog.books?.length) {
      return;
    }
    const resolvedEntries = [];
    for (const p of targetPassages) {
      if (!isCurrent()) return;
      const key = sourceKey(p);
      const result = await checkPassageWithCatalog(
        api,
        bookCatalog,
        metadata,
        p,
        sourceBooks.get(key),
        isCurrent,
        p.version === version ? target => { if (target) sourceBooks.set(key, target); } : undefined,
      );
      if (!isCurrent() || !result?.match) return;
      resolvedEntries.push(result.match.entry);
    }
    if (!dialog.open || !catalog.some(m => m.abbreviation === version)) return;
    upsertRow(version, { version, entries: resolvedEntries });
  };

  const preloadOtherSourceBooks = async skipVersion => {
    const distinctVersions = [...new Set(targetPassages.map(p => p.version))]
      .filter(version => version && version !== skipVersion);
    if (!distinctVersions.length) return;
    await Promise.allSettled(distinctVersions.map(async version => {
      const bookCatalog = await getCatalog(version);
      if (bookCatalog?.error || bookCatalog?.version !== version || !bookCatalog.books?.length) return;
      for (const p of targetPassages) {
        if (p.version !== version) continue;
        const target = bookForPassage(bookCatalog.books, p.book, sourceBooks.get(sourceKey(p)));
        if (target) sourceBooks.set(sourceKey(p), target);
      }
    }));
  };

  const enqueueVersions = items => {
    for (const metadata of items) {
      const version = metadata.abbreviation;
      if (checked.has(version)) continue;
      checked.add(version);
      pendingQueue.push(metadata);
    }
    sortPendingQueue();
  };

  const startWorkers = () => {
    if (!dialog.open) return;
    while (activeWorkers < workerLimit && pendingQueue.length > 0) {
      const metadata = pendingQueue.shift();
      activeWorkers++;
      void probeVersion(metadata).finally(() => {
        activeWorkers--;
        if (!dialog.open) return;
        startWorkers();
        syncStatus();
      });
    }
    syncStatus();
  };

  const pump = () => {
    if (!dialog.open) return;
    if (sourcePromise) {
      syncStatus();
      return;
    }
    const currentIndex = commonVersion !== null
      ? pendingQueue.findIndex(m => m.abbreviation === commonVersion)
      : -1;
    if (currentIndex >= 0 && !sourcesPreloaded) {
      const [currentMeta] = pendingQueue.splice(currentIndex, 1);
      sourcePending = true;
      sourcePromise = Promise.allSettled([
        probeVersion(currentMeta),
        preloadOtherSourceBooks(currentMeta.abbreviation),
      ]).finally(() => {
        sourcesPreloaded = true;
        sourcePending = false;
        sourcePromise = null;
        if (!dialog.open) return;
        startWorkers();
      });
      syncStatus();
      return;
    }
    if (!sourcesPreloaded && targetPassages.some(p => p.version)) {
      sourcePending = true;
      sourcePromise = preloadOtherSourceBooks(null).finally(() => {
        sourcesPreloaded = true;
        sourcePending = false;
        sourcePromise = null;
        if (!dialog.open) return;
        startWorkers();
      });
      syncStatus();
      return;
    }
    startWorkers();
  };

  dialog.updateVersions = nextVersions => {
    if (!dialog.open) return;
    catalog = [...(nextVersions || [])];
    labels = versionLabels(catalog);
    const validKeys = new Set(catalog.map(m => m.abbreviation));
    let removedChecked = false;
    for (const version of [...checked]) {
      if (!validKeys.has(version)) checked.delete(version);
    }
    for (let i = pendingQueue.length - 1; i >= 0; i--) {
      if (!validKeys.has(pendingQueue[i].abbreviation)) pendingQueue.splice(i, 1);
    }
    for (const [version, record] of [...rows.entries()]) {
      if (!validKeys.has(version)) {
        if (record.radio.checked) removedChecked = true;
        record.row.remove();
        rows.delete(version);
        entries.delete(version);
      } else {
        const latest = catalog.find(m => m.abbreviation === version);
        if (latest) {
          record.metadata = latest;
          setRowText(record.name, latest);
        }
      }
    }
    if (removedChecked && commonVersion !== null) {
      const currentRow = rows.get(commonVersion);
      if (currentRow) currentRow.radio.checked = true;
    }
    const ordered = [...rows.entries()].sort(([left], [right]) => versionRank(left) - versionRank(right));
    for (let i = 0; i < ordered.length; i++) {
      const row = ordered[i][1].row;
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] || null);
    }
    enqueueVersions(catalog);
    syncSubmit();
    pump();
  };

  document.body.append(dialog);
  const result = new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      const hit = selected();
      resolve(
        dialog.returnValue === "change" && hit
          ? (isMulti ? hit.entries : hit.entries[0])
          : null,
      );
    };
  });
  dialog.showModal();
  if (pendingCatalog) {
    Promise.resolve(pendingCatalog).catch(() => {}).finally(() => {
      catalogLoading = false;
      syncStatus();
    });
  }
  enqueueVersions(catalog);
  pump();
  return result;
}

/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { bibleVersionOptionLabel, isWebBibleVersion } from "../shared/bible-providers.mjs";

async function readEdition(key, getBookMetadata) {
  try {
    const { books, error, version } = await getBookMetadata(key);
    if (error || (version && key !== version) || !books?.length) return null;
    const chapters = new Set();
    for (const book of books) {
      if (!book.code || !(book.numbers?.length || book.chapters > 0)) return null;
      const numbers = book.numbers?.length
        ? book.numbers
        : Array.from({ length: book.chapters }, (_, index) => index + 1);
      for (const number of numbers) chapters.add(`${book.code}.${number}`);
    }
    return { key, books, chapters };
  } catch {
    // An unavailable catalog cannot prove that another edition covers it.
    return null;
  }
}

async function editionChoices(keys, getBookMetadata) {
  const editions = await Promise.all(keys.map(key => readEdition(key, getBookMetadata)));
  const ranked = editions.filter(Boolean).sort((a, b) =>
    b.books.length - a.books.length || b.chapters.size - a.chapters.size);
  const retained = [];
  const choices = new Map();
  for (const edition of ranked) {
    // One other edition must cover the entire book and chapter list.
    if (retained.some(other => edition.chapters.isSubsetOf(other.chapters))) continue;
    const largest = retained[0];
    const extra = largest && edition.books.find(book =>
      !largest.books.some(candidate => candidate.code === book.code));
    const count = edition.books.length === 1 ? "1 book" : `${edition.books.length} books`;
    let label = extra?.code === "DAG" ? "Greek Daniel" : extra?.name;
    if (largest && !label) {
      const [extraChapter] = edition.chapters.difference(largest.chapters);
      const [code, number] = extraChapter.split(".");
      const book = edition.books.find(book => book.code === code);
      label = `${book.name || code} ${number}`;
    }
    choices.set(edition.key, { label: label || count, title: label ? `${count} · Includes ${label}` : count });
    retained.push(edition);
  }
  editions.forEach((edition, index) => {
    if (!edition) choices.set(keys[index], { label: `Edition ${index + 1}` });
  });
  return choices;
}

export function createBibleVersionPicker(select, editionSelect, getBookMetadata) {
  const byVersion = new Map();
  let revision = 0;

  // Compare only the requested translation. Keep the resulting choices until
  // the catalog refreshes, without holding on to book or chapter metadata.
  function choicesFor(group) {
    return group.choices ??= editionChoices([...group.versions.keys()], getBookMetadata);
  }

  async function preferredVersion(version, { preserveDistinct = false } = {}) {
    const group = byVersion.get(version);
    if (!group || group.versions.size === 1) return version;
    const choices = await choicesFor(group);
    if (preserveDistinct && choices.has(version)) return version;
    return choices.keys().next().value;
  }

  function showEditions(group, version, choices) {
    if (group !== byVersion.get(version) || select.value !== version) return;
    editionSelect.hidden = choices.size < 2;
    if (editionSelect.hidden) {
      editionSelect.replaceChildren();
      return;
    }
    const options = Array.from(choices, ([key, { label, title }]) => {
      const option = new Option(label, key);
      option.title = title || group.versions.get(key).version;
      return option;
    });
    if (!choices.has(version)) options.push(new Option("Saved edition", version));
    editionSelect.replaceChildren(...options);
    editionSelect.value = version;
  }

  // Loading a saved passage must keep its exact edition, even when it is
  // normally omitted from the picker.
  function selectVersion(version) {
    const group = byVersion.get(version);
    if (!group) return;
    revision++;
    group.option.value = version;
    group.option.title = group.versions.get(version).version;
    select.value = version;
    if (group.versions.size > 1) {
      if (!group.choices) editionSelect.hidden = true;
      void choicesFor(group).then(choices => showEditions(group, version, choices));
    } else {
      editionSelect.hidden = true;
      editionSelect.replaceChildren();
    }
  }

  async function chooseVersion(control) {
    const request = ++revision;
    const requested = control.value;
    if (control === select) editionSelect.hidden = true;
    const version = control === editionSelect ? requested : await preferredVersion(requested);
    if (request !== revision || control.value !== requested) return null;
    selectVersion(version);
    return version;
  }

  function setVersions(versions, preferred = select.value) {
    const localAbbreviations = new Set(versions
      .filter(v => !isWebBibleVersion(v.abbreviation))
      .map(v => (v.attribution?.abbreviation || v.abbreviation).toUpperCase()));
    const groups = new Map();
    byVersion.clear();
    for (const metadata of versions) {
      const key = metadata.abbreviation;
      const label = bibleVersionOptionLabel(metadata, localAbbreviations);
      if (!groups.has(label)) {
        const option = new Option(label, key);
        option.title = metadata.version;
        groups.set(label, { option, versions: new Map() });
      }
      const group = groups.get(label);
      group.versions.set(key, metadata);
      byVersion.set(key, group);
    }
    select.replaceChildren(...Array.from(groups.values(), group => group.option));
    if (!byVersion.has(preferred)) return chooseVersion(select);
    selectVersion(preferred);
  }

  return { setVersions, selectVersion, preferredVersion, chooseVersion };
}

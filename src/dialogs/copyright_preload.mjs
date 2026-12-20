/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/
import { contextBridge, ipcRenderer } from "electron/renderer";
import {
  buildBibleCopyrightEntries,
  filterBibleCopyrightGroups,
} from "../shared/bible-copyright.mjs";

let loadedGroups = [];
let focusVersion = "";
let hasScrolledToFocus = false;
let loadSeq = 0;

function setStatus(message, { isError = false } = {}) {
  const statusEl = document.getElementById("copyrightStatus");
  if (!statusEl) return;
  const text = String(message || "").trim();
  statusEl.textContent = text;
  statusEl.classList.toggle("is-error", Boolean(text && isError));
  statusEl.hidden = !text;
}

function updateCount(filteredGroups, totalCount) {
  const countEl = document.getElementById("copyrightCount");
  if (!countEl) return;
  const visibleCount = filteredGroups.reduce((sum, group) => sum + group.entries.length, 0);
  if (totalCount === 0) {
    countEl.textContent = "0 translations";
  } else if (visibleCount === totalCount) {
    countEl.textContent = `${totalCount} ${totalCount === 1 ? "translation" : "translations"}`;
  } else {
    countEl.textContent = `${visibleCount} of ${totalCount} translations`;
  }
}

function totalEntries(groups) {
  return groups.reduce((sum, group) => sum + group.entries.length, 0);
}

function renderCard(entry) {
  const card = document.createElement("article");
  card.className = "copyright-card";
  card.dataset.versionKey = entry.key;
  if (focusVersion && entry.key === focusVersion) {
    card.classList.add("is-focused");
  }

  const header = document.createElement("div");
  header.className = "copyright-card__header";

  const titleWrap = document.createElement("div");
  titleWrap.className = "copyright-card__title-wrap";

  const nameEl = document.createElement("h2");
  nameEl.className = "copyright-card__name";
  nameEl.textContent = entry.name;
  titleWrap.appendChild(nameEl);

  const abbrBadge = document.createElement("span");
  abbrBadge.className = "copyright-badge copyright-badge--accent";
  abbrBadge.textContent = entry.displayAbbreviation;
  titleWrap.appendChild(abbrBadge);

  if (entry.language) {
    const langBadge = document.createElement("span");
    langBadge.className = "copyright-badge";
    langBadge.textContent = entry.language;
    titleWrap.appendChild(langBadge);
  }

  if (entry.publicDomain) {
    const pdBadge = document.createElement("span");
    pdBadge.className = "copyright-badge copyright-badge--pd";
    pdBadge.textContent = "Public Domain";
    titleWrap.appendChild(pdBadge);
  }

  header.appendChild(titleWrap);
  card.appendChild(header);

  const noticeEl = document.createElement("p");
  noticeEl.className = "copyright-card__notice";
  if (entry.notice) {
    noticeEl.textContent = entry.notice;
  } else {
    noticeEl.classList.add("copyright-card__notice--empty");
    noticeEl.textContent = "No copyright notice provided by this source.";
  }
  card.appendChild(noticeEl);

  if (entry.links.length > 0) {
    const linksEl = document.createElement("div");
    linksEl.className = "copyright-card__links";
    for (const link of entry.links) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "copyright-link-button";
      btn.textContent =
        link.kind === "publisher"
          ? `Publisher Website (${link.label}) \u2197`
          : `API.Bible (${link.label}) \u2197`;
      btn.title = link.url;
      btn.addEventListener("click", () => {
        setStatus("");
        void ipcRenderer
          .invoke("bible-rpc", "bible.openAttributionUrl", [entry.key, link.url])
          .catch((error) => {
            setStatus(error?.message || "Could not open publisher link.", { isError: true });
          });
      });
      linksEl.appendChild(btn);
    }
    card.appendChild(linksEl);
  }

  return card;
}

function renderCopyrights({ scrollToFocus = false } = {}) {
  const container = document.getElementById("copyrightSections");
  const filterInput = document.getElementById("copyrightFilterInput");
  if (!container) return;

  const query = filterInput ? filterInput.value : "";
  const filteredGroups = filterBibleCopyrightGroups(loadedGroups, query);
  updateCount(filteredGroups, totalEntries(loadedGroups));

  container.replaceChildren();
  if (filteredGroups.length === 0) {
    const emptyEl = document.createElement("p");
    emptyEl.className = "copyright-empty";
    emptyEl.textContent = totalEntries(loadedGroups) === 0
      ? "No active Bible translations are currently available."
      : "No translations match your filter.";
    container.appendChild(emptyEl);
    return;
  }

  let focusedCard = null;
  for (const group of filteredGroups) {
    const section = document.createElement("section");
    section.className = "copyright-group";
    section.dataset.groupId = group.id;

    const title = document.createElement("h2");
    title.className = "copyright-group__title";
    title.textContent = group.title;
    section.appendChild(title);

    const list = document.createElement("div");
    list.className = "copyright-group__list";
    for (const entry of group.entries) {
      const card = renderCard(entry);
      if (focusVersion && entry.key === focusVersion) {
        focusedCard = card;
      }
      list.appendChild(card);
    }
    section.appendChild(list);
    container.appendChild(section);
  }

  if (focusedCard && (scrollToFocus || !hasScrolledToFocus)) {
    hasScrolledToFocus = true;
    focusedCard.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

async function loadCopyrights() {
  const seq = ++loadSeq;
  setStatus("Loading Bible copyrights…");
  try {
    const versions = await ipcRenderer.invoke("bible-rpc", "bible.getVersions", []);
    if (seq !== loadSeq) return;
    const { groups } = buildBibleCopyrightEntries(versions);
    loadedGroups = groups;
    setStatus("");
    renderCopyrights({ scrollToFocus: false });
  } catch (error) {
    if (seq !== loadSeq) return;
    loadedGroups = [];
    renderCopyrights({ scrollToFocus: false });
    setStatus(error?.message || "Could not load Bible copyright notices.", { isError: true });
  }
}

function wireCopyrightDialog() {
  const params = new URLSearchParams(window.location.search);
  focusVersion = (params.get("version") || "").trim();

  const minimizeButton = document.querySelector(".window-control.minimize");
  const maximizeButton = document.querySelector(".window-control.maximize");
  const closeButton = document.querySelector(".window-control.close");
  const filterInput = document.getElementById("copyrightFilterInput");

  minimizeButton?.addEventListener("click", () => ipcRenderer.send("minimize-window"));
  maximizeButton?.addEventListener("click", () => ipcRenderer.send("maximize-window"));
  closeButton?.addEventListener("click", () => window.close());

  ipcRenderer.on("maximize-change", (_event, isMaximized) => {
    maximizeButton?.setAttribute("data-maximized", isMaximized);
    document.querySelector(".window-container")?.classList.toggle("maximized", Boolean(isMaximized));
  });

  ipcRenderer.on("bible-copyright-focus", (_event, version) => {
    focusVersion = typeof version === "string" ? version.trim().slice(0, 128) : "";
    hasScrolledToFocus = false;
    if (filterInput && filterInput.value) {
      filterInput.value = "";
    }
    renderCopyrights({ scrollToFocus: true });
  });

  ipcRenderer.on("bible-providers-changed", () => {
    void loadCopyrights();
  });

  filterInput?.addEventListener("input", () => {
    renderCopyrights({ scrollToFocus: false });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      window.close();
    }
  });
}

contextBridge.exposeInMainWorld("copyrightDialog", {
  refresh: loadCopyrights,
});

if (document.readyState === "loading") {
  document.addEventListener(
    "DOMContentLoaded",
    () => {
      wireCopyrightDialog();
      void loadCopyrights();
    },
    { once: true },
  );
} else {
  wireCopyrightDialog();
  void loadCopyrights();
}

import { serializeSongEditorDocument, parseSongEditorDocument, parseSongEditorArrangement, validateSongEditorArrangement } from "../shared/song-editor-document.mjs";
import { queueEntryFromSong, resolvedSongPresentation } from "../shared/app-song-utils.mjs";
import { waitForTextFonts } from "../shared/text-measure.mjs";
import { createNativeSlideRenderer } from "../shared/native-slide-renderer.mjs";

const copy = (value) => structuredClone(value);
const uid = () => `edit_${crypto.randomUUID()}`;

/** Lyrics are the editable source; generated slides are never written back into it. */
export function createSongLyricsEditor({ root, song, getRender, onChange, resolvePreviewItem, paintPreview: injectedPainter }) {
  const doc = root.ownerDocument;
  const el = (id) => root.querySelector(`#${id}`);
  const textarea = el("songLyricsDocument");
  const strip = el("songGeneratedSlides");
  const controller = new AbortController();
  let arrangementListeners = new AbortController();
  let thumbnailListeners = new AbortController();
  const renderers = new Map();
  function paintPreview(viewport, message) {
    if (injectedPainter) return injectedPainter(viewport, message);
    if (!renderers.has(viewport)) renderers.set(viewport, createNativeSlideRenderer({ viewport }));
    renderers.get(viewport).render(message);
  }
  const listen = (node, event, handler, owner = controller) =>
    node?.addEventListener(event, handler, { signal: owner.signal });
  const saved = song.metadata?.extra?.lyricsEditor;
  const pseudoIds = new Set(saved?.pseudoSectionIds || []);
  let documentState = serializeSongEditorDocument({ ...copy(song), sections: song.sections.filter((s) => !pseudoIds.has(s.id)), playOrder: [] });
  let entries = copy(saved?.entries || song.playOrder || []).map((entry) => typeof entry === "string" ? { id: uid(), sectionId: entry } : { ...entry, id: entry.id || uid() });
  let customOrder = saved?.customOrder ?? entries.length > 0;
  let selectedSlideId = null;
  let slides = [];
  let previewItem = null;
  let timer;
  let revision = 0;
  let disposed = false;
  let orderDiagnostics = [];
  let parseDiagnostics = [];
  let history = [];
  let future = [];
  let dragPayload = null;
  const dragType = "application/x-ems-song-arrangement";
  textarea.value = documentState.text;

  const state = () => ({ documentState: copy(documentState), entries: copy(entries), customOrder });
  let committedState = state();
  el("songEditorAuthor").value = (song.metadata?.authors || []).join(", ");
  el("songLyricsCopyright").value = song.metadata?.copyright || "";
  el("songLyricsCcli").value = song.metadata?.ccliNumber || "";
  function checkpoint() {
    history.push(committedState);
    if (history.length > 100) history.shift();
    future = [];
  }
  function restore(value) {
    documentState = copy(value.documentState);
    entries = copy(value.entries);
    customOrder = value.customOrder;
    textarea.value = documentState.text;
    orderDiagnostics = [];
    parseDiagnostics = documentState.diagnostics.filter((d) => d.code !== "plain-text-lossy");
    changed();
  }
  function undo() {
    if (!history.length) return;
    future.push(state());
    restore(history.pop());
  }
  function redo() {
    if (!future.length) return;
    history.push(state());
    restore(future.pop());
  }
  function sourceEntries() {
    return documentState.song.sections.map((section) => ({ id: `source_${section.id}`, sectionId: section.id, enabled: true }));
  }
  function snapshot() {
    const result = copy(documentState.song);
    result.title = el("songEditorTitle").value.trim() || "Untitled Song";
    result.presentation = { ...result.presentation, explicitPageBoundaries: false };
    const pseudoSectionIds = [];
    const activeEntries = customOrder ? entries : sourceEntries();
    result.playOrder = activeEntries.map((entry) => {
      if (!entry.target?.kind) return copy(entry);
      const kind = entry.target.kind;
      let id = `editor_${kind}`;
      while (result.sections.some((section) => section.id === id) && !pseudoSectionIds.includes(id)) id += "_";
      if (!pseudoSectionIds.includes(id)) {
        pseudoSectionIds.push(id);
        result.sections.push({ id, kind, label: kind === "title" ? "Title" : "Blank", blocks: [
          { id: `${id}_line`, type: "lyricLine", primary: { lang: "en", segments: [{ type: "text", text: kind === "title" ? result.title : "" }] } },
        ] });
      }
      return { id: entry.id, sectionId: id, enabled: entry.enabled !== false };
    });
    // Keep the disabled custom order in metadata; playOrder always describes playback.
    result.metadata = { ...result.metadata,
      authors: el("songEditorAuthor").value.split(",").map((author) => author.trim()).filter(Boolean),
      copyright: el("songLyricsCopyright").value,
      ccliNumber: el("songLyricsCcli").value.trim() || null,
      extra: { ...result.metadata?.extra, lyricsEditor: {
      version: 1, customOrder, entries: copy(entries), pseudoSectionIds,
    } } };
    return result;
  }
  function diagnostics() {
    return [...parseDiagnostics, ...(customOrder ? [...orderDiagnostics, ...validateSongEditorArrangement(entries, documentState.song).diagnostics] : []),
      ...(customOrder && !entries.some((entry) => entry.enabled !== false) ? [{ severity: "error", message: "Add an arrangement section or turn off custom order." }] : []),
      ...(!documentState.song.sections.length ? [{ severity: "error", message: "Add lyrics before saving." }] : [])];
  }
  function validate() {
    const issues = diagnostics();
    const valid = !issues.some((issue) => issue.severity === "error");
    el("songLyricsDiagnostics").textContent = issues.map((issue) => issue.message).join(" ");
    el("songEditorSaveBtn").disabled = !valid;
    el("songEditorSaveScheduleBtn").disabled = !valid;
    textarea.setAttribute("aria-invalid", String(parseDiagnostics.some((d) => d.severity === "error")));
    el("songArrangementOrder").setAttribute("aria-invalid", String(!valid && issues.some((d) => d.entryIndex != null || d.code?.includes("reference"))));
    return valid;
  }
  function entryLabel(entry) {
    if (entry.target?.kind) return entry.target.kind.toUpperCase();
    const section = documentState.song.sections.find((s) => s.id === entry.sectionId);
    if (!section) return entry.reference || `Missing: ${entry.sectionId}`;
    const duplicates = documentState.song.sections.filter((s) => s.label === section.label);
    return (section.label || "Unlabeled") + (duplicates.length > 1 ? ` (${duplicates.indexOf(section) + 1})` : "");
  }
  function orderText() {
    return entries.map((entry) => {
      if (entry.target?.kind) return entry.target.kind.toUpperCase();
      const section = documentState.song.sections.find((s) => s.id === entry.sectionId);
      if (!section) return entry.reference || entry.sectionId;
      return documentState.song.sections.filter((s) => s.label === section.label).length > 1 || !section.label
        ? section.id : `{${section.label}}`;
    }).join(", ");
  }
  function button(text, label, action, owner = arrangementListeners) {
    const node = doc.createElement("button");
    node.type = "button";
    node.textContent = text;
    node.setAttribute("aria-label", label);
    node.title = label;
    listen(node, "click", () => { if (!disposed) action(); }, owner);
    return node;
  }
  function mutateEntries(action, focusIndex = null) {
    checkpoint();
    action();
    orderDiagnostics = [];
    changed();
    if (focusIndex != null) el("songArrangementChips").querySelectorAll(".song-lyrics-editor__chip")[focusIndex]?.querySelector("select")?.focus();
  }
  function move(from, to) {
    const active = customOrder ? entries : sourceEntries();
    if (from === to || from < 0 || from >= active.length || to < 0 || to >= active.length) return;
    mutateEntries(() => {
      if (!customOrder) { entries = active; customOrder = true; }
      entries.splice(to, 0, entries.splice(from, 1)[0]);
    }, to);
    announce(`Moved ${entryLabel(entries[to])} to position ${to + 1}.`);
  }
  function announce(message) {
    el("songArrangementStatus").textContent = message;
  }
  function addEntry(entry, index) {
    mutateEntries(() => {
      if (!customOrder) { entries = sourceEntries(); customOrder = true; }
      entries.splice(index, 0, { ...copy(entry), id: uid(), enabled: true });
    }, index);
    announce(`Added ${entryLabel(entry)} at position ${index + 1}.`);
  }
  function clearDrag() {
    dragPayload = null;
    root.querySelectorAll(".is-drop-target, .is-dragging").forEach((node) => node.classList.remove("is-drop-target", "is-dragging"));
  }
  function draggable(node, payload) {
    node.draggable = true;
    listen(node, "dragstart", (event) => {
      dragPayload = payload;
      event.dataTransfer.effectAllowed = payload.kind === "move" ? "move" : "copy";
      event.dataTransfer.setData(dragType, JSON.stringify(payload));
      node.classList.add("is-dragging");
    }, arrangementListeners);
    listen(node, "dragend", clearDrag, arrangementListeners);
  }
  function dropTarget(node, getIndex) {
    listen(node, "dragover", (event) => {
      if (!dragPayload || !event.dataTransfer.types.includes(dragType)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = dragPayload.kind === "move" ? "move" : "copy";
      root.querySelectorAll(".is-drop-target").forEach((target) => target.classList.remove("is-drop-target"));
      node.classList.add("is-drop-target");
      if (node.classList.contains("song-lyrics-editor__chip")) {
        node.dataset.dropEdge = event.clientY < node.getBoundingClientRect().top + node.offsetHeight / 2 ? "before" : "after";
      }
      // Keep long arrangements usable without leaving the drag operation.
      const body = el("songArrangementChips");
      const bounds = body.getBoundingClientRect();
      if (event.clientY < bounds.top + 32) body.scrollTop -= 16;
      if (event.clientY > bounds.bottom - 32) body.scrollTop += 16;
    }, arrangementListeners);
    listen(node, "dragleave", (event) => {
      if (!node.contains(event.relatedTarget)) node.classList.remove("is-drop-target");
    }, arrangementListeners);
    listen(node, "drop", (event) => {
      if (!dragPayload || !event.dataTransfer.types.includes(dragType)) return;
      event.preventDefault();
      event.stopPropagation();
      const payload = dragPayload;
      const index = getIndex(event);
      clearDrag();
      if (payload.kind === "add") addEntry(payload.entry, index);
      else move(payload.index, index > payload.index ? index - 1 : index);
    }, arrangementListeners);
  }
  function renderArrangement() {
    arrangementListeners.abort();
    arrangementListeners = new AbortController();
    el("songArrangementCustom").checked = customOrder;
    el("songArrangementOrder").disabled = !customOrder;
    el("songArrangementAdd").disabled = false;
    if (doc.activeElement !== el("songArrangementOrder")) el("songArrangementOrder").value = orderText();
    const chips = el("songArrangementChips");
    chips.replaceChildren();
    const activeEntries = customOrder ? entries : sourceEntries();
    el("songArrangementCount").textContent = String(activeEntries.length);
    const palette = el("songArrangementPalette");
    palette.replaceChildren();
    const available = documentState.song.sections.map((section) => ({ sectionId: section.id }));
    available.push({ target: { kind: "title" } }, { target: { kind: "blank" } });
    for (const entry of available) {
      const item = button("", `Add ${entryLabel(entry)} to arrangement`, () => addEntry(entry, activeEntries.length));
      item.className = "song-lyrics-editor__palette-item";
      const name = doc.createElement("strong");
      name.textContent = entryLabel(entry);
      const excerpt = doc.createElement("span");
      excerpt.textContent = sectionExcerpt(entry) || (entry.target?.kind === "title" ? "Song title slide" : "Empty slide");
      item.append(name, excerpt);
      draggable(item, { kind: "add", entry });
      palette.append(item);
    }
    const slot = (index) => {
      const node = doc.createElement("div");
      node.className = "song-lyrics-editor__drop-slot";
      node.dataset.insertIndex = String(index);
      node.setAttribute("aria-hidden", "true");
      dropTarget(node, () => index);
      chips.append(node);
    };
    slot(0);
    activeEntries.forEach((entry, index) => {
      const chip = doc.createElement("div");
      chip.className = "song-lyrics-editor__chip";
      const position = doc.createElement("span");
      position.className = "song-lyrics-editor__position";
      position.textContent = String(index + 1);
      const content = doc.createElement("div");
      content.className = "song-lyrics-editor__chip-content";
      const select = doc.createElement("select");
      select.setAttribute("aria-label", `Arrangement occurrence ${index + 1}`);
      const options = documentState.song.sections.map((section) => [section.id, entryLabel({ sectionId: section.id })]);
      options.push(["@title", "TITLE"], ["@blank", "BLANK"]);
      const value = entry.target?.kind ? `@${entry.target.kind}` : entry.sectionId || entry.reference;
      if (!options.some(([key]) => key === value)) options.push([value, entryLabel(entry)]);
      for (const [key, label] of options) select.add(new Option(label, key));
      select.value = value;
      select.disabled = !customOrder;
      listen(select, "change", () => mutateEntries(() => {
        entries[index] = { id: entry.id, enabled: true, ...(select.value.startsWith("@") ? { target: { kind: select.value.slice(1) } } : { sectionId: select.value }) };
      }, index), arrangementListeners);
      const excerpt = doc.createElement("span");
      excerpt.className = "song-lyrics-editor__excerpt";
      excerpt.textContent = sectionExcerpt(entry);
      content.append(select, excerpt);
      chip.append(position, content);
      dropTarget(chip, (event) => index + (event.clientY >= chip.getBoundingClientRect().top + chip.offsetHeight / 2 ? 1 : 0));
      {
        const handle = button("", `Drag occurrence ${index + 1} to reorder`, () => select.focus());
        handle.className = "song-lyrics-editor__drag-handle";
        handle.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5" cy="4" r="1"/><circle cx="11" cy="4" r="1"/><circle cx="5" cy="8" r="1"/><circle cx="11" cy="8" r="1"/><circle cx="5" cy="12" r="1"/><circle cx="11" cy="12" r="1"/></svg>';
        draggable(chip, { kind: "move", index });
        const left = button("", `Move occurrence ${index + 1} up`, () => move(index, index - 1));
        const right = button("", `Move occurrence ${index + 1} down`, () => move(index, index + 1));
        left.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 10 4-4 4 4" stroke-width="1.5"/></svg>';
        right.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke-width="1.5"/></svg>';
        left.title = "Move section up";
        right.title = "Move section down";
        left.disabled = index === 0;
        right.disabled = index === activeEntries.length - 1;
        const remove = button("", `Remove occurrence ${index + 1}`, () => mutateEntries(() => entries.splice(index, 1), Math.max(0, index - 1)));
        remove.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" stroke-width="1.5"/></svg>';
        chip.prepend(handle);
        chip.append(left, right);
        if (customOrder) chip.append(remove);
      }
      chips.append(chip);
      slot(index + 1);
    });
    if (!activeEntries.length) {
      const empty = doc.createElement("p");
      empty.className = "song-lyrics-editor__empty-arrangement";
      empty.textContent = "Drop a section here to start your arrangement";
      dropTarget(empty, () => 0);
      chips.append(empty);
    }
  }
  function sectionExcerpt(entry) {
    const section = documentState.song.sections.find((s) => s.id === entry.sectionId);
    return section?.blocks.filter((block) => block.type === "lyricLine").map((block) => block.primary?.segments?.map((run) => run.text).join("") || "").filter(Boolean).slice(0, 2).join(" / ") || "";
  }
  function changed() {
    committedState = state();
    onChange(snapshot());
    renderArrangement();
    validate();
    syncEmphasis();
    refresh();
  }
  function parseText() {
    if (textarea.value === documentState.text) return;
    checkpoint();
    documentState = parseSongEditorDocument(textarea.value, { previousDocument: documentState });
    for (const section of documentState.song.sections) {
      delete section.slideObjects;
      delete section.slideTextObjects;
    }
    parseDiagnostics = documentState.diagnostics;
    changed();
  }
  function insert(text) {
    textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, "end");
    textarea.focus();
    parseText();
  }
  function applyStyle(style, scope = "selection") {
    checkpoint();
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selectedSlide = slides.find((s) => s.slideId === selectedSlideId);
    const selectedBlocks = new Set(selectedSlide?.blocks.map((b) => b.id));
    for (const section of documentState.song.sections) {
      for (const block of section.blocks) {
        const source = documentState.sourceMap.find((r) => r.type === "block" && r.blockId === block.id && r.sectionId === section.id);
        if (!source || block.type !== "lyricLine") continue;
        if (scope === "page" && (section.id !== selectedSlide?.sectionId || !selectedBlocks.has(block.id))) continue;
        if (scope === "selection" && (start >= source.end || end <= source.contentStart)) continue;
        let offset = source.contentStart;
        block.primary.segments = block.primary.segments.flatMap((run) => {
          const from = scope === "selection" ? Math.max(0, start - offset) : 0;
          const to = scope === "selection" ? Math.min(run.text.length, end - offset) : run.text.length;
          offset += run.text.length;
          if (from >= to) return [run];
          return [
            ...(from > 0 ? [{ ...copy(run), text: run.text.slice(0, from) }] : []),
            { ...copy(run), text: run.text.slice(from, to), style: {
              ...run.style, ...style,
              ...(documentState.song.metadata?.extra?.easyworship ? { songEditor: { ...run.style?.songEditor, ...style } } : {}),
            } },
            ...(to < run.text.length ? [{ ...copy(run), text: run.text.slice(to) }] : []),
          ];
        });
      }
      // Legacy object projections must not override newly edited canonical lyrics.
      delete section.slideObjects;
      delete section.slideTextObjects;
    }
    changed();
  }
  function emphasisRuns() {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selected = [];
    for (const section of documentState.song.sections) {
      for (const block of section.blocks) {
        if (block.type !== "lyricLine") continue;
        const source = documentState.sourceMap.find((range) => range.type === "block" && range.blockId === block.id && range.sectionId === section.id);
        if (!source) continue;
        let offset = source.contentStart;
        for (const run of block.primary.segments) {
          const next = offset + run.text.length;
          if (start === end ? start >= offset && start < next : start < next && end > offset) selected.push(run);
          offset = next;
        }
      }
    }
    return selected;
  }
  function hasEmphasis(run, kind) {
    const style = { ...run.style, ...run.style?.songEditor };
    if (kind === "bold") {
      const weight = style.fontWeight ?? (style.bold != null ? (style.bold ? "700" : "400") : getRender().fontWeight ?? "700");
      return weight === "bold" || Number(weight) >= 600;
    }
    const fontStyle = style.fontStyle ?? (style.italic != null ? (style.italic ? "italic" : "normal") : getRender().fontStyle ?? "normal");
    return fontStyle === "italic" || fontStyle === "oblique";
  }
  function syncEmphasis() {
    const runs = emphasisRuns();
    for (const kind of ["bold", "italic"]) {
      el("songLyricsToolbar").querySelector(`[data-song-lyrics-action="${kind}"]`).setAttribute("aria-pressed", String(runs.length > 0 && runs.every((run) => hasEmphasis(run, kind))));
    }
  }
  function formatLyrics(kind) {
    // A caret formats its lyric line; a selection formats only the selected text.
    if (textarea.selectionStart === textarea.selectionEnd) {
      const caret = textarea.selectionStart;
      const source = documentState.sourceMap.find((range) => range.type === "block" && caret >= range.contentStart && caret <= range.end);
      if (!source) {
        el("songLyricsDiagnostics").textContent = "Place the cursor in a lyric line or select lyrics to format.";
        textarea.focus({ preventScroll: true });
        return;
      }
      textarea.setSelectionRange(source.contentStart, source.end);
    }
    const runs = emphasisRuns();
    if (!runs.length) {
      el("songLyricsDiagnostics").textContent = "Place the cursor in a lyric line or select lyrics to format.";
      textarea.focus({ preventScroll: true });
      return;
    }
    const active = runs.length > 0 && runs.every((run) => hasEmphasis(run, kind));
    if (kind === "bold") applyStyle({ fontWeight: active ? "400" : "700" });
    if (kind === "italic") applyStyle({ fontStyle: active ? "normal" : "italic" });
    if (kind === "clear") applyStyle({ fontWeight: "400", fontStyle: "normal" });
    const source = documentState.sourceMap.find((range) => range.type === "block" && textarea.selectionStart < range.end && textarea.selectionEnd > range.contentStart);
    const target = slides.find((slide) => slide.sectionId === source?.sectionId && slide.blocks.some((block) => block.id === source.blockId));
    if (target && !slides.find((slide) => slide.slideId === selectedSlideId)?.blocks.some((block) => block.id === source.blockId)) selectSlide(target);
    textarea.focus({ preventScroll: true });
  }
  function selectSlide(slide, selectSource = false) {
    selectedSlideId = slide.slideId;
    if (selectSource) {
      const ids = new Set(slide.blocks.map((b) => b.id));
      const ranges = documentState.sourceMap.filter((r) => r.sectionId === slide.sectionId && ids.has(r.blockId) && r.type === "block");
      if (ranges.length) {
        textarea.focus();
        textarea.setSelectionRange(ranges[0].start, ranges.at(-1).end);
      }
    }
    paintSelected();
    renderStrip();
  }
  function messageFor(slide) {
    return resolvedSongPresentation({ ...previewItem, currentSlideId: slide.slideId })?.message;
  }
  function paintSelected() {
    const preview = el("songEditorLivePreviewSlide");
    const slide = slides.find((s) => s.slideId === selectedSlideId) || slides[0];
    if (!slide) {
      const renderer = renderers.get(preview);
      if (renderer) renderer.clear();
      else preview.replaceChildren();
      selectedSlideId = null;
      return;
    }
    selectedSlideId = slide.slideId;
    paintPreview(preview, messageFor(slide));
    preview.setAttribute("aria-label", `${slide.sectionLabel}, part ${slide.chunkIndex + 1}. ${slide.bodyText}`);
  }
  // Only mount a window of thumbnails. The spacers preserve horizontal navigation.
  function renderStrip() {
    thumbnailListeners.abort();
    thumbnailListeners = new AbortController();
    const width = 176;
    const first = Math.max(0, Math.floor(strip.scrollLeft / width) - 2);
    const last = Math.min(slides.length, first + Math.ceil((strip.clientWidth || 900) / width) + 5);
    const scroll = strip.scrollLeft;
    for (const [viewport, renderer] of renderers) {
      if (viewport !== el("songEditorLivePreviewSlide")) { renderer.dispose(); renderers.delete(viewport); }
    }
    strip.replaceChildren();
    const spacer = (size) => { const node = doc.createElement("div"); node.style.flex = `0 0 ${size}px`; node.setAttribute("aria-hidden", "true"); return node; };
    if (first) strip.append(spacer(first * width - 10));
    slides.slice(first, last).forEach((slide, offset) => {
      const tile = button("", `${first + offset + 1}: ${slide.sectionLabel}, part ${slide.chunkIndex + 1}, occurrence ${slide.occurrenceIndex + 1}`, () => selectSlide(slide, true), thumbnailListeners);
      tile.className = "song-lyrics-editor__thumbnail";
      tile.setAttribute("aria-pressed", String(slide.slideId === selectedSlideId));
      const canvas = doc.createElement("div");
      canvas.className = "songs-preview-slide song-lyrics-editor__thumbnail-canvas";
      const label = doc.createElement("span");
      label.textContent = `${slide.slideId === selectedSlideId ? "Preview: " : ""}${slide.sectionLabel || "Lyrics"}.${slide.chunkIndex + 1}${slide.occurrenceIndex ? ` (${slide.occurrenceIndex + 1})` : ""}`;
      tile.append(canvas, label);
      strip.append(tile);
      paintPreview(canvas, messageFor(slide));
    });
    if (last < slides.length) strip.append(spacer((slides.length - last) * width - 10));
    strip.scrollLeft = scroll;
  }
  async function compile(token) {
    try {
      const render = copy(getRender());
      await waitForTextFonts([render.fontFamily], { documentRef: doc });
      if (disposed || token !== revision) return;
      const draft = snapshot();
      previewItem = queueEntryFromSong({ song: draft, render: {
        ...render, copyright: draft.metadata.copyright, ccliNumber: draft.metadata.ccliNumber,
        oneLicense: draft.metadata.oneLicense,
      } });
      previewItem.render.outputSize = { width: 1920, height: 1080 };
      if (resolvePreviewItem) previewItem = resolvePreviewItem(previewItem);
      const result = resolvedSongPresentation(previewItem);
      slides = result?.resolvedPresentation?.slides || [];
      paintSelected();
      renderStrip();
      if (slides.some((slide) => slide.layout?.overflow)) el("songLyricsDiagnostics").textContent += " Some text cannot fit; reduce font size or add a slide break.";
    } catch (error) {
      if (!disposed && token === revision) el("songLyricsDiagnostics").textContent = `Preview failed: ${error.message}`;
    }
  }
  function refresh() {
    const token = ++revision;
    clearTimeout(timer);
    timer = setTimeout(() => void compile(token), 150);
  }

  listen(textarea, "input", (event) => { if (!event.isComposing) parseText(); });
  listen(textarea, "compositionend", parseText);
  listen(textarea, "select", syncEmphasis);
  listen(textarea, "keyup", syncEmphasis);
  listen(textarea, "click", syncEmphasis);
  listen(el("songLyricsToolbar"), "mousedown", (event) => {
    if (event.button === 0 && event.target.closest("[data-song-lyrics-action]")) event.preventDefault();
  });
  listen(root, "keydown", (event) => {
    if (event.target.matches("input, textarea, select, [contenteditable]")) event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" && event.target === textarea) {
      event.preventDefault(); event.shiftKey ? redo() : undo();
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && ["b", "i"].includes(event.key.toLowerCase()) && event.target === textarea) {
      event.preventDefault();
      formatLyrics(event.key.toLowerCase() === "b" ? "bold" : "italic");
    }
    if (event.target === textarea && event.key === "Enter" && event.shiftKey) {
      event.preventDefault(); insert("\u2028");
    }
  });
  listen(el("songArrangementCustom"), "change", () => {
    checkpoint();
    customOrder = el("songArrangementCustom").checked;
    if (customOrder && !entries.length) entries = sourceEntries();
    changed();
  });
  listen(el("songArrangementOrder"), "input", () => {
    checkpoint();
    const parsed = parseSongEditorArrangement(el("songArrangementOrder").value, documentState.song, { previousEntries: entries });
    entries = parsed.entries;
    orderDiagnostics = parsed.diagnostics;
    changed();
  });
  listen(el("songArrangementAdd"), "click", () => {
    el("songArrangementPalette").querySelector("button")?.focus();
    announce("Choose a section to add, or drag it into the singing order.");
  });
  listen(el("songLyricsToolbar"), "click", (event) => {
    const action = event.target.closest("[data-song-lyrics-action]")?.dataset.songLyricsAction;
    if (action === "section") insert("\n{New section}\n");
    if (action === "break") insert("\n--\n");
    if (["bold", "italic", "clear"].includes(action)) formatLyrics(action);
    if (action === "undo") undo();
    if (action === "redo") redo();
  });
  listen(el("songEditorTitle"), "input", () => { onChange(snapshot()); refresh(); });
  for (const id of ["songEditorAuthor", "songLyricsCopyright", "songLyricsCcli"]) {
    listen(el(id), "input", () => { onChange(snapshot()); refresh(); });
  }
  listen(strip, "scroll", renderStrip);
  listen(strip, "keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    const current = Math.max(0, slides.findIndex((s) => s.slideId === selectedSlideId));
    const index = event.key === "Home" ? 0 : event.key === "End" ? slides.length - 1 : Math.max(0, Math.min(slides.length - 1, current + (event.key === "ArrowLeft" ? -1 : 1)));
    if (slides[index]) {
      strip.scrollLeft = index * 176;
      selectSlide(slides[index]);
      strip.scrollLeft = event.key === "End" ? strip.scrollWidth : index * 176;
      strip.focus();
    }
  });
  const observer = new ResizeObserver(() => { if (!disposed) { paintSelected(); renderStrip(); } });
  observer.observe(el("songEditorLivePreviewSlide"));
  observer.observe(strip);
  renderArrangement();
  syncEmphasis();
  validate();
  onChange(snapshot());
  refresh();
  return {
    refresh, applyStyle,
    flush() { parseText(); return validate() ? snapshot() : null; },
    dispose() {
      disposed = true; revision++; clearTimeout(timer); observer.disconnect(); controller.abort();
      arrangementListeners.abort();
      thumbnailListeners.abort();
      for (const renderer of renderers.values()) renderer.dispose();
      renderers.clear();
    },
  };
}

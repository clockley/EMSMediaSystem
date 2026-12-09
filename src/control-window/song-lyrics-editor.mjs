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
  const renderers = new Map();
  function paintPreview(viewport, message) {
    if (injectedPainter) return injectedPainter(viewport, message);
    if (!renderers.has(viewport)) renderers.set(viewport, createNativeSlideRenderer({ viewport }));
    renderers.get(viewport).render(message);
  }
  const listen = (node, event, handler) => node?.addEventListener(event, handler, { signal: controller.signal });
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
  let dragIndex = null;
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
  function button(text, label, action) {
    const node = doc.createElement("button");
    node.type = "button";
    node.textContent = text;
    node.setAttribute("aria-label", label);
    node.title = label;
    listen(node, "click", () => { if (!disposed) action(); });
    return node;
  }
  function mutateEntries(action, focusIndex = null) {
    checkpoint();
    action();
    orderDiagnostics = [];
    changed();
    if (focusIndex != null) el("songArrangementChips").children[focusIndex]?.querySelector("select")?.focus();
  }
  function move(from, to) {
    if (from === to || to < 0 || to >= entries.length) return;
    mutateEntries(() => entries.splice(to, 0, entries.splice(from, 1)[0]), to);
  }
  function renderArrangement() {
    el("songArrangementCustom").checked = customOrder;
    el("songArrangementOrder").disabled = !customOrder;
    el("songArrangementAdd").disabled = !customOrder;
    if (doc.activeElement !== el("songArrangementOrder")) el("songArrangementOrder").value = orderText();
    const chips = el("songArrangementChips");
    chips.replaceChildren();
    (customOrder ? entries : sourceEntries()).forEach((entry, index) => {
      const chip = doc.createElement("div");
      chip.className = "song-lyrics-editor__chip";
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
      }, index));
      chip.append(select);
      if (customOrder) {
        chip.draggable = true;
        listen(chip, "dragstart", (event) => { dragIndex = index; event.dataTransfer.setData("text/plain", String(index)); });
        listen(chip, "dragover", (event) => event.preventDefault());
        listen(chip, "drop", (event) => { event.preventDefault(); if (dragIndex != null) move(dragIndex, index); dragIndex = null; });
        listen(chip, "dragend", () => { dragIndex = null; });
        const left = button("<", `Move occurrence ${index + 1} left`, () => move(index, index - 1));
        const right = button(">", `Move occurrence ${index + 1} right`, () => move(index, index + 1));
        left.disabled = index === 0;
        right.disabled = index === entries.length - 1;
        chip.append(left, right, button("x", `Remove occurrence ${index + 1}`, () => mutateEntries(() => entries.splice(index, 1), Math.max(0, index - 1))));
      }
      chips.append(chip);
    });
  }
  function changed() {
    committedState = state();
    onChange(snapshot());
    renderArrangement();
    validate();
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
      const tile = button("", `${first + offset + 1}: ${slide.sectionLabel}, part ${slide.chunkIndex + 1}, occurrence ${slide.occurrenceIndex + 1}`, () => selectSlide(slide, true));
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
  listen(root, "keydown", (event) => {
    if (event.target.matches("input, textarea, select, [contenteditable]")) event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" && event.target === textarea) {
      event.preventDefault(); event.shiftKey ? redo() : undo();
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
  listen(el("songArrangementAdd"), "click", () => mutateEntries(() => {
    const section = documentState.song.sections[0];
    if (section) entries.push({ id: uid(), sectionId: section.id, enabled: true });
  }, entries.length));
  listen(el("songLyricsToolbar"), "click", (event) => {
    const action = event.target.closest("[data-song-lyrics-action]")?.dataset.songLyricsAction;
    if (action === "section") insert("\n{New section}\n");
    if (action === "break") insert("\n--\n");
    if (action === "bold") applyStyle({ fontWeight: "700" });
    if (action === "italic") applyStyle({ fontStyle: "italic" });
    if (action === "clear") applyStyle({ fontWeight: "400", fontStyle: "normal" });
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
  validate();
  onChange(snapshot());
  refresh();
  return {
    refresh, applyStyle,
    flush() { parseText(); return validate() ? snapshot() : null; },
    dispose() {
      disposed = true; revision++; clearTimeout(timer); observer.disconnect(); controller.abort();
      for (const renderer of renderers.values()) renderer.dispose();
      renderers.clear();
    },
  };
}

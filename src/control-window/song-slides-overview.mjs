import { createNativeSlideRenderer } from "../shared/native-slide-renderer.mjs";
import { waitForTextFonts } from "../shared/text-measure.mjs";

export function formatSongOverviewSlideLabel(slide, allSlides = []) {
  const baseLabel = slide?.sectionLabel || "Slide";
  const sameEntrySlides = allSlides.filter((entry) =>
    slide?.sequenceEntryId
      ? entry?.sequenceEntryId === slide.sequenceEntryId
      : entry?.sectionId === slide?.sectionId,
  );
  const chunkCount = sameEntrySlides.length;
  const partSuffix = chunkCount > 1
    ? ` (${(Number(slide?.chunkIndex) || 0) + 1}/${chunkCount})`
    : "";
  const sameSectionEntries = new Set(
    allSlides
      .filter((entry) => entry?.sectionId && entry.sectionId === slide?.sectionId)
      .map((entry) => entry.sequenceEntryId || entry.slideId),
  );
  const occurrenceSuffix = sameSectionEntries.size > 1 && Number.isFinite(slide?.occurrenceIndex)
    ? ` · #${slide.occurrenceIndex + 1}`
    : "";
  return `${baseLabel}${partSuffix}${occurrenceSuffix}`;
}

function slideGridColumns(grid) {
  const tiles = Array.from(grid?.children || []).filter((el) =>
    el.classList?.contains("song-slides-overview__tile"),
  );
  if (tiles.length <= 1 || typeof tiles[0]?.getBoundingClientRect !== "function") {
    return 1;
  }
  const firstTop = tiles[0].getBoundingClientRect().top;
  let columns = 0;
  for (const tile of tiles) {
    const top = tile.getBoundingClientRect().top;
    if (Math.abs(top - firstTop) <= 2) columns += 1;
    else break;
  }
  return Math.max(1, columns);
}

function slideThumbnailExcerpt(slide) {
  const text = String(slide?.bodyText || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > 72 ? `${text.slice(0, 69)}…` : text;
}

function sanitizeThumbnailSlideObjects(objects) {
  if (!Array.isArray(objects)) return objects;
  let changed = false;
  const sanitized = objects.map((object) => {
    const bg = object?.background;
    if (!bg || typeof bg !== "object" || !bg.backgroundVideo) return object;
    changed = true;
    const { backgroundVideo: _removed, ...restBg } = bg;
    return {
      ...object,
      background: restBg,
    };
  });
  return changed ? sanitized : objects;
}

export function pausedThumbnailMessage(message) {
  if (!message || typeof message !== "object") return message;
  const slideObjects = sanitizeThumbnailSlideObjects(message.slideObjects);
  const slideTextObjects = sanitizeThumbnailSlideObjects(message.slideTextObjects);
  const hasVideoBg = Boolean(message.backgroundVideo);
  if (!hasVideoBg && slideObjects === message.slideObjects && slideTextObjects === message.slideTextObjects) {
    return message;
  }
  return {
    ...message,
    ...(slideObjects !== message.slideObjects ? { slideObjects } : {}),
    ...(slideTextObjects !== message.slideTextObjects ? { slideTextObjects } : {}),
    ...(hasVideoBg ? { backgroundVideoSync: { playing: false, targetTime: 0 } } : {}),
  };
}

function tileAriaLabel(slide, index, allSlides, isActive, isLive) {
  const labelText = formatSongOverviewSlideLabel(slide, allSlides);
  const excerpt = slideThumbnailExcerpt(slide);
  const statusParts = [];
  if (isActive) statusParts.push("current preview");
  if (isLive) statusParts.push("live on audience display");
  const statusSuffix = statusParts.length ? ` (${statusParts.join(", ")})` : "";
  return `Slide ${index + 1}: ${labelText}${statusSuffix}${excerpt ? `. ${excerpt}` : ""}`;
}

function tileStructureKey(data, slides, thumbMessages) {
  try {
    return JSON.stringify({
      title: data?.songTitle || "",
      slides: slides.map((slide, index) => ({
        slideId: slide?.slideId || "",
        sectionId: slide?.sectionId || "",
        sequenceEntryId: slide?.sequenceEntryId || "",
        label: formatSongOverviewSlideLabel(slide, slides),
        message: thumbMessages[index] || null,
      })),
    });
  } catch {
    return `${Date.now()}:${Math.random()}`;
  }
}

export function createSongSlidesOverviewController({
  getElements,
  getPresentationData,
  onSelectSlide,
  paintPreview,
  waitForFonts,
} = {}) {
  let openGeneration = 0;
  let currentSlides = [];
  let boundOverlayRef = null;
  let listenerController = null;
  let renderedStructureKey = null;
  let pendingFocusActive = false;
  const renderers = new Map();

  const waitFonts = waitForFonts || ((fontFamilies, docRef) =>
    waitForTextFonts(fontFamilies, { documentRef: docRef }));

  function getBoundOverlay() {
    if (!boundOverlayRef) return null;
    return typeof WeakRef === "function" ? boundOverlayRef.deref() || null : boundOverlayRef;
  }

  function setBoundOverlay(overlay) {
    if (!overlay) {
      boundOverlayRef = null;
      return;
    }
    boundOverlayRef = typeof WeakRef === "function" ? new WeakRef(overlay) : overlay;
  }

  function paintThumb(viewport, message) {
    if (paintPreview) {
      paintPreview(viewport, message);
      return;
    }
    let renderer = renderers.get(viewport);
    if (!renderer) {
      renderer = createNativeSlideRenderer({ viewport });
      renderers.set(viewport, renderer);
    }
    renderer.render(message);
  }

  function clearTiles(grid = getElements?.()?.grid) {
    for (const renderer of renderers.values()) {
      renderer.dispose?.();
    }
    renderers.clear();
    currentSlides = [];
    renderedStructureKey = null;
    grid?.replaceChildren?.();
  }

  function isOpen() {
    const overlay = getElements?.()?.overlay;
    return Boolean(overlay && !overlay.hidden);
  }

  function syncButtonState(presentation = null) {
    const elements = getElements?.() || {};
    const { toggleBtn, editorDrawer } = elements;
    if (!toggleBtn) return;
    const data = presentation ?? (getPresentationData?.() || null);
    const slideCount = Array.isArray(data?.slides) ? data.slides.length : 0;
    const editorOpen = Boolean(editorDrawer && !editorDrawer.hidden);
    const enabled = slideCount > 0 && !editorOpen;
    toggleBtn.disabled = !enabled;
    const open = isOpen() && enabled;
    toggleBtn.setAttribute("aria-expanded", String(open));
    toggleBtn.classList.toggle("is-active", open);
  }

  function activateTileIndex(index) {
    const slide = currentSlides[index];
    close({ restoreFocus: false });
    if (slide) {
      onSelectSlide?.(slide);
    }
  }

  function bindListeners(overlay, closeBtn, grid) {
    if (!overlay || getBoundOverlay() === overlay) return;
    listenerController?.abort();
    listenerController = new AbortController();
    setBoundOverlay(overlay);
    const { signal } = listenerController;

    closeBtn?.addEventListener("click", (event) => {
      event.stopPropagation();
      close({ restoreFocus: true });
    }, { signal });

    overlay.addEventListener("click", (event) => {
      event.stopPropagation();
      const tile = event.target?.closest?.(".song-slides-overview__tile");
      if (tile) {
        const index = Number.parseInt(tile.dataset.slideIndex ?? "", 10);
        if (Number.isFinite(index)) activateTileIndex(index);
        return;
      }
      if (!event.target?.closest?.(".song-slides-overview__header")) {
        close({ restoreFocus: true });
      }
    }, { signal });

    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close({ restoreFocus: true });
        return;
      }
      const currentGrid = getElements?.()?.grid || grid;
      const tiles = Array.from(currentGrid?.children || []).filter((el) =>
        el.classList?.contains("song-slides-overview__tile"),
      );
      if (!tiles.length) return;
      const focusedTile = event.target?.closest?.(".song-slides-overview__tile");
      const currentIndex = focusedTile ? tiles.indexOf(focusedTile) : -1;

      if ((event.key === "Enter" || event.key === " ") && focusedTile) {
        event.preventDefault();
        event.stopPropagation();
        const slideIndex = Number.parseInt(focusedTile.dataset.slideIndex ?? "", 10);
        if (Number.isFinite(slideIndex)) activateTileIndex(slideIndex);
        return;
      }

      let nextIndex = null;
      const columns = slideGridColumns(currentGrid);
      const base = currentIndex >= 0 ? currentIndex : 0;
      if (event.key === "ArrowRight") nextIndex = Math.min(tiles.length - 1, base + 1);
      else if (event.key === "ArrowLeft") nextIndex = Math.max(0, base - 1);
      else if (event.key === "ArrowDown") nextIndex = Math.min(tiles.length - 1, base + columns);
      else if (event.key === "ArrowUp") nextIndex = Math.max(0, base - columns);
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = tiles.length - 1;
      else return;

      event.preventDefault();
      event.stopPropagation();
      const targetTile = tiles[nextIndex];
      targetTile?.focus?.();
      targetTile?.scrollIntoView?.({ block: "nearest" });
    }, { signal });
  }

  function updateTilesInPlace(grid, slides, data, rawMessages) {
    const doc = grid.ownerDocument;
    let activeTile = null;
    slides.forEach((slide, index) => {
      const tile = grid.children?.[index];
      if (!tile) return;
      const isActive = Boolean(data.activeSlideId && slide.slideId === data.activeSlideId);
      const isLive = Boolean(data.isLiveSlide?.(slide, rawMessages[index] || null));
      tile.classList.toggle("is-active", isActive);
      tile.classList.toggle("is-live", isLive);
      tile.setAttribute("aria-selected", String(isActive));
      if (isActive) tile.setAttribute("aria-current", "true");
      else tile.removeAttribute?.("aria-current");
      tile.setAttribute("aria-label", tileAriaLabel(slide, index, slides, isActive, isLive));

      const thumbWrap = tile.querySelector?.(".song-slides-overview__thumb-wrap") || tile.children?.[0];
      if (thumbWrap) {
        const existingBadge = thumbWrap.querySelector?.(".song-slides-overview__live-badge");
        if (isLive && !existingBadge && doc) {
          const liveBadge = doc.createElement("span");
          liveBadge.className = "song-slides-overview__live-badge";
          liveBadge.textContent = "LIVE";
          thumbWrap.append(liveBadge);
        } else if (!isLive && existingBadge) {
          existingBadge.remove?.();
        }
      }
      if (isActive) activeTile = tile;
    });
    return activeTile;
  }

  async function render({ focusActive = false } = {}) {
    if (focusActive) pendingFocusActive = true;
    const token = ++openGeneration;
    const initialElements = getElements?.() || {};
    const initialOverlay = initialElements.overlay;
    const initialData = getPresentationData?.() || null;
    const initialSlides = Array.isArray(initialData?.slides) ? initialData.slides : [];
    if (!initialOverlay || !initialElements.grid || initialSlides.length === 0) {
      close({ restoreFocus: false });
      return false;
    }

    const fonts = Array.isArray(initialData.fontFamilies)
      ? initialData.fontFamilies.filter(Boolean)
      : [];
    if (fonts.length > 0 && typeof waitFonts === "function") {
      try {
        await waitFonts(fonts, initialOverlay.ownerDocument);
      } catch {
        // Proceed with fallback fonts if a font check fails.
      }
      if (token !== openGeneration || !isOpen()) return false;
    }

    const latestElements = getElements?.() || {};
    const { overlay: latestOverlay, grid: latestGrid, title, meta } = latestElements;
    const latestData = getPresentationData?.() || null;
    const latestSlides = Array.isArray(latestData?.slides) ? latestData.slides : [];
    if (!latestOverlay || !latestGrid || latestSlides.length === 0) {
      close({ restoreFocus: false });
      return false;
    }
    if (token !== openGeneration || !isOpen()) return false;

    const rawMessages = latestSlides.map((slide) => {
      try {
        return latestData.messageForSlide?.(slide) || null;
      } catch (err) {
        console.error("Failed to resolve song slide message:", err);
        return null;
      }
    });
    const thumbMessages = rawMessages.map((msg) => pausedThumbnailMessage(msg));
    const nextStructureKey = tileStructureKey(latestData, latestSlides, thumbMessages);

    if (
      renderedStructureKey === nextStructureKey &&
      latestGrid.children?.length === latestSlides.length
    ) {
      const activeTile = updateTilesInPlace(latestGrid, latestSlides, latestData, rawMessages);
      currentSlides = latestSlides;
      if (pendingFocusActive) {
        const target = activeTile || latestGrid.children?.[0] || null;
        target?.focus?.();
        target?.scrollIntoView?.({ block: "nearest" });
        pendingFocusActive = false;
      }
      syncButtonState(latestData);
      return true;
    }

    const shouldFocusActive = pendingFocusActive;
    const previousScrollTop = Number.isFinite(latestGrid.scrollTop) ? latestGrid.scrollTop : 0;
    clearTiles(latestGrid);
    currentSlides = latestSlides;
    renderedStructureKey = nextStructureKey;

    if (title) title.textContent = latestData.songTitle || "All Slides";
    if (meta) {
      meta.textContent = `${latestSlides.length} ${latestSlides.length === 1 ? "slide" : "slides"} · Click any slide to jump, Esc to close`;
    }

    const doc = latestGrid.ownerDocument || latestOverlay.ownerDocument;
    let activeTile = null;

    latestSlides.forEach((slide, index) => {
      const tile = doc.createElement("button");
      tile.type = "button";
      tile.className = "song-slides-overview__tile";
      tile.setAttribute("role", "option");
      tile.dataset.slideIndex = String(index);
      tile.dataset.slideId = slide.slideId || "";
      tile.dataset.sectionId = slide.sectionId || "";
      tile.dataset.sequenceEntryId = slide.sequenceEntryId || "";

      const isActive = Boolean(latestData.activeSlideId && slide.slideId === latestData.activeSlideId);
      const rawMessage = rawMessages[index];
      const thumbMessage = thumbMessages[index];
      const isLive = Boolean(latestData.isLiveSlide?.(slide, rawMessage));

      tile.classList.toggle("is-active", isActive);
      tile.classList.toggle("is-live", isLive);
      tile.setAttribute("aria-selected", String(isActive));
      if (isActive) tile.setAttribute("aria-current", "true");

      const labelText = formatSongOverviewSlideLabel(slide, latestSlides);
      tile.setAttribute("aria-label", tileAriaLabel(slide, index, latestSlides, isActive, isLive));

      const thumbWrap = doc.createElement("div");
      thumbWrap.className = "song-slides-overview__thumb-wrap";

      const thumb = doc.createElement("div");
      thumb.className = "song-slides-overview__thumb";

      const numberBadge = doc.createElement("span");
      numberBadge.className = "song-slides-overview__number";
      numberBadge.textContent = String(index + 1);

      thumbWrap.append(thumb, numberBadge);
      if (isLive) {
        const liveBadge = doc.createElement("span");
        liveBadge.className = "song-slides-overview__live-badge";
        liveBadge.textContent = "LIVE";
        thumbWrap.append(liveBadge);
      }

      const caption = doc.createElement("div");
      caption.className = "song-slides-overview__caption";
      caption.textContent = labelText;
      caption.title = labelText;

      tile.append(thumbWrap, caption);
      latestGrid.appendChild(tile);
      try {
        paintThumb(thumb, thumbMessage);
      } catch (err) {
        console.error("Failed to render song slide thumbnail:", err);
      }

      if (isActive) activeTile = tile;
    });

    if (shouldFocusActive) {
      const target = activeTile || latestGrid.children?.[0] || null;
      target?.focus?.();
      target?.scrollIntoView?.({ block: "nearest" });
      pendingFocusActive = false;
    } else if ("scrollTop" in latestGrid) {
      latestGrid.scrollTop = previousScrollTop;
    }
    syncButtonState(latestData);
    return true;
  }

  async function open() {
    const elements = getElements?.() || {};
    const { overlay, closeBtn, grid, editorDrawer } = elements;
    if (!overlay || !grid || (editorDrawer && !editorDrawer.hidden)) return false;
    const data = getPresentationData?.() || null;
    if (!Array.isArray(data?.slides) || data.slides.length === 0) {
      syncButtonState(data);
      return false;
    }
    bindListeners(overlay, closeBtn, grid);
    overlay.hidden = false;
    syncButtonState(data);
    return render({ focusActive: true });
  }

  function close({ restoreFocus = false } = {}) {
    pendingFocusActive = false;
    const elements = getElements?.() || {};
    const { overlay, grid, toggleBtn } = elements;
    if (!overlay || overlay.hidden) {
      syncButtonState();
      return false;
    }
    openGeneration += 1;
    clearTiles(grid);
    overlay.hidden = true;
    syncButtonState();
    if (restoreFocus && toggleBtn && !toggleBtn.disabled) {
      toggleBtn.focus?.();
    }
    return true;
  }

  async function toggle() {
    if (isOpen()) {
      close({ restoreFocus: true });
      return false;
    }
    return open();
  }

  function refresh() {
    const data = getPresentationData?.() || null;
    syncButtonState(data);
    if (isOpen()) {
      void render({ focusActive: false }).catch(console.error);
    }
  }

  function dispose() {
    openGeneration += 1;
    pendingFocusActive = false;
    renderedStructureKey = null;
    clearTiles();
    listenerController?.abort();
    listenerController = null;
    boundOverlayRef = null;
  }

  return {
    open,
    close,
    toggle,
    refresh,
    isOpen,
    dispose,
  };
}

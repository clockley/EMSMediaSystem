/*
Copyright (C) 2026 Christian Lockley

GNOME HIG-compliant native Popover context menu for the Slides editor.
Uses the HTML Popover API (`popover="auto"`) so menus render in the top layer
without ancestor clipping, dismiss on outside click or Escape, support arrow
key navigation, and never collapse active contenteditable text selections.
*/

const MENU_VIEWPORT_MARGIN = 8;

function supportsNativePopover(el) {
  return Boolean(el && typeof el.showPopover === "function" && typeof el.hidePopover === "function");
}

function menuFocusItems(menuEl) {
  return Array.from(
    menuEl.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], button.slides-popover-menu__strip-btn'),
  ).filter((el) => el.getAttribute("aria-disabled") !== "true" && !el.disabled);
}

function createShortcutSpan(shortcut) {
  const span = document.createElement("span");
  span.className = "slides-popover-menu__shortcut";
  span.setAttribute("aria-hidden", "true");
  span.textContent = shortcut;
  return span;
}

function createIconSpan(icon) {
  const span = document.createElement("span");
  span.className = "slides-popover-menu__icon";
  span.setAttribute("aria-hidden", "true");
  if (typeof icon === "string") {
    span.innerHTML = icon;
  }
  return span;
}

function buildMenuStrip(def, close) {
  const strip = document.createElement("div");
  strip.className = "slides-popover-menu__strip";
  if (def.label) strip.setAttribute("aria-label", def.label);
  strip.setAttribute("role", "group");
  for (const btnDef of Array.isArray(def.buttons) ? def.buttons : []) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "slides-popover-menu__strip-btn";
    if (btnDef.active) btn.setAttribute("aria-pressed", "true");
    else if (typeof btnDef.active === "boolean") btn.setAttribute("aria-pressed", "false");
    if (btnDef.disabled) {
      btn.setAttribute("aria-disabled", "true");
      btn.classList.add("is-disabled");
    }
    if (btnDef.title || btnDef.ariaLabel || btnDef.label) {
      btn.title = btnDef.title || btnDef.ariaLabel || btnDef.label;
      btn.setAttribute("aria-label", btnDef.ariaLabel || btnDef.title || btnDef.label);
    }
    if (btnDef.icon) {
      btn.innerHTML = btnDef.icon;
    } else {
      btn.textContent = btnDef.label || "";
    }
    // Preserve active contenteditable text selection while interacting with menu buttons.
    btn.addEventListener("pointerdown", (event) => {
      event.preventDefault();
    });
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (btnDef.disabled) return;
      const keepOpen = btnDef.keepOpen === true;
      btnDef.onSelect?.(event);
      if (!keepOpen) close();
    });
    strip.appendChild(btn);
  }
  return strip;
}

function buildMenuItem(def, close) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "slides-popover-menu__item";
  const isToggle = typeof def.checked === "boolean";
  btn.setAttribute("role", isToggle ? "menuitemcheckbox" : "menuitem");
  if (isToggle) {
    btn.setAttribute("aria-checked", def.checked ? "true" : "false");
  }
  if (def.destructive) btn.classList.add("is-destructive");
  if (def.disabled) {
    btn.setAttribute("aria-disabled", "true");
    btn.classList.add("is-disabled");
  }

  const leading = createIconSpan(def.icon || "");
  if (isToggle && !def.icon) {
    leading.textContent = def.checked ? "✓" : "";
  }
  btn.appendChild(leading);

  const label = document.createElement("span");
  label.className = "slides-popover-menu__label";
  label.textContent = def.label || "";
  btn.appendChild(label);

  if (def.shortcut) {
    btn.appendChild(createShortcutSpan(def.shortcut));
  }

  // Keep focus/selection on the active text editor when clicking menu rows.
  btn.addEventListener("pointerdown", (event) => {
    event.preventDefault();
  });

  btn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (def.disabled) return;
    const keepOpen = def.keepOpen === true;
    def.onSelect?.(event);
    if (!keepOpen) close();
  });

  return btn;
}

export function createSlideContextMenu({ menuEl } = {}) {
  if (!menuEl) {
    return {
      open() {},
      close() {},
      isOpen: () => false,
    };
  }

  const nativePopover = supportsNativePopover(menuEl);
  if (nativePopover && !menuEl.hasAttribute("popover")) {
    menuEl.setAttribute("popover", "auto");
  }
  if (!menuEl.hasAttribute("role")) {
    menuEl.setAttribute("role", "menu");
  }

  let openState = false;
  let lastTriggerEl = null;

  function isOpen() {
    if (nativePopover) {
      try {
        return menuEl.matches(":popover-open");
      } catch {}
    }
    return openState;
  }

  function close() {
    if (nativePopover) {
      try {
        if (menuEl.matches(":popover-open")) {
          menuEl.hidePopover();
        }
      } catch {
        menuEl.style.display = "none";
      }
    } else {
      menuEl.style.display = "none";
    }
    openState = false;
    lastTriggerEl = null;
  }

  function positionAt(clientX, clientY) {
    const x = Number.isFinite(clientX) ? clientX : 0;
    const y = Number.isFinite(clientY) ? clientY : 0;
    menuEl.style.position = "fixed";
    menuEl.style.inset = "auto";
    menuEl.style.margin = "0";
    menuEl.style.left = `${x}px`;
    menuEl.style.top = `${y}px`;
    const rect = menuEl.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 720;

    let left = x;
    let top = y;
    if (left + rect.width + MENU_VIEWPORT_MARGIN > vw) {
      left = Math.max(MENU_VIEWPORT_MARGIN, x - rect.width);
    }
    if (top + rect.height + MENU_VIEWPORT_MARGIN > vh) {
      top = Math.max(MENU_VIEWPORT_MARGIN, y - rect.height);
    }
    left = Math.max(MENU_VIEWPORT_MARGIN, Math.min(left, vw - rect.width - MENU_VIEWPORT_MARGIN));
    top = Math.max(MENU_VIEWPORT_MARGIN, Math.min(top, vh - rect.height - MENU_VIEWPORT_MARGIN));

    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${Math.round(top)}px`;
  }

  function open(clientX, clientY, items = [], { ariaLabel = "Slide context menu", restoreFocusTo = null } = {}) {
    menuEl.setAttribute("aria-label", ariaLabel);
    menuEl.innerHTML = "";
    lastTriggerEl = restoreFocusTo || null;

    for (const entry of Array.isArray(items) ? items : []) {
      if (!entry) continue;
      if (entry.type === "separator") {
        const sep = document.createElement("div");
        sep.className = "slides-popover-menu__separator";
        sep.setAttribute("role", "separator");
        menuEl.appendChild(sep);
        continue;
      }
      if (entry.type === "heading") {
        const heading = document.createElement("div");
        heading.className = "slides-popover-menu__heading";
        heading.setAttribute("role", "presentation");
        heading.textContent = entry.label || "";
        menuEl.appendChild(heading);
        continue;
      }
      if (entry.type === "strip") {
        menuEl.appendChild(buildMenuStrip(entry, close));
        continue;
      }
      menuEl.appendChild(buildMenuItem(entry, close));
    }

    if (nativePopover) {
      menuEl.style.display = "";
      try {
        if (menuEl.matches(":popover-open")) {
          menuEl.hidePopover();
        }
        menuEl.showPopover();
      } catch {
        menuEl.style.display = "block";
      }
    } else {
      menuEl.style.display = "block";
    }
    openState = true;
    positionAt(clientX, clientY);
  }

  if (menuEl.dataset.slideMenuBound !== "1") {
    menuEl.dataset.slideMenuBound = "1";

    menuEl.addEventListener("toggle", (event) => {
      openState = event.newState === "open";
      if (!openState) {
        lastTriggerEl = null;
      }
    });

    // Opening by pointer leaves focus on the editor to preserve its text
    // selection. The first navigation key therefore targets the editor.
    document.addEventListener("keydown", (event) => {
      if (!openState || !isOpen() || event.isComposing) return;
      event.stopPropagation();
      const items = menuFocusItems(menuEl);
      if (event.key === "Escape") {
        event.preventDefault();
        const target = lastTriggerEl;
        close();
        target?.focus?.({ preventScroll: true });
        return;
      }
      if (event.key === "Tab") {
        close();
        return;
      }
      if (event.key === "Enter" && !menuEl.contains(event.target)) event.preventDefault();
      if (!items.length) return;
      const activeIdx = items.indexOf(document.activeElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next = activeIdx < 0 ? 0 : (activeIdx + 1) % items.length;
        items[next].focus({ preventScroll: true });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const prev = activeIdx <= 0 ? items.length - 1 : activeIdx - 1;
        items[prev].focus({ preventScroll: true });
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0].focus({ preventScroll: true });
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1].focus({ preventScroll: true });
      }
    }, true);

    // Prevent the browser's own context menu from popping over ours.
    menuEl.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    if (!nativePopover) {
      document.addEventListener("pointerdown", (event) => {
        if (!openState) return;
        if (menuEl.contains(event.target)) return;
        close();
      }, true);
    }
  }

  return { open, close, isOpen };
}

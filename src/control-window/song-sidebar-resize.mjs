const width = { key: "ems.songSidebarWidth", property: "--song-sidebar-width" };
const height = { key: "ems.songBrowserHeight", property: "--song-browser-height" };

export function bindSongSidebarResize(workspace) {
  const pane = workspace.querySelector(".songs-workspace__navigator");
  const handle = workspace.querySelector("#songSidebarResizeHandle");
  if (!pane || !handle || handle.dataset.resizeBound) return;
  handle.dataset.resizeBound = "1";

  // Only explicit preferences override the responsive defaults. CSS limits the
  // displayed size without discarding a larger preference on a smaller screen.
  for (const { key, property } of [width, height]) {
    try {
      const saved = Number.parseFloat(window.localStorage.getItem(key));
      if (Number.isFinite(saved)) workspace.style.setProperty(property, `${saved}px`);
    } catch {}
  }

  function measure() {
    const stacked = getComputedStyle(workspace).flexDirection === "column";
    const style = getComputedStyle(pane);
    // Container units resolve to pixels, so keyboard and pointer resizing
    // follow exactly the same limits as the flex layout.
    const min = parseFloat(stacked ? style.minHeight : style.minWidth);
    const max = Math.round(parseFloat(stacked ? style.maxHeight : style.maxWidth));
    return {
      stacked, min, max: Math.max(min, max),
      size: stacked ? pane.offsetHeight : pane.offsetWidth,
      axis: stacked ? height : width,
    };
  }

  function syncHandle() {
    const { stacked, size, min, max } = measure();
    if (!size) return;
    const name = stacked ? "songs browser pane" : "songs navigator pane";
    handle.setAttribute("aria-orientation", stacked ? "horizontal" : "vertical");
    handle.setAttribute("aria-label", `Resize ${name}`);
    handle.setAttribute("aria-valuemin", String(min));
    handle.setAttribute("aria-valuemax", String(max));
    handle.setAttribute("aria-valuenow", String(size));
    handle.setAttribute("aria-valuetext", `${name} ${stacked ? "height" : "width"} ${size} pixels`);
  }

  // A workspace resize can change the maximum even if the pane stays put.
  const observer = new ResizeObserver(syncHandle);
  observer.observe(workspace);
  observer.observe(pane);
  syncHandle();

  function apply({ axis, min, max }, size) {
    const value = Math.min(max, Math.max(min, Math.round(size)));
    workspace.style.setProperty(axis.property, `${value}px`);
    return value;
  }

  function persist(axis, value) {
    try {
      window.localStorage.setItem(axis.key, String(value));
    } catch {}
  }

  handle.addEventListener("dblclick", () => {
    const { axis } = measure();
    workspace.style.removeProperty(axis.property);
    try {
      window.localStorage.removeItem(axis.key);
    } catch {}
    syncHandle();
  });

  handle.addEventListener("keydown", (event) => {
    const bounds = measure();
    const step = event.shiftKey ? 32 : 16;
    let size;
    switch (event.key) {
      case "ArrowUp": case "ArrowLeft": size = bounds.size - step; break;
      case "ArrowDown": case "ArrowRight": size = bounds.size + step; break;
      case "Home": size = bounds.min; break;
      case "End": size = bounds.max; break;
      default: return;
    }
    event.preventDefault();
    persist(bounds.axis, apply(bounds, size));
    syncHandle();
  });

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const bounds = measure();
    const coordinate = bounds.stacked ? "clientY" : "clientX";
    const { pointerId } = event;
    let value;
    handle.setPointerCapture(pointerId);
    document.body.classList.add("is-song-sidebar-resizing");

    const move = (next) => {
      if (next.pointerId !== pointerId) return;
      value = apply(bounds, bounds.size + next[coordinate] - event[coordinate]);
    };
    const finish = (end) => {
      if (end.pointerId !== pointerId) return;
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("lostpointercapture", finish);
      document.body.classList.remove("is-song-sidebar-resizing");
      if (value !== undefined) persist(bounds.axis, value);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", finish);
  });
}

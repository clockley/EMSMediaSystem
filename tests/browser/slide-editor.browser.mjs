import { createSlideContextMenu } from "../../src/control-window/slide-editor-context-menu.mjs";
import {
  alignObjectFrames,
  computeSnapGuides,
  smartNextTextBoxFrame,
} from "../../src/shared/slide-editor-geometry.mjs";

const tests = [];
const errors = [];
window.addEventListener("error", (e) => errors.push(String(e.message || e.error)));
window.addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));

async function run(name, fn) {
  try {
    await fn();
    tests.push({ name, ok: true });
  } catch (err) {
    tests.push({ name, ok: false, error: err?.stack || String(err) });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "Assertion failed");
}

(async () => {
  const menuEl = document.getElementById("slidesEditorContextMenu");
  const menu = createSlideContextMenu({ menuEl });

  await run("native popover context menu opens at cursor and clamps within viewport", () => {
    menu.open(1260, 700, [
      { label: "Add Text Box", onSelect: () => {} },
      { type: "separator" },
      { label: "Delete", destructive: true, shortcut: "Del", onSelect: () => {} },
    ]);
    assert(menu.isOpen(), "expected menu to be open");
    const rect = menuEl.getBoundingClientRect();
    assert(rect.right <= window.innerWidth - 4, `menu clipped right: ${rect.right} > ${window.innerWidth}`);
    assert(rect.bottom <= window.innerHeight - 4, `menu clipped bottom: ${rect.bottom} > ${window.innerHeight}`);
    assert(menuEl.querySelectorAll('[role="menuitem"]').length === 2, "expected 2 menu items");
    menu.close();
    assert(!menu.isOpen(), "expected menu to close");
  });

  await run("context menu supports arrow-key navigation and Escape dismissal", () => {
    let triggered = false;
    menu.open(120, 120, [
      { label: "First", onSelect: () => {} },
      { label: "Second", onSelect: () => { triggered = true; } },
    ]);
    let leaked = false;
    const onKey = () => { leaked = true; };
    document.addEventListener("keydown", onKey);
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    assert(document.activeElement?.textContent?.includes("First"), "expected First focused");
    menuEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document.removeEventListener("keydown", onKey);
    assert(!leaked, "menu navigation reached the document shortcut handler");
    assert(document.activeElement?.textContent?.includes("Second"), "expected Second focused");
    document.activeElement.click();
    assert(triggered, "expected Second item click to run");
    assert(!menu.isOpen(), "expected menu to close after click");

    menu.open(120, 120, [{ label: "Stay", onSelect: () => {} }]);
    menuEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert(!menu.isOpen(), "expected Escape to close menu");
  });

  await run("strip buttons preserve active text selection without closing menu", () => {
    const ed = document.createElement("div");
    ed.contentEditable = "true";
    ed.textContent = "Hello World";
    document.body.appendChild(ed);
    ed.focus();
    const range = document.createRange();
    range.setStart(ed.firstChild, 0);
    range.setEnd(ed.firstChild, 5);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    let boldToggled = false;
    menu.open(150, 150, [
      {
        type: "strip",
        label: "Text style",
        buttons: [
          { label: "B", active: false, keepOpen: true, onSelect: () => { boldToggled = true; } },
        ],
      },
    ]);
    const btn = menuEl.querySelector("button.slides-popover-menu__strip-btn");
    const pd = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    btn.dispatchEvent(pd);
    assert(pd.defaultPrevented, "pointerdown on strip button must preventDefault to keep selection");
    btn.click();
    assert(boldToggled, "expected bold toggle callback to fire");
    assert(menu.isOpen(), "expected keepOpen strip button to keep menu open");
    assert(window.getSelection().toString() === "Hello", "expected text selection preserved");
    menu.close();
    ed.remove();
  });

  await run("multiple text boxes place cleanly, snap to center, and align in one step", () => {
    const first = smartNextTextBoxFrame([]);
    const second = smartNextTextBoxFrame([{ kind: "text", frame: first }]);
    assert(Math.abs(first.x + first.width / 2 - 0.5) < 0.001, "first box should be centered X");
    assert(Math.abs(second.y - first.y) > 0.1, "second box should not hide first");

    const snapped = computeSnapGuides({
      movingFrame: { x: second.x + 0.002, y: second.y, width: second.width, height: second.height },
      otherFrames: [first],
      canvasWidth: 960,
      canvasHeight: 540,
      thresholdPx: 6,
    });
    assert(snapped.guides.some((g) => g.axis === "x" && g.kind === "center"), "expected center X guide");

    const [centered] = alignObjectFrames([second], "center-both");
    assert(Math.abs(centered.x + centered.width / 2 - 0.5) < 0.001, "center-both X failed");
    assert(Math.abs(centered.y + centered.height / 2 - 0.5) < 0.001, "center-both Y failed");
  });

  window.__slideEditorResult = { tests, errors };
})();

// Electron injects the bundled workspace with a simulated storage and output bridge.
window.runSlideWorkspaceTests = async (slides, shortcutHandler, generateMediaFormHTML, bridge) => {
  const form = document.createElement("div");
  form.innerHTML = generateMediaFormHTML();
  document.body.replaceChildren(form.querySelector("#slidesWorkspace"));
  document.addEventListener("keydown", shortcutHandler);
  slides.attachSlideCanvasInteractions();
  slides.bindSlideUndoControlTransactions();
  const editor = () => document.querySelector(".slides-canvas-text-input");
  const text = () => slides.currentPage().objects[0];
  const key = (key) => document.activeElement.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
  );
  const input = (id, value) => {
    const field = document.getElementById(id);
    field.focus();
    field.value = value;
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    return field;
  };

  await run("canvas resize preserves typing focus and editor keys never trigger output", async () => {
    await slides.openSlidesWorkspaceFromButton();
    slides.renderSlideCanvas();
    assert(document.activeElement === editor(), "lost focus after first resize");
    key("b");
    bridge.playing = true;
    key("Escape");
    assert(!editor().isContentEditable, "Escape did not finish editing");
    key("Enter");
    assert(editor().isContentEditable && document.activeElement === editor(), "Enter did not start editing");
    assert(!bridge.output.length, "editor key reached playback");
    bridge.playing = false;
  });

  await run("splitting a line gives the new block a stable ID without copying annotations", async () => {
    await slides.createNewDeck();
    document.execCommand("insertText", false, "Red");
    const original = text().blocks[0];
    original.annotations = [{ id: "original" }];
    document.execCommand("insertParagraph");
    const secondId = text().blocks[1].id;
    document.execCommand("insertText", false, "Blue");
    const [red, blue] = text().blocks;
    assert(red.id === original.id && blue.id !== red.id && secondId === blue.id, "line IDs lost or duplicated");
    assert(red.annotations.length === 1 && !blue.annotations.length, "annotations moved or duplicated");
    assert(editor().lastElementChild.dataset.blockId === blue.id, "new ID missing in editor");
    slides.renderSlideCanvas();
    document.execCommand("insertText", false, "!");
    assert(bridge.blocksToText(text().blocks) === "Red\nBlue!", "caret moved on resize");
  });

  await run("multi-digit inspector edits keep focus and rotated text saves its original frame", async () => {
    await slides.createNewDeck();
    document.execCommand("insertText", false, "Slide text");
    // The inspector belongs to Advanced mode. The harness mounts just the editor.
    const workspace = document.getElementById("slidesWorkspace");
    assert(workspace.dataset.mode === "basic", "expected the simple editor on startup");
    document.getElementById("slideEditorMode").value = "advanced";
    workspace.dataset.mode = "advanced";
    const padding = input("slidesInspPadding", "1");
    document.execCommand("insertText", false, "0");
    assert(document.activeElement === padding && text().style.padding === 10, "padding input lost focus");
    assert(bridge.blocksToText(text().blocks) === "Slide text", "inspector keystroke changed text");
    const frame = JSON.stringify(text().frame);
    input("slidesInspRotation", "45");
    slides.renderSlideCanvas();
    assert(await slides.saveCurrentDeck(), "save failed");
    const saved = bridge.saved.pages[0].objects[0];
    assert(saved.rotation === 45 && JSON.stringify(saved.frame) === frame, "rotated frame changed on save");
  });

  await run("locked layers ignore inspector edits and menu navigation leaves the frame alone", async () => {
    await slides.createNewDeck();
    document.execCommand("insertText", false, "Hidden text");
    const lock = document.getElementById("slidesInspLockBtn");
    lock.click();
    const font = text().style.fontSize;
    const frame = JSON.stringify(text().frame);
    const fontInput = input("slidesInspFontSize", "47");
    assert(fontInput.disabled && text().style.fontSize === font, "locked layer accepted a style edit");
    lock.click();
    assert(!fontInput.disabled, "the inspector stayed disabled after unlock");
    document.querySelector(".slides-canvas-text-object").dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 200, clientY: 220 }),
    );
    key("ArrowDown");
    assert(document.activeElement.closest("#slidesEditorContextMenu"), "menu did not take navigation focus");
    key("ArrowDown");
    key("Escape");
    assert(JSON.stringify(text().frame) === frame, "menu navigation moved the object");
    document.querySelector('.slides-layer-row [aria-label="Hide layer"]').click();
    assert(!document.querySelector(".slides-page-list__thumb").textContent.trim(), "hidden text in thumbnail");
  });

  await run("Show Now preserves a clean deck and follows the next thumbnail", async () => {
    const pages = ["First", "Second"].map((text) =>
      bridge.createBlankPage({ objects: [bridge.createTextObject({ text })] }));
    const deck = bridge.createBlankDeck({ pages });
    await slides.loadDeckQueueItemIntoWorkspace({ type: "deck", deckSnapshot: deck });
    bridge.output.length = 0;
    bridge.playing = false;
    assert(await slides.showCurrentDeckNow(), "Show Now failed");
    assert(bridge.isPlaying && bridge.isActiveMediaWindowCache && !bridge.isQueuePlaying,
      "Show Now did not take ownership of the audience output");
    assert(document.getElementById("slidesSaveDeckBtn").disabled, "Show Now marked a clean deck dirty");
    document.querySelectorAll(".slides-page-list__item")[1].dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 180 }),
    );
    assert(slides.currentPage().id === pages[0].id && bridge.output.length === 1, "right-click changed live page");
    key("Escape");
    await slides.selectDeckPage(pages[1].id);
    assert(bridge.output[0] === pages[0].id && bridge.output[1] === "Second",
      `wrong output sequence ${JSON.stringify(bridge.output)}`);
  });

  return { tests, errors };
};

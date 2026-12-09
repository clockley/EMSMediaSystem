/** Color inputs only accept opaque, six-digit hex. Preserve the stored CSS value
 * until the operator changes the picker, including alpha and named colors. */
export function syncSongEditorColorInput(input, color, fallback) {
  if (!input) return;
  const canvas = input.ownerDocument.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d");
  context.fillStyle = fallback;
  context.fillStyle = color || fallback;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  input.value = `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
  input.dataset.songColorSource = color || fallback;
  input.dataset.songColorDisplay = input.value;
}

export function readSongEditorColorInput(input, fallback) {
  if (!input) return fallback;
  return input.value === input.dataset.songColorDisplay
    ? input.dataset.songColorSource || fallback
    : input.value || fallback;
}

export function syncSongEditorFontInput(input, family) {
  if (!input) return;
  for (const option of [...input.options]) {
    if (option.dataset.songCustomFont === "true") option.remove();
  }
  if (![...input.options].some((option) => option.value === family)) {
    const option = input.ownerDocument.createElement("option");
    option.value = family;
    option.textContent = family;
    option.dataset.songCustomFont = "true";
    input.append(option);
  }
  input.value = family;
}

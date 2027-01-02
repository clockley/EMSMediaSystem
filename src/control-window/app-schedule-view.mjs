let hooks = null;

export function configureScheduleView(options) {
  hooks = options;
}

function hook(name) {
  const fn = hooks?.[name];
  if (typeof fn !== "function") throw new Error("configureScheduleView: missing hook " + name);
  return fn;
}

// Selected schedule rows. Owned here so every module can read it without importing the controller.
export const selectedQueueItems = new Set();

export function renderQueue(...args) {
  return hook("renderQueue")(...args);
}

export function selectedQueueIndexForDisplay(...args) {
  return hook("selectedQueueIndexForDisplay")(...args);
}

export function updateQueueSelectionVisual(...args) {
  return hook("updateQueueSelectionVisual")(...args);
}

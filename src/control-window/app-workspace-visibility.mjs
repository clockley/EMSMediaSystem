let hooks = null;

export function configureWorkspaceVisibility(options) {
  hooks = options;
}

function hook(name) {
  const fn = hooks?.[name];
  if (typeof fn !== "function") throw new Error("configureWorkspaceVisibility: missing hook " + name);
  return fn;
}

export function showBibleWorkspace(...args) {
  return hook("showBibleWorkspace")(...args);
}

export function hideBibleWorkspace(...args) {
  return hook("hideBibleWorkspace")(...args);
}

export function showSongsWorkspace(...args) {
  return hook("showSongsWorkspace")(...args);
}

export function hideSongsWorkspace(...args) {
  return hook("hideSongsWorkspace")(...args);
}

export function showSlidesWorkspace(...args) {
  return hook("showSlidesWorkspace")(...args);
}

export function hideSlidesWorkspace(...args) {
  return hook("hideSlidesWorkspace")(...args);
}

export function hideBiblePreview(...args) {
  return hook("hideBiblePreview")(...args);
}

export function showMediaWorkspace(...args) {
  return hook("showMediaWorkspace")(...args);
}

export function isSongsWorkspaceVisible(...args) {
  return hook("isSongsWorkspaceVisible")(...args);
}

export function isSlidesWorkspaceVisible(...args) {
  return hook("isSlidesWorkspaceVisible")(...args);
}

export function isPreviewWorkspaceOverlayVisible(...args) {
  return hook("isPreviewWorkspaceOverlayVisible")(...args);
}

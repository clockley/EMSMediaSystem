// Late-bound calls from the preview primitives up to the runtime, playback,
// and queue modules. Registered once from app-renderer.mjs.
let hooks = null;

export function configurePreviewHooks(options) {
  hooks = options;
}

function hook(name) {
  const fn = hooks?.[name];
  if (typeof fn !== "function") throw new Error("configurePreviewHooks: missing hook " + name);
  return fn;
}

export function refreshPreviewControlsForCurrentMedia(...args) {
  return hook("refreshPreviewControlsForCurrentMedia")(...args);
}

export function waitForMediaElementBuffer(...args) {
  return hook("waitForMediaElementBuffer")(...args);
}

export function waitForMediaElementSource(...args) {
  return hook("waitForMediaElementSource")(...args);
}

export function isNetworkVideoPreviewCueActive(...args) {
  return hook("isNetworkVideoPreviewCueActive")(...args);
}

export function networkPreviewUsesRendererCapture(...args) {
  return hook("networkPreviewUsesRendererCapture")(...args);
}

export function isAudioPreviewCueActive(...args) {
  return hook("isAudioPreviewCueActive")(...args);
}

export function isVideoPreviewCueActive(...args) {
  return hook("isVideoPreviewCueActive")(...args);
}

export function cancelPendingPptxPreviewLoad(...args) {
  return hook("cancelPendingPptxPreviewLoad")(...args);
}

export function activePresentationOwnsPreviewAudio(...args) {
  return hook("activePresentationOwnsPreviewAudio")(...args);
}

export function isPreparingSeparateCue(...args) {
  return hook("isPreparingSeparateCue")(...args);
}

export function mediaSourcesMatch(...args) {
  return hook("mediaSourcesMatch")(...args);
}

export function normalizedQueueItemCueStartTime(...args) {
  return hook("normalizedQueueItemCueStartTime")(...args);
}

export function queueItemCueStartTime(...args) {
  return hook("queueItemCueStartTime")(...args);
}

export function queueItemSupportsCueStartTime(...args) {
  return hook("queueItemSupportsCueStartTime")(...args);
}

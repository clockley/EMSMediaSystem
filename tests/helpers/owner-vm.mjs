import vm from "node:vm";

// Renderer state that moved onto feature-module owners is read and written
// through owner functions. VM harnesses extract function source without the
// owning module, so provide the owner accessors as plain context fields.
function installOwnerAccessors(context) {
  const field = (name, setter, getter) => {
    if (setter) context[setter] ??= (value) => { context[name] = value; };
    if (getter) context[getter] ??= () => context[name];
  };
  field("fileEnded", "setFileEnded");
  field("prePathname", "setPrePathname");
  field("masterPauseState", "setMasterPauseState");
  field("gtkUpdateVolIcon", "setGtkUpdateVolIcon");
  field("currentProjectGuid", "setCurrentProjectGuid", "getCurrentProjectGuid");
  field("currentProjectPath", "setCurrentProjectPath", "getCurrentProjectPath");
  field("currentProjectStorageMode", "setCurrentProjectStorageMode");
  field("desiredProjectionPreviewPlayback", "setDesiredProjectionPreviewPlayback");
  field("latestExplicitProjectionPauseState", "setLatestExplicitProjectionPauseState");
  field("lastStageCountdownSecond", "setLastStageCountdownSecond", "getLastStageCountdownSecond");
  field("bibleLowerThirdLiveCueKey", "setBibleLowerThirdLiveCueKey");
  field("bibleReferenceSuggestionIndex", "setBibleReferenceSuggestionIndex", "getBibleReferenceSuggestionIndex");
  field("activeQueueSlipstreamPromise", null, "getActiveQueueSlipstreamPromise");
  context.clearLogoHoldFlags ??= () => {
    context.logoHoldOnlyPresentation = false;
    context.logoHoldStagedPlayback = false;
  };
  context.replaceScheduleQueue ??= (items) => { context.mediaQueue.splice(0, context.mediaQueue.length, ...items); };
  context.insertScheduleItems ??= (index, items) => {
    context.mediaQueue.splice(index, 0, ...items);
    context.shiftQueueIndexesForInsertion?.(index, items.length);
  };
  context.removeScheduleItem ??= (index) => context.mediaQueue.splice(index, 1)[0];
  context.splitScheduleItem ??= (index, items) => {
    context.mediaQueue.splice(index, 1, ...items);
    context.shiftQueueIndexesForInsertion?.(index + 1, items.length - 1);
  };
  context.setMediaPlayerFilePaths ??= (paths) => { context.mediaPlayerInputState.filePaths = paths; };
  context.setMediaPlayerUrl ??= (url) => { context.mediaPlayerInputState.urlInpt = url; };
  context.clearMediaPlayerInput ??= () => {
    context.mediaPlayerInputState.filePaths = [];
    context.mediaPlayerInputState.urlInpt = null;
  };
  for (const name of ["setScheduleState", "setPreviewState", "setPlaybackState", "setOutputState", "setChromeState", "setNetworkPreviewState"]) {
    context[name] ??= (patch, options) => (context.setSharedRendererState
      ? context.setSharedRendererState(patch, options)
      : Object.assign(context, patch));
  }
  context.notifyPresentationChanged ??= () => {};
  context.runPresentationUpdate ??= (update) => update();
  return context;
}

export default {
  ...vm,
  createContext(context, ...rest) {
    return vm.createContext(installOwnerAccessors(context ?? {}), ...rest);
  },
  runInNewContext(code, context, ...rest) {
    return vm.runInNewContext(code, installOwnerAccessors(context ?? {}), ...rest);
  },
};

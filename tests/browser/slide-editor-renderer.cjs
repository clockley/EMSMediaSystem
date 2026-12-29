// Browser-only renderer bridge. Keep the actual editor, shortcut handler,
// slide conversion and presentation resolver, and record calls to the host.
const output = [];
const bridge = {
  ...require("../../src/shared/app-slide-utils.mjs"),
  ...require("../../src/shared/app-song-utils.mjs"),
  ...require("../../src/shared/app-bible-scripture-render.mjs"),
  ...require("../../src/shared/app-pptx-utils.mjs"),
  ...require("../../src/shared/global-navigation-state.mjs"),
  ...require("../../src/shared/alert-shortcuts.mjs"),
  output,
  slidesAPI: {
    waitForReady: async () => true,
    list: async () => [],
    listFolders: async () => [],
    save: async (deck) => {
      bridge.saved = structuredClone(deck);
      return { id: deck.id };
    },
  },
  showSlidesWorkspace() { document.getElementById("slidesWorkspace").hidden = false; },
  isSlidesWorkspaceVisible: () => !document.getElementById("slidesWorkspace").hidden,
  setSharedRendererState: (state) => Object.assign(bridge, state),
  showGnomeToast() {},
  showRendererConfirm: async () => true,
  syncSlideTransitionControls() {},
  syncStreamRendererPreviewCapture() {},
  itemThemeForRole: () => ({}),
  selectedBiblePreviewOutputSize: () => ({ width: 1920, height: 1080 }),
  resolvedThemeForItem: () => null,
  waitForTextFonts: async () => true,
  slideTransitionPayloadForQueueItem: () => null,
  normalizeItemSlideTransitionOverride: () => null,
  mediaQueue: [],
  currentQueueIndex: -1,
  songShowNowModeActive: false,
  songShowNowSourceId: null,
  activeMediaWindowContentType: null,
  isQueueItemDeck: (item) => item?.type === "deck",
  isQueueItemSong: (item) => Boolean(item?.songSnapshot),
  queueItemCueStartTime: () => 0,
  queueItemSupportsCueStartTime: () => false,
  hasAudienceOutputSelected: () => true,
  hasLiveAudienceTextPresentation: () => bridge.songShowNowModeActive,
  isActiveMediaWindow: () => bridge.playing,
  isSongsWorkspaceVisible: () => false,
  navigationState: { state: "slides" },
  closeSongSlidesOverview: () => false,
  currentPreviewCue: () => null,
  toggleBlackScreen: () => output.push("black"),
  playMedia: () => output.push("play"),
  createMediaWindow: async ({ textItem }) => {
    output.push(textItem.source.pageId);
    return true;
  },
  sendAudienceTextMessage: (type, message) => output.push(message.text || message.bodyText),
};
module.exports = bridge;

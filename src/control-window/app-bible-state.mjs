import { SCRIPTURE_FONT_FAMILY, SCRIPTURE_BODY_FONT_SIZE, SCRIPTURE_DEFAULT_AUTOSIZE_MODE, SCRIPTURE_MIN_BODY_FONT_SIZE, SCRIPTURE_LOWER_THIRD_TEXT_COLOR, SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR, SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE, SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND, SCRIPTURE_DEFAULT_LOOK } from "../shared/app-bible-scripture-render.mjs";
import { DEFAULT_ITEM_SLIDE_TRANSITION } from "../shared/app-media-utils.mjs";
import { normalizeProjectScriptureOverrides } from "../shared/project-scripture.mjs";
import { createScripturePresentationMachine } from "../shared/scripture-presentation-state.mjs";

export const bibleDesignerState = {
  version: "KJV",
  attribution: null,
  reference: "",
  text: "",
  book: "John",
  bookAbbreviation: "John",
  chapter: 3,
  verse: 0,
  verseEnd: 0,
  fontFamily: SCRIPTURE_FONT_FAMILY,
  fontFamilyOverride: false,
  fontSize: SCRIPTURE_BODY_FONT_SIZE,
  autosizeMode: SCRIPTURE_DEFAULT_AUTOSIZE_MODE,
  minFontSize: SCRIPTURE_MIN_BODY_FONT_SIZE,
  autoSplit: true,
  color: "#ffffff",
  backgroundColor: "#000000",
  backgroundPath: "",
  lowerThirdColor: SCRIPTURE_LOWER_THIRD_TEXT_COLOR,
  lowerThirdChromaKeyColor: SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR,
  lowerThirdFontFamily: "",
  lowerThirdFontFamilyOverride: false,
  lowerThirdFontSize: SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE,
  lowerThirdBarBackgroundColor: SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
  lowerThirdBarBackgroundPath: "",
  look: SCRIPTURE_DEFAULT_LOOK,
  lowerThirdSegmentIndex: 0,
  currentLowerThirdSlideId: null,
  transition: DEFAULT_ITEM_SLIDE_TRANSITION,
};

export const projectScriptureOverrides = normalizeProjectScriptureOverrides();

export const scripturePresentation = createScripturePresentationMachine();

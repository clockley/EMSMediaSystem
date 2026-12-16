const fields = [
  "text", "bodyText", "referenceText", "attributionText", "copyrightText",
  "blocks", "slideObjects", "slideTextObjects", "contentKind", "slideId",
  "fontSize", "minFontSize", "fontFamily", "fontWeight", "fontStyle",
  "textDecoration", "lineHeight", "color", "referenceFontSize",
  "referenceColor", "referenceTextShadow", "autosizeMode", "autosizeGroupFontSize",
  "position", "textBoxPosition", "resolvedLayout", "outputSize", "transition",
  "backgroundColor", "backgroundImage", "backgroundVideo", "backgroundPath", "backgroundVideoSync",
];

export function stagePresentationFields(message) {
  // Carry only the active resolved slide, never the entire song/deck,
  // editor state or arbitrary HTML. The local renderer consumes AST blocks.
  const presentation = Object.fromEntries(fields.filter((key) => key in message)
    .map((key) => [key, message[key]]));
  if (message.resolvedTheme?.backdrop) {
    presentation.resolvedTheme = { backdrop: message.resolvedTheme.backdrop };
  }
  return presentation;
}

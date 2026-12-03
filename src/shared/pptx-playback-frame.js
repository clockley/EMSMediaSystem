import { createPptxViewer } from "pptx-vanilla-viewer";

// The frame owns the viewer's styles, keyboard listeners and presentation mode.
// Thumbnails are a separate document: this one is loaded by the audience window.
window.openPptxPlayback = async function (bytes, index) {
  const viewer = createPptxViewer(document.getElementById("slide"), {
    readOnly: true, showToolbar: false, showThumbnails: false,
    showCompatibilityToasts: false, googleFonts: false, allowExternalContent: false,
    initialSlide: index, fitPadding: 0, autosave: false,
  });
  try {
    await viewer.loadFile(new Uint8Array(bytes));
    if (!viewer.getSlideCount()) throw new Error("Presentation contains no slides");
    viewer.goToSlide(index);
    // Enter the embedded show directly. EMS owns fullscreen and all slide
    // changes, including when a slide has a recorded advance-after timing.
    viewer.store.set({
      presentationProperties: { ...viewer.store.get().presentationProperties, advanceMode: "manual" },
      presenting: true,
    });
    return viewer;
  } catch (error) {
    viewer.destroy();
    throw error;
  }
};

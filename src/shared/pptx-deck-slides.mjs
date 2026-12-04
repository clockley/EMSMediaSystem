export function pendingDeckSlide(index) {
  return {
    id: `ems-pending-${index}`,
    slideId: `ems-pending-${index}`,
    name: "",
    elements: [],
    animations: [],
    comments: [],
    notesShapes: [],
    notesSegments: [],
    guides: [],
    warnings: [],
    legacyVmlElements: [],
    activeXControls: [],
    hidden: false,
    showMasterShapes: true,
    backgroundColor: "#000000",
    slideNumber: index + 1,
  };
}

export function isPendingDeckSlide(slide) {
  return typeof slide?.id === "string" && slide.id.startsWith("ems-pending-");
}

// The parsed opening slide occupies its deck index. Every other slot stays pending
// until that slide is parsed, so slide numbers stay stable while the first picture is up.
export function deckWithOpeningSlide(total, index, slide) {
  const count = Math.max(0, total);
  const slides = Array.from({ length: count }, (_, position) => pendingDeckSlide(position));
  if (index >= 0 && index < count && slide) slides[index] = slide;
  return slides;
}

// Load the following slide, then the previous, then the rest outward.
export function remainingSlideOrder(total, index) {
  const order = [];
  for (let distance = 1; distance < total; distance += 1) {
    const next = index + distance;
    const previous = index - distance;
    if (next >= 0 && next < total) order.push(next);
    if (previous >= 0 && previous < total) order.push(previous);
  }
  return order;
}

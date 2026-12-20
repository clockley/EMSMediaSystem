/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * What the phone shows for the scripture that is on the audience screen right
 * now, taken from the same message the audience output was given so the phone
 * can never disagree with the screen. A passage can be split into several
 * slides (usually one verse each); the phone steps through them.
 */

function text(value) {
  return typeof value === "string" ? value : "";
}

/**
 * @param message the last Bible message sent to the audience output
 * @returns {{ reference: string, version: string, text: string, credit?: string, requiresAttribution?: boolean, index: number, count: number } | null}
 */
export function scriptureViewFromAudienceMessage(message) {
  if (!message || typeof message !== "object") return null;
  const presentation = message.resolvedPresentation;
  const slides = Array.isArray(presentation?.slides) ? presentation.slides : [];
  const activeId =
    message.resolvedUnit?.slideId ?? message.slideId ?? presentation?.navigation?.activeSlideId ?? null;
  const found = activeId ? slides.findIndex((slide) => slide?.slideId === activeId) : -1;
  const index = found >= 0 ? found : 0;
  const slide = slides[index] || null;
  const body = text(message.resolvedUnit?.bodyText) || text(slide?.bodyText) || text(message.bodyText) || text(message.fullBodyText);
  const reference = text(slide?.referenceText) || text(message.referenceText) || text(message.reference);
  if (!body && !reference) return null;
  return {
    reference,
    version: text(message.attribution?.abbreviation) || text(message.version),
    ...(message.attributionText && { credit: message.attributionText }),
    ...(message.requiresAttribution && { requiresAttribution: true }),
    text: body,
    index,
    count: Math.max(slides.length, 1),
  };
}

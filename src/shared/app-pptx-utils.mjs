/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

export function clampPptxSlideIndex(index, count) {
  const maxIndex = Math.max(0, (Number.isFinite(count) ? count : 1) - 1);
  if (!Number.isFinite(index)) return 0;
  return Math.min(Math.max(0, Math.floor(index)), maxIndex);
}

export function isSavedPptxSlideIndex(index) {
  return Number.isFinite(index) && index >= 0;
}

export function getPptxContainLayout(
  slideWidth,
  slideHeight,
  viewportWidth,
  viewportHeight,
) {
  const dimensions = [slideWidth, slideHeight, viewportWidth, viewportHeight];
  if (!dimensions.every((value) => Number.isFinite(value) && value > 0)) {
    return null;
  }
  const scale = Math.min(
    viewportWidth / slideWidth,
    viewportHeight / slideHeight,
  );
  return {
    scale,
    displayWidth: slideWidth * scale,
    displayHeight: slideHeight * scale,
  };
}

export function getElementContentSize(el) {
  if (!el) return { width: 0, height: 0 };
  const styles = window.getComputedStyle(el);
  const horizontalPadding =
    Number.parseFloat(styles.paddingLeft || "0") +
    Number.parseFloat(styles.paddingRight || "0");
  const verticalPadding =
    Number.parseFloat(styles.paddingTop || "0") +
    Number.parseFloat(styles.paddingBottom || "0");
  return {
    width: Math.max(0, el.clientWidth - horizontalPadding),
    height: Math.max(0, el.clientHeight - verticalPadding),
  };
}

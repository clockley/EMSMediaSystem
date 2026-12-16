import { bibleUriPrefix, songUriPrefix } from "./app-media-utils.mjs";
import { slideDeckUriPrefix } from "./app-slide-utils.mjs";

export function isBibleScheduleItem(item) {
  return Boolean(
    item && (item.type === "bible" || item.path?.startsWith?.(bibleUriPrefix)),
  );
}

// Schedule sections are labeled "Groups" in the UI. This is the name used
// whenever a group is created or loaded without a usable label.
export const DEFAULT_SCHEDULE_GROUP_NAME = "New Group";

export function isScheduleSectionItem(item) {
  return Boolean(item && item.type === "section");
}

function normalizedScheduleIdentity(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function scheduleGroupIdForItem(item) {
  if (!item || isScheduleSectionItem(item)) return "";
  return normalizedScheduleIdentity(item.groupId);
}

export function isScheduleItemExplicitlyUngrouped(item) {
  return Boolean(
    item &&
      !isScheduleSectionItem(item) &&
      Object.prototype.hasOwnProperty.call(item, "groupId") &&
      item.groupId === null,
  );
}

/**
 * Detach every member cue from the section at `sectionIndex` so the cues
 * survive the section's removal as explicit top-level items. Membership is
 * resolved exactly like the schedule UI (explicit `groupId`, falling back to
 * position), and each member gets an explicit `groupId: null`; otherwise
 * positional membership would re-adopt them into the preceding section.
 * Returns the number of cues that were detached.
 */
export function ungroupScheduleSectionMembers(items, sectionIndex) {
  const list = Array.isArray(items) ? items : [];
  if (
    !Number.isInteger(sectionIndex) ||
    sectionIndex < 0 ||
    sectionIndex >= list.length ||
    !isScheduleSectionItem(list[sectionIndex])
  ) {
    return 0;
  }
  const sectionIndexes = scheduleSectionIndexesForItems(list);
  let detached = 0;
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (!item || typeof item !== "object" || isScheduleSectionItem(item)) continue;
    if (sectionIndexes[index] !== sectionIndex) continue;
    item.groupId = null;
    detached += 1;
  }
  return detached;
}

export function synchronizeScheduleGroupMembership(
  items,
  { preserveExisting = false } = {},
) {
  const list = Array.isArray(items) ? items : [];
  for (const _ of scheduleGroupMembershipSteps(list, preserveExisting)) {}
  return list;
}

export function* scheduleGroupMembershipSteps(list, preserveExisting) {
  const sectionIds = new Set();
  for (const item of list) {
    if (isScheduleSectionItem(item)) {
      const id = normalizedScheduleIdentity(item.id);
      if (id) sectionIds.add(id);
    }
    yield;
  }
  let activeGroupId = "";

  for (const item of list) {
    yield;
    if (!item || typeof item !== "object") continue;
    if (isScheduleSectionItem(item)) {
      activeGroupId = normalizedScheduleIdentity(item.id);
      continue;
    }
    const existingGroupId = scheduleGroupIdForItem(item);
    const groupId = preserveExisting && sectionIds.has(existingGroupId)
      ? existingGroupId
      : preserveExisting && isScheduleItemExplicitlyUngrouped(item)
        ? null
        : activeGroupId || null;
    item.groupId = groupId;
  }
}

export function scheduleSectionIndexesForItems(items) {
  const list = Array.isArray(items) ? items : [];
  const sectionIndexById = new Map();
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (!isScheduleSectionItem(item)) continue;
    const id = normalizedScheduleIdentity(item.id);
    if (id && !sectionIndexById.has(id)) sectionIndexById.set(id, index);
  }

  const sectionIndexes = new Array(list.length).fill(-1);
  let positionalSectionIndex = -1;
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (isScheduleSectionItem(item)) {
      positionalSectionIndex = index;
      sectionIndexes[index] = index;
      continue;
    }
    const groupId = scheduleGroupIdForItem(item);
    sectionIndexes[index] = isScheduleItemExplicitlyUngrouped(item)
      ? -1
      : groupId && sectionIndexById.has(groupId)
        ? sectionIndexById.get(groupId)
        : positionalSectionIndex;
  }
  return sectionIndexes;
}

export function scheduleSectionIndexForItem(items, itemIndex) {
  const list = Array.isArray(items) ? items : [];
  if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= list.length) {
    return -1;
  }
  return scheduleSectionIndexesForItems(list)[itemIndex];
}

export function scheduleSectionEndIndex(items, sectionIndex) {
  const list = Array.isArray(items) ? items : [];
  if (
    !Number.isInteger(sectionIndex) ||
    sectionIndex < 0 ||
    sectionIndex >= list.length ||
    !isScheduleSectionItem(list[sectionIndex])
  ) {
    return Math.max(0, Math.min(Number.isInteger(sectionIndex) ? sectionIndex + 1 : 0, list.length));
  }
  const sectionIndexes = scheduleSectionIndexesForItems(list);
  for (let index = sectionIndex + 1; index < list.length; index += 1) {
    if (isScheduleSectionItem(list[index]) || sectionIndexes[index] !== sectionIndex) {
      return index;
    }
  }
  return list.length;
}

export function scheduleInsertionIndexAfterItem(items, itemIndex) {
  const list = Array.isArray(items) ? items : [];
  if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= list.length) {
    return list.length;
  }
  return isScheduleSectionItem(list[itemIndex])
    ? scheduleSectionEndIndex(list, itemIndex)
    : itemIndex + 1;
}

export function scheduleSectionIndexForInsertion(items, insertIndex) {
  const list = Array.isArray(items) ? items : [];
  const boundary = Math.max(
    0,
    Math.min(Number.isInteger(insertIndex) ? insertIndex : list.length, list.length),
  );
  if (boundary === 0) return -1;
  return scheduleSectionIndexesForItems(list)[boundary - 1] ?? -1;
}

export function scheduleDropPlacementForTarget(
  items,
  targetIndex,
  { afterTarget = false, allowBeforeSection = false } = {},
) {
  const list = Array.isArray(items) ? items : [];
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= list.length) {
    const insertIndex = list.length;
    const sectionIndex = scheduleSectionIndexForInsertion(list, insertIndex);
    return {
      insertIndex,
      sectionIndex,
      targetIndex: -1,
      kind:
        sectionIndex >= 0 && scheduleSectionEndIndex(list, sectionIndex) === insertIndex
          ? "section-end"
          : "schedule-end",
    };
  }

  if (isScheduleSectionItem(list[targetIndex])) {
    if (allowBeforeSection && !afterTarget) {
      return {
        insertIndex: targetIndex,
        sectionIndex: -1,
        targetIndex,
        kind: "before-section",
      };
    }
    return {
      insertIndex: scheduleSectionEndIndex(list, targetIndex),
      sectionIndex: targetIndex,
      targetIndex,
      kind: "section-end",
    };
  }

  const insertIndex = targetIndex + (afterTarget ? 1 : 0);
  const sectionIndex = scheduleSectionIndexForItem(list, targetIndex);
  return {
    insertIndex,
    sectionIndex,
    targetIndex,
    kind:
      sectionIndex >= 0 && scheduleSectionEndIndex(list, sectionIndex) === insertIndex
        ? "section-end"
        : afterTarget
          ? "after-item"
          : "before-item",
  };
}

export function scheduleSectionBlockDropPlacement(
  items,
  targetIndex,
  { afterSection = false, afterTarget = afterSection } = {},
) {
  const list = Array.isArray(items) ? items : [];
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= list.length) {
    return {
      insertIndex: list.length,
      sectionIndex: scheduleSectionIndexForInsertion(list, list.length),
      targetIndex: -1,
      kind: "schedule-end",
    };
  }

  const sectionIndex = scheduleSectionIndexForItem(list, targetIndex);
  if (sectionIndex >= 0) {
    return {
      insertIndex: afterSection
        ? scheduleSectionEndIndex(list, sectionIndex)
        : sectionIndex,
      sectionIndex,
      targetIndex,
      kind: afterSection ? "after-section" : "before-section",
    };
  }

  return {
    insertIndex: targetIndex + (afterTarget ? 1 : 0),
    sectionIndex: -1,
    targetIndex,
    kind: afterTarget ? "after-item" : "before-item",
  };
}

export function reorderScheduleItemsAtInsertion(items, movingIndexes, rawInsertIndex) {
  const list = Array.isArray(items) ? items : [];
  const indexes = [...new Set(Array.isArray(movingIndexes) ? movingIndexes : [])]
    .filter((index) => Number.isInteger(index) && index >= 0 && index < list.length)
    .sort((a, b) => a - b);
  if (!indexes.length) {
    return { items: [...list], insertIndex: list.length, changed: false };
  }

  const indexSet = new Set(indexes);
  const movingItems = indexes.map((index) => list[index]);
  const remaining = list.filter((_, index) => !indexSet.has(index));
  const boundary = Math.max(
    0,
    Math.min(Number.isInteger(rawInsertIndex) ? rawInsertIndex : list.length, list.length),
  );
  const removedBeforeBoundary = indexes.filter((index) => index < boundary).length;
  const insertIndex = Math.max(
    0,
    Math.min(boundary - removedBeforeBoundary, remaining.length),
  );
  remaining.splice(insertIndex, 0, ...movingItems);
  return {
    items: remaining,
    insertIndex,
    changed: remaining.some((item, index) => item !== list[index]),
  };
}

export function isEmbeddedScheduleItem(item) {
  if (!item) return false;
  return Boolean(
    isBibleScheduleItem(item) ||
      item.type === "song" ||
      item.path?.startsWith?.(songUriPrefix) ||
      item.songSnapshot ||
      item.type === "deck" ||
      item.path?.startsWith?.(slideDeckUriPrefix) ||
      item.source?.kind === "deck" ||
      item.source?.deckId ||
      item.deckSnapshot,
  );
}

export function isScheduleItemVisible(item, { bibleUiEnabled = true } = {}) {
  if (!item) return false;
  if (!bibleUiEnabled && isBibleScheduleItem(item)) return false;
  return true;
}

export function isScheduleItemPlayable(item, { bibleUiEnabled = true } = {}) {
  if (!isScheduleItemVisible(item, { bibleUiEnabled })) return false;
  if (isScheduleSectionItem(item)) return false;
  if (item.missing === true && !isEmbeddedScheduleItem(item)) return false;
  return true;
}

export function nextPlayableScheduleIndex(
  items,
  fromIndex,
  { bibleUiEnabled = true } = {},
) {
  const list = Array.isArray(items) ? items : [];
  const start = Number.isInteger(fromIndex) ? fromIndex : -1;
  for (let index = start + 1; index < list.length; index += 1) {
    if (isScheduleItemPlayable(list[index], { bibleUiEnabled })) return index;
  }
  return -1;
}

export function previousPlayableScheduleIndex(
  items,
  fromIndex,
  { bibleUiEnabled = true } = {},
) {
  const list = Array.isArray(items) ? items : [];
  const start = Number.isInteger(fromIndex) ? fromIndex : list.length;
  for (let index = start - 1; index >= 0; index -= 1) {
    if (isScheduleItemPlayable(list[index], { bibleUiEnabled })) return index;
  }
  return -1;
}

export function firstPlayableScheduleIndex(items, options = {}) {
  return nextPlayableScheduleIndex(items, -1, options);
}

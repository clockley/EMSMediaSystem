export const LIVE_COMMANDS = Object.freeze({
  ALERT_SHOW: "alert.showOrUpdate",
  ALERT_CLEAR: "alert.clear",
  STAGE_SHOW: "stageMessage.showOrUpdate",
  STAGE_CLEAR: "stageMessage.clear",
  NEXT: "presentation.next",
  PREVIOUS: "presentation.previous",
  CLEAR: "presentation.clear",
  BLACK: "presentation.black",
  LOGO: "presentation.logo",
  GO_LIVE: "presentation.goLive",
});

export const shortcutDefaults = {
  ALERT_SHOW: ["Open alerts / update message", "F8"],
  ALERT_CLEAR: ["Stop current message", "Shift+F8"],
  STAGE_SHOW: ["Open Stage / send private message", "Ctrl+F8"],
  STAGE_CLEAR: ["Clear private message", "Ctrl+Shift+F8"],
  NEXT: ["Next build, slide or item", "PageDown"],
  PREVIOUS: ["Previous build, slide or item", "PageUp"],
  CLEAR: ["Clear live text", "C"],
  BLACK: ["Black", "B"],
  LOGO: ["Logo", "L"],
  GO_LIVE: ["Take Live", "Enter"],
};

export function shortcutKey(event) {
  const key = String(event.key || "");
  if (!/^(?:[a-z\d]|F(?:[2-9]|1[0-2])|Enter|PageUp|PageDown)$/i.test(key) || event.metaKey) return "";
  return [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift",
    key.length === 1 ? key.toUpperCase() : key].filter(Boolean).join("+");
}

const reserved = new Set(["F5", "G", "N", "Ctrl+O", "Ctrl+Q", "Ctrl+S", "Ctrl+Shift+S",
  "Ctrl+Z", "Ctrl+Y", "Ctrl+Shift+Z", "Ctrl+N", "Ctrl+A", "Ctrl+C", "Ctrl+V", "Ctrl+X",
  "Ctrl+F", "Ctrl+R", "Ctrl+W", "Ctrl+P", "F2", "F11", "F12", "Alt+F4"]);

export function shortcutConflict(name, key, overrides) {
  if (!key) return "Use a letter, number, function key, Enter, Page Up or Page Down.";
  if (reserved.has(key)) return "Reserved by EMS or the system.";
  const conflict = Object.keys(shortcutDefaults).find((id) =>
    name !== id && (overrides[id] ?? shortcutDefaults[id][1]) === key);
  return conflict ? "Already used by " + shortcutDefaults[conflict][0] : "";
}

export function commandForShortcut(event = {}, overrides = {}) {
  if (event.repeat || event.isComposing || event.defaultPrevented) return null;
  const key = shortcutKey(event);
  if (!key) return null;
  const name = Object.keys(shortcutDefaults).find((id) => (overrides[id] ?? shortcutDefaults[id][1]) === key);
  return LIVE_COMMANDS[name] ?? null;
}

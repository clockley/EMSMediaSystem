import { shortcutKey, shortcutConflict, shortcutDefaults } from "../shared/alert-shortcuts.mjs";

export const shortcuts = {};
export function installOperatorSettings() {
  const panel = document.getElementById("settingsControls");
  if (!panel || panel.dataset.bound) return;
  panel.dataset.bound = "true";
  for (const id of ["autoPlayCtl", "doubleClickLive", "immediateLyrics", "compactSchedule"]) {
    const input = document.getElementById(id);
    const saved = localStorage.getItem("ems." + id);
    if (saved !== null) input.checked = saved === "true";
    const apply = () => {
      if (id === "compactSchedule") document.body.classList.toggle("compact-schedule", input.checked);
    };
    apply();
    input.addEventListener("change", () => {
      apply();
      localStorage.setItem("ems." + id, String(input.checked));
    });
  }
  document.getElementById("settingsPreferences").onclick = () => document.getElementById("menuPreferences").click();
  document.getElementById("noticeButton").onclick = () => document.getElementById("noticeDialog").showModal();
  document.querySelectorAll("#gtkDropdownMenu [data-action]").forEach(button => {
    button.onclick = () => document.getElementById(button.dataset.action)?.click();
  });
  const list = document.getElementById("shortcutList");
  const notice = document.getElementById("shortcutNotice");
  const persist = () => localStorage.setItem("ems.shortcuts", JSON.stringify(shortcuts));
  try {
    const stored = JSON.parse(localStorage.getItem("ems.shortcuts") || "{}");
    for (const name of Object.keys(shortcutDefaults)) {
      if (typeof stored[name] === "string") shortcuts[name] = stored[name];
    }
  } catch {}
  for (const [name, [label, key]] of Object.entries(shortcutDefaults)) {
    const row = document.createElement("label");
    row.textContent = label;
    const control = document.createElement("input");
    control.readOnly = true;
    control.value = shortcuts[name] ?? key;
    control.addEventListener("keydown", (event) => {
      if (["Tab", "Escape", "F1"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || ["Control", "Alt", "Shift"].includes(event.key)) return;
      const binding = shortcutKey(event);
      const error = shortcutConflict(name, binding, shortcuts);
      notice.textContent = error || "Saved " + label;
      if (error) return;
      control.value = shortcuts[name] = binding;
      persist();
    });
    row.append(control);
    list.append(row);
  }
  document.getElementById("shortcutSearch").oninput = (event) => {
    for (const row of list.children) {
      row.hidden = !(row.textContent + " " + (row.querySelector("input")?.value ?? ""))
        .toLowerCase().includes(event.target.value.trim().toLowerCase());
    }
  };
  document.getElementById("resetShortcuts").onclick = () => {
    for (const name of Object.keys(shortcuts)) delete shortcuts[name];
    persist();
    list.querySelectorAll("input").forEach((control, index) => {
      control.value = Object.values(shortcutDefaults)[index][1];
    });
    notice.textContent = "Default shortcuts restored";
  };
}

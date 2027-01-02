import { invoke } from "./app-renderer-bridge.mjs";
import { projectStageConfig } from "./app-output-state.mjs";

let stageDisplayRefreshId = 0;

export async function populateStageDisplaySelect() {
  const select = document.getElementById("stageDisplaySelect");
  if (!select) return;
  const requestId = ++stageDisplayRefreshId;
  const result = await invoke("get-all-displays");
  if (requestId !== stageDisplayRefreshId || select !== document.getElementById("stageDisplaySelect")) return;
  select.options.length = 1;
  for (const display of result.displays || []) {
    const option = document.createElement("option");
    option.value = display.value;
    option.textContent = display.label;
    select.appendChild(option);
  }
  const desired = projectStageConfig.display ?? result.defaultStageDisplayIndex ?? "";
  select.value = [...select.options].some(option => option.value === desired) ? desired : "";
  const mirror = document.getElementById("settingsStageDisplay");
  if (mirror) {
    mirror.replaceChildren(...[...select.options].map(option => option.cloneNode(true)));
    mirror.value = select.value;
  }
}

export function liveThemeFields(resolved) {
  const typography = resolved.typography || {};
  const background = resolved.canvas?.background || {};
  const backgroundMedia = background.assetUrl || background.url || background.path || "";
  const textFrame = resolved.textFrame || {};
  return {
    fontFamily: typography.fontFamily,
    fontSize: typography.fontSize,
    minFontSize: typography.minFontSize,
    fontWeight: typography.fontWeight,
    lineHeight: typography.lineHeight,
    color: typography.color,
    backgroundColor: background.color,
    backgroundPath: backgroundMedia,
    backgroundImage: background.type === "image" ? backgroundMedia : "",
    backgroundVideo: background.type === "video" ? backgroundMedia : "",
    textBoxPosition: Number.isFinite(textFrame.x)
      ? {
          left: `${textFrame.x * 100}%`,
          top: `${textFrame.y * 100}%`,
          width: `${textFrame.width * 100}%`,
          height: `${textFrame.height * 100}%`,
        }
      : undefined,
    themeId: resolved.themeId,
    themeRevision: resolved.themeRevision,
    resolvedThemeVersion: resolved.resolvedThemeVersion,
    resolvedTheme: resolved,
  };
}

// Real-library pixel regression. Run with the installed Electron CLI after building.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, nativeImage } = require("electron");
const { unzipSync, zipSync, strToU8, strFromU8 } = require("fflate");
const root = path.resolve(__dirname, "../..");
let directory;
let win;
let watchdog;

function colorCounts(image) {
  const pixels = image.toBitmap();
  let red = 0;
  let blue = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const [b, g, r, a] = pixels.subarray(i, i + 4);
    if (a > 200 && r > 150 && r > g * 2 && r > b * 2) red++;
    if (a > 200 && b > 150 && b > g * 2 && b > r * 2) blue++;
  }
  return { red, blue, ...image.getSize() };
}

async function main() {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "ems-pptx-thumbnails-"));
  app.setPath("userData", path.join(directory, "profile"));
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  await app.whenReady();
  win = new BrowserWindow({ show: false, width: 640, height: 480,
    webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } });
  watchdog = setTimeout(() => { console.error("THUMBNAIL_SMOKE_FAIL timeout"); app.exit(1); }, 60000);
  win.webContents.on("console-message", details => {
    if (details.level === "error" || details.level === 3) console.error(details.message);
  });
  await win.loadFile(path.join(root, "derived/src/shared/pptx-playback.prod.html"));
  const controller = await fs.readFile(path.join(root, "src/control-window/app-preview-controller.mjs"), "utf8");
  const paintSource = ["applyPptxThumbnailAspectRatio", "layoutPptxSlideStage", "paintPptxThumbnail"]
    .map(name => {
      const match = controller.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"));
      assert.ok(match, name);
      return match[0];
    }).join("\n");
  const parts = unzipSync(await fs.readFile(path.join(root, "tests/fixtures/impress/builds.pptx")));
  const slide = strFromU8(parts["ppt/slides/slide1.xml"])
    .replaceAll('prst="rect"', 'prst="ellipse"')
    .replace("</p:spTree>", `<p:sp><p:nvSpPr><p:cNvPr id="99" name="Thumbnail text"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="1000000" y="100000"/><a:ext cx="8000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="3200"><a:solidFill><a:srgbClr val="00AA00"/></a:solidFill></a:rPr><a:t>VISIBLE THUMBNAIL TEXT</a:t></a:r></a:p></p:txBody></p:sp></p:spTree>`);
  parts["ppt/slides/slide1.xml"] = strToU8(slide);
  const bytes = [...zipSync(parts)];
  const result = await win.webContents.executeJavaScript(`(async () => {
    ${paintSource}
    const pptxThumbnailHandles = new Map(), pptxThumbnailHandleOwners = new Map();
    const bytes = new Uint8Array(${JSON.stringify(bytes)});
    const { renderPptxSlidePng, mountPptxSlideThumbnail } = await import('../../../src/shared/pptx-bitmap-cache.mjs');
    const png = await renderPptxSlidePng({ key: 'pixel-test', bytes, slideIndex: 0, cssWidth: 240 });
    const mounted = await mountPptxSlideThumbnail({ bytes, slideIndex: 0, cssWidth: 240 });
    const rect = mounted.element.getBoundingClientRect();
    const markup = mounted.element.outerHTML.slice(0, 2500);
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = '../../../src/main.css';
    document.head.appendChild(css);
    await new Promise((resolve, reject) => { css.onload = resolve; css.onerror = reject; });
    const rail = document.createElement('div');
    rail.style.cssText = 'position:fixed;left:0;top:0;width:240px;background:black';
    rail.innerHTML = '<span class="pptx-thumbnail-frame song-slide-thumbnail-button__viewport"><span class="pptx-thumbnail-viewport slides-page-list__thumb song-slide-thumbnail-button__thumb"></span></span>';
    const viewport = rail.querySelector('.pptx-thumbnail-viewport');
    const url = URL.createObjectURL(new Blob([png.bytes], { type: 'image/png' }));
    const image = document.createElement('img'); image.src = url; await image.decode();
    paintPptxThumbnail(viewport, rail, 0, { ...png, url }, image);
    mounted.dispose();
    document.body.appendChild(rail);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { bytes: [...png.bytes], width: png.width, height: png.height,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, markup };
  })()`, true);
  const image = nativeImage.createFromBuffer(Buffer.from(result.bytes));
  const colors = colorCounts(image);
  console.log("THUMBNAIL_SMOKE_PIXELS", JSON.stringify({ colors, rect: result.rect }));
  const railColors = colorCounts(await win.webContents.capturePage({ x: 0, y: 0, width: 240, height: 135 }));
  console.log("THUMBNAIL_SMOKE_RAIL", JSON.stringify(railColors));
  assert.ok(railColors.red > 100 && railColors.blue > 100, `Rail shapes missing: ${JSON.stringify(railColors)}`);
  assert.ok(colors.red > 100, `Red shape missing: ${JSON.stringify(colors)}`);
  assert.ok(colors.blue > 100, `Blue shape missing: ${JSON.stringify(colors)}`);
  assert.equal(colors.width, 240);
  assert.ok(Math.abs(colors.height / colors.width - result.height / result.width) < 0.015);
  const legacy = [...await fs.readFile(path.join(root, "tests/fixtures/impress/builds.ppt"))];
  const binary = await win.webContents.executeJavaScript(`(async () => {
    const bytes = new Uint8Array(${JSON.stringify(legacy)});
    const { renderPptxSlidePng } = await import('../../../src/shared/pptx-bitmap-cache.mjs');
    const { PptxPlayback } = await import('../../../src/shared/pptx-playback.mjs');
    const png = await renderPptxSlidePng({ key: 'legacy-ppt', bytes, slideIndex: 0, cssWidth: 240 });
    const playback = new PptxPlayback(document.getElementById('slide'));
    try {
      await playback.open(bytes, 2);
      const start = playback.viewer.getCurrentSlide();
      await playback.renderSlide(1);
      return { bytes: [...png.bytes], slides: playback.slideCount, start, current: playback.viewer.getCurrentSlide() };
    } finally { playback.destroy(); }
  })()`, true);
  const binaryColors = colorCounts(nativeImage.createFromBuffer(Buffer.from(binary.bytes)));
  assert.ok(binaryColors.red > 100 && binaryColors.blue > 100, JSON.stringify(binaryColors));
  assert.equal(binary.slides, 3);
  assert.equal(binary.start, 2);
  assert.equal(binary.current, 1);
  console.log("THUMBNAIL_SMOKE_LEGACY", JSON.stringify({ ...binaryColors, slides: binary.slides }));
  console.log("THUMBNAIL_SMOKE_PASS");
}

main().then(() => finish(0), error => { console.error(error); return finish(1); });
async function finish(code) {
  clearTimeout(watchdog);
  if (win && !win.isDestroyed()) win.destroy();
  if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  app.exit(code);
}
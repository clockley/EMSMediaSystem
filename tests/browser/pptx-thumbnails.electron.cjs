// Real-library pixel and ems-thumbnail:// protocol integration test. Run with Electron after building (`make -j dev`).
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, nativeImage, protocol, session } = require("electron");
const { unzipSync, zipSync, strToU8, strFromU8 } = require("fflate");

const root = path.resolve(__dirname, "../..");
let directory;
let win;
let service;
let watchdog;
const bulkCount = process.argv.includes("--stress") ? 200 : 12;

function colorCounts(image) {
  const pixels = image.toBitmap();
  let red = 0;
  let blue = 0;
  let green = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const [b, g, r, a] = pixels.subarray(i, i + 4);
    if (a > 200 && r > 150 && r > g * 2 && r > b * 2) red++;
    if (a > 200 && g > 100 && g > r * 1.5 && g > b * 1.5) green++;
    if (a > 200 && b > 150 && b > g * 2 && b > r * 2) blue++;
  }
  return { red, blue, green, ...image.getSize() };
}

async function main() {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "ems-pptx-thumbnails-"));
  app.setPath("userData", path.join(directory, "profile"));
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.on("window-all-closed", () => {});

  const {
    createEmsMediaPathRegistry,
    createEmsMediaProtocolHandler,
    installEmsMediaProtocol,
    registerEmsMediaSchemePrivileges,
  } = await import("../../src/main-process/media-protocol.mjs");
  const {
    createPptxThumbnailService,
    installEmsThumbnailProtocol,
  } = await import("../../derived/src/main-process/pptx-thumbnail-service.min.mjs");
  const { emsThumbnailUrlFromMediaUrl } = await import("../../src/shared/ems-media-url.mjs");

  registerEmsMediaSchemePrivileges(protocol);
  await app.whenReady();
  console.log("THUMBNAIL_RUNTIME", process.versions.electron, process.versions.chrome);

  const registry = createEmsMediaPathRegistry();
  await installEmsMediaProtocol(session.defaultSession, createEmsMediaProtocolHandler({
    accessToken: registry.accessToken, pathForMediaId: registry.pathForId,
  }));

  service = createPptxThumbnailService({
    app,
    devRoot: path.join(root, "derived"),
  });
  await installEmsThumbnailProtocol(
    session.defaultSession,
    service.createProtocolHandler({
      accessToken: registry.accessToken,
      pathForId: registry.pathForId,
    }),
  );

  win = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  watchdog = setTimeout(() => { console.error("THUMBNAIL_SMOKE_FAIL timeout"); app.exit(1); }, 60000 + bulkCount * 500);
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
  const posterPath = path.join(directory, "poster.pptx");
  await fs.writeFile(posterPath, zipSync({ ...parts, "ppt/media/unused.mp4": [new Uint8Array(1024 * 1024), { level: 0 }] }));
  const posterMediaUrl = registry.registerPath(posterPath);
  const posterThumbUrl = emsThumbnailUrlFromMediaUrl(posterMediaUrl, 0, { width: 240, revision: "1" });
  const badTokenUrl = posterThumbUrl.replace(registry.accessToken, "ewrongtoken0123456789abcdef0123");

  const result = await win.webContents.executeJavaScript(`(async () => {
    ${paintSource}
    const pptxThumbnailHandles = new Map(), pptxThumbnailHandleOwners = new Map();
    const res = await fetch(${JSON.stringify(posterThumbUrl)});
    if (!res.ok) throw new Error('ems-thumbnail fetch failed: ' + res.status);
    const slideWidth = Number(res.headers.get('X-Slide-Width'));
    const slideHeight = Number(res.headers.get('X-Slide-Height'));
    const bytes = new Uint8Array(await res.arrayBuffer());

    const forbidden = await fetch(${JSON.stringify(badTokenUrl)});

    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = '../../../src/main.css';
    document.head.appendChild(css);
    await new Promise((resolve, reject) => { css.onload = resolve; css.onerror = reject; });

    const rail = document.createElement('div');
    rail.style.cssText = 'position:fixed;left:0;top:0;width:240px;background:black';
    rail.innerHTML = '<span class="pptx-thumbnail-frame song-slide-thumbnail-button__viewport"><span class="pptx-thumbnail-viewport slides-page-list__thumb song-slide-thumbnail-button__thumb"></span></span>';
    const viewport = rail.querySelector('.pptx-thumbnail-viewport');
    const image = document.createElement('img');
    image.src = ${JSON.stringify(posterThumbUrl)};
    await image.decode();
    paintPptxThumbnail(viewport, rail, 0, { width: image.naturalWidth, height: image.naturalHeight }, image);
    document.body.appendChild(rail);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    return {
      iframes: document.querySelectorAll('iframe').length,
      bytes: [...bytes],
      slideWidth,
      slideHeight,
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
      forbiddenStatus: forbidden.status,
    };
  })()`, true);

  assert.equal(result.iframes, 0, "Renderer must not create a local thumbnail iframe");
  assert.equal(result.forbiddenStatus, 403);
  assert.equal(result.naturalWidth, 240);
  assert.deepEqual(result.bytes.slice(0, 4), [0x89, 0x50, 0x4e, 0x47]);

  const image = nativeImage.createFromBuffer(Buffer.from(result.bytes));
  const colors = colorCounts(image);
  console.log("THUMBNAIL_SMOKE_PIXELS", JSON.stringify(colors));
  assert.ok(colors.red > 100, `Red shape missing: ${JSON.stringify(colors)}`);
  assert.ok(colors.blue > 100, `Blue shape missing: ${JSON.stringify(colors)}`);
  assert.ok(colors.green > 10, `Text missing: ${JSON.stringify(colors)}`);
  assert.equal(colors.width, 240);
  assert.ok(Math.abs(colors.height / colors.width - result.slideHeight / result.slideWidth) < 0.015);

  const railColors = colorCounts(await win.webContents.capturePage({ x: 0, y: 0, width: 240, height: 135 }, { stayHidden: true }));
  console.log("THUMBNAIL_SMOKE_RAIL", JSON.stringify(railColors));
  assert.ok(railColors.red > 100 && railColors.blue > 100, `Rail shapes missing: ${JSON.stringify(railColors)}`);

  const presentation = strFromU8(parts["ppt/presentation.xml"]);
  for (const [cx, cy] of [[8000000, 6000000], [6000000, 8000000], [9000000, 3800000]]) {
    console.log("THUMBNAIL_SIZE", cx, cy);
    parts["ppt/presentation.xml"] = strToU8(presentation.replace(/<p:sldSz[^/]+\/>/,
      `<p:sldSz cx="${cx}" cy="${cy}"/>`));
    const sizePath = path.join(directory, `size-${cx}-${cy}.pptx`);
    await fs.writeFile(sizePath, zipSync(parts));
    const sizeThumbUrl = emsThumbnailUrlFromMediaUrl(registry.registerPath(sizePath), 0, { width: 240 });
    const png = await win.webContents.executeJavaScript(`(async () => {
      const res = await fetch(${JSON.stringify(sizeThumbUrl)});
      if (!res.ok) throw new Error('Size render failed: ' + res.status);
      return [...new Uint8Array(await res.arrayBuffer())];
    })()`, true);
    assert.deepEqual(nativeImage.createFromBuffer(Buffer.from(png)).getSize(),
      { width: 240, height: Math.round(240 * cy / cx) });
  }

  console.log("THUMBNAIL_QUEUE");
  const badPath = path.join(directory, "corrupt.pptx");
  await fs.writeFile(badPath, Buffer.from([0, 1, 2, 3]));
  const badThumbUrl = emsThumbnailUrlFromMediaUrl(registry.registerPath(badPath), 0, { width: 240 });
  const queueCheck = await win.webContents.executeJavaScript(`(async () => {
    const badRes = await fetch(${JSON.stringify(badThumbUrl)});
    const bulkUrls = Array.from({ length: ${bulkCount} }, (_, i) =>
      ${JSON.stringify(posterThumbUrl)}.replace('/0.png', '/' + (i % 2) + '.png')
    );
    const sizes = await Promise.all(bulkUrls.map(async (u) => {
      const r = await fetch(u);
      if (!r.ok) throw new Error('Bulk fetch failed: ' + r.status);
      return (await r.arrayBuffer()).byteLength;
    }));
    return { badStatus: badRes.status, bulkCount: sizes.length, minBytes: Math.min(...sizes) };
  })()`, true);
  assert.ok(queueCheck.badStatus >= 400);
  assert.equal(queueCheck.bulkCount, bulkCount);
  assert.ok(queueCheck.minBytes > 100);

  // Remote & stage JPEG encoding via binary-framed Rust sidecar
  const { createRemoteThumbnailService } = await import("../../src/main-process/remote_thumbnails.mjs");
  const remoteThumbs = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    renderPowerPointSlide: (p, index) => service.renderRemoteSlide(p, index),
    encodePowerPointCover: bytes => service.encodeRemoteCover(bytes),
  });
  const first = await remoteThumbs.get({ kind: "slides", path: posterPath }, 0);
  const second = await remoteThumbs.get({ kind: "slides", path: posterPath }, 1);
  assert.ok(first?.data.length && second?.data.length);
  assert.ok(first.data.length <= 24576 && second.data.length <= 24576);
  assert.ok(!first.data.equals(second.data), "Different slides must have different JPEG previews");
  const remoteFirst = colorCounts(nativeImage.createFromBuffer(first.data));
  assert.ok(remoteFirst.red > 100 && remoteFirst.blue > 100, JSON.stringify(remoteFirst));
  assert.deepEqual([...first.data.subarray(0, 2)], [0xff, 0xd8]);

  const picture = nativeImage.createFromBitmap(Buffer.alloc(960 * 540 * 4, 255), { width: 960, height: 540 });
  const stageImagePath = path.join(directory, "stage image.png");
  await fs.writeFile(stageImagePath, picture.resize({ width: 1280 }).toPNG());
  const stageImage = await service.renderStageImage(stageImagePath);
  assert.deepEqual([...stageImage.subarray(0, 2)], [0xff, 0xd8]);
  assert.deepEqual(nativeImage.createFromBuffer(stageImage).getSize(), { width: 640, height: 360 });

  const coverPath = path.join(directory, "cover-only.pptx");
  await fs.writeFile(coverPath, zipSync({ "docProps/thumbnail.png": picture.toPNG() }));
  const cover = await remoteThumbs.get({ kind: "slides", path: coverPath }, 0);
  assert.ok(cover?.data.length && cover.data.length <= 24576);
  assert.deepEqual([...cover.data.subarray(0, 2)], [0xff, 0xd8]);
  assert.deepEqual(nativeImage.createFromBuffer(cover.data).getSize(), { width: 384, height: 216 });

  console.log("THUMBNAIL_SMOKE_PASS");
}

main().then(() => finish(0), error => { console.error(error); return finish(1); });
async function finish(code) {
  clearTimeout(watchdog);
  try { service?.destroy(); } catch {}
  if (win && !win.isDestroyed()) win.destroy();
  if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  app.exit(code);
}

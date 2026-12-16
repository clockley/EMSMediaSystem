// Real-library pixel regression. Run with the installed Electron CLI after building.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, MessageChannelMain, ipcMain, nativeImage, protocol, session } = require("electron");
const { unzipSync, zipSync, strToU8, strFromU8 } = require("fflate");
const root = path.resolve(__dirname, "../..");
let directory;
let win;
let watchdog;
const bulkCount = process.argv.includes("--stress") ? 200 : 4;

protocol.registerSchemesAsPrivileged([{
  scheme: "ems-media",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, bypassCSP: true },
}]);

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

// nativeImage accepts PNG; decode the production WebP with Chromium first.
async function decodeThumbnail(bytes) {
  const src = "data:image/webp;base64," + Buffer.from(bytes).toString("base64");
  const png = await win.webContents.executeJavaScript(`(async () => {
    const image = new Image();
    image.src = ${JSON.stringify(src)};
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext("2d").drawImage(image, 0, 0);
    return canvas.toDataURL("image/png");
  })()`);
  return nativeImage.createFromDataURL(png);
}

async function main() {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "ems-pptx-thumbnails-"));
  app.setPath("userData", path.join(directory, "profile"));
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.on("window-all-closed", () => {}); // Preserve failures through async cleanup.
  await app.whenReady();
  console.log("THUMBNAIL_RUNTIME", process.versions.electron, process.versions.chrome);
  const { createEmsMediaPathRegistry, createEmsMediaProtocolHandler, installEmsMediaProtocol } =
    await import("../../src/main-process/media-protocol.mjs");
  const registry = createEmsMediaPathRegistry();
  await installEmsMediaProtocol(session.defaultSession, createEmsMediaProtocolHandler({
    accessToken: registry.accessToken, pathForMediaId: registry.pathForId,
  }));
  win = new BrowserWindow({ show: false, width: 640, height: 480,
    webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } });
  watchdog = setTimeout(() => { console.error("THUMBNAIL_SMOKE_FAIL timeout"); app.exit(1); }, 60000 + bulkCount * 1500);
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
  const posterPath = path.join(directory, "poster.pptx");
  await fs.writeFile(posterPath, zipSync({ ...parts, "ppt/media/unused.mp4": [new Uint8Array(1024 * 1024), { level: 0 }] }));
  const posterUrl = registry.registerPath(posterPath);
  const result = await win.webContents.executeJavaScript(`(async () => {
    window.parserStats = {created: 0};
    window.Worker = class extends window.Worker {
      constructor(url, options) {
        super(url, options);
        if (options?.name === 'ems-pptx-slide-parser') window.parserStats.created++;
      }
    };
    ${paintSource}
    const pptxThumbnailHandles = new Map(), pptxThumbnailHandleOwners = new Map();
    const bytes = new Uint8Array(${JSON.stringify(bytes)});
    const { renderPptxSlidePng, mountPptxSlideThumbnail } = await import('../../../src/shared/pptx-bitmap-cache.mjs');
    const { openPowerPointSource } = await import('../../../src/shared/pptx-range-reader.mjs');
    const archive = await openPowerPointSource(${JSON.stringify(posterUrl)});
    if (typeof archive.read !== 'function') throw new Error('Expected a range-backed poster');
    const png = await renderPptxSlidePng({ key: 'pixel-test', bytes: archive, slideIndex: 0, cssWidth: 240 });
    if (${process.argv.includes("--stress")}) {
      window.posterReferences = [new WeakRef(archive), new WeakRef(await archive.read("ppt/slides/slide1.xml"))];
    }
    const mounted = await mountPptxSlideThumbnail({ bytes, slideIndex: 0, cssWidth: 240 });
    try {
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
      const url = URL.createObjectURL(new Blob([png.bytes], { type: 'image/webp' }));
      const image = document.createElement('img'); image.src = url; await image.decode();
      URL.revokeObjectURL(url);
      paintPptxThumbnail(viewport, rail, 0, { ...png, url }, image);
      document.body.appendChild(rail);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { bytes: [...png.bytes], width: png.width, height: png.height,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, markup };
    } finally { mounted.dispose(); }
  })()`, true);
  assert.equal(Buffer.from(result.bytes.slice(8, 12)).toString("ascii"), "WEBP");
  const image = await decodeThumbnail(result.bytes);
  const colors = colorCounts(image);
  console.log("THUMBNAIL_SMOKE_PIXELS", JSON.stringify({ colors, rect: result.rect }));
  assert.ok(colors.red > 100, `Red shape missing: ${JSON.stringify(colors)}`);
  assert.ok(colors.blue > 100, `Blue shape missing: ${JSON.stringify(colors)}`);
  assert.ok(colors.green > 10, `Text missing: ${JSON.stringify(colors)}`);
  assert.equal(colors.width, 240);
  assert.ok(Math.abs(colors.height / colors.width - result.height / result.width) < 0.015);
  const picture = nativeImage.createFromBitmap(Buffer.alloc(960 * 540 * 4, 255), {width: 960, height: 540});
  const photoDeck = zipSync({...parts,
    "ppt/media/photo.png": picture.toPNG(),
    "ppt/slides/slide1.xml": strToU8(slide.replace("</p:spTree>", `<p:pic><p:nvPicPr><p:cNvPr id="101" name="Photo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
      <p:blipFill><a:blip r:embed="photo"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9144000" cy="5143500"/></a:xfrm></p:spPr></p:pic></p:spTree>`)),
    "ppt/slides/_rels/slide1.xml.rels": strToU8(strFromU8(parts["ppt/slides/_rels/slide1.xml.rels"]).replace("</Relationships>",
      '<Relationship Id="photo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/photo.png"/></Relationships>')),
  });
  const sizes = await win.webContents.executeJavaScript(`(async () => {
    const {openPptxBitmapDeck, pptxSlideBitmap} = await import('../../../src/shared/pptx-bitmap-cache.mjs');
    const frame = document.querySelector('iframe').contentWindow;
    const parser = window.parserStats;
    const created = parser.created;
    const commands = [];
    const post = frame.MessagePort.prototype.postMessage;
    frame.MessagePort.prototype.postMessage = function(message, ...transfer) {
      if (message.type) commands.push(message.type);
      return post.call(this, message, ...transfer);
    };
    const before = frame.getPptxThumbnailDeckCacheStats();
    const controller = new AbortController();
    const handle = await openPptxBitmapDeck(new Uint8Array(${JSON.stringify([...photoDeck])}), controller.signal);
    const sizes = [];
    let firstBitmap, abandoned;
    try {
      firstBitmap = await pptxSlideBitmap({key: 'rail-photo', deckHandle: handle, slideIndex: 0, cssWidth: 240});
      for (const width of [240, 480, 240]) {
        const mount = await frame.mountPptxSlideThumbnail(handle, 0, width);
        try {
          const img = mount.element.querySelector("img");
          sizes.push([img.naturalWidth, img.naturalHeight]);
        } finally { mount.dispose(); }
      }
      abandoned = pptxSlideBitmap({key: 'closing-rail', deckHandle: handle, slideIndex: 1});
    } finally { controller.abort(); }
    if (await abandoned) throw new Error("Closed preview published a late bitmap");
    if (!firstBitmap.url.startsWith('blob:')) throw new Error('Expected blob WebP URL');
    const stats = frame.getPptxThumbnailDeckCacheStats();
    if (stats.loads !== before.loads + 1 || stats.activeLeases || stats.cachedDecks) throw new Error(JSON.stringify(stats));
    if (created !== 1 || parser.created !== created || commands.filter(x => x === 'parse').length < 2)
      throw new Error('Thumbnail parser reuse ' + JSON.stringify(commands));
    const {openPowerPointSource} = await import('../../../src/shared/pptx-range-reader.mjs');
    const archive = await openPowerPointSource(${JSON.stringify(posterUrl)});
    commands.length = 0;
    const ranged = await frame.openThumbnailDeck(archive);
    try {
      await frame.renderPptxSlideBitmap(ranged.handle, 0, 240);
    } finally { frame.closeThumbnailDeck(ranged.handle); }
    await Promise.resolve(); // Final release schedules deck disposal on its open promise.
    frame.MessagePort.prototype.postMessage = post;
    if (parser.created !== created || !commands.includes('open') || !commands.includes('parse'))
      throw new Error('Range-backed parser reuse ' + JSON.stringify(commands));
    return sizes;
  })()`);
  assert.deepEqual(sizes, [[240, 135], [480, 270], [240, 135]]);
  const presentation = strFromU8(parts["ppt/presentation.xml"]);
  for (const [cx, cy] of [[8000000, 6000000], [6000000, 8000000], [9000000, 3800000]]) {
    console.log("THUMBNAIL_SIZE", cx, cy);
    parts["ppt/presentation.xml"] = strToU8(presentation.replace(/<p:sldSz[^/]+\/>/,
      `<p:sldSz cx="${cx}" cy="${cy}"/>`));
    const png = await win.webContents.executeJavaScript(`(async () => {
      const frame = document.querySelector('iframe').contentWindow;
      const result = await frame.renderPptxSlideBitmap(new Uint8Array(${JSON.stringify([...zipSync(parts)])}), 0, 240, 18);
      return [...result.bytes];
    })()`);
    assert.deepEqual((await decodeThumbnail(png)).getSize(),
      { width: 240, height: Math.round(240 * cy / cx) });
  }

  console.log("THUMBNAIL_QUEUE");
  const recovery = await win.webContents.executeJavaScript(`(async () => {
    const frame = document.querySelector('iframe').contentWindow;
    const bytes = new Uint8Array(${JSON.stringify(bytes)});
    const mounted = await frame.mountPptxSlideThumbnail(bytes, 0, 240, 18);
    try {
      const stale = await frame.mountPptxSlideThumbnail(bytes, 0, 240, 18, () => false);
      if (stale !== null || !mounted.element.isConnected) throw new Error("Mount lease race");
    } finally { mounted.dispose(); }
    const suppressPaint = event => event.stopImmediatePropagation();
    frame.document.addEventListener('paint', suppressPaint, true);
    let timeoutMessage;
    try { await frame.renderPptxSlideBitmap(bytes, 0, 240, 18); }
    catch (error) { timeoutMessage = error.message; }
    finally { frame.document.removeEventListener('paint', suppressPaint, true); }
    let parseFailed = false;
    try { await frame.renderPptxSlideBitmap(new Uint8Array([0]), 0, 240, 18); }
    catch { parseFailed = true; }
    const {handle} = await frame.openThumbnailDeck(bytes);
    const abandoned = new AbortController();
    const draw = signal => frame.renderPptxSlideBitmap(handle, 0, 240, {signal});
    try {
      const old = draw(abandoned.signal);
      abandoned.abort();
      const keep = draw();
      const churn = Array.from({length: ${bulkCount}}, () => {
        const controller = new AbortController();
        const reader = draw(controller.signal);
        controller.abort();
        return reader;
      });
      frame.closeThumbnailDeck(handle);
      for (const result of await Promise.allSettled([old, ...churn])) {
        if (result.reason?.name !== "AbortError") throw new Error("Cancelled reader settled incorrectly");
      }
      if (!(await keep).bytes.byteLength) throw new Error("Replacement bitmap lost");
    } finally { frame.closeThumbnailDeck(handle); }
    const pool = frame.getPptxThumbnailConcurrency();
    const cache = frame.getPptxThumbnailDeckCacheStats();
    if (pool.activeJobs || pool.pendingBitmaps || pool.openDeckHandles || cache.cachedDecks)
      throw new Error("Thumbnail resources retained after the last request");
    return { timeoutMessage, parseFailed, children: frame.document.body.childElementCount };
  })()`);
  assert.deepEqual(recovery, { timeoutMessage: "PowerPoint thumbnail paint timed out", parseFailed: true, children: 0 });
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
  const binaryColors = colorCounts(await decodeThumbnail(binary.bytes));
  assert.ok(binaryColors.red > 100 && binaryColors.blue > 100, JSON.stringify(binaryColors));
  assert.equal(binary.slides, 3);
  assert.equal(binary.start, 2);
  assert.equal(binary.current, 1);
  console.log("THUMBNAIL_SMOKE_LEGACY", JSON.stringify({ ...binaryColors, slides: binary.slides }));
  if (process.argv.includes("--stress")) {
    await win.webContents.executeJavaScript(`(async () => {
      const frame = document.querySelector('iframe').contentWindow;
      const refs = window.closedDeckReferences = [];
      const urls = window.closedDeckImageUrls = [];
      const {openPowerPointSource} = await import('../../../src/shared/pptx-range-reader.mjs');
      const {openPptxBitmapDeck, pptxSlideBitmap} = await import('../../../src/shared/pptx-bitmap-cache.mjs');
      const archive = await openPowerPointSource(${JSON.stringify(posterUrl)});
      const gate = Promise.withResolvers(), started = Promise.withResolvers();
      const delayed = {...archive, async read(name) {
        if (name === 'ppt/slides/slide2.xml') {
          started.resolve();
          await gate.promise;
        }
        return archive.read(name);
      }};
      const survivor = await frame.openThumbnailDeck(Uint8Array.from(${JSON.stringify([...photoDeck])}));
      const ctrl = new AbortController();
      let mounted;
      try {
        mounted = await frame.mountPptxSlideThumbnail(survivor.handle, 0, 240);
        const url = mounted.element.querySelector('img').currentSrc;
        const handle = await openPptxBitmapDeck(delayed, ctrl.signal);
        const stale = pptxSlideBitmap({key: 'blocked-range', deckHandle: handle, slideIndex: 1});
        await started.promise;
        ctrl.abort();
        if (await stale !== null) throw new Error('Closed range reader published a thumbnail');
        if (!(await (await fetch(url)).blob()).size) throw new Error('Sibling lost its mounted image');
        urls.push(url);
        mounted.dispose();
        mounted = null;
        const live = await frame.renderPptxSlideBitmap(survivor.handle, 1, 208);
        if (!live.bytes.length) throw new Error('Sibling could not render its next slide');
      } finally {
        gate.resolve();
        ctrl.abort();
        mounted?.dispose();
        frame.closeThumbnailDeck(survivor.handle);
      }
      refs.push(new WeakRef(delayed));
      const post = frame.MessagePort.prototype.postMessage;
      frame.MessagePort.prototype.postMessage = function(message, ...transfer) {
        if (message.type === 'open' && message.bytes) refs.push(new WeakRef(message.bytes.buffer));
        return post.call(this, message, ...transfer);
      };
      try {
        for (let i = 0; i < 12; i++) {
          const bytes = Uint8Array.from(${JSON.stringify([...photoDeck])});
          const {handle} = await frame.openThumbnailDeck(bytes);
          try {
            if (i % 2 === 0) {
              const mounted = await frame.mountPptxSlideThumbnail(handle, 0, 240);
              try {
                refs.push(new WeakRef(mounted.element));
                const url = mounted.element.querySelector('img').currentSrc;
                if (!url.startsWith('blob:')) throw new Error('Expected a worker image URL');
                const response = await fetch(url);
                if (!(await response.blob()).size) throw new Error('Empty live worker image');
                urls.push(url);
              } finally { mounted.dispose(); }
            }
          } finally { frame.closeThumbnailDeck(handle); }
        }
      } finally { frame.MessagePort.prototype.postMessage = post; }
      if (refs.length !== 19) throw new Error('Missing deck leak probes');
    })()`);
    win.webContents.debugger.attach();
    try {
      await win.webContents.debugger.sendCommand("HeapProfiler.collectGarbage");
      const released = await win.webContents.executeJavaScript("window.posterReferences.every(ref => ref.deref() === undefined)");
      assert.ok(released, "Closed poster retained its range archive or cached slide bytes");
      assert.ok(await win.webContents.executeJavaScript("window.closedDeckReferences.every(ref => ref.deref() === undefined)"),
        "Closed deck retained a source buffer, or mounted slide");
      const liveUrls = await win.webContents.executeJavaScript(`Promise.all(window.closedDeckImageUrls.map(async url => {
        try { await fetch(url); return url; } catch { return null; }
      })).then(results => results.filter(Boolean))`);
      assert.deepEqual(liveUrls, [], "Closed deck retained worker image URLs");
    } finally {
      win.webContents.debugger.detach();
    }
  }
  const railColors = colorCounts(await win.webContents.capturePage({ x: 0, y: 0, width: 240, height: 135 }, { stayHidden: true }));
  console.log("THUMBNAIL_SMOKE_RAIL", JSON.stringify(railColors));
  assert.ok(railColors.red > 100 && railColors.blue > 100, `Rail shapes missing: ${JSON.stringify(railColors)}`);

  // End-to-end out-of-process hidden BrowserWindow thumbnail service verification:
  const { createPptxThumbnailWindowService } = await import("../../derived/src/main-process/pptx-thumbnail-window.min.mjs");
  const protocolHandler = createEmsMediaProtocolHandler({
    accessToken: registry.accessToken,
    pathForMediaId: registry.pathForId,
  });
  let clientWin;
  const service = createPptxThumbnailWindowService({
    BrowserWindow,
    MessageChannelMain,
    ipcMain,
    session,
    installEmsMediaProtocol,
    emsMediaProtocolHandler: protocolHandler,
    derivedSrcDir: path.join(root, "derived/src"),
    isAllowedSender: (sender) => sender === clientWin?.webContents,
  });
  clientWin = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: path.join(root, "derived/src/stage-window/stage_preload.min.js"),
    },
  });
  try {
    await clientWin.loadFile(path.join(root, "derived/src/shared/pptx-playback.prod.html"));
    const remoteResult = await clientWin.webContents.executeJavaScript(`(async () => {
      const { openPptxBitmapDeck, pptxSlideBitmap, renderPptxSlidePng } = await import('./pptx-bitmap-cache.min.mjs');
      const { createDeferredPowerPointUrlSource } = await import('./pptx-range-reader.min.mjs');
      const source = createDeferredPowerPointUrlSource(${JSON.stringify(posterUrl)});
      const poster = await renderPptxSlidePng({ key: 'oop-poster', bytes: source, slideIndex: 0, cssWidth: 240 });
      const ctrl = new AbortController();
      const handle = await openPptxBitmapDeck(source, ctrl.signal);
      const bmp = await pptxSlideBitmap({ key: 'oop-rail', deckHandle: handle, slideIndex: 0, cssWidth: 240 });
      const blobOk = bmp?.url?.startsWith('blob:') && (await (await fetch(bmp.url)).blob()).size > 0;
      return {
        iframes: document.querySelectorAll('iframe').length,
        bytes: [...poster.bytes],
        blobOk,
      };
    })()`, true);
    assert.equal(remoteResult.iframes, 0, "Client window must not create a local thumbnail iframe");
    assert.equal(remoteResult.blobOk, true, "Out-of-process deck bitmap must produce a valid blob: WebP URL");
    const remoteColors = colorCounts(await decodeThumbnail(remoteResult.bytes));
    assert.ok(remoteColors.red > 100 && remoteColors.blue > 100 && remoteColors.green > 10, JSON.stringify(remoteColors));
    const { createRemoteThumbnailService } = await import("../../src/main-process/remote_thumbnails.mjs");
    const remoteThumbs = createRemoteThumbnailService({
      resolveLocalPath: (p) => p,
      renderPowerPointSlide: (p, index) => service.renderRemoteSlide(registry.registerPath(p), index),
      encodePowerPointCover: bytes => service.encodeRemoteCover(bytes),
    });
    const first = await remoteThumbs.get({kind: "slides", path: posterPath}, 0);
    const second = await remoteThumbs.get({kind: "slides", path: posterPath}, 1);
    assert.ok(first?.data.length && second?.data.length);
    assert.ok(first.data.length <= 24576 && second.data.length <= 24576);
    assert.ok(!first.data.equals(second.data), "Different slides must have different JPEG previews");
    const remoteFirst = colorCounts(nativeImage.createFromBuffer(first.data));
    assert.ok(remoteFirst.red > 100 && remoteFirst.blue > 100, JSON.stringify(remoteFirst));
    assert.deepEqual([...first.data.subarray(0, 2)], [0xff, 0xd8]);
    const stageImagePath = path.join(directory, "stage image.png");
    await fs.writeFile(stageImagePath, picture.resize({ width: 1280 }).toPNG());
    const stageImage = await service.renderStageImage(require("node:url").pathToFileURL(stageImagePath).href);
    assert.deepEqual([...stageImage.subarray(0, 2)], [0xff, 0xd8]);
    assert.deepEqual(nativeImage.createFromBuffer(stageImage).getSize(), { width: 640, height: 360 });
    const coverPath = path.join(directory, "cover-only.pptx");
    await fs.writeFile(coverPath, zipSync({"docProps/thumbnail.png": picture.toPNG()}));
    const cover = await remoteThumbs.get({kind: "slides", path: coverPath}, 0);
    assert.ok(cover?.data.length && cover.data.length <= 24576);
    assert.deepEqual([...cover.data.subarray(0, 2)], [0xff, 0xd8]);
    assert.deepEqual(nativeImage.createFromBuffer(cover.data).getSize(), {width: 384, height: 216});
    const thumbWin = service.getWindow();
    assert.ok(thumbWin && !thumbWin.isDestroyed());
    const clientPid = clientWin.webContents.getOSProcessId();
    const thumbPid = thumbWin.webContents.getOSProcessId();
    console.log("THUMBNAIL_SMOKE_OOP_PIDS", JSON.stringify({ clientPid, thumbPid }));
    assert.notEqual(thumbPid, clientPid, "Hidden thumbnail BrowserWindow must run in an isolated OS renderer process");

    // Closing the client window without aborting ctrl must deterministically release its remote deck handle:
    clientWin.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const afterDisconnect = await thumbWin.webContents.executeJavaScript("window.getPptxThumbnailConcurrency()");
    assert.equal(afterDisconnect.openDeckHandles, 0, "Client window close must release remote deck handles");
  } finally {
    if (clientWin && !clientWin.isDestroyed()) clientWin.destroy();
    service.destroy();
  }

  console.log("THUMBNAIL_SMOKE_PASS");
}

main().then(() => finish(0), error => { console.error(error); return finish(1); });
async function finish(code) {
  clearTimeout(watchdog);
  if (win && !win.isDestroyed()) win.destroy();
  if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  app.exit(code);
}
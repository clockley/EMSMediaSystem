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
  const handleThumbnail = service.createProtocolHandler({
    accessToken: registry.accessToken,
    pathForId: registry.pathForId,
  });
  let activeRequests = 0;
  let peakRequests = 0;
  await installEmsThumbnailProtocol(session.defaultSession, async request => {
    activeRequests++;
    peakRequests = Math.max(peakRequests, activeRequests);
    try {
      return await handleThumbnail(request);
    } finally {
      activeRequests--;
    }
  });

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: {
      ...details.responseHeaders,
      "Cross-Origin-Embedder-Policy": ["require-corp"],
      "Cross-Origin-Opener-Policy": ["same-origin"],
    } });
  });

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

  const legacyUrl = registry.registerPath(path.join(root, "tests/fixtures/impress/builds.ppt"));
  const legacySlides = await Promise.all([0, 1].map(index => {
    const url = emsThumbnailUrlFromMediaUrl(legacyUrl, index, { width: 240 });
    return win.webContents.executeJavaScript(`(async () => {
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.src = ${JSON.stringify(url)};
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext("2d").drawImage(image, 0, 0);
      return canvas.toDataURL();
    })()`);
  }));
  assert.notEqual(legacySlides[0], legacySlides[1]);
  for (const slide of legacySlides) assert.equal(nativeImage.createFromDataURL(slide).getSize().width, 240);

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

  if (process.argv.includes("--stress")) {
    // Exercise cache misses on a media-heavy deck while the renderer handles UI tasks.
    const heavyPath = path.join(directory, "embedded-media.pptx");
    const heavyParts = { ...parts };
    const picture = nativeImage.createFromBitmap(Buffer.alloc(4096 * 2304 * 4, Buffer.from([255, 0, 255, 255])),
      { width: 4096, height: 2304 });
    heavyParts["ppt/media/shared.png"] = picture.toPNG();
    for (const number of [1, 2]) {
      const rels = `ppt/slides/_rels/slide${number}.xml.rels`;
      const page = `ppt/slides/slide${number}.xml`;
      heavyParts[rels] = strToU8(strFromU8(parts[rels]).replace("</Relationships>",
        '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/shared.png"/></Relationships>'));
      heavyParts[page] = strToU8(strFromU8(parts[page]).replace("</p:spTree>",
        '<p:pic><p:nvPicPr><p:cNvPr id="777" name="Photo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>' +
        '<p:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
        '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6000000" cy="4000000"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic></p:spTree>'));
    }
    await fs.writeFile(heavyPath, zipSync({
      ...heavyParts,
      "ppt/media/unused.mp4": [new Uint8Array(48 * 1024 * 1024), { level: 0 }],
    }));
    const mediaUrl = registry.registerPath(heavyPath);
    // Run the production observer, queue and paint code against a cold deck.
    const navParts = { ...heavyParts };
    const ids = Array.from({ length: 6 }, (_, i) => `<p:sldId id="${256 + i}" r:id="rId${3 + i % 2}"/>`).join("");
    navParts["ppt/presentation.xml"] = strToU8(presentation.replace(/<p:sldIdLst>.*?<\/p:sldIdLst>/s,
      `<p:sldIdLst>${ids}</p:sldIdLst>`));
    const navPath = path.join(directory, "navigator.pptx");
    await fs.writeFile(navPath, zipSync(navParts));
    const navUrl = registry.registerPath(navPath);
    const navUrls = Array.from({ length: 6 }, (_, i) => emsThumbnailUrlFromMediaUrl(navUrl, i, { width: 208 }));
    const navSource = ["disposePptxThumbnails", "renderPptxThumbnail", "unmountPptxThumbnail",
      "schedulePptxThumbnailRefresh", "pumpPptxThumbnailQueue", "enqueuePptxThumbnail", "buildPptxNavigator"]
      .map(name => {
        const match = controller.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"));
        assert.ok(match, name);
        return match[0];
      }).join("\n");
    peakRequests = 0;
    // A hidden window can stop delivering animation frames after capturePage.
    win.showInactive();
    const painted = await win.webContents.executeJavaScript(`(async () => {
      const emsThumbnailUrlFromMediaUrl = (_, index) => ${JSON.stringify(navUrls)}[index];
      ${controller.slice(controller.indexOf("let pptxPlayback ="), controller.indexOf("function clampPptxSlideIndex("))}
      ${paintSource}
      ${navSource}
      const container = document.createElement("div");
      container.id = "pptxPreviewContainer";
      container.style.cssText = "position:fixed;inset:0;display:block";
      const thumbnailList = document.createElement("div");
      thumbnailList.style.cssText = "width:208px;height:460px;overflow:auto";
      container.appendChild(thumbnailList);
      document.body.appendChild(container);
      function ensurePptxPreviewShell() { return { thumbnailList }; }
      function updatePptxNavigatorSelection() {}
      function handlePptxPreviewKeydown() {}
      pptxPlayback = {};
      pptxThumbnailMediaUrl = ${JSON.stringify(navUrl)};
      pptxSlideCount = 6;
      buildPptxNavigator();
      const deadline = performance.now() + 5000;
      while (pptxThumbnailHandles.size < 6 && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const count = pptxThumbnailHandles.size;
      disposePptxThumbnails();
      container.remove();
      return count;
    })()`);
    console.log("THUMBNAIL_NAVIGATOR", { peakRequests, painted });
    assert.equal(peakRequests, 4);
    assert.equal(painted, 6);

    const urls = Array.from({ length: bulkCount }, (_, i) =>
      emsThumbnailUrlFromMediaUrl(mediaUrl, i % 2, { width: 200 + Math.floor(i / 2) }));
    const timing = await win.webContents.executeJavaScript(`(async () => {
      const urls = ${JSON.stringify(urls)};
      const latencies = [];
      const pixels = [];
      let ticks = 0;
      let maxGap = 0;
      let last = performance.now();
      const tick = () => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
        ticks++;
      };
      const timer = setInterval(tick, 16);
      async function load() {
        while (urls.length) {
          const image = new Image();
          image.decoding = "async";
          image.crossOrigin = "anonymous";
          image.fetchPriority = "high";
          const started = performance.now();
          image.src = urls.shift();
          await image.decode();
          latencies.push(performance.now() - started);
          if (pixels.length < 2) {
            const ctx = document.createElement("canvas").getContext("2d");
            ctx.drawImage(image, 0, 0);
            pixels.push([...ctx.getImageData(10, 10, 1, 1).data]);
          }
        }
      }
      try {
        await Promise.all(Array.from({ length: 4 }, load));
        const ticksWhileLoading = ticks;
        tick();
        latencies.sort((a, b) => a - b);
        return { ticksWhileLoading, maxGapMs: Math.round(maxGap), pixels,
          medianMs: latencies[Math.floor(latencies.length / 2)], p95Ms: latencies[Math.floor(latencies.length * 0.95)] };
      } finally {
        clearInterval(timer);
      }
    })()`);
    assert.ok(timing.ticksWhileLoading > 0, "Renderer should service timers during thumbnail loading");
    console.log("THUMBNAIL_RESPONSIVENESS", JSON.stringify(timing));
    assert.deepEqual(timing.pixels, [[255, 0, 255, 255], [255, 0, 255, 255]]);
    assert.ok(timing.maxGapMs < 250, "Renderer stalled for a quarter second during thumbnail loading");
  }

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

/*
 * Real installed-library smoke test; run with the installed Electron CLI:
 * node node_modules/electron/cli.js tests/browser/audience-pptx.electron.cjs
 *
 * Loads the existing production audience page. Only the Electron boundary is
 * substituted; PptxViewer, ZIP parsing, rendering, queues and fitting are real.
 * No build step, application edits, persistent fixtures or viewer monkeypatches.
 */
const path = require("node:path");

if (process.type === "renderer") {
  const { contextBridge, ipcRenderer } = require("electron/renderer");
  if (process.argv.includes("--pptx-main-thread")) {
    contextBridge.executeInMainWorld({func: () => {
      window.Worker = new Proxy(Worker, {
        construct(target, args) {
          if (args[1]?.name === "ems-audience-webgl") throw new Error("Exercise main-thread compositor");
          return Reflect.construct(target, args);
        },
      });
    }});
  }
  const messages = [];
  const handlers = new Map();
  const send = (channel, ...args) => {
    messages.push({ channel, payload: args[0] });
    ipcRenderer.send(channel, ...args);
  };
  contextBridge.exposeInMainWorld("electron", {
    ipcRenderer: {
      send,
      invoke: ipcRenderer.invoke.bind(ipcRenderer),
      on(channel, callback) {
        const listeners = handlers.get(channel) || [];
        listeners.push(callback);
        handlers.set(channel, listeners);
        ipcRenderer.on(channel, (_event, ...args) => callback({}, ...args));
      },
    },
    // The production parser scans backwards until a leading '-' sentinel.
    argv: ["--ems-pptx-smoke", ...process.argv.filter((arg) => arg.startsWith("__"))],
    birth: null,
    timeRemaining: { sendTick: () => false, isPortReady: () => false },
    attachCubicWaveShaper() { throw new Error("Unexpected audio setup in PPTX smoke"); },
    emsMediaUrlForPath() { throw new Error("Unexpected video registration in PPTX smoke"); },
    createFadeOut() { throw new Error("Unexpected audio fade in PPTX smoke"); },
  });
  // Deliberately omit optional window.api.video: the real bootstrap falls back
  // to #bigPlayer. A DOM node cannot be copied through contextBridge.
  contextBridge.exposeInMainWorld("pptxSmoke", {
    messages: () => messages,
    collectGarbage: () => ipcRenderer.invoke("pptx-smoke:gc"),
    workerLoads: () => ipcRenderer.invoke("pptx-smoke:worker-loads"),
    pixel: (x, y) => ipcRenderer.invoke("pptx-smoke:pixel", x, y),
    emit(channel, payload) {
      const listeners = handlers.get(channel);
      if (!listeners?.length) throw new Error(`Missing audience IPC listener: ${channel}`);
      for (const callback of listeners) callback({}, payload);
    },
    resize: (width, height) => ipcRenderer.invoke("pptx-smoke:resize", width, height),
  });
} else {
  const assert = require("node:assert/strict");
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const { zipSync, strToU8 } = require("fflate");
  const { app, BrowserWindow, ipcMain, protocol, session } = require("electron");
  const { registerEmsMediaSchemePrivileges, createEmsMediaPathRegistry, createEmsMediaProtocolHandler, installEmsMediaProtocol } =
    require("../../src/main-process/media-protocol.mjs");
  registerEmsMediaSchemePrivileges(protocol);
  const root = path.resolve(__dirname, "../..");
  const productionPage = path.join(root, "derived/src/media-window/media.prod.html");
  const errors = [];
  const outputFailures = [];
  let temporaryDirectory;
  let win;
  let watchdog;
  let smokeSession;
  let cleanupPromise;

  // Minimal OPC presentation: two explicit text shapes, a blank layout/master,
  // and a theme. All fixtures are original synthetic text and temporary files.
  function makeDeck(label, height) {
    const p = "http://schemas.openxmlformats.org/presentationml/2006/main";
    const a = "http://schemas.openxmlformats.org/drawingml/2006/main";
    const r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const xml = (body) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${body}`;
    const relationships = (entries) => xml(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${r}/${type}" Target="${target}"/>`).join("")}</Relationships>`);
    const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
    const parts = {
      "_rels/.rels": relationships([["rId1", "officeDocument", "ppt/presentation.xml"]]),
      "ppt/presentation.xml": xml(`<p:presentation xmlns:p="${p}" xmlns:a="${a}" xmlns:r="${r}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId3"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="${height}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`),
      "ppt/_rels/presentation.xml.rels": relationships([["rId1", "slide", "slides/slide1.xml"], ["rId2", "slide", "slides/slide2.xml"], ["rId3", "slideMaster", "slideMasters/slideMaster1.xml"]]),
      "ppt/slideLayouts/slideLayout1.xml": xml(`<p:sldLayout xmlns:p="${p}" xmlns:a="${a}" xmlns:r="${r}" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${group}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`),
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels": relationships([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]]),
      "ppt/slideMasters/slideMaster1.xml": xml(`<p:sldMaster xmlns:p="${p}" xmlns:a="${a}" xmlns:r="${r}"><p:cSld><p:spTree>${group}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`),
      "ppt/slideMasters/_rels/slideMaster1.xml.rels": relationships([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"], ["rId2", "theme", "../theme/theme1.xml"]]),
      "ppt/theme/theme1.xml": xml(`<a:theme xmlns:a="${a}" name="Smoke"><a:themeElements><a:clrScheme name="Smoke"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="101020"/></a:dk2><a:lt2><a:srgbClr val="EEEEFF"/></a:lt2>${[1, 2, 3, 4, 5, 6].map((n) => `<a:accent${n}><a:srgbClr val="336699"/></a:accent${n}>`).join("")}<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme><a:fontScheme name="Smoke"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Smoke"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>`),
    };
    for (let index = 1; index <= 2; index++) {
      parts[`ppt/slides/slide${index}.xml`] = xml(`<p:sld xmlns:p="${p}" xmlns:a="${a}" xmlns:r="${r}"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="${index === 1 ? "18334D" : "205890"}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${group}<p:sp><p:nvSpPr><p:cNvPr id="2" name="Smoke text"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="7315200" cy="1828800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="3200" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>EMS Smoke ${label} slide ${index}</a:t></a:r><a:endParaRPr lang="en-US" sz="3200"/></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr><p:transition spd="slow" advTm="100"><p:fade/></p:transition></p:sld>`);
      parts[`ppt/slides/_rels/slide${index}.xml.rels`] = relationships([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]]);
    }
    const types = {
      "ppt/presentation.xml": "presentationml.presentation.main",
      "ppt/slides/slide1.xml": "presentationml.slide",
      "ppt/slides/slide2.xml": "presentationml.slide",
      "ppt/slideLayouts/slideLayout1.xml": "presentationml.slideLayout",
      "ppt/slideMasters/slideMaster1.xml": "presentationml.slideMaster",
      "ppt/theme/theme1.xml": "theme",
    };
    parts["[Content_Types].xml"] = xml(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(types).map(([name, type]) => `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join("")}</Types>`);
    const files = Object.fromEntries(Object.entries(parts).map(([name, text]) => [name, strToU8(text)]));
    // Keep the opening slide outside the initial ZIP tail, with unreferenced media between them.
    files["ppt/media/unused.bin"] = [new Uint8Array(256 * 1024), { level: 0 }];
    return zipSync(files);
  }

  async function rendererSmoke({ deckA, deckB, builds, mixed, legacy }) {
    const results = [];
    const failures = [];
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const timeout = (promise, label, ms = 15000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
      Promise.resolve(promise).then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
    const frame = () => timeout(new Promise((resolve) => requestAnimationFrame(resolve)), "animation frame");
    const until = async (predicate, label) => {
      const deadline = performance.now() + 15000;
      while (!predicate()) {
        check(performance.now() < deadline, `Timed out: ${label}`);
        await frame();
      }
    };
    let backgroundRevision = 0;
    function showBackground(active) {
      window.pptxSmoke.emit("audience-output-command", {
        schema: "ems.output-command.v1", commandId: "background-" + ++backgroundRevision,
        sessionId: "pptx-smoke-session", revision: backgroundRevision, targetRole: "audience",
        layer: "backgroundOnly", type: active ? "layer.set" : "layer.clear", payload: { active },
      });
    }
    function checkDeckBackground(playback) {
      const doc = playback.frame.contentDocument;
      const stage = doc.querySelector(".pptxv-presenting .pptxv-stage");
      const style = node => doc.defaultView.getComputedStyle(node);
      const fill = style(stage).background;
      const object = stage.querySelector(":scope > [data-element-id]") || stage.firstElementChild;
      const opacity = style(object).opacity;
      showBackground(true);
      check(style(object).opacity === "0" && style(stage).background === fill && style(stage).opacity === "1", "PowerPoint background only");
      showBackground(false);
      check(style(object).opacity === opacity, "PowerPoint object restored");
    }
    const messages = () => window.pptxSmoke.messages();
    const publications = () => messages().filter((m) => m.channel === "stage-local-media" && m.payload.kind === "pptx").map((m) => m.payload);
    const goto = (index, playbackId, filePath) => window.pptxSmoke.emit("pptx-goto-slide", { slideIndex: index, playbackId, filePath });
    const latest = (index, playbackId) => {
      const last = publications().at(-1);
      return last?.slideIndex === index && last.playbackId === playbackId && window.emsGetPptxCurrentSlide() === index;
    };
    async function bounds(label, index, playbackId, expectedText) {
      await until(() => latest(index, playbackId), label);
      const playback = window._pptxMediaViewer;
      const doc = playback.frame.contentDocument;
      const slide = () => doc.querySelector(".pptxv-presenting [aria-roledescription='slide']");
      await until(() => slide()?.textContent.includes(expectedText), expectedText);
      await frame(); await frame();
      const rect = slide().getBoundingClientRect();
      const scale = Math.min(innerWidth / slide().offsetWidth, innerHeight / slide().offsetHeight);
      check(Math.abs(rect.width - slide().offsetWidth * scale) < 2, label + " width " + JSON.stringify(rect));
      check(Math.abs(rect.x - (innerWidth - rect.width)/2) < 2, label + " horizontal fit");
      check(Math.abs(rect.y - (innerHeight - rect.height)/2) < 2, label + " vertical fit");
      check(playback.viewer.getCurrentSlide() === index, label + " index");
      results.push(label);
      return playback;
    }
    await until(() => messages().some(m => ["audience-output-ready", "audience-output-failed"].includes(m.channel)), "audience bootstrap");
    const ready = messages().find(m => m.channel === "audience-output-ready")?.payload;
    check(ready?.playbackId === "pptx-smoke-boot", JSON.stringify(messages()));
    const viewer = await bounds("boot", 0, "pptx-smoke-boot", "EMS Smoke A slide 1");
    check(viewer.frame.pptxDocumentReady && !document.getElementById("openingPptxFrame"), "Startup claimed the prepared frame");
    await new Promise(resolve => setTimeout(resolve, 250));
    check(viewer.viewer.getCurrentSlide() === 0, "Deck advanced without an operator command");
    await until(() => viewer.viewer.store.get().slides[1]?.id !== "ems-pending-1", "range neighbor prefetched");
    check(await window.pptxSmoke.workerLoads() === 1, "Startup loaded one slide parser worker");
    check(viewer.backgroundOnly && viewer.frame.contentDocument.documentElement.classList.contains("pptx-background-only"), "Opening slide honors background-only mode");
    showBackground(false);
    const currentStage = viewer.frame.contentDocument.querySelector(".pptxv-presenting .pptxv-stage");
    const slideDoc = viewer.frame.contentDocument;
    const sample = slideDoc.createElement("div");
    sample.innerHTML = '<div class="pptxv-text"><span>Animated word</span></div>' +
      '<div class="pptxv-equations"><math><mi>x</mi></math><span>(1)</span></div>' +
      '<div class="pptxv-ole"><span class="pptxv-ole-name">Workbook</span><span class="pptxv-ole-sublabel">Excel</span>' +
      '<svg><rect width="20" height="20"/><text>XLS</text></svg></div>';
    currentStage.appendChild(sample);
    sample.querySelector("span").animate([{visibility: "visible"}, {visibility: "visible"}], {duration: 1000, fill: "both"});
    for (const cleared of [true, false]) {
      viewer.setTextCleared(cleared);
      const visibility = node => slideDoc.defaultView.getComputedStyle(node).visibility;
      for (const node of sample.querySelectorAll("span, mi, text")) {
        check(visibility(node) === (cleared ? "hidden" : "visible"), "Clear Text visibility for " + node.textContent);
      }
      check(visibility(sample.querySelector("rect")) === "visible", "Clear Text hid the embedded-object icon");
    }
    checkDeckBackground(viewer);
    sample.remove();
    results.push("clear and restore animated words, equations and embedded-object labels");
    const state = viewer.viewer.store.get();
    viewer.viewer.store.set({ slides: state.slides.slice(), templateElementsBySlideId: { ...state.templateElementsBySlideId } });
    check(currentStage?.isConnected, "An unrelated deck update replaced the visible stage");
    const preparedStage = viewer.viewer.renderer.prepareSlide(1);
    check(preparedStage && !preparedStage.isConnected, "Neighbor prepared offscreen");
    goto(1, "pptx-smoke-boot", deckA);
    await until(() => viewer.frame.contentDocument.querySelector("[data-pptx-transition-overlay]")?.getAnimations({ subtree: true }).some(animation => animation.effect?.getTiming().duration > 0), "authored fade");
    viewer.frame.contentWindow.settlePptxBuild(viewer.viewer, 0);
    const fade = viewer.frame.contentDocument.querySelector("[data-pptx-transition-overlay]");
    check(fade?.getAnimations({subtree: true}).some(animation => animation.playState === "running"),
      "Restoring the slide build interrupted its authored fade");
    await bounds("advance", 1, "pptx-smoke-boot", "EMS Smoke A slide 2");
    check(preparedStage.isConnected, "Navigation consumed the prepared stage");
    const program = document.getElementById("audienceProgram");
    async function expectCenterPixel(rgb, message) {
      const deadline = performance.now() + 5000;
      for (;;) {
        const pixel = await window.pptxSmoke.pixel(Math.floor(innerWidth / 2), Math.floor(innerHeight / 2));
        if (rgb.every((value, i) => Math.abs(value - pixel[i]) <= 3)) return;
        check(performance.now() < deadline, message + ": " + pixel);
        await frame();
      }
    }
    if (program) {
      const foreground = document.getElementById("audienceForeground");
      await until(() => foreground.parentElement.matches("div.audience-direct-scene"), "direct slide output");
      await expectCenterPixel([32, 88, 144], "Direct slide 2");
      window.pptxSmoke.emit("set-output-hold", {mode: "black", transitionDurationMs: 0});
      await expectCenterPixel([0, 0, 0], "Hold over direct slide");
      window.pptxSmoke.emit("set-output-hold", {mode: "none", transitionDurationMs: 0});
      await expectCenterPixel([32, 88, 144], "Direct slide after hold release");
    }
    // Synchronous delivery of three real IPC callbacks exercises latest-wins
    // production queueing, without replacing any viewer method.
    let before = publications().length;
    goto(0, "pptx-smoke-boot", deckA);
    goto(1, "pptx-smoke-boot", deckA);
    goto(0, "pptx-smoke-boot", deckA);
    await until(() => publications().length > before && latest(0, "pptx-smoke-boot"), "rapid 0 -> 1 -> 0");
    await bounds("rapid-0-1-0", 0, "pptx-smoke-boot", "EMS Smoke A slide 1");
    check(publications().slice(before).every((m) => m.slideIndex === 0), "Obsolete rapid navigation published");

    if (program) {
      goto(1, "pptx-smoke-boot", deckA);
      await until(() => latest(1, "pptx-smoke-boot"), "outgoing slide 2 published");
      await expectCenterPixel([32, 88, 144], "Outgoing slide 2");
    }
    await window.emsApplySlipstream({transition:{effect:"wipe-right", durationMs:3000}, isText:true, mediaFile:"", playbackId:"pptx-smoke-text", textPayload:{backgroundColor:"#123456", copyrightText:"Copyright", slideObjects:[{kind:"text", text:"Text replaces PPTX"}, {kind:"image"}]}});
    if (program) {
      await frame(); await frame();
      check(!document.querySelector(".audience-direct-scene"), "Text take restored WebGL output");
      await expectCenterPixel([32, 88, 144], "Wipe starts from the latest direct slide");
      results.push("direct slides and holds, fresh outgoing frame on text take");
    }
    const nativeObjects = document.getElementById("textContent");
    check(nativeObjects.querySelector(".slide-output-object--image"), "Native slide image object rendered");
    showBackground(true);
    check(getComputedStyle(nativeObjects).opacity === "0" && getComputedStyle(document.getElementById("songCopyright")).opacity === "0", "Native foreground hidden");
    check(getComputedStyle(document.getElementById("textBackgroundSurface")).backgroundColor === "rgb(18, 52, 86)", "Native background retained");
    showBackground(false);
    check(getComputedStyle(nativeObjects).opacity === "1", "Native foreground restored");
    check(!viewer.frame.isConnected && !window._pptxMediaViewer, "Old deck remained attached");
    await window.emsApplySlipstream({isPptx:true, mediaFile:deckB, pptxStartSlide:1, playbackId:"pptx-smoke-deck-b", transition:{effect:"wipe-right", durationMs:450}});
    await bounds("replace", 1, "pptx-smoke-deck-b", "EMS Smoke B slide 2");
    // Stale identities must not redirect the new deck.
    before = publications().length;
    goto(0, "pptx-smoke-reload", deckA);
    await frame();
    await frame();
    check(publications().length === before && latest(1, "pptx-smoke-deck-b"), "Stale deck navigation accepted");
    // Presentation stays fitted even when the editor has a numeric zoom.
    window._pptxMediaViewer.viewer.store.set({zoom: 1.25});
    for (const [width, height] of [[1000, 800], [640, 960], [1280, 720]]) {
      before = publications().length;
      await window.pptxSmoke.resize(width, height);
      await until(() => innerWidth === width && innerHeight === height, `actual window resize ${width}x${height}`);
      await frame(); await frame();
      await bounds(`resize-${width}x${height}`, 1, "pptx-smoke-deck-b", "EMS Smoke B slide 2");
    }
    goto(0, "pptx-smoke-deck-b", deckB);
    await bounds("replacement-deck-slide-0", 0, "pptx-smoke-deck-b", "EMS Smoke B slide 1");
    check(await window.pptxSmoke.workerLoads() === 1, "Slipstream reused the slide parser worker");
    results.push("startup and replacement share one parser worker");
    const outgoingViewer = new WeakRef(window._pptxMediaViewer.viewer);
    const previousDocument = window._pptxMediaViewer.frame.contentDocument;
    const buildId = "pptx-smoke-builds";
    await window.emsApplySlipstream({ isPptx: true, mediaFile: builds, playbackId: buildId, pptxStartClicks: 1 });
    const buildViewer = window._pptxMediaViewer;
    check(buildViewer.frame.contentDocument === previousDocument, "Consecutive decks reuse the evaluated playback document");
    await window.pptxSmoke.collectGarbage();
    check(!outgoingViewer.deref(), "Reused document released the outgoing viewer");
    const visibleShapes = () => [...buildViewer.viewer.renderer.presentationPlayback.elementStates.values()]
      .filter(state => state.visible).length;
    check(buildViewer.clickCount === 1 && visibleShapes() === 1, "late audience restored one shape");
    async function showBuild(slideIndex, clickCount, expectedVisible) {
      const previous = publications().length;
      window.pptxSmoke.emit("pptx-goto-slide", { slideIndex, clickCount, playbackId: buildId, filePath: builds });
      await frame();
      await until(() => latest(slideIndex, buildId) && buildViewer.clickCount === clickCount, "build position");
      check(publications().length === previous, "same-slide build republished stage media");
      check(buildViewer.clickCount === clickCount && visibleShapes() === expectedVisible, "visible build " + clickCount);
    }
    await showBuild(0, 2, 2);
    await showBuild(0, 2, 2);
    await showBuild(0, 0, 0);
    await showBuild(0, -1, 2);
    const buildStore = buildViewer.viewer.store;
    const buildSlide = buildStore.get().slides[0];
    const timeline = buildViewer.viewer.renderer.presentationPlayback;
    for (const backwards of [false, true]) {
      buildStore.set({ slides: [{ ...buildSlide, nativeAnimations: [], animations: [] }] });
      check(timeline.isComplete(), "Placeholder has no builds");
      buildStore.set({ slides: [buildSlide], enteringBackward: backwards });
      check(timeline.isComplete() === backwards, "Parsed slide initialized its own directional timeline");
      check(visibleShapes() === (backwards ? 2 : 0), "Parsed builds match the direction of entry");
    }
    results.push("late audience, live reveal, duplicate, thumbnail reset, fully built landing");
    // In the mixed fixture, a background click reveals the red shape. Clicking
    // red alternately shows/hides blue. The second main build also shows blue.
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;z-index:9999";
    document.body.append(host);
    const preview = new buildViewer.constructor(host);
    await preview.open(window.electron.ipcRenderer.invoke("powerpoint-url", mixed));
    let pendingStep;
    preview.enablePreviewClicks((shapeId, slide) => { pendingStep = preview.step(true, shapeId, slide); });
    const [red, blue] = preview.viewer.store.get().slides[0].elements;
    const shape = (player, id) => player.frame.contentDocument.querySelector(`[data-pptx-presenting] [data-element-id="${id}"]`);
    const visible = (player, id) => shape(player, id).style.visibility !== "hidden";
    async function clickPreview(trigger) {
      const surface = trigger ? shape(preview, red.id) : preview.frame.contentDocument.querySelector("[data-pptx-presenting]");
      const rect = surface.getBoundingClientRect();
      const frameRect = preview.frame.getBoundingClientRect();
      const clientX = frameRect.left + rect.x + (trigger ? rect.width / 2 : 5);
      const clientY = frameRect.top + rect.y + (trigger ? rect.height / 2 : 5);
      pendingStep = null;
      let reachedLibraryPreview = false;
      const onLibraryClick = () => { reachedLibraryPreview = true; };
      host.parentElement.addEventListener("click", onLibraryClick, { once: true });
      document.elementFromPoint(clientX, clientY).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX, clientY }));
      host.parentElement.removeEventListener("click", onLibraryClick);
      check(!reachedLibraryPreview, "a slide click must not also expand the library preview");
      check(pendingStep, "operator slide received pointer input");
      await pendingStep;
    }
    await clickPreview(false);
    await until(() => visible(preview, red.id), "background revealed red");
    await clickPreview(true);
    await until(() => visible(preview, blue.id), "trigger revealed blue");
    await clickPreview(true);
    await until(() => !visible(preview, blue.id), "trigger hid blue");
    check(preview.clickCount === 1 && preview.triggers.length === 2, "shape clicks consumed independently");
    await clickPreview(false);
    await until(() => visible(preview, blue.id), "subsequent main build revealed blue");
    await window.emsApplySlipstream({ isPptx: true, mediaFile: mixed, playbackId: "mixed",
      pptxStartClicks: preview.clickCount, pptxTriggers: preview.triggers });
    const mixedAudience = window._pptxMediaViewer;
    check(visible(mixedAudience, blue.id), "late start applied main and trigger effects in order");
    for (const expected of [true, false]) {
      await clickPreview(true);
      const previous = publications().length;
      window.pptxSmoke.emit("pptx-goto-slide", { playbackId: "mixed", slideIndex: 0,
        clickCount: preview.clickCount, triggers: preview.triggers });
      await until(() => mixedAudience.triggers.length === preview.triggers.length &&
        visible(mixedAudience, blue.id) === expected, "live trigger after restore");
      check(publications().length === previous, "shape trigger republished stage media");
      await until(() => visible(preview, blue.id) === expected, "matching preview");
    }
    preview.destroy();
    host.remove();
    results.push("mixed pointer builds, ordered late start and live restartable trigger");
    await window.emsApplySlipstream({ isPptx: true, mediaFile: legacy, playbackId: "legacy-ppt" });
    check(window._pptxMediaViewer.slideCount > 1, "Legacy PPT loaded through the audience renderer");
    goto(1, "legacy-ppt", legacy);
    await until(() => latest(1, "legacy-ppt"), "legacy PPT navigation");
    checkDeckBackground(window._pptxMediaViewer);
    results.push("show and restore native, PPTX and legacy PPT backgrounds");
    if (program) {
      await until(() => document.querySelector("div.audience-direct-scene"), "legacy deck in direct mode");
      const bridgeCreated = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (!document.querySelector("canvas.audience-direct-scene")) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
      const pendingTake = window.emsApplySlipstream({ isText: true, playbackId: "superseded-text",
        textPayload: { bodyText: "Obsolete take" } });
      await timeout(bridgeCreated, "outgoing capture");
      window.pptxSmoke.emit("audience-enter-alert-only");
      await pendingTake;
      check(document.body.classList.contains("is-transparent-output"), "Obsolete take replaced alert-only output");
      check(!document.querySelector(".audience-direct-scene") && !window._pptxMediaViewer,
        "Alert-only teardown retained the handoff canvas or deck");
      results.push("alert-only command supersedes an outgoing PPTX capture");
    }
    check(messages().every((m) => !["audience-output-failed", "media-window-error"].includes(m.channel)), "Audience reported an output failure");
    return { results, failures, stagePublications: publications(), ready };
  }

  function cleanup() {
    cleanupPromise ||= (async () => {
      clearTimeout(watchdog);
      if (win && !win.isDestroyed()) win.destroy();
      if (smokeSession) {
        smokeSession.flushStorageData();
        await smokeSession.closeAllConnections();
      }
      if (temporaryDirectory) {
        await fs.rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        console.log("PPTX_SMOKE_CLEANUP temporary fixtures/profile removed; window destroyed");
      }
    })();
    return cleanupPromise;
  }

  async function main() {
    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "ems-audience-pptx-"));
    app.setPath("userData", path.join(temporaryDirectory, "profile"));
    app.commandLine.appendSwitch("disable-renderer-backgrounding");
    app.commandLine.appendSwitch("disable-background-timer-throttling");
    app.on("window-all-closed", () => {});
    watchdog = setTimeout(() => {
      console.error("PPTX_SMOKE_FAIL overall 90s deadline exceeded");
      cleanup().finally(() => app.exit(1));
    }, 90000);
    const mixed = path.join(root, "tests/fixtures/impress/mixed-builds.pptx");
    const legacy = path.join(root, "tests/fixtures/impress/builds.ppt");
    const builds = path.join(root, "tests/fixtures/impress/builds.pptx");
    const deckA = path.join(temporaryDirectory, "wide deck A.pptx");
    const deckB = path.join(temporaryDirectory, "standard deck B.pptx");
    await Promise.all([fs.writeFile(deckA, makeDeck("A", 5143500)), fs.writeFile(deckB, makeDeck("B", 6858000)), fs.access(productionPage)]);
    const bundle = await fs.readFile(path.join(root, "derived/src/media-window/media.min.mjs"), "utf8");
    for (const token of ["activationGeneration", "slideRevision", "PptxPlayback"]) assert.ok(bundle.includes(token), `Revised production bundle missing ${token}; build it before running`);
    await app.whenReady();
    const registry = createEmsMediaPathRegistry();
    await installEmsMediaProtocol(session.defaultSession, createEmsMediaProtocolHandler({
      accessToken: registry.accessToken, pathForMediaId: registry.pathForId,
    }));
    ipcMain.handle("get-live-background-only", () => true);
    ipcMain.handle("powerpoint-url", async (_event, filename) => {
      assert.ok([deckA, deckB, builds, mixed, legacy].includes(filename), `Unexpected file request: ${filename}`);
      return registry.registerPath(filename);
    });
    const setViewport = (width, height) => win.webContents.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
    ipcMain.handle("pptx-smoke:pixel", async (_event, x, y) => {
      const image = await win.webContents.capturePage({x, y, width: 1, height: 1}, {stayHidden: true, stayAwake: true});
      const [b, g, r] = image.toBitmap();
      return [r, g, b];
    });
    ipcMain.handle("pptx-smoke:resize", async (_event, width, height) => {
      await setViewport(width, height);
      return true;
    });
    for (const channel of ["audience-output-failed", "media-window-error"]) ipcMain.on(channel, (_event, payload) => outputFailures.push({ channel, payload }));
    win = new BrowserWindow({
      // Present frames in headless runs so Blink can finish pending paints
      // and release detached slides before the viewer lifetime check.
      show: app.commandLine.hasSwitch("headless") || process.argv.includes("--pptx-test-compositor"),
      width: 1100, height: 800, useContentSize: true,
      webPreferences: {
        preload: __filename, contextIsolation: true, sandbox: false,
        nodeIntegration: false, backgroundThrottling: false,
        additionalArguments: [...process.argv.filter(arg => arg === "--pptx-main-thread"), `__mediafilename=${encodeURIComponent(deckA)}`, "__isPptx", "__audience-playback=pptx-smoke-boot", "__audience-session=pptx-smoke-session", ...(process.argv.includes("--pptx-test-compositor") ? [] : ["__disable-content-transitions=true"])],
      },
    });
    win.webContents.on("preload-error", (_event, filename, error) => errors.push(`preload ${filename}: ${error.stack || error}`));
    win.webContents.on("render-process-gone", (_event, details) => errors.push(`renderer exited: ${JSON.stringify(details)}`));
    win.webContents.on("console-message", (details) => {
      if (details.message?.startsWith("PPTX_SMOKE_CHECK")) console.log(details.message);
      if (details.level === "error" || details.level === 3 || /^PowerPoint worker (failed|could not start)/.test(details.message)) errors.push(`console: ${details.message}`);
    });
    win.webContents.debugger.attach("1.3");
    win.webContents.debugger.on("message", (_event, method, params) => {
      if (method === "Runtime.exceptionThrown") errors.push(`exception/promise: ${params.exceptionDetails.exception?.description || params.exceptionDetails.text}`);
    });
    // In headless Electron, awaiting Runtime.enable before the initial navigation
    // can stall indefinitely. Subscribe first, but navigate concurrently.
    const runtimeEnabled = win.webContents.debugger.sendCommand("Runtime.enable");
    smokeSession = win.webContents.session;
    ipcMain.handle("pptx-smoke:gc", () => win.webContents.debugger.sendCommand("HeapProfiler.collectGarbage"));
    let workerLoads = 0;
    ipcMain.handle("pptx-smoke:worker-loads", () => workerLoads);
    smokeSession.webRequest.onCompleted(details => {
      if (details.url.endsWith("/pptx-slide-parser-worker.min.js")) workerLoads++;
    });
    smokeSession.webRequest.onErrorOccurred((details) => errors.push(`resource: ${details.error} ${details.url}`));
    const libraryPackage = JSON.parse(await fs.readFile(path.join(path.dirname(require.resolve("pptx-vanilla-viewer")), "../package.json"), "utf8"));
    console.log(`PPTX_SMOKE_RUNTIME ${JSON.stringify({ electron: process.versions.electron, chrome: process.versions.chrome, productionPage, pptxRenderer: libraryPackage.version })}`);
    await Promise.all([win.loadFile(productionPage), runtimeEnabled]);
    await setViewport(1100, 800);
    const result = await win.webContents.executeJavaScript(`(${rendererSmoke.toString()})(${JSON.stringify({ deckA, deckB, builds, mixed, legacy })})`, true);
    console.log(`PPTX_SMOKE_RESULT ${JSON.stringify({ checks: result.results.length, runtimeErrors: errors.length, outputFailures: outputFailures.length, ...result })}`);
    assert.deepEqual(errors, [], "Runtime, promise, console or resource errors");
    assert.deepEqual(outputFailures, [], "Audience output failures");
    assert.deepEqual(result.failures, [], "Actual production fitted DOM geometry assertions");
    console.log("PPTX_SMOKE_PASS all real-library, ownership and fitted DOM assertions passed");
  }

  main().then(async () => {
    try { await cleanup(); app.exit(0); }
    catch (error) { console.error("PPTX_SMOKE_CLEANUP_FAIL", error); app.exit(1); }
  }, async (error) => {
    console.error("PPTX_SMOKE_FAIL", error.stack || error);
    if (errors.length || outputFailures.length) console.error(JSON.stringify({ errors, outputFailures }));
    try { await cleanup(); }
    catch (cleanupError) { console.error("PPTX_SMOKE_CLEANUP_FAIL", cleanupError); }
    finally { app.exit(1); }
  });
}

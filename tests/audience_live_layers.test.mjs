import test from "node:test";
import assert from "node:assert/strict";
import vm from "./helpers/owner-vm.mjs";
import { readFile } from "node:fs/promises";
import { applyOutputCommand, createCompositorState, createOutputCommand } from "../src/shared/output-compositor.mjs";

async function readRendererSources() {
  const sources = await Promise.all(
    [
      "../src/control-window/app.js",
      "../src/control-window/app-renderer.mjs",
      "../src/control-window/app-output-state.mjs",
      "../src/control-window/app-playback-state.mjs",
      "../src/control-window/app-queue-playback.mjs",
      "../src/control-window/app-song-slides-workspace.mjs",
      "../src/control-window/app-bible-workspace.mjs",
      "../src/control-window/app-confidence-monitor.mjs",
      "../src/control-window/app-network-preview.mjs",
      "../src/control-window/app-preview-controller.mjs",
      "../src/control-window/app-project-session.mjs",
      "../src/control-window/app-schedule-controller.mjs",
      "../src/control-window/app-presentation-playback.mjs",
      "../src/control-window/app-live-outputs.mjs",
      "../src/control-window/app-logo-hold.mjs",
      "../src/control-window/app-media-loop.mjs",
      "../src/control-window/app-preview-surfaces.mjs",
      "../src/control-window/app-operator-chrome.mjs",
      "../src/control-window/app-media-runtime.mjs",
      "../src/control-window/app-workspace-shell.mjs",
    ].map((path) => readFile(new URL(path, import.meta.url), "utf8")),
  );
  return sources.join("\n");
}

function command(layer, revision, payload, type = "layer.set") {
  return createOutputCommand({
    commandId: `${layer}-${revision}`,
    sessionId: "audience-session",
    revision,
    targetRole: "audience",
    type,
    layer,
    payload,
  });
}

for (const contentKind of ["song", "scripture", "deck", "powerpoint", "image", "video", "stream"]) {
  test(`audience alert is independent of live ${contentKind} content`, () => {
    let state = createCompositorState("audience", "audience-session");
    state = applyOutputCommand(state, command("content", 1, { kind: contentKind, position: 7 })).state;
    state = applyOutputCommand(state, command("alert", 1, { kind: "general", message: "Notice" })).state;
    assert.equal(state.layers.content.kind, contentKind);
    assert.equal(state.layers.content.position, 7);
    assert.equal(state.layers.alert.message, "Notice");
    state = applyOutputCommand(state, command("alert", 2, {}, "layer.clear")).state;
    assert.equal(state.layers.alert, null);
    assert.equal(state.layers.content.position, 7);
  });
}

test("background switches without replacing resolved text content", () => {
  let state = createCompositorState("audience", "audience-session");
  state = applyOutputCommand(state, command("content", 1, { slideId: "verse-2" })).state;
  state = applyOutputCommand(state, command("media", 1, { sourceUrl: "file:///one.mp4" })).state;
  state = applyOutputCommand(state, command("media", 2, { sourceUrl: "file:///two.jpg" })).state;
  assert.equal(state.layers.content.slideId, "verse-2");
  assert.equal(state.layers.media.sourceUrl, "file:///two.jpg");
});

test("taking a scheduled item after Clear Text reveals audience text again", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-logo-hold.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function releaseOutputHoldsForRecovery()");
  const end = source.indexOf(
    "\nasync function releaseOutputHoldsAndGoLiveQueueIndex",
    start,
  );
  const recovery = source.slice(start, end);

  assert.match(recovery, /setOutputState\(\{ liveTextClearActive: false \}\)/);
  assert.match(recovery, /send\("set-audience-clear-state", false\)/);
});

test("background restoration belongs to the successful take and the current operator toggle", async () => {
  const source = await readFile(new URL("../src/control-window/app-live-outputs.mjs", import.meta.url), "utf8");
  const state = source.slice(source.indexOf("let liveBackgroundOnly"), source.indexOf("function updateClearLiveTextButtonState"));
  const sent = [];
  const context = vm.createContext({
    send: (_, active) => sent.push(active), canClearLiveText: () => true,
    document: { getElementById: () => null },
  });
  vm.runInContext(state, context);
  context.setLiveBackgroundOnly(true);
  const first = context.backgroundOnlyReleaseForTake();
  first(false);
  assert.deepEqual(sent, [true]);
  context.setLiveBackgroundOnly(false);
  context.setLiveBackgroundOnly(true);
  first(true);
  assert.deepEqual(sent, [true, false, true]);
  context.backgroundOnlyReleaseForTake()(true);
  assert.deepEqual(sent, [true, false, true, false]);
});

test("leaving text output clears the audience Clear Text compositor layer", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-live-outputs.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("function updateClearLiveTextButtonState()");
  const end = source.indexOf("\nasync function clearLiveText()", start);
  const update = source.slice(start, end);

  assert.match(
    update,
    /if \(!available && liveTextClearActive\)[\s\S]*setOutputState\(\{ liveTextClearActive: false \}\)[\s\S]*send\("set-audience-clear-state", false\)/,
  );
});

test("Clear Text removes text payloads without hiding audience graphics", async () => {
  const [liveOutputs, media] = await Promise.all([
    readFile(new URL("../src/control-window/app-output-queries.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/media-window/media.mjs", import.meta.url), "utf8"),
  ]);
  const clearStart = liveOutputs.indexOf("function clearTextFromPresentationMessage(");
  const clearEnd = liveOutputs.indexOf("\nfunction shouldApplyLiveTextClearState", clearStart);
  const clearMessage = liveOutputs.slice(clearStart, clearEnd);
  const renderStart = media.indexOf("function renderAudienceLayer(");
  const renderEnd = media.indexOf("\nipcRenderer.on(\"audience-output-command\"", renderStart);
  const renderLayer = media.slice(renderStart, renderEnd);

  assert.match(clearMessage, /nonTextPresentationObjects\(message\.slideObjects\)/);
  assert.match(renderLayer, /textCanvas\.style\.visibility = ""/);
  assert.doesNotMatch(renderLayer, /clearText \? "hidden"/);
});

test("Clear Text removes rendered PowerPoint text and leaves the slide graphics", async () => {
  const [liveOutputs, media, frame, html] = await Promise.all([
    readFile(new URL("../src/control-window/app-live-outputs.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/media-window/media.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8"),
    readFile(new URL("../src/shared/pptx-playback.html", import.meta.url), "utf8"),
  ]);
  const clearLiveStart = liveOutputs.indexOf("async function clearLiveText()");
  const clearLiveEnd = liveOutputs.indexOf("\nfunction mediaSourceSupportsLowerThird", clearLiveStart);
  const clearLive = liveOutputs.slice(clearLiveStart, clearLiveEnd);
  const renderStart = media.indexOf("function renderAudienceLayer(");
  const renderEnd = media.indexOf("\nipcRenderer.on(\"audience-output-command\"", renderStart);
  const renderLayer = media.slice(renderStart, renderEnd);

  assert.match(liveOutputs, /function hasLiveAudiencePptx\(\)/);
  assert.match(clearLive, /hasLiveAudiencePptx\(\)/);
  assert.match(clearLive, /hasPptx/);
  assert.match(clearLive, /set-audience-clear-state", liveTextClearActive && hasAudienceText/);
  assert.match(renderLayer, /syncPptxLiveTextClear\(\)/);
  assert.match(renderLayer, /textCanvas\.style\.visibility = ""/);
  assert.match(frame, /window\.setPptxTextCleared = function \(cleared\)/);
  assert.match(html, /\.pptxv-text/);
  assert.match(html, /\.pptxv-wordart/);
  assert.match(html, /\.pptxv-table-run/);
  assert.match(html, /\.pptxv-chart, \.pptxv-smartart, \.pptxv-ole\) text/);
  assert.match(html, /visibility: hidden !important/);

  const toggled = [];
  const context = vm.createContext({
    window: {},
    document: {
      documentElement: {
        classList: {
          toggle(name, on) { toggled.push([name, on]); },
        },
      },
    },
  });
  const declaration = frame.match(/window\.setPptxTextCleared = function \(cleared\) \{[\s\S]*?\n\};/);
  vm.runInContext(declaration[0], context);
  context.window.setPptxTextCleared(true);
  context.window.setPptxTextCleared(false);
  context.window.setPptxTextCleared("yes");
  assert.deepEqual(toggled, [
    ["pptx-text-cleared", true],
    ["pptx-text-cleared", false],
    ["pptx-text-cleared", false],
  ]);
});

test("Clear Text uses the audience output live when a lower-third update finishes", async () => {
  const source = await readFile(new URL("../src/control-window/app-live-outputs.mjs", import.meta.url), "utf8");
  const clearLive = source.slice(source.indexOf("async function clearLiveText()"),
    source.indexOf("\nfunction mediaSourceSupportsLowerThird"));
  for (const initialPptx of [false, true]) {
    let pptx = initialPptx;
    const lowerThird = Promise.withResolvers();
    const sent = [];
    const context = vm.createContext({
      liveTextClearActive: false,
      hasLiveAudiencePptx: () => pptx,
      hasLiveAudienceTextPresentation: () => false,
      hasLiveLowerThirdText: type => type === "bible",
      clearLiveBibleText: () => lowerThird.promise,
      setSharedRendererState: patch => Object.assign(context, patch),
      send: (...args) => sent.push(args),
      showGnomeToast() {}, updateClearLiveTextButtonState() {}, updateOutputHoldButtonStates() {},
    });
    const clearing = vm.runInContext(clearLive + "\nclearLiveText()", context);
    pptx = !initialPptx;
    lowerThird.resolve(true);
    assert.equal(await clearing, true);
    assert.equal(context.liveTextClearActive, true);
    assert.deepEqual(sent, [["set-audience-clear-state", pptx]]);
  }
});

test("Clear Text also clears and restores a live song lower third", async () => {
  const [liveOutputs, songs] = await Promise.all([
    readFile(new URL("../src/control-window/app-live-outputs.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url), "utf8"),
  ]);
  const clearLiveStart = liveOutputs.indexOf("async function clearLiveText()");
  const clearLiveEnd = liveOutputs.indexOf("\nfunction mediaSourceSupportsLowerThird", clearLiveStart);
  const clearLive = liveOutputs.slice(clearLiveStart, clearLiveEnd);
  const songClearStart = songs.indexOf("async function clearLiveSongText(");
  const songClearEnd = songs.indexOf("\nasync function syncActiveScheduledSongPresentation", songClearStart);
  const songClear = songs.slice(songClearStart, songClearEnd);

  assert.match(clearLive, /hasLiveLowerThirdText\("song"\)/);
  assert.match(songClear, /activeLowerThirdContentType === "song"/);
  assert.match(songClear, /sendBibleLowerThirdTextMessage\(/);
  assert.match(songClear, /respectLiveTextClearState: false/);
});

test("audience and lower-third output status track separate content kinds", async () => {
  const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  assert.match(main, /let audienceContentKind = "none";\s*let lowerThirdContentKind = "none";/);
  assert.match(
    main,
    /lowerThird:[\s\S]*content: lowerThirdWindow[\s\S]*\? lowerThirdContentKind : "none"/,
  );
  assert.match(main, /ipcMain\.on\("update-lower-third-text"[\s\S]*lowerThirdContentKind =/);
});

test("audience renderer declares fixed background, content, alert, and hold slots", async () => {
  const html = await readFile(new URL("../src/media-window/media.html", import.meta.url), "utf8");
  const positions = ["liveBackgroundLayer", "textCanvas", "audienceAlertLayer", "outputHoldOverlay"].map((id) => html.indexOf(`id="${id}"`));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
});

test("alert-only audience output is transparent with corner nursery and dark-red ticker styling", async () => {
  const html = await readFile(new URL("../src/media-window/media.html", import.meta.url), "utf8");
  assert.match(html, /is-transparent-output/);
  assert.match(html, /id="audienceNurseryLayer"/);
  assert.match(html, /top:\s*4vh;\s*right:\s*3vw/);
  assert.match(html, /#audienceAlertLayer[\s\S]*left:\s*0;[\s\S]*right:\s*0;[\s\S]*bottom:\s*0;/);
  assert.match(html, /background:\s*#7a1010/);
  assert.match(html, /color:\s*#fff/);
  assert.match(html, /translateX\(100vw\)/);
  assert.match(html, /--audience-alert-scroll-duration/);
});

for (const missing of ["audience", "stage"]) {
  test(`a lost ${missing} output during overlay creation prevents the alert from going live`, async () => {
    const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
    const code = main.slice(main.indexOf("async function handleShowAlert("), main.indexOf("function handleClearAlert("));
    const opening = Promise.withResolvers();
    const state = {
      assertControlSender() {}, stageWindow: { isDestroyed: () => false }, mediaWindow: { isDestroyed: () => false },
      ensureAlertOverlayWindow: () => opening.promise, audienceWindowOverlayOnly: true,
      closeUnusedAlertOverlayWindow() {}, routeLiveAlert() {}, currentOutputStatus() {},
      alertState: { live: null }, nurseryAlertsState: { alerts: [] },
      showAlert: () => ({ live: { message: "Test" } }),
    };
    const show = vm.runInNewContext(code + "\nhandleShowAlert", state);
    const showing = show({}, { routes: { audience: true, stage: true } });
    if (missing === "stage") state.stageWindow = null;
    opening.resolve(missing !== "audience");
    await assert.rejects(showing, new RegExp(missing, "i"));
    assert.equal(state.alertState.live, null);
  });
}

test("audience window lifecycle preserves alerts across content boundaries", async () => {
  const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  assert.match(main, /__alertOverlayOnly=true/);
  assert.match(main, /transparent:\s*true/);
  assert.match(main, /if \(hasActiveAlerts\(\)\)[\s\S]*replaceContentWindowWithAlertOverlay\(\)/);
  assert.match(main, /setAudienceWindowTransparent\(audienceContentKind === "none"\)/);
  assert.match(main, /audienceContentKind !== "none" \|\| hasActiveAlerts\(\) \|\| backgroundState\.current/);
  const preserveStart = main.indexOf("async function replaceContentWindowWithAlertOverlay");
  const preserveEnd = main.indexOf("function closeUnusedAlertOverlayWindow", preserveStart);
  const preserveFunction = main.slice(preserveStart, preserveEnd);
  assert.match(preserveFunction, /audience-enter-alert-only/);
  assert.doesNotMatch(preserveFunction, /contentWindow\.close\(\)/);
});

test("rerouting the same audience alert preserves its ticker animation phase", async () => {
  const media = await readFile(new URL("../src/media-window/media.mjs", import.meta.url), "utf8");
  assert.match(media, /activeAudienceTickerId === tickerId/);
  assert.match(media, /Keep it intact[\s\S]*content\/transparent-base change/);
  assert.match(media, /tickerPhaseDelaySeconds/);
  assert.match(media, /--audience-alert-scroll-delay/);
});

test("audience alerts remain above both program layers during content transitions", async () => {
  const html = await readFile(new URL("../src/media-window/media.html", import.meta.url), "utf8");
  assert.match(html, /#audienceProgram \{ z-index: 10; \}/);
  assert.match(html, /#audienceAlertLayer \{[^}]*z-index: 20;/);
});

test("operator controls expose background and text color pickers for both alert types", async () => {
  const html = await readFile(new URL("../src/control-window/index.html", import.meta.url), "utf8");
  for (const id of [
    "nurseryAlertBackgroundColor",
    "nurseryAlertTextColor",
    "messageAlertBackgroundColor",
    "messageAlertTextColor",
  ]) {
    assert.match(html, new RegExp(`id="${id}"[^>]*type="color"|type="color"[^>]*id="${id}"`));
  }
  assert.match(html, /id="alertDismissAtCountdownEnd"[^>]*type="checkbox"|type="checkbox"[^>]*id="alertDismissAtCountdownEnd"/);
});

test("alerts dialog separates its two operator tasks and uses progressive disclosure", async () => {
  const html = await readFile(new URL("../src/control-window/index.html", import.meta.url), "utf8");
  assert.equal((html.match(/role="tab"/g) || []).length, 2);
  for (const page of ["nursery", "message"]) {
    assert.match(html, new RegExp(`data-live-layer-page="${page}"`));
  }
  assert.match(html, /<summary>Timing<\/summary>/);
  assert.match(html, /<summary>Appearance<\/summary>/);
  assert.match(html, /<summary>Insert dynamic text<\/summary>/);
  assert.match(html, /id="quickAlertMessageSelect"/);
  assert.match(html, /id="insertAlertClockTokenBtn"/);
  assert.doesNotMatch(html, /alertTemplateSelect|alertModeSelect|liveBackgroundGrid|addLiveBackgroundBtn/);
});

test("independent live-background controls and IPC are not exposed", async () => {
  const [app, main] = await Promise.all([
    readRendererSources(),
    readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(app, /background:(set|clear|revert)/);
  assert.doesNotMatch(main, /ipcMain\.handle\("background:(set|clear|revert)"/);
});

test("message picker offers ready-to-use text and persists a bounded recent list", async () => {
  const app = await readRendererSources();
  assert.match(app, /const READY_ALERT_MESSAGES = Object\.freeze/);
  assert.match(app, /"recentAlertMessages"/);
  assert.match(app, /\.slice\(0, 8\)/);
  assert.match(app, /input\.value = select\.value/);
  assert.match(app, /tokenDefinitions: structuredClone\(tokenDefinitions\)/);
  assert.match(app, /option\.dataset\.tokenDefinitions/);
  assert.match(app, /Choose when the countdown should end/);
  assert.match(app, /dismissAtCountdownEnd/);
});

test("operator shell omits the audience, lower-third, and stage output-status strip", async () => {
  const html = await readFile(new URL("../src/control-window/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /id="outputStatusStrip"/);
  assert.doesNotMatch(html, /data-output-role=/);
});

test("main owns normalized audience and lower-third preload paths", async () => {
  const [app, main] = await Promise.all([
    readRendererSources(),
    readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(app, /preload:.*media_preload/);
  for (const [start, end] of [
    ["async function handleCreateMediaWindow(", "async function handleCreateLowerThirdWindow("],
    ["async function handleCreateLowerThirdWindow(", "function currentOutputStatus("],
  ]) {
    const handler = main.slice(main.indexOf(start), main.indexOf(end));
    assert.match(handler, /\.\.\.incomingPrefs,[\s\S]*preload: path\.join\(derivedSrcDir, "media-window", "media_preload\.min\.js"\)/);
  }
});

test("confidence monitor pins and captures the output carrying an active alert", async () => {
  const app = await readRendererSources();
  assert.match(app, /function activeAlertConfidencePage\(\)/);
  assert.match(app, /if \(alertPage === "audience"[\s\S]*return \["audience"\]/);
  assert.match(app, /if \(alertPage === "stage"[\s\S]*return \["stage"\]/);
  assert.match(app, /stream && audienceOutputAvailableForConfidence\(\)/);
  assert.match(
    app,
    /!mediaRendererCaptureAllowedForCurrentMode\(\) \|\|[\s\S]*!audienceOutputAvailableForConfidence\(\)/,
  );
});

test("confidence monitor uses an EMS-owned always-on-top popout", async () => {
  const [app, main] = await Promise.all([
    readRendererSources(),
    readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(app, /window\.open\([\s\S]*"ems-confidence-monitor"/);
  assert.match(app, /document\.title = confidenceMonitorPopoutTitle\(\)/);
  assert.match(app, /video\.disablePictureInPicture = true/);
  assert.match(app, /previous\.addEventListener\("click", \(\) => stepConfidenceMonitorPage\(-1\)\)/);
  assert.match(app, /next\.addEventListener\("click", \(\) => stepConfidenceMonitorPage\(1\)\)/);
  assert.match(app, /activeConfidenceMonitorPages\(\)\.length >= 2/);
  assert.match(main, /frameName !== "ems-confidence-monitor"/);
  assert.match(main, /title: "EMS Confidence Monitor"/);
  assert.match(main, /alwaysOnTop: true/);
  const handler = main.slice(
    main.indexOf('frameName !== "ems-confidence-monitor"'),
    main.indexOf('win.webContents.on("will-navigate"'),
  );
  assert.match(handler, /transparent:\s*false/);
  assert.match(handler, /sandbox:\s*false/);
  assert.match(handler, /autoplayPolicy:\s*"no-user-gesture-required"/);
});

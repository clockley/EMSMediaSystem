// Run with Electron after building js-minify and derived/src/media-window/media.prod.html.
if (process.type === "renderer") {
  const { contextBridge, ipcRenderer } = require("electron/renderer");
  contextBridge.exposeInMainWorld("electron", {
    argv: ["--test", "__isText", "__audience-session=transition-test"],
    ipcRenderer: {
      invoke: channel => ipcRenderer.invoke(channel),
      send: (channel, ...args) => ipcRenderer.send(channel, ...args),
      on: (channel, fn) => ipcRenderer.on(channel, (_event, ...args) => fn({}, ...args)),
    },
  });
} else {
  const assert = require("node:assert/strict");
  const { execFileSync } = require("node:child_process");
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const path = require("node:path");
  const { pathToFileURL } = require("node:url");
  const { setTimeout: delay } = require("node:timers/promises");
  const { app, BrowserWindow, ipcMain } = require("electron");
  const root = path.resolve(__dirname, "../..");
  app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
  if (process.platform === "linux" && process.env.DISPLAY) app.commandLine.appendSwitch("ozone-platform", "x11");
  const page = path.join(root, "derived/src/media-window/media.prod.html");
  async function run(directory) {
    const file = path.join(directory, "moving.webm");
    const window = new BrowserWindow({ width: 320, height: 180, useContentSize: true,
      webPreferences: { preload: __filename, backgroundThrottling: false } });
    const web = window.webContents;
    const startup = new Promise((resolve, reject) => {
      const failed = (_, data) => reject(new Error(data.message));
      ipcMain.once("audience-output-failed", failed);
      ipcMain.once("audience-output-ready", () => {
        ipcMain.removeListener("audience-output-failed", failed);
        resolve();
      });
    });
    await Promise.all([startup, window.loadFile(page)]);
    const take = data => web.executeJavaScript(`emsApplySlipstream(${JSON.stringify(data)})`);
    const text = (id, color, duration, backgroundVideo = "") => take({ playbackId: id, isText: true,
      textPayload: { contentKind: "scripture", bodyText: id, backgroundColor: color, backgroundVideo,
        transition: { effect: "fade", durationMs: duration } } });
    async function pixel(x = 20, y = 20) {
      const image = await web.capturePage({ x, y, width: 1, height: 1 });
      const [b, g, r] = image.toBitmap();
      return [r, g, b];
    }
    async function waitForPixel(predicate, label, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      let rgb;
      do {
        rgb = await pixel();
        if (predicate(...rgb)) return rgb;
        await delay(20);
      } while (Date.now() < deadline);
      throw new Error(`${label}: last displayed pixel was ${rgb}`);
    }
    const url = pathToFileURL(file).href;
    await text("First", "red", 0);
    await waitForPixel((r, g, b) => r > 245 && g < 5 && b < 5, "First scripture");
    assert(await web.executeJavaScript('audienceProgram._emsOffscreenWorker === true'));
    assert(await web.executeJavaScript('audienceProgram.width === Math.round(innerWidth * devicePixelRatio)'));
    const { createOutputCommand } = await import(pathToFileURL(path.join(root, "src/shared/output-compositor.mjs")));
    web.send("audience-output-command", createOutputCommand({ commandId: "message", sessionId: "transition-test",
      revision: 1, targetRole: "audience", layer: "alert", payload: { message: "Alert", backgroundColor: "#00ffff" } }));
    await take({ playbackId: "video", mediaFile: url, transition: { effect: "fade", durationMs: 1800 } });
    const mixed = await waitForPixel((r, g, b) => r > 75 && b > 75 && g < 8, "Scripture to video");
    await text("Second", "lime", 1200);
    const interrupted = await pixel();
    assert(interrupted.every((value, index) => Math.abs(value - mixed[index]) < 40),
      `Interrupted frame jumped from ${mixed} to ${interrupted}`);
    const alert = await pixel(8, 170);
    assert(alert[1] > 245 && alert[2] > 245, `Alert changed during transition: ${alert}`);
    await waitForPixel((r, g, b) => g > 245 && r < 5 && b < 5, "Second scripture");
    web.send("set-output-hold", { mode: "black", transitionDurationMs: 0 });
    await waitForPixel((r, g, b) => r < 5 && g < 5 && b < 5, "Black hold");
    // Exercise a live redraw while the hold covers the foreground.
    await web.executeJavaScript(`new Promise(resolve => {
      audienceProgram.addEventListener("paint", () => resolve(true), { once: true });
      audienceProgram.requestPaint();
    })`);
    assert((await pixel()).every(channel => channel < 5));
    web.send("set-output-hold", { mode: "none", transitionDurationMs: 0 });
    await waitForPixel((r, g, b) => g > 245 && r < 5 && b < 5, "Hold released");
    const picture = path.join(directory, "still.svg");
    await fs.writeFile(picture, '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="red"/></svg>');
    await take({ playbackId: "image", mediaFile: pathToFileURL(picture).href, isImg: true,
      transition: { effect: "slide-left", durationMs: 1000 } });
    await (async () => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const [leftR, leftG, leftB] = await pixel(20, 20);
        const [rightR, rightG, rightB] = await pixel(300, 20);
        if (leftG > 245 && leftR < 5 && leftB < 5 && rightR > 245 && rightG < 5 && rightB < 5) return;
        await delay(20);
      }
      throw new Error("Image push-left transition did not show outgoing left and incoming right simultaneously");
    })();
    await waitForPixel((r, g, b) => r > 245 && g < 5 && b < 5, "Decoded image");
    await text("Returning verse", "lime", 3000);
    await waitForPixel((r, g, b) => r > 50 && g > 50 && b < 5, "Image to scripture");
    const toggleBackground = (revision, active) => web.send("audience-output-command", createOutputCommand({
      commandId: "background-" + revision, sessionId: "transition-test", revision,
      targetRole: "audience", layer: "backgroundOnly", payload: { active },
    }));
    toggleBackground(1, true);
    await waitForPixel((r, g, b) => g > 245 && r < 5 && b < 5, "Cut outgoing image on Show Background", 1000);
    toggleBackground(2, false);
    assert.deepEqual(BrowserWindow.getAllWindows().map(win => win.id), [window.id]);
    await text("Verse one", "black", 0, url);
    await waitForPixel((r, g, b) => b > 245 && r < 5 && g < 5, "Video background");
    await web.executeJavaScript('window.testBackground = document.getElementById("textBackgroundVideo"); true');
    await text("Verse two", "black", 3000, url);
    await waitForPixel((r, g, b) => r > 245 && g > 245 && b < 5, "Moving background during lyric fade");
    assert(await web.executeJavaScript('window.testBackground === document.getElementById("textBackgroundVideo")'));
    window.setContentSize(1920, 1080);
    await text("Resized", "magenta", 0);
    await waitForPixel((r, g, b) => r > 245 && b > 245 && g < 5, "Resized program");
    assert(await web.executeJavaScript(`audienceProgram.width === Math.round(innerWidth * devicePixelRatio)
      && audienceProgram.height === Math.round(innerHeight * devicePixelRatio)`));
    await web.executeJavaScript(`new Promise(resolve => {
      window.contextLoss = audienceProgram._emsContextLoss
        ?? (audienceProgram.getContext("webgl2") || audienceProgram.getContext("webgl")).getExtension("WEBGL_lose_context");
      audienceProgram.addEventListener("webglcontextlost", () => resolve(true), { once: true });
      contextLoss.loseContext();
    })`);
    await text("During context loss", "red", 0);
    const [r, g, b] = await pixel();
    assert(!(r > 245 && g < 5 && b < 5), "The pending red slide must remain behind the lost canvas");
    assert(await web.executeJavaScript('audienceProgram.contains(textCanvas)'));
    await web.executeJavaScript("contextLoss.restoreContext()");
    await waitForPixel((r, g, b) => r > 245 && g < 5 && b < 5, "WebGL context restored");
    const fixture = path.join(directory, "locked-luminance.html");
    await fs.writeFile(fixture, `<style>
      canvas, canvas>div {position:absolute; inset:0; width:100%; height:100%}
    </style><div id="audienceBackground" style="background:black"></div>
    <div id="audienceForeground" style="background:red"></div>`);
    window.setContentSize(320, 180);
    await window.loadFile(fixture);
    const compositor = pathToFileURL(path.join(root, "derived/src/media-window/audience-transitions.min.mjs")).href;
    const sampled = await web.executeJavaScript(`(async () => {
      const {createAudienceTransitions} = await import(${JSON.stringify(compositor)});
      const transitions = await createAudienceTransitions(e => { throw e; }, { offscreen: false, planeWorkers: false });
      const gl = audienceProgram.getContext("webgl2") || audienceProgram.getContext("webgl");
      // Drive a middle frame synchronously to sample the drawing buffer before presentation.
      let now = performance.now(), nextFrame;
      performance.now = () => now;
      window.requestAnimationFrame = callback => { nextFrame = callback; return 1; };
      const reveal = transitions.begin({effect:"luminance-dissolve", durationMs:1000, easing:"linear"},
        {lockBackground:true, sharedLiveBackground:false});
      audienceForeground.style.background = "transparent";
      audienceBackground.style.background = "red";
      const painted = new Promise(resolve => audienceProgram.addEventListener("paint", resolve, {once:true}));
      reveal();
      await painted;
      // At the center, an outgoing red pixel crosses its luminance threshold around 66%.
      now += 660;
      nextFrame(now);
      const pixel = new Uint8Array(4);
      gl.readPixels(audienceProgram.width >> 1, audienceProgram.height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      now += 500;
      nextFrame(now);
      const takeColor = async (effect, color) => {
        const show = transitions.begin({effect, durationMs:1000, easing:"linear"});
        audienceForeground.style.background = color;
        const paint = new Promise(resolve => audienceProgram.addEventListener("paint", resolve, {once:true}));
        show();
        await paint;
      };
      await takeColor("dissolve", "blue");
      now += 500;
      nextFrame(now);
      const readPatch = () => {
        const bytes = new Uint8Array(32 * 32 * 4);
        gl.readPixels(10, 20, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        return bytes;
      };
      const mask = readPatch();
      await takeColor("fade", "lime");
      const frozen = readPatch();
      audienceForeground.style.background = "#ff0000";
      audienceBackground.style.background = "#000000";
      const cutPaint = new Promise(resolve => audienceProgram.addEventListener("paint", resolve, {once:true}));
      transitions.cut();
      await cutPaint;
      const showMotion = transitions.begin({effect:"motion-blur", durationMs:1000, easing:"linear"});
      audienceForeground.style.background = "linear-gradient(90deg, #ff0000 0 50%, #0000ff 50% 100%)";
      const motionPaint = new Promise(resolve => audienceProgram.addEventListener("paint", resolve, {once:true}));
      showMotion();
      await motionPaint;
      now += 500;
      nextFrame(now);
      const readAt = (u) => {
        const x = Math.min(audienceProgram.width - 1, Math.max(0, Math.round(audienceProgram.width * u)));
        const sample = new Uint8Array(4);
        gl.readPixels(x, audienceProgram.height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sample);
        return Array.from(sample);
      };
      const motionNear = readAt(0.5 - 0.008);
      const motionFar = readAt(0.2);
      audienceForeground.style.background = "linear-gradient(90deg, #ff0000 0 50%, #0000ff 50% 100%)";
      audienceBackground.style.background = "#000000";
      const shatterCut = new Promise(resolve => audienceProgram.addEventListener("paint", resolve, {once:true}));
      transitions.cut();
      await shatterCut;
      const showShatter = transitions.begin({effect:"glass-shatter", durationMs:1000, easing:"linear"});
      audienceForeground.style.background = "#00ff00";
      const shatterPaint = new Promise(resolve => audienceProgram.addEventListener("paint", resolve, {once:true}));
      showShatter();
      await shatterPaint;
      now += 500;
      nextFrame(now);
      const shatter = {red: 0, blue: 0, green: 0};
      for (let gy = 0; gy < 5; gy++) {
        for (let gx = 0; gx < 8; gx++) {
          const sx = Math.round((gx + 0.5) / 8 * (audienceProgram.width - 1));
          const sy = Math.round((gy + 0.5) / 5 * (audienceProgram.height - 1));
          const sample = new Uint8Array(4);
          gl.readPixels(sx, sy, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sample);
          const [r, g, b] = sample;
          if (r > g + 40 && r > b + 40 && r > 120) shatter.red++;
          else if (b > r + 40 && b > g + 40 && b > 120) shatter.blue++;
          else if (g > r + 40 && g > b + 40 && g > 120) shatter.green++;
        }
      }
      audienceForeground.style.background = "linear-gradient(90deg, #ff0000 0 50%, #0000ff 50% 100%)";
      audienceBackground.style.background = "#000000";
      const rippleCut = new Promise(resolve => audienceProgram.addEventListener("paint", resolve, {once:true}));
      transitions.cut();
      await rippleCut;
      const showRipple = transitions.begin({effect:"water-ripple", durationMs:1000, easing:"linear"});
      const ripplePaint = new Promise(resolve => audienceProgram.addEventListener("paint", resolve, {once:true}));
      showRipple();
      await ripplePaint;
      now += 500;
      nextFrame(now);
      const readColumn = (u) => {
        const x = Math.min(audienceProgram.width - 1, Math.max(0, Math.round(audienceProgram.width * u)));
        const blues = [];
        for (let i = 0; i < 8; i++) {
          const y = Math.round((i + 0.5) / 8 * (audienceProgram.height - 1));
          const sample = new Uint8Array(4);
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sample);
          blues.push(sample[2]);
        }
        return blues;
      };
      const rippleNear = readColumn(0.5 - 0.007);
      const rippleFar = readColumn(0.18);
      now += 200;
      nextFrame(now);
      const rippleLater = readColumn(0.5 - 0.007);
      return {
        midpoint: Array.from(pixel),
        red: mask.some((v, i) => i % 4 === 0 && v === 255),
        blue: mask.some((v, i) => i % 4 === 2 && v === 255),
        preserved: mask.every((v, i) => v === frozen[i]),
        motionNear,
        motionFar,
        shatter,
        rippleNear,
        rippleFar,
        rippleLater,
      };
    })()`);
    assert.deepEqual(sampled.midpoint, [255, 0, 0, 255], "Moving red between layers must preserve red throughout the dissolve");
    assert.ok(sampled.red && sampled.blue, "Dissolve midpoint contains both sources");
    assert.ok(sampled.preserved, "Interrupting a dissolve preserves its displayed pixel mask");
    assert.ok(sampled.motionNear[2] > sampled.motionFar[2] + 15, `Motion blur should bleed blue across the edge: near ${sampled.motionNear} far ${sampled.motionFar}`);
    assert.ok(sampled.motionFar[2] < 8, `Motion blur should stay red away from the edge: ${sampled.motionFar}`);
    assert.ok(sampled.shatter.red > 0 && sampled.shatter.blue > 0 && sampled.shatter.green > 0,
      `Glass shatter should keep red and blue shards and open green gaps: ${JSON.stringify(sampled.shatter)}`);
    const rippleSpread = Math.max(...sampled.rippleNear) - Math.min(...sampled.rippleNear);
    const rippleDrift = sampled.rippleNear.reduce((sum, value, index) => sum + Math.abs(value - sampled.rippleLater[index]), 0);
    assert.ok(rippleSpread > 30, `Water ripple should bend the edge: ${sampled.rippleNear.join(",")}`);
    assert.ok(Math.max(...sampled.rippleFar) < 12, `Water ripple should leave the far field red: ${sampled.rippleFar.join(",")}`);
    assert.ok(rippleDrift > 24, `Water ripple should keep moving: ${sampled.rippleLater.join(",")}`);
    window.destroy();
  }
  app.on("window-all-closed", () => {});
  app.whenReady().then(async () => {
    ipcMain.handle("get-live-background-only", () => false);
    const timer = setTimeout(() => { console.error("Audience transition smoke test timed out"); app.exit(1); }, 90000);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ems-audience-transitions-"));
    try {
      execFileSync("ffmpeg", ["-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=24:d=2",
        "-f", "lavfi", "-i", "color=c=yellow:s=320x180:r=24:d=3",
        "-filter_complex", "concat=n=2:v=1:a=0", "-c:v", "libvpx",
        path.join(directory, "moving.webm")]);
      await run(directory);
      const unavailable = new BrowserWindow({ webPreferences: { preload: __filename, webgl: false } });
      const failure = new Promise(resolve => ipcMain.once("audience-output-failed", (_, data) => resolve(data)));
      await unavailable.loadFile(page);
      assert.match((await failure).message, /WebGL/);
      assert(await unavailable.webContents.executeJavaScript("audienceProgram.contains(textCanvas)"));
      unavailable.destroy();
      console.log("Audience WebGL transition pixel checks passed");
    } finally {
      clearTimeout(timer);
      await fs.rm(directory, { recursive: true, force: true });
    }
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}

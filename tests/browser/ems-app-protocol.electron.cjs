const assert = require("node:assert/strict");
const { mkdtempSync } = require("node:fs");
const { readdir, rm, stat, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, net, protocol, session } = require("electron");
const {
  EMS_APP_SCHEME, EMS_APP_SCHEME_PRIVILEGES, appPageUrl, createEmsAppProtocolHandler, installEmsAppProtocol,
} = require("../../src/main-process/app-protocol.mjs");
const {
  clearEmsMediaFileHandlePools, createEmsMediaPathRegistry, createEmsMediaProtocolHandler,
  installEmsMediaProtocol, registerEmsMediaSchemePrivileges,
} = require("../../src/main-process/media-protocol.mjs");
const { toAppLocalUrl } = require("../../src/shared/app-local-url.mjs");

registerEmsMediaSchemePrivileges(protocol, [{
  scheme: EMS_APP_SCHEME, privileges: { ...EMS_APP_SCHEME_PRIVILEGES },
}]);

function silentWav() {
  // One second of mono 8-bit PCM at 8 kHz.
  const wav = Buffer.alloc(44 + 8000, 0x80);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(8000, 40);
  return wav;
}

async function findLargeCacheFiles(dir) {
  const results = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await findLargeCacheFiles(full));
    } else if (entry.name.endsWith("_0")) {
      const info = await stat(full).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (info?.size > 1024) results.push({ path: full, size: info.size });
    }
  }
  return results;
}

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ems-app-electron-"));
  const userDataDir = path.join(tmpDir, "user-data");
  app.setPath("userData", userDataDir);

  await app.whenReady();
  try {
    const pngPath = path.join(tmpDir, "Sunday's #1 pixel 100%.png");
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    await writeFile(pngPath, pngBytes);
    const pngFileUrl = pathToFileURL(pngPath).href;
    const pngAppLocalUrl = toAppLocalUrl(pngFileUrl);

    const nativeFileFetch = (fileUrl, init) => net.fetch(fileUrl, { ...init, bypassCustomProtocolHandlers: true });
    // Exercise Electron's real archive reader without requiring a packaged EMS build.
    const archive = path.join(process.resourcesPath, "default_app.asar");
    const archiveHandler = createEmsAppProtocolHandler({ appRoot: archive, nativeFileFetch });
    const archiveFile = await archiveHandler(new Request(appPageUrl("package.json")));
    assert.equal(archiveFile.status, 200);
    assert.equal(archiveFile.headers.get("last-modified"), require("original-fs").statSync(archive).mtime.toUTCString());
    await archiveFile.json();

    const handler = createEmsAppProtocolHandler({ appRoot: path.join(__dirname, "../.."), nativeFileFetch });
    const wavPath = path.join(tmpDir, "Audio #1 100%.wav");
    await writeFile(wavPath, silentWav());
    const wavUrl = pathToFileURL(wavPath).href + "?v=test";
    let interrupted = false;
    await installEmsAppProtocol(session.defaultSession, request => {
      if (!interrupted && request.url === toAppLocalUrl(wavUrl)) {
        interrupted = true;
        return Response.error();
      }
      return handler(request);
    });
    const registry = createEmsMediaPathRegistry();
    await installEmsMediaProtocol(session.defaultSession, createEmsMediaProtocolHandler({
      accessToken: registry.accessToken, pathForMediaId: registry.pathForId,
    }));
    const deck = path.join(tmpDir, "test.pptx");
    await writeFile(deck, "0123456789");

    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        v8CacheOptions: "bypassHeatCheck",
      },
    });
    const pageUrl = appPageUrl("tests/browser/ems-app-protocol.html", {
      query: { fileUrl: pngFileUrl, localUrl: pngAppLocalUrl, deck: registry.registerPath(deck) },
    });
    await win.loadURL(pageUrl);

    const result = await win.webContents.executeJavaScript(`(async () => {
      const params = new URLSearchParams(location.search);
      const fileUrl = params.get("fileUrl");
      const localUrl = params.get("localUrl");
      const img = new Image();
      img.src = fileUrl;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || 1;
      canvas.height = img.naturalHeight || 1;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const dataUrl = canvas.toDataURL("image/png");
      const rangeRes = await fetch(localUrl, { headers: { Range: "bytes=0-7" } });
      const rangeBytes = (await rangeRes.arrayBuffer()).byteLength;
      const deck = await fetch(params.get("deck"), { headers: { Range: "bytes=2-5" } });
      return {
        deck: [deck.status, deck.headers.get("content-range"), await deck.text()],
        origin: location.origin,
        decoded: img.naturalWidth === 1 && img.naturalHeight === 1,
        attr: img.getAttribute("src"),
        tainted: !dataUrl.startsWith("data:image/png;base64,"),
        rangeStatus: rangeRes.status,
        contentRange: rangeRes.headers.get("content-range"),
        rangeBytes,
      };
    })()`);

    assert.equal(result.origin, "ems-app://app");
    assert.deepEqual(result.deck, [206, "bytes 2-5/10", "2345"]);
    assert.equal(result.decoded, true);
    assert.equal(result.attr, pngFileUrl);
    assert.equal(result.tainted, false);
    assert.equal(result.rangeStatus, 206);
    assert.equal(result.contentRange, `bytes 0-7/${pngBytes.length}`);
    assert.equal(result.rangeBytes, 8);

    // Fail a real Chromium media request before any bytes arrive. A successful
    // retry must reach playback through the app bridge with the revision intact.
    const playback = await win.webContents.executeJavaScript(`(async () => {
      const { waitForLoadedMetadata } = await import("/src/shared/app-media-loading-utils.mjs");
      const audio = new Audio();
      const errors = [];
      audio.addEventListener("error", () => errors.push(audio.error.code));
      audio.src = ${JSON.stringify(wavUrl)};
      await waitForLoadedMetadata(audio);
      await audio.play();
      audio.pause();
      return { errors, src: audio.currentSrc, duration: audio.duration };
    })()`, true);
    assert.equal(interrupted, true);
    assert.deepEqual(playback, { errors: [4], src: wavUrl, duration: 1 });

    // Reload to ensure Chromium persists the V8 code cache entry.
    await win.loadURL(pageUrl);
    win.destroy();
    const cacheDir = path.join(userDataDir, "Code Cache", "js");
    const deadline = Date.now() + 10000;
    let entries = [];
    while (!entries.length && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
      entries = await findLargeCacheFiles(cacheDir);
    }
    assert.ok(entries.length > 0, `Expected >1KB V8 code cache entry in ${cacheDir}, found ${entries.length}`);
    console.log("ems-app protocol electron test passed:", { result, codeCacheEntries: entries.length, maxBytes: Math.max(...entries.map((e) => e.size)) });
  } finally {
    clearEmsMediaFileHandlePools();
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

app.on("window-all-closed", (event) => event.preventDefault());

main()
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });

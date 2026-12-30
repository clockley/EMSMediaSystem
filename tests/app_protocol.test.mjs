import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  appLocalFilePath,
  appPageUrl,
  createEmsAppProtocolHandler,
} from "../src/main-process/app-protocol.mjs";
import { toAppLocalUrl } from "../src/shared/app-local-url.mjs";

function makeNativeFileFetch() {
  return async (fileUrl) => {
    const filePath = fileURLToPath(fileUrl);
    const bytes = await readFile(filePath);
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Last-Modified": new Date().toUTCString(),
      },
    });
  };
}

test("appPageUrl encodes path, query, and hash", () => {
  assert.equal(
    appPageUrl("derived/src/dialogs/help.prod.html", { hash: "getting-started" }),
    "ems-app://app/derived/src/dialogs/help.prod.html#getting-started",
  );
  assert.equal(
    appPageUrl("derived\\src\\dialogs\\copyright.prod.html", { query: { version: "ESV 2016" } }),
    "ems-app://app/derived/src/dialogs/copyright.prod.html?version=ESV+2016",
  );
  assert.equal(
    appPageUrl("/derived/src/control-window/index.prod.html"),
    "ems-app://app/derived/src/control-window/index.prod.html",
  );
});

test("local protocol paths preserve UNC authorities, drive letters and literal URL delimiters", () => {
  for (const source of [String.raw`\\server\share\a #1.png`, String.raw`C:\images\a #1.png`]) {
    assert.equal(appLocalFilePath(toAppLocalUrl(source) + "?v=2#preview", "win32"), source);
  }
  assert.throws(() => appLocalFilePath(toAppLocalUrl("file://server/share/a.png"), "linux"));
});

test("ems-app protocol handler serves app files, enforces security, and supports local Range/HEAD", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ems-app-protocol-test-"));
  t.after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const appRoot = path.join(tmpDir, "app");
  const localFile = path.join(tmpDir, "local data.bin");
  const appFile = path.join(appRoot, "index.html");
  const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");

  await mkdir(appRoot, { recursive: true });
  await writeFile(appFile, "<!doctype html><title>ok</title>");
  await writeFile(localFile, payload);

  const handler = createEmsAppProtocolHandler({
    appRoot,
    nativeFileFetch: makeNativeFileFetch(),
  });

  // App file 200
  const appRes = await handler(new Request("ems-app://app/index.html"));
  assert.equal(appRes.status, 200);
  assert.match(await appRes.text(), /<title>ok<\/title>/);
  assert.ok(appRes.headers.get("last-modified"));

  // Path traversal blocked
  const traversalRes = await handler(new Request("ems-app://app/derived/..%2f..%2f..%2fetc%2fpasswd"));
  assert.equal(traversalRes.status, 403);

  // Wrong host -> 404
  const hostRes = await handler(new Request("ems-app://other/index.html"));
  assert.equal(hostRes.status, 404);

  // POST -> 405
  const postRes = await handler(new Request("ems-app://app/index.html", { method: "POST" }));
  assert.equal(postRes.status, 405);

  // Local Range request -> 206
  const localUrl = toAppLocalUrl(localFile);
  const full = await handler(new Request(localUrl));
  assert.equal(full.headers.get("content-length"), String(payload.length));
  assert.equal(full.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), payload);
  const rangeRes = await handler(new Request(localUrl, { headers: { Range: "bytes=10-19" } }));
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-range"), `bytes 10-19/${payload.length}`);
  assert.equal(rangeRes.headers.get("content-length"), "10");
  assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString(), "abcdefghij");

  // HEAD -> Content-Length
  const headRes = await handler(new Request(localUrl, { method: "HEAD" }));
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-length"), String(payload.length));
  assert.equal(headRes.headers.get("accept-ranges"), "bytes");
  assert.equal(headRes.body, null);
  const pastEnd = await handler(new Request(localUrl, { headers: { Range: "bytes=99-" } }));
  assert.equal(pastEnd.status, 416);
  assert.equal(pastEnd.headers.get("content-range"), `bytes */${payload.length}`);

  // Missing local file -> 404
  const missingLocalUrl = toAppLocalUrl(path.join(tmpDir, "missing.png"));
  const missingFetchRes = await handler(new Request(missingLocalUrl));
  assert.equal(missingFetchRes.status, 404);

  // Missing local file via stat (HEAD / Range) -> 404
  const missingHeadRes = await handler(new Request(missingLocalUrl, { method: "HEAD" }));
  assert.equal(missingHeadRes.status, 404);
  const missingRangeRes = await handler(new Request(missingLocalUrl, { headers: { Range: "bytes=0-1" } }));
  assert.equal(missingRangeRes.status, 404);
});

test("app assets stay inside renderer roots and local media cannot load scripts or documents", async (t) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "ems-app-roots-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  const dir = path.join(appRoot, "renderer");
  await mkdir(dir);
  const other = path.join(appRoot, "outside.html");
  await writeFile(other, "outside");
  await writeFile(path.join(dir, "ok.html"), "page");
  const handler = createEmsAppProtocolHandler({
    appRoot, assetRoots: ["renderer"], nativeFileFetch: makeNativeFileFetch(),
  });
  const url = appPageUrl("renderer/ok.html");
  assert.equal(await (await handler(new Request(url))).text(), "page");
  for (const [name, type] of [["photo.TIFF", "image/tiff"], ["clip.mpg", "video/mpeg"]]) {
    const media = path.join(appRoot, name);
    await writeFile(media, "test");
    const response = await handler(new Request(toAppLocalUrl(media), { method: "HEAD" }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), type);
  }
  assert.equal((await handler(new Request(url, { headers: { Origin: "https://other.example" } }))).status, 403);
  assert.equal((await handler(new Request(appPageUrl("outside.html")))).status, 403);
  for (const init of [{}, { method: "HEAD" }, { headers: { Range: "bytes=0-2" } }]) {
    assert.equal((await handler(new Request(toAppLocalUrl(other), init))).status, 403);
  }
  if (process.platform !== "win32") {
    const link = path.join(dir, "cover.png");
    await symlink(other, link);
    assert.equal((await handler(new Request(appPageUrl("renderer/cover.png")))).status, 403);
    assert.equal((await handler(new Request(toAppLocalUrl(link)))).status, 403);
  }
});

test("aborting a pending native asset load cancels its late response", async (t) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "ems-app-abort-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  await writeFile(path.join(appRoot, "index.html"), "page");
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  let cancelled = false;
  const handler = createEmsAppProtocolHandler({
    appRoot, nativeFileFetch() { started.resolve(); return response.promise; },
  });
  const request = new Request(appPageUrl("index.html"), { signal: controller.signal });
  const pending = handler(request);
  await started.promise;
  controller.abort();
  response.resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  assert.equal((await pending).status, 499);
  assert.equal(cancelled, true);
  assert.equal((await handler(request)).status, 499);
});

test("upstream Last-Modified headers are preserved when present", async (t) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "ems-app-lm-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  await writeFile(path.join(appRoot, "index.html"), "page");
  const stamp = "Wed, 01 Jan 2025 00:00:00 GMT";
  const handler = createEmsAppProtocolHandler({
    appRoot,
    nativeFileFetch: async () => new Response("page", {
      status: 200,
      headers: { "Content-Type": "text/html", "Last-Modified": stamp },
    }),
  });
  const res = await handler(new Request(appPageUrl("index.html")));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("last-modified"), stamp);
});

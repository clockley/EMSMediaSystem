import assert from "node:assert/strict";
import test from "node:test";
import {
  EMS_APP_ORIGIN,
  EMS_APP_SCHEME,
  appCssUrl,
  fromAppLocalUrl,
  installAppLocalUrlBridge,
  isAppLocalUrl,
  toAppLocalUrl,
} from "../src/shared/app-local-url.mjs";
import { mediaAssetUrl } from "../src/shared/app-media-utils.mjs";
import {
  installEmsMediaCrossOriginPolicy,
  registeredMediaIdToEmsMediaUrl,
} from "../src/shared/ems-media-url.mjs";

test("exports expected scheme and origin constants", () => {
  assert.equal(EMS_APP_SCHEME, "ems-app");
  assert.equal(EMS_APP_ORIGIN, "ems-app://app");
});

test("toAppLocalUrl and fromAppLocalUrl round-trip file:// URLs", () => {
  const cases = [
    ["file:///home/a%20b.png?v=1#x", "ems-app://app/__local__/home/a%20b.png?v=1#x"],
    ["file:///C:/x/y.png", "ems-app://app/__local__/C:/x/y.png"],
    ["file://server/share/a.png", "ems-app://app/__unc__/server/share/a.png"],
    ["file://localhost/home/a.png", "ems-app://app/__local__/home/a.png"],
  ];

  for (const [input, expected] of cases) {
    const converted = toAppLocalUrl(input);
    assert.equal(converted, expected, `toAppLocalUrl(${input})`);
    assert.equal(isAppLocalUrl(converted), true);
    assert.equal(toAppLocalUrl(converted), converted, "idempotent");
    const expectedRoundTrip = input.startsWith("file://localhost/")
      ? input.replace("file://localhost/", "file:///")
      : input;
    assert.equal(fromAppLocalUrl(converted), expectedRoundTrip, `fromAppLocalUrl(${converted})`);
  }
});

test("toAppLocalUrl converts native paths", () => {
  assert.equal(
    toAppLocalUrl("/home/a b.png"),
    "ems-app://app/__local__/home/a%20b.png",
  );
  assert.equal(
    toAppLocalUrl("C:\\a\\b c.png"),
    "ems-app://app/__local__/C:/a/b%20c.png",
  );
  assert.equal(
    toAppLocalUrl("\\\\srv\\share\\x.png"),
    "ems-app://app/__unc__/srv/share/x.png",
  );
});

test("slide backgrounds preserve literal filename delimiters and registered URLs", () => {
  assert.equal(
    appCssUrl(mediaAssetUrl("/media/Sunday's #1? 100%.jpg")),
    `url("ems-app://app/__local__/media/Sunday's%20%231%3F%20100%25.jpg")`,
  );
  const registered = "ems-media://host/id/photo%231.png";
  assert.equal(appCssUrl(mediaAssetUrl(registered)), `url("${registered}")`);
});

test("toAppLocalUrl passes through non-local URLs and relative paths", () => {
  const passthrough = [
    "",
    "https://example.com/a.png",
    "http://localhost:8080/x.mp4",
    "ems-media://e0123456789abcdef0123456789abcdef/media_id_0123456789abcdef/clip.mp4",
    "ems-thumbnail://e0123456789abcdef0123456789abcdef/media_id_0123456789abcdef/0.webp",
    "blob:ems-app://app/1234",
    "data:image/png;base64,abc",
    "../x.png",
    "//cdn/x.js",
    "/__local__/already/proxied.png",
    "/__unc__/srv/share/x.png",
  ];
  for (const input of passthrough) {
    assert.equal(toAppLocalUrl(input), input, `passthrough ${input}`);
    assert.equal(fromAppLocalUrl(input), input, `reverse passthrough ${input}`);
  }
  assert.equal(toAppLocalUrl(null), null);
  assert.equal(toAppLocalUrl(undefined), undefined);
  assert.equal(isAppLocalUrl(""), false);
  assert.equal(isAppLocalUrl("file:///a.png"), false);
});

function createFakeDom(protocol = "ems-app:") {
  class Element {
    constructor() {
      this._attrs = new Map();
    }
    setAttribute(name, value) {
      this._attrs.set(String(name).toLowerCase(), String(value));
    }
    getAttribute(name) {
      const k = String(name).toLowerCase();
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    removeAttribute(name) {
      this._attrs.delete(String(name).toLowerCase());
    }
  }
  class HTMLMediaElement extends Element {
    constructor() {
      super();
      this.loads = [];
    }
    get src() {
      return this._attrs.get("src") || "";
    }
    set src(value) {
      this._attrs.set("src", String(value));
      this.loads.push({
        src: this._attrs.get("src"),
        crossorigin: this._attrs.get("crossorigin") ?? null,
      });
    }
    get currentSrc() {
      return this._attrs.get("src") || "";
    }
  }
  class HTMLImageElement extends Element {
    get src() {
      return this._attrs.get("src") || "";
    }
    set src(value) {
      this._attrs.set("src", String(value));
    }
    get currentSrc() {
      return this._attrs.get("src") || "";
    }
  }
  return {
    location: { protocol },
    Element,
    HTMLMediaElement,
    HTMLImageElement,
  };
}

test("installAppLocalUrlBridge is inert off ems-app: unless forced", () => {
  const dom = createFakeDom("file:");
  assert.equal(installAppLocalUrlBridge(dom), false);
  assert.equal(installAppLocalUrlBridge(dom, { force: true }), true);
  assert.equal(installAppLocalUrlBridge(dom, { force: true }), false, "idempotent");
});

test("bridge converts DOM sinks, reverse-maps getters, and composes before cross-origin policy", () => {
  const dom = createFakeDom("ems-app:");
  assert.equal(installAppLocalUrlBridge(dom), true);
  assert.equal(installEmsMediaCrossOriginPolicy(dom), true);

  const img = new dom.HTMLImageElement();
  img.src = "/home/photo one.png";
  assert.equal(img._attrs.get("src"), "ems-app://app/__local__/home/photo%20one.png");
  assert.equal(img.getAttribute("src"), "/home/photo one.png");
  assert.equal(img.src, "file:///home/photo%20one.png");
  assert.equal(img.currentSrc, "file:///home/photo%20one.png");

  const video = new dom.HTMLMediaElement();
  const fileUrl = "file:///home/clip%201.webm";
  video.setAttribute("SRC", fileUrl);
  assert.equal(video._attrs.get("src"), "ems-app://app/__local__/home/clip%201.webm");
  assert.equal(video.getAttribute("src"), fileUrl);
  assert.equal(video.getAttribute("crossorigin"), null);

  const emsUrl = registeredMediaIdToEmsMediaUrl(
    "media_id_0123456789abcdef",
    "clip.mp4",
    "e0123456789abcdef0123456789abcdef",
  );
  video.src = emsUrl;
  assert.deepEqual(video.loads.at(-1), { src: emsUrl, crossorigin: "anonymous" });
  assert.equal(video.getAttribute("src"), emsUrl);

  video.src = fileUrl;
  assert.equal(video.getAttribute("crossorigin"), null);
  assert.deepEqual(video.loads.at(-1), {
    src: "ems-app://app/__local__/home/clip%201.webm",
    crossorigin: null,
  });
});

/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

export const EMS_APP_SCHEME = "ems-app";
export const EMS_APP_ORIGIN = `${EMS_APP_SCHEME}://app`;

const LOCAL_PREFIX = `${EMS_APP_ORIGIN}/__local__`;
const LOCAL_PREFIX_WITH_SLASH = `${LOCAL_PREFIX}/`;
const UNC_PREFIX = `${EMS_APP_ORIGIN}/__unc__/`;

const BRIDGE_SYMBOL = Symbol.for("ems.appLocalUrlBridge");
const URL_ATTRIBUTES = new Set(["src", "poster", "href", "data"]);
const WINDOWS_DRIVE_RE = /^([a-z]:)[\\/]+(.*)$/i;
const WINDOWS_UNC_RE = /^\\\\([^\\/]+)(?:[\\/]+(.*))?$/;
const ACCESSOR_SPECS = [
  ["HTMLImageElement", "src", "src"],
  ["HTMLMediaElement", "src", "src"],
  ["HTMLSourceElement", "src", "src"],
  ["HTMLTrackElement", "src", "src"],
  ["HTMLIFrameElement", "src", "src"],
  ["HTMLEmbedElement", "src", "src"],
  ["HTMLVideoElement", "poster", "poster"],
  ["HTMLObjectElement", "data", "data"],
  ["HTMLLinkElement", "href", "href"],
];
const CURRENT_SRC_TARGETS = ["HTMLImageElement", "HTMLMediaElement"];

function encodePathSegments(rest) {
  if (!rest) return "";
  return rest.split(/[\\/]+/).map(encodeURIComponent).join("/");
}

/**
 * Convert a local `file://` URL or native filesystem path into a same-origin
 * `ems-app://app/` URL so pages served from `ems-app://` can load local assets.
 * Leaves relative paths, remote URLs, `ems-media:`, `ems-thumbnail:`, `blob:`,
 * `data:`, and existing `ems-app:` URLs unchanged.
 */
export function toAppLocalUrl(value) {
  if (typeof value !== "string" || value.length === 0) return value;

  if (/^file:/i.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      return value;
    }
    const tail = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const host = parsed.hostname;
    if (!host || host.toLowerCase() === "localhost") {
      return `${LOCAL_PREFIX}${tail}`;
    }
    return `${UNC_PREFIX}${host}${tail}`;
  }

  const driveMatch = WINDOWS_DRIVE_RE.exec(value);
  if (driveMatch) {
    const drive = driveMatch[1];
    const encodedRest = encodePathSegments(driveMatch[2]);
    return `${LOCAL_PREFIX_WITH_SLASH}${drive}/${encodedRest}`;
  }

  const uncMatch = WINDOWS_UNC_RE.exec(value);
  if (uncMatch) {
    const host = encodeURIComponent(uncMatch[1]);
    const encodedRest = encodePathSegments(uncMatch[2] || "");
    return `${UNC_PREFIX}${host}/${encodedRest}`;
  }

  if (
    value.startsWith("/")
    && !value.startsWith("//")
    && !value.startsWith("/__local__/")
    && !value.startsWith("/__unc__/")
  ) {
    const encoded = value.split("/").map(encodeURIComponent).join("/");
    return `${LOCAL_PREFIX}${encoded}`;
  }

  return value;
}

// encodeURIComponent leaves apostrophes intact. Quote the whole CSS string
// so names like "Sunday's slides" work in every preview and output.
export function appCssUrl(value) {
  return `url(${JSON.stringify(toAppLocalUrl(String(value)))})`;
}

/**
 * Reverse-map an `ems-app://app/__local__/` or `ems-app://app/__unc__/` URL
 * back to its canonical `file://` URL. Other strings are returned unchanged.
 */
export function fromAppLocalUrl(value) {
  if (typeof value !== "string" || value.length === 0) return value;
  const lower = value.slice(0, LOCAL_PREFIX_WITH_SLASH.length).toLowerCase();
  if (lower === LOCAL_PREFIX_WITH_SLASH) {
    return `file://${value.slice(LOCAL_PREFIX.length)}`;
  }
  if (lower.startsWith(UNC_PREFIX)) {
    return `file://${value.slice(UNC_PREFIX.length)}`;
  }
  return value;
}

export function isAppLocalUrl(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  const lower = value.slice(0, LOCAL_PREFIX_WITH_SLASH.length).toLowerCase();
  return lower === LOCAL_PREFIX_WITH_SLASH || lower.startsWith(UNC_PREFIX);
}

/**
 * Patch DOM URL setters and getters on `ems-app:` pages so local `file://`
 * URLs (and native paths) are rewritten to same-origin `ems-app://app/__local__/`
 * URLs transparently while `getAttribute()` and property getters continue to
 * report the original / canonical `file://` value.
 *
 * Must be installed BEFORE `installEmsMediaCrossOriginPolicy`.
 */
export function installAppLocalUrlBridge(globalObject = globalThis, { force = false } = {}) {
  if (!globalObject || globalObject[BRIDGE_SYMBOL]) return false;
  if (!force && globalObject.location?.protocol !== `${EMS_APP_SCHEME}:`) return false;
  const ElementProto = globalObject.Element?.prototype;
  if (!ElementProto) return false;

  const nativeSetAttribute = ElementProto.setAttribute;
  const nativeGetAttribute = ElementProto.getAttribute;
  if (typeof nativeSetAttribute !== "function" || typeof nativeGetAttribute !== "function") {
    return false;
  }

  const originals = new WeakMap();

  const remember = (element, attr, original, converted) => {
    let map = originals.get(element);
    if (original === converted) {
      if (map) {
        map.delete(attr);
        if (map.size === 0) originals.delete(element);
      }
      return;
    }
    if (!map) {
      map = new Map();
      originals.set(element, map);
    }
    map.set(attr, { original, converted });
  };

  Object.defineProperty(ElementProto, "setAttribute", {
    configurable: true,
    writable: true,
    value: function setAttribute(name, value) {
      if (typeof name === "string") {
        const attr = name.toLowerCase();
        if (URL_ATTRIBUTES.has(attr) && typeof value === "string") {
          const converted = toAppLocalUrl(value);
          remember(this, attr, value, converted);
          return nativeSetAttribute.call(this, name, converted);
        }
      }
      return nativeSetAttribute.call(this, name, value);
    },
  });

  Object.defineProperty(ElementProto, "getAttribute", {
    configurable: true,
    writable: true,
    value: function getAttribute(name) {
      const nativeValue = nativeGetAttribute.call(this, name);
      if (typeof name === "string" && typeof nativeValue === "string") {
        const attr = name.toLowerCase();
        if (URL_ATTRIBUTES.has(attr)) {
          const record = originals.get(this)?.get(attr);
          if (record && record.converted === nativeValue) {
            return record.original;
          }
          return fromAppLocalUrl(nativeValue);
        }
      }
      return nativeValue;
    },
  });

  for (const [ctorName, propName, attrName] of ACCESSOR_SPECS) {
    const proto = globalObject[ctorName]?.prototype;
    if (!proto) continue;
    const descriptor = Object.getOwnPropertyDescriptor(proto, propName);
    if (!descriptor?.get || !descriptor?.set) continue;
    Object.defineProperty(proto, propName, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        const value = descriptor.get.call(this);
        return typeof value === "string" ? fromAppLocalUrl(value) : value;
      },
      set(value) {
        if (typeof value === "string") {
          const converted = toAppLocalUrl(value);
          remember(this, attrName, value, converted);
          descriptor.set.call(this, converted);
          return;
        }
        descriptor.set.call(this, value);
      },
    });
  }

  for (const ctorName of CURRENT_SRC_TARGETS) {
    const proto = globalObject[ctorName]?.prototype;
    if (!proto) continue;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "currentSrc");
    if (!descriptor?.get) continue;
    Object.defineProperty(proto, "currentSrc", {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        const value = descriptor.get.call(this);
        return typeof value === "string" ? fromAppLocalUrl(value) : value;
      },
    });
  }

  globalObject[BRIDGE_SYMBOL] = true;
  return true;
}

// jsQR 1.4.0 is bundled locally under its Apache-2.0 license.
importScripts("./vendor/jsqr-1.4.0/jsQR.js");

self.onmessage = ({ data: frame }) => {
  const result = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: "dontInvert" });
  self.postMessage(result?.data || "");
};

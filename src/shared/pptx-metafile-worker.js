import { convertMetafile } from "emf-converter";

self.onmessage = async ({data: {bytes, width, height}}) => {
  try {
    const converted = await convertMetafile(bytes, width > 0
      ? {maxWidth: width, maxHeight: height, dpiScale: 1, gdiAntialias: true}
      : undefined);
    if (!converted?.data?.byteLength) {
      self.postMessage({bytes: null});
      return;
    }
    const raw = converted.data;
    const owned = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
      ? raw.buffer
      : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    self.postMessage({bytes: owned, mimeType: converted.mimeType || "image/png"}, [owned]);
  } catch (error) {
    self.postMessage({error: String(error)});
  }
};

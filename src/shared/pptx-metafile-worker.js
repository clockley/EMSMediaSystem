import { convertMetafileToDataUrl } from "emf-converter";

self.onmessage = async ({data: {bytes, width, height}}) => {
  try {
    const url = await convertMetafileToDataUrl(bytes, width > 0
      ? {maxWidth: width, maxHeight: height, dpiScale: 1, gdiAntialias: true}
      : undefined);
    self.postMessage({url});
  } catch (error) {
    self.postMessage({error: String(error)});
  }
};

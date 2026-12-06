import { PptxHandler } from "ooxml-core/pptx";
import { parseThumbnailSlide, thumbnailLoadOptions } from "./pptx-thumbnail-parser.mjs";

let handler;
const blobUrls = [];

function rangeArchive({parts, byteLength, port}) {
  const pending = new Map();
  let nextId = 0;
  port.onmessage = ({data: {id, bytes, error}}) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(bytes);
  };
  return {
    parts, byteLength,
    read(name) {
      const id = nextId++;
      const request = Promise.withResolvers();
      pending.set(id, request);
      port.postMessage({id, name});
      return request.promise;
    },
  };
}

self.onmessage = async ({data}) => {
  try {
    if (data.type === "open") {
      handler = new PptxHandler();
      const options = data.port ? {...thumbnailLoadOptions, rangeArchive: rangeArchive(data)} : thumbnailLoadOptions;
      await handler.load(data.bytes ?? Uint8Array.of(80, 75, 3, 4).buffer, options);
      self.postMessage({ready: true});
    } else {
      const loaded = await parseThumbnailSlide(handler, data.index, blobUrls, data.width);
      self.postMessage({loaded});
    }
  } catch (error) {
    self.postMessage({error: String(error)});
  }
};

import { PptxHandler } from "ooxml-core/pptx";
import { parseDeckSlide, playbackLoadOptions, thumbnailLoadOptions } from "./pptx-slide-parser.mjs";

let handler;
let documentError;
const blobUrls = [];

function readPlaybackEntry(entry, alreadyRead, limits) {
  // TIFF and metafile conversion can silently return an unusable image in a
  // worker. Retry in the viewer only if the parser actually reads such a part.
  if (/\.(?:tiff?|[ew]mf)$/i.test(entry.name)) {
    documentError = new Error("PowerPoint image needs a document: " + entry.name);
    throw documentError;
  }
  return playbackLoadOptions.readSelectedEntry(entry, alreadyRead, limits);
}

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
      const options = { ...(data.purpose === "playback" ? playbackLoadOptions : thumbnailLoadOptions) };
      if (data.purpose === "playback") options.readSelectedEntry = readPlaybackEntry;
      if (data.port) options.rangeArchive = rangeArchive(data);
      await handler.load(data.bytes ?? Uint8Array.of(80, 75, 3, 4).buffer, options);
      if (documentError) throw documentError;
      self.postMessage({ready: true});
    } else {
      const loaded = await parseDeckSlide(handler, data.index, blobUrls, data.width);
      if (documentError) throw documentError;
      self.postMessage({loaded});
    }
  } catch (error) {
    self.postMessage({error: String(error)});
  }
};

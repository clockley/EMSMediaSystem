import { isDeferredPowerPointUrlSource, nativePowerPointRangeDescriptor } from "./pptx-range-reader.mjs";

const WORKER_TIMEOUT_MS = 30_000;
const workerKey = Symbol.for("ems.pptx.slideWorker");

function connect(onFailure) {
  // Playback frames are short lived. The containing renderer owns the worker.
  const owner = globalThis.parent ?? globalThis;
  let shared = owner[workerKey];
  if (!shared) {
    const url = owner === globalThis ? "pptx-slide-parser-worker.min.js" : new URL("pptx-slide-parser-worker.min.js", document.baseURI);
    shared = new owner.Object();
    shared.worker = new owner.Worker(url, {name: "ems-pptx-slide-parser", type: "module"});
    shared.clients = new owner.Set();
    owner[workerKey] = shared;
  }
  const {worker} = shared;
  const {port1: port, port2} = new MessageChannel();
  const pending = new Map();
  let nextId = 0;
  let failure;
  let closed = false;
  function fail(error) {
    failure ??= error;
    onFailure?.();
    for (const reply of pending.values()) reply.reject(failure);
  }
  function retireWorker(error) {
    if (owner[workerKey] === shared) delete owner[workerKey];
    for (const reject of shared.clients) reject(error);
  }
  function crash(event) {
    retireWorker(new Error(event.message || "Slide parser worker failed"));
  }
  port.onmessage = ({data}) => {
    const reply = pending.get(data.id);
    if (data.prepared) { reply?.prepared?.(); return; }
    if (data.error) reply?.reject(new Error(data.error));
    else reply?.resolve(data);
  };
  port.onmessageerror = () => fail(new Error("Invalid slide parser worker reply"));
  function dispose(reason = new Error("Slide parser worker closed")) {
    if (closed) return;
    closed = true;
    shared.clients.delete(fail);
    fail(reason);
    // Closing the port also notifies its peer if posting the close message fails.
    try { port.postMessage({type: "close"}); }
    finally {
      port.close();
      worker.removeEventListener("error", crash);
      globalThis.removeEventListener?.("pagehide", onHide);
      if (!shared.clients.size && owner[workerKey] !== shared) worker.terminate();
    }
  }
  function onHide() { dispose(new DOMException("Slide frame closed", "AbortError")); }
  port.addEventListener("close", () => dispose());
  try {
    worker.postMessage({port: port2}, [port2]);
  } catch (error) {
    port2.close();
    if (!shared.clients.size && owner[workerKey] === shared) delete owner[workerKey];
    dispose(error);
    throw error;
  }
  shared.clients.add(fail);
  worker.addEventListener("error", crash);
  globalThis.addEventListener?.("pagehide", onHide, {once: true});
  return {
    dispose,
    notify(message) { if (!failure) port.postMessage(message); },
    async request(message, transfer = [], prepared) {
      if (failure) throw failure;
      const id = ++nextId;
      const reply = Promise.withResolvers();
      reply.prepared = prepared;
      pending.set(id, reply);
      const timer = setTimeout(() => {
        // Future decks can recover even if another deck still leases this worker's URLs.
        retireWorker(new DOMException("Slide parser worker timed out", "TimeoutError"));
      }, WORKER_TIMEOUT_MS);
      try {
        port.postMessage({...message, id}, transfer);
        return await reply.promise;
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
  };
}

export function documentSlideAssets({warm = false, signal} = {}) {
  let client;
  let unavailable = false;
  let closed;
  function dispose() {
    if (closed) return;
    closed = new DOMException("Slide document closed", "AbortError");
    signal?.removeEventListener("abort", dispose);
    client?.dispose(closed);
  }
  if (signal?.aborted) dispose();
  else signal?.addEventListener("abort", dispose, {once: true});
  // Overlap worker startup with reading the opening slide and its relationships.
  if (!closed && warm && typeof Worker === "function") {
    try { client = connect(); }
    catch { unavailable = true; }
  }
  async function request(message) {
    if (closed) throw closed;
    if (unavailable || typeof Worker !== "function") return;
    try {
      client ??= connect();
      const result = await client.request(message);
      if (closed) throw closed;
      return result;
    } catch (error) {
      if (closed || error?.name === "AbortError") throw closed ?? error;
      // Previously published images remain live until the document releases them.
      unavailable = true;
    }
  }
  return {
    options: {
      async renderPicture(bytes, mime, width, height) {
        // Keep the source intact for the document fallback on worker failure.
        return (await request({type: "picture", bytes, mime, width, height}))?.url;
      },
      async loadFontFields(source, guid) {
        return (await request({type: "font", source, guid}))?.fields;
      },
    },
    dispose,
  };
}

export function openSlideWorker(bytes, archive, purpose, metafilePreviewSize, initialSlide) {
  let initialBytes = bytes;
  bytes = undefined;
  const reads = new AbortController();
  let port;
  const client = connect(closeReader);
  let delivered = false;
  function closeReader() {
    reads.abort();
    initialBytes = undefined;
    archive = undefined;
    port?.close();
    port = undefined;
  }
  async function open() {
    let result;
    const message = {
      type: "open",
      purpose,
      ...(metafilePreviewSize && {metafilePreviewSize}),
      ...(Number.isInteger(initialSlide) && {initialSlide}),
    };
    const native = archive && nativePowerPointRangeDescriptor(archive);
    if (isDeferredPowerPointUrlSource(archive)) {
      result = await client.request({...message, url: archive.emsMediaUrl});
    } else if (native) {
      result = await client.request({
        ...message,
        url: native.url,
        version: native.version,
        parts: native.parts,
        byteLength: native.byteLength,
      });
    } else if (archive) {
      const channel = new MessageChannel();
      port = channel.port1;
      port.addEventListener("close", closeReader, {once: true});
      port.onmessage = async ({data: {id, name}}) => {
        try {
          let bytes;
          if (archive.readForTransfer) {
            bytes = await archive.readForTransfer(name, reads.signal);
          } else {
            // Other providers may share their cached buffer with the viewer.
            const part = await archive.read(name);
            if (!port) return;
            bytes = ArrayBuffer.isView(part)
              ? new Uint8Array(part.buffer, part.byteOffset, part.byteLength).slice()
              : new Uint8Array(part.slice(0));
          }
          if (!port) return;
          archive.check?.();
          port.postMessage({id, bytes}, [bytes.buffer]);
        } catch (error) {
          port?.postMessage({id, error: String(error), aborted: error?.name === "AbortError"});
        }
      };
      result = await client.request({...message, parts: archive.parts, byteLength: archive.byteLength, port: channel.port2}, [channel.port2]);
    } else {
      const payloadBytes = initialBytes;
      initialBytes = undefined;
      result = await client.request({...message, bytes: payloadBytes});
    }
    if (!result?.ready) throw new Error("Slide parser worker failed to open");
    return result;
  }
  const ready = open();
  const dispose = client.dispose;
  ready.catch(dispose);
  return {
    ready,
    async parse(index, width, prepared, priority) {
      await ready;
      const {loaded} = await client.request({type: "parse", index, width, ...(priority && {priority})}, [], prepared);
      if (!loaded?.slide) throw new Error("Invalid slide parser worker reply");
      delivered = true;
      return loaded;
    },
    promote(index, width, priority) {
      // A foreground reader can arrive while parse() is still waiting for open.
      ready.then(() => client.notify({type: "promote", index, width, priority}), () => {});
    },
    retire() { if (!delivered) dispose(); },
    dispose,
  };
}

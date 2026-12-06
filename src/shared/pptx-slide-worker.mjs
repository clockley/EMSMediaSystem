const WORKER_TIMEOUT_MS = 30_000;

// One worker per busy deck. Send its archive once and keep its object URLs
// alive until the frame releases the last paint/mount lease.
export function openSlideWorker(bytes, archive, purpose) {
  const worker = new Worker("pptx-slide-parser-worker.min.js", {
    name: purpose === "playback" ? "ems-pptx-playback-parser" : "ems-pptx-slide-parser",
  });
  let active;
  let failure;
  let port;
  let delivered = false;
  let disposed = false;
  function dispose(reason) {
    if (disposed) return;
    disposed = true;
    port?.close();
    worker.terminate();
    active?.reject(reason);
  }
  worker.onmessage = ({data}) => {
    if (data?.error) fail(new Error(data.error));
    else active?.resolve(data);
  };
  function fail(error) {
    failure ??= error;
    port?.close();
    active?.reject(failure);
  }
  worker.onerror = event => fail(new Error(event.message || "Slide parser worker failed"));
  worker.onmessageerror = () => fail(new Error("Invalid slide parser worker reply"));

  async function request(message, transfer = []) {
    if (failure) throw failure;
    if (disposed) throw new Error("Slide parser worker closed");
    const reply = Promise.withResolvers();
    active = reply;
    const timer = setTimeout(() => fail(new Error("Slide parser worker timed out")), WORKER_TIMEOUT_MS);
    try {
      worker.postMessage(message, transfer);
      return await reply.promise;
    } finally {
      clearTimeout(timer);
      active = undefined;
    }
  }

  async function open() {
    let result;
    if (archive) {
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = async ({data: {id, name}}) => {
        try {
          if (disposed || failure) return;
          const part = await archive.read(name);
          if (disposed || failure) return;
          // Range readers cache views, sometimes into a shared ZIP tail.
          const copy = new Uint8Array(part);
          port.postMessage({id, bytes: copy}, [copy.buffer]);
        } catch (error) {
          if (!disposed && !failure) port.postMessage({id, error: String(error)});
        }
      };
      result = await request({type: "open", purpose, parts: archive.parts, byteLength: archive.byteLength, port: channel.port2}, [channel.port2]);
    } else {
      result = await request({type: "open", purpose, bytes});
    }
    if (!result?.ready) throw new Error("Slide parser worker failed to open");
  }
  const ready = open();
  bytes = undefined;
  ready.catch(dispose);
  return {
    ready,
    async parse(index, width) {
      await ready;
      const {loaded} = await request({type: "parse", index, width});
      if (!loaded?.slide) throw new Error("Invalid slide parser worker reply");
      delivered = true;
      return loaded;
    },
    retire() {
      // Mounted slides may still reference URLs created by this worker.
      if (!delivered) dispose();
    },
    dispose,
  };
}

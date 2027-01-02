// Cache completed binary PNG buffers (or legacy data URLs in mock tests).
// Each render size has distinct pixels.
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;

function cachedEntryBytes(entry) {
  if (entry instanceof Uint8Array) return entry.byteLength;
  if (entry?.bytes instanceof Uint8Array) return entry.bytes.byteLength;
  return typeof entry === "string" ? entry.length * 2 : 0;
}

function materializeMetafileUrl(entry, owner) {
  if (entry === null || typeof entry === "string") return entry;
  const {bytes, mimeType = "image/png"} = entry;
  if (typeof owner?.createUrl === "function") return owner.createUrl(bytes, mimeType);
  return URL.createObjectURL(new Blob([bytes], {type: mimeType}));
}

function resolveMetafile(job, entry) {
  // URL creation can fail even when the worker produced valid PNG bytes.
  try { job.resolve(materializeMetafileUrl(entry, job.owner)); }
  catch (error) { job.reject(error); }
}

// A slot owns exactly one synchronous replay. Terminating a busy slot cancels
// that replay without disturbing the other deck sessions using this pool.
export class MetafilePool {
  constructor(limit = 2, createWorker = index => new Worker("pptx-metafile-worker.min.js", {
    type: "module", name: "ems-pptx-metafile-" + index,
  })) {
    this.slots = Array.from({length: limit}, (_, index) => ({index}));
    this.createWorker = createWorker;
    this.queue = [];
    this.completed = new Map();
    this.cacheBytes = 0;
  }

  render(bytes, width, height, owner) {
    owner.signal.throwIfAborted();
    const result = Promise.withResolvers();
    const job = {bytes, width, height, owner, ...result};
    const abort = () => {
      const index = this.queue.indexOf(job);
      if (index >= 0) {
        this.queue.splice(index, 1);
        job.reject(owner.signal.reason);
      } else if (job.hashing) {
        // WebCrypto cannot cancel a digest. Release the caller immediately,
        // but keep the slot occupied until its native work actually finishes.
        job.reject(owner.signal.reason);
      } else if (job.slot) {
        this.finish(job.slot, job, {error: owner.signal.reason});
      }
    };
    job.detach = () => owner.signal.removeEventListener("abort", abort);
    owner.signal.addEventListener("abort", abort, {once: true});
    this.queue.push(job);
    this.pump();
    return result.promise;
  }

  pump() {
    for (const slot of this.slots) {
      if (slot.job || !this.queue.length) continue;
      // Read current priorities at dispatch so a visible subscriber can promote a prefetch.
      let next = 0;
      for (let i = 1; i < this.queue.length; i++) {
        if (this.queue[i].owner.priority > this.queue[next].owner.priority) next = i;
      }
      const [job] = this.queue.splice(next, 1);
      slot.job = job;
      job.slot = slot;
      void this.run(slot, job);
    }
  }

  async run(slot, job) {
    try {
      // Hash and transfer the same private snapshot. A caller may reuse or
      // detach its buffer while the digest is pending.
      const bytes = job.bytes instanceof ArrayBuffer ? job.bytes.slice(0) : new Uint8Array(job.bytes).buffer;
      job.bytes = undefined;
      if (bytes.byteLength <= MAX_CACHE_BYTES) {
        job.hashing = true;
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        job.owner.signal.throwIfAborted();
        job.hashing = false;
        job.key = JSON.stringify([Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""), job.width, job.height]);
        const cached = this.completed.get(job.key);
        if (cached !== undefined) {
          this.completed.delete(job.key);
          this.completed.set(job.key, cached);
          this.finish(slot, job, {cached});
          return;
        }
      }
      const worker = slot.worker ??= this.createWorker(slot.index);
      worker.onmessage = ({data}) => {
        if (data?.bytes instanceof ArrayBuffer || ArrayBuffer.isView(data?.bytes)) {
          const png = ArrayBuffer.isView(data.bytes)
            ? new Uint8Array(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength)
            : new Uint8Array(data.bytes);
          this.finish(slot, job, {entry: {bytes: png, mimeType: data.mimeType || "image/png"}});
        } else if (data && "bytes" in data && data.bytes === null) {
          this.finish(slot, job, {url: null});
        } else if (typeof data?.url === "string" || data?.url === null) {
          this.finish(slot, job, {url: data.url});
        } else {
          this.finish(slot, job, {error: new Error(data?.error || "Invalid metafile worker reply")});
        }
      };
      worker.onerror = event => {
        // The parser handles this job's fallback. Do not bubble the nested
        // worker error to clients of the shared parser worker.
        event.preventDefault();
        this.finish(slot, job, {error: new Error(event.message || "Metafile worker failed")});
      };
      worker.onmessageerror = () => this.finish(slot, job, {error: new Error("Invalid metafile worker reply")});
      job.timer = setTimeout(() => this.finish(slot, job, {error: new Error("Metafile replay timed out")}), 25_000);
      worker.postMessage({bytes, width: job.width, height: job.height}, [bytes]);
    } catch (error) {
      this.finish(slot, job, {error});
    }
  }

  finish(slot, job, result) {
    if (slot.job !== job) return;
    clearTimeout(job.timer);
    job.detach();
    slot.job = job.slot = undefined;
    if (slot.worker) {
      slot.worker.onmessage = slot.worker.onerror = slot.worker.onmessageerror = null;
      if ("error" in result && !job.hashing) {
        slot.worker.terminate();
        slot.worker = undefined;
      }
    }
    if ("error" in result) job.reject(result.error);
    else if ("cached" in result) {
      resolveMetafile(job, result.cached);
    } else if ("entry" in result) {
      const {entry} = result;
      const size = cachedEntryBytes(entry);
      if (job.key && !this.completed.has(job.key) && size > 0 && size <= MAX_CACHE_BYTES) {
        this.completed.set(job.key, entry);
        this.cacheBytes += size;
        while (this.cacheBytes > MAX_CACHE_BYTES || this.completed.size > MAX_CACHE_ENTRIES) {
          const oldest = this.completed.keys().next().value;
          this.cacheBytes -= cachedEntryBytes(this.completed.get(oldest));
          this.completed.delete(oldest);
        }
      }
      resolveMetafile(job, entry);
    } else {
      const {url} = result;
      // A concurrent miss may already have published this exact rendering.
      if (job.key && !this.completed.has(job.key) && url?.startsWith("data:image/png;") && url.length * 2 <= MAX_CACHE_BYTES) {
        this.completed.set(job.key, url);
        this.cacheBytes += url.length * 2;
        while (this.cacheBytes > MAX_CACHE_BYTES || this.completed.size > MAX_CACHE_ENTRIES) {
          const oldest = this.completed.keys().next().value;
          this.cacheBytes -= cachedEntryBytes(this.completed.get(oldest));
          this.completed.delete(oldest);
        }
      }
      job.resolve(url);
    }
    queueMicrotask(() => this.pump());
  }
}

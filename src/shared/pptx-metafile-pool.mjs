// A slot owns exactly one synchronous replay. Terminating a busy slot cancels
// that replay without disturbing the other deck sessions using this pool.
export class MetafilePool {
  constructor(limit = 2, createWorker = index => new Worker("pptx-metafile-worker.min.js", {
    type: "module", name: "ems-pptx-metafile-" + index,
  })) {
    this.slots = Array.from({length: limit}, (_, index) => ({index}));
    this.createWorker = createWorker;
    this.queue = [];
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
      try {
        const worker = slot.worker ??= this.createWorker(slot.index);
        worker.onmessage = ({data}) => {
          if (typeof data?.url === "string" || data?.url === null) this.finish(slot, job, {url: data.url});
          else this.finish(slot, job, {error: new Error(data?.error || "Invalid metafile worker reply")});
        };
        worker.onerror = event => {
          // The parser handles this job's fallback. Do not bubble the nested
          // worker error to clients of the shared parser worker.
          event.preventDefault();
          this.finish(slot, job, {error: new Error(event.message || "Metafile worker failed")});
        };
        worker.onmessageerror = () => this.finish(slot, job, {error: new Error("Invalid metafile worker reply")});
        job.timer = setTimeout(() => this.finish(slot, job, {error: new Error("Metafile replay timed out")}), 25_000);
        // The ZIP reader can return a view into its cache. Transfer a job-owned buffer.
        const copy = job.bytes instanceof ArrayBuffer ? job.bytes.slice(0) : new Uint8Array(job.bytes).buffer;
        worker.postMessage({bytes: copy, width: job.width, height: job.height}, [copy]);
        job.bytes = undefined;
      } catch (error) {
        this.finish(slot, job, {error});
      }
    }
  }

  finish(slot, job, result) {
    if (slot.job !== job) return;
    clearTimeout(job.timer);
    job.detach();
    slot.job = job.slot = undefined;
    if (slot.worker) {
      slot.worker.onmessage = slot.worker.onerror = slot.worker.onmessageerror = null;
      if ("error" in result) {
        slot.worker.terminate();
        slot.worker = undefined;
      }
    }
    if ("error" in result) job.reject(result.error);
    else job.resolve(result.url);
    queueMicrotask(() => this.pump());
  }
}

import { fetchPowerPointBytes, isEmsMediaUrl } from "./ems-media-url.mjs";

// The ZIP end record can be followed by a 65,535-byte comment.
const TAIL_BYTES = 22 + 65535;
// Read large members straight into a transferable response buffer.
const DIRECT_TRANSFER_BYTES = 256 * 1024;
const CACHE_BYTES = 16 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const viewOf = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function endRecord(tail, size) {
  const view = viewOf(tail);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) !== 0x06054b50 || i + 22 + view.getUint16(i + 20, true) !== tail.length) continue;
    const count = view.getUint16(i + 10, true);
    const length = view.getUint32(i + 12, true);
    const start = view.getUint32(i + 16, true);
    // Delegate ZIP64, split archives, and unusual container layouts to JSZip.
    if (view.getUint32(i + 4, true) || view.getUint16(i + 8, true) !== count ||
        count === 65535 || !count || length < count * 46 || length > 8 * 1024 * 1024 || start + length !== size - tail.length + i) return;
    return { start, length, count };
  }
}

function indexDirectory(bytes, directory) {
  const view = viewOf(bytes);
  const parts = new Map();
  let at = 0;
  while (at < bytes.length && parts.size < directory.count) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return;
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const next = at + 46 + nameLength + extraLength + view.getUint16(at + 32, true);
    if (!nameLength || next > bytes.length) return;
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const offset = view.getUint32(at + 42, true);
    // ZIP64 and Unicode path overrides use metadata beyond the classic fields.
    for (let i = at + 46 + nameLength, end = i + extraLength; i < end;) {
      if (i + 4 > end) return;
      const tag = view.getUint16(i, true);
      if (tag === 1 || tag === 0x7075) return;
      i += 4 + view.getUint16(i + 2, true);
      if (i > end) return;
    }
    if (view.getUint16(at + 34, true) || (flags & ~0x080e) ||
        (method !== 0 && method !== 8) || size === 0xffffffff ||
        (method === 0 && compressed !== size) || offset + 30 + nameLength + compressed > directory.start) return;
    const nameBytes = bytes.subarray(at + 46, at + 46 + nameLength);
    if (!(flags & 0x0800) && nameBytes.some(byte => byte >= 128)) return;
    const name = decoder.decode(nameBytes);
    if (name.startsWith("/") || name.split("/").includes(".") || name.includes("//")) return;
    if (parts.has(name)) throw new Error("Duplicate PowerPoint ZIP entry");
    const attributes = view.getUint32(at + 38, true);
    if (((attributes & 16) || ((attributes >>> 16) & 0xf000) === 0x4000) && !name.endsWith("/")) return;
    parts.set(name, { name, nameLength, offset, flags, method, compressed, size, crc: view.getUint32(at + 16, true) });
    at = next;
  }
  if (at !== bytes.length || parts.size !== directory.count) return;
  const ordered = [...parts.values()].sort((a, b) => a.offset - b.offset);
  if (ordered[0].offset !== 0) return;
  for (let i = 0; i < ordered.length; i++) {
    const part = ordered[i];
    part.end = ordered[i + 1]?.offset ?? directory.start;
    if (part.offset + 30 + part.nameLength + part.compressed > part.end) return;
  }
  return parts;
}

function contentRange(response) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range"));
  if (!match) throw new Error("Invalid PowerPoint range response");
  const [start, end, size] = match.slice(1).map(Number);
  if (![start, end, size].every(Number.isSafeInteger) || start > end || end >= size) throw new Error("Invalid PowerPoint range bounds");
  return { start, end, size };
}

// A rejected response still owns an unread file stream.
async function checkedRange(response, expected) {
  try {
    if (expected && (response.status !== 206 || response.headers.get("etag") !== expected.version)) {
      throw new Error("Presentation changed during playback");
    }
    if (response.status !== 206) throw new Error(`Presentation could not be read (HTTP ${response.status})`);
    const bounds = contentRange(response);
    if (expected) {
      if (bounds.start !== expected.first || bounds.end !== expected.last || bounds.size !== expected.size) {
        throw new Error("Invalid PowerPoint entry range");
      }
    } else if (bounds.start !== Math.max(0, bounds.size - TAIL_BYTES) || bounds.end !== bounds.size - 1) {
      throw new Error("Invalid PowerPoint ZIP tail");
    }
    return bounds;
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
}

export async function openPowerPointSource(urlPromise, signal) {
  const url = await urlPromise;
  signal?.throwIfAborted();
  if (!isEmsMediaUrl(url)) throw new Error("Presentation could not be located");
  // Legacy .ppt uses an OLE container and must reach the package as a complete file.
  if (!/\.pptx$/i.test(new URL(url).pathname)) return fetchPowerPointBytes(url, signal);
  const request = (range, readSignal = signal) => fetch(url, { signal: readSignal, cache: "no-store", headers: { Range: range } });
  const response = await request("bytes=-" + TAIL_BYTES);
  if (response.status === 200) return response.arrayBuffer();
  const {start, size} = await checkedRange(response);
  const version = response.headers.get("etag");
  const tail = new Uint8Array(await response.arrayBuffer());
  if (tail.length !== size - start) throw new Error("Truncated PowerPoint ZIP tail");
  if (!start) return tail.buffer;
  const full = () => fetchPowerPointBytes(url, signal, version);
  const directory = endRecord(tail, size);
  if (!version || !directory) return full();

  async function range(first, last, readSignal = signal) {
    readSignal?.throwIfAborted();
    if (first >= start && last < size) return tail.subarray(first - start, last - start + 1);
    const res = await request(`bytes=${first}-${last}`, readSignal);
    await checkedRange(res, {first, last, size, version});
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length !== last - first + 1) throw new Error("Incomplete PowerPoint entry");
    return bytes;
  }
  const directoryBytes = await range(directory.start, directory.start + directory.length - 1);
  const parts = indexDirectory(directoryBytes, directory);
  if (!parts) return full();

  async function readPart(part, direct = false, readSignal = signal) {
    // The local header may contain a different extra field from the directory.
    const headerLength = 30 + part.nameLength;
    const initial = await range(part.offset, part.offset + headerLength + (direct ? 0 : part.compressed) - 1, readSignal);
    const header = viewOf(initial);
    if (header.getUint32(0, true) !== 0x04034b50 || header.getUint16(6, true) !== part.flags ||
        header.getUint16(8, true) !== part.method || header.getUint16(26, true) !== part.nameLength ||
        decoder.decode(initial.subarray(30, headerLength)) !== part.name) throw new Error("PowerPoint ZIP headers disagree");
    const localCompressed = header.getUint32(18, true);
    const localSize = header.getUint32(22, true);
    if (!(part.flags & 8) && (header.getUint32(14, true) !== part.crc ||
        (localCompressed !== 0xffffffff && localCompressed !== part.compressed) ||
        (localSize !== 0xffffffff && localSize !== part.size))) {
      throw new Error("PowerPoint ZIP headers disagree");
    }
    const extra = header.getUint16(28, true);
    const first = part.offset + headerLength + extra;
    if (first + part.compressed > part.end) throw new Error("Invalid PowerPoint entry length");
    if (direct) {
      if (failure) throw failure;
      return range(first, first + part.compressed - 1, readSignal);
    }
    if (!extra || !part.compressed) return initial.subarray(headerLength);
    const prefix = initial.subarray(headerLength + extra);
    if (!prefix.length) return range(first, first + part.compressed - 1);
    const bytes = new Uint8Array(part.compressed);
    bytes.set(prefix);
    bytes.set(await range(first + prefix.length, first + bytes.length - 1), prefix.length);
    return bytes;
  }

  const pending = new Map();
  const cache = new Map();
  let cachedBytes = 0;
  let failure;
  function fail(error) {
    cache.clear();
    cachedBytes = 0;
    failure ??= error;
    throw failure;
  }
  return {
    parts, byteLength: size, url, version,
    check() {
      signal?.throwIfAborted();
      if (failure) throw failure;
    },
    async readForTransfer(name, workerSignal) {
      this.check();
      workerSignal?.throwIfAborted();
      const part = parts.get(name);
      // A member this large cannot be backed by the shared ZIP tail.
      if (part?.compressed >= DIRECT_TRANSFER_BYTES) {
        try {
          const readSignal = signal && workerSignal ? AbortSignal.any([signal, workerSignal]) : signal ?? workerSignal;
          const owned = await readPart(part, true, readSignal);
          workerSignal?.throwIfAborted();
          this.check();
          return owned;
        } catch (error) {
          // Cancelling one worker must leave the shared viewer archive usable.
          if (workerSignal?.aborted && (error === workerSignal.reason || error?.name === "AbortError")) throw error;
          fail(error);
        }
      }
      const bytes = await this.read(name);
      this.check();
      workerSignal?.throwIfAborted();
      return bytes.slice();
    },
    read(name) {
      this.check();
      const cached = cache.get(name);
      if (cached) {
        cache.delete(name);
        cache.set(name, cached);
        return Promise.resolve(cached);
      }
      if (pending.has(name)) return pending.get(name);
      const read = readPart(parts.get(name)).then(bytes => {
        // A different request may have detected replacement while this one was pending.
        this.check();
        const size = bytes.buffer.byteLength;
        if (size <= CACHE_BYTES) {
          while (cachedBytes + size > CACHE_BYTES || cache.size >= 512) {
            const oldest = cache.keys().next().value;
            cachedBytes -= cache.get(oldest).buffer.byteLength;
            cache.delete(oldest);
          }
          cache.set(name, bytes);
          cachedBytes += size;
        }
        return bytes;
      }).catch(fail).finally(() => pending.delete(name));
      pending.set(name, read);
      return read;
    },
  };
}

export function samePowerPointSource(previous, current) {
  if (!previous || !current || previous.byteLength !== current.byteLength) return false;
  if (previous.read || current.read) {
    if (!previous.read || !current.read || previous.url !== current.url || previous.version !== current.version) return false;
    try { previous.check(); current.check(); return true; }
    catch { return false; }
  }
  const a = new Uint8Array(previous);
  const b = new Uint8Array(current);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

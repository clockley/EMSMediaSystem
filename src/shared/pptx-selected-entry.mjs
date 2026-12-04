import { Inflate } from "fflate";

// Only do bounded synchronous work in the playback renderer. Larger members
// keep the package's yielding stream reader.
const MAX_STORED_BYTES = 16 * 1024 * 1024;
const MAX_DEFLATE_INPUT = 64 * 1024;
const MAX_DEFLATE_OUTPUT = 1024 * 1024;

// Called by ooxml-core after archive validation, when a selected part is read.
// JSZip has already located its compressed bytes, including for ZIP64 entries.
export function readSelectedEntry(entry, alreadyRead, limits) {
  const raw = entry._data;
  const input = raw?.compressedContent;
  const size = raw?.uncompressedSize;
  if (!(input instanceof Uint8Array) || input.length !== raw.compressedSize ||
      !Number.isSafeInteger(size) || size < 0 ||
      size > limits.maxEntryBytes || alreadyRead + size > limits.maxTotalBytes) {
    return;
  }

  if (raw.compression?.magic === "\x00\x00") {
    if (input.length !== size || size > MAX_STORED_BYTES) return;
    return { bytes: new Uint8Array(input), owned: true };
  }

  if (raw.compression?.magic !== "\x08\x00" || !input.length ||
      input.length > MAX_DEFLATE_INPUT || size > MAX_DEFLATE_OUTPUT) return;

  // A fixed-size output alone could silently truncate a member whose declared
  // size is too small. Count actual output as it arrives, with bounded input
  // chunks so malformed data cannot trigger a deck-sized allocation.
  const bytes = new Uint8Array(size);
  let written = 0;
  const inflater = new Inflate(chunk => {
    if (chunk.length > size - written) {
      throw limits.fail(`PPTX part ${entry.name} inflates past its declared size`,
        limits.maxEntryBytes, "declaredSize", written + chunk.length);
    }
    bytes.set(chunk, written);
    written += chunk.length;
  });
  for (let offset = 0; offset < input.length; offset += 1024) {
    const end = Math.min(offset + 1024, input.length);
    inflater.push(input.subarray(offset, end), end === input.length);
  }
  if (written !== size) throw new Error(`PPTX part ${entry.name} has an incorrect uncompressed size`);
  return { bytes, owned: true };
}

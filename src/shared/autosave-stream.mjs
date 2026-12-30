// Recovery snapshots contain JSON values. Encode large text fields and nested
// decks incrementally so neither the serializer nor IPC needs a project-sized
// string on the control window. The queue may be a lazy iterator of cues.
export const AUTOSAVE_CHUNK_LENGTH = 64 * 1024;

function* quoted(value) {
  yield '"';
  for (let start = 0; start < value.length;) {
    let end = start + 4096;
    // Keep surrogate pairs together so the stream matches JSON.stringify.
    const last = value.charCodeAt(end - 1);
    if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield JSON.stringify(value.slice(start, end)).slice(1, -1);
    start = end;
  }
  yield '"';
}

function* tokens(value, ancestors) {
  if (typeof value === "string") {
    yield* quoted(value);
    return;
  }
  if (!value || typeof value !== "object") {
    yield JSON.stringify(value) ?? "null";
    return;
  }
  if (ancestors.has(value)) throw new TypeError("Cyclic autosave snapshot");
  ancestors.add(value);
  let separator = "";
  if (Array.isArray(value) || typeof value.next === "function") {
    yield "[";
    for (const element of value) {
      yield separator;
      yield* tokens(element, ancestors);
      separator = ",";
    }
    yield "]";
  } else if (typeof value.toJSON === "function") {
    yield* tokens(value.toJSON(), ancestors);
  } else {
    yield "{";
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const child = value[key];
      if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
      yield separator;
      yield* quoted(key);
      yield ":";
      yield* tokens(child, ancestors);
      separator = ",";
    }
    yield "}";
  }
  ancestors.delete(value);
}

export async function writeAutosaveChunks(snapshot, append, checkpoint) {
  let parts = [];
  let length = 0;
  let deadline = performance.now() + 4;
  for (const token of tokens(snapshot, new Set())) {
    if (length + token.length > AUTOSAVE_CHUNK_LENGTH) {
      // Keep the yield deadline across appends that resolve in a microtask.
      await append(parts.join(""));
      checkpoint();
      parts = [];
      length = 0;
    }
    parts.push(token);
    length += token.length;
    if (performance.now() >= deadline) {
      if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
      else await new Promise(resolve => setTimeout(resolve, 0));
      checkpoint();
      deadline = performance.now() + 4;
    }
  }
  if (length) await append(parts.join(""));
  checkpoint();
}

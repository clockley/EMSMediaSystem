import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const dir = fileURLToPath(new URL("../src/control-window/", import.meta.url));
const CYCLE_CEILING = 19; // lower after each cycle-break phase; target 1
const OWNERS = [
  "app-schedule-state.mjs", "app-preview-state.mjs", "app-playback-state.mjs",
  "app-output-state.mjs", "app-chrome-state.mjs", "app-network-preview-state.mjs",
  "app-presentation-theme.mjs",
];
const OWNER_ALLOWED = new Set([...OWNERS, "app-presentation-events.mjs", "app-queue-items.mjs", "app-renderer-bridge.mjs"]);

async function loadGraph() {
  const files = (await readdir(dir)).filter(name => name.endsWith(".mjs"));
  const graph = new Map();
  for (const file of files) {
    const source = await readFile(path.join(dir, file), "utf8");
    const edges = new Set();
    for (const m of source.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+["'](\.[^"']+)["']|^\s*import\s+["'](\.[^"']+)["']/gm)) {
      const spec = m[1] || m[2];
      const target = path.resolve(dir, spec);
      if (target.startsWith(dir) && !path.relative(dir, target).includes(path.sep)) {
        edges.add(path.basename(target));
      }
    }
    graph.set(file, [...edges]);
  }
  return graph;
}

function sccs(graph) {
  let index = 0;
  const idx = new Map(), low = new Map(), onStack = new Set(), stack = [], out = [];
  function visit(v) {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); onStack.add(v);
    for (const w of graph.get(v) || []) {
      if (!graph.has(w)) continue;
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
      out.push(comp);
    }
  }
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return out;
}

test("control-window import cycle stays within the ceiling", async () => {
  const graph = await loadGraph();
  const largest = sccs(graph).sort((a, b) => b.length - a.length)[0] || [];
  assert.ok(
    largest.length <= CYCLE_CEILING,
    `largest import cycle has ${largest.length} modules (ceiling ${CYCLE_CEILING}): ${largest.sort().join(", ")}`,
  );
});

test("owner modules import only shared code, other owners, and presentation events", async () => {
  const graph = await loadGraph();
  for (const owner of OWNERS) {
    for (const dep of graph.get(owner) || []) {
      assert.ok(OWNER_ALLOWED.has(dep), `${owner} imports ${dep}`);
    }
  }
});

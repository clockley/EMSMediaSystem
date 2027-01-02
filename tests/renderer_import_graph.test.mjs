import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const dir = fileURLToPath(new URL("../src/control-window/", import.meta.url));
// Unlisted modules are leaves: adding a feature dependency requires choosing a layer.
const layers = [
  [],
  ["media-kind", "schedule-view", "operator-refresh", "workspace-visibility", "queue-queries",
    "bible-queue", "loop-state", "media-queries", "media-sources", "output-queries", "preview-selection", "project-media"],
  ["preview-playback"],
  ["media-runtime", "preview-surfaces", "preview-controller", "network-preview", "confidence-monitor"],
  ["bible-workspace", "song-slides-workspace", "live-outputs", "logo-hold", "media-loop", "project-session", "background-audio"],
  ["schedule-controller", "queue-playback", "queue-undo", "presentation-playback"],
  ["operator-chrome", "workspace-shell", "remote-bridge"],
  ["renderer"],
];
const layer = new Map(layers.flatMap((names, index) => names.map(name => [`app-${name}.mjs`, index])));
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

test("control-window imports are acyclic", async () => {
  const graph = await loadGraph();
  assert.deepEqual(sccs(graph).filter(group => group.length > 1 || graph.get(group[0]).includes(group[0])), []);
});

test("renderer modules import only their own or lower layers", async () => {
  const graph = await loadGraph();
  const violations = [];
  for (const [file, deps] of graph) {
    for (const dep of deps) {
      if ((layer.get(dep) ?? 0) > (layer.get(file) ?? 0)) violations.push(`${file} -> ${dep}`);
    }
  }
  assert.deepEqual(violations, []);
  assert.ok(!graph.has("app-late-bound.mjs"));
});

test("schedule paint belongs to the view, not the controller", async () => {
  const view = await readFile(path.join(dir, "app-schedule-view.mjs"), "utf8");
  assert.match(view, /function renderQueue\(\) \{[\s\S]*?updateScheduleRows\(listContainer, rows\)/);
  const controller = await readFile(path.join(dir, "app-schedule-controller.mjs"), "utf8");
  assert.doesNotMatch(controller, /function renderQueue\(/);
});

function reaches(graph, from, target, seen = new Set()) {
  if (from === target) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return graph.get(from).some(dep => reaches(graph, dep, target, seen));
}

test("feature action callbacks are wired and cannot be direct imports", async () => {
  const graph = await loadGraph();
  const root = await readFile(path.join(dir, "app-renderer.mjs"), "utf8");
  const names = block => block.split(",").map(name => name.trim()).filter(Boolean).sort();
  const owners = new Map();
  for (const [, block, file] of root.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']\.\/(app-[\w-]+\.mjs)["']/g)) {
    for (const name of names(block)) owners.set(name.split(/\s+as\s+/).at(-1), file);
  }
  // Feature configure functions destructure actions. The root supplies named imports by shorthand.
  for (const file of layer.keys()) {
    const source = await readFile(path.join(dir, file), "utf8");
    for (const [, configure] of source.matchAll(/export function (configure\w+)\(actions\)/g)) {
      const contract = source.match(new RegExp(`${configure}\\(actions\\)\\s*\\{\\s*\\(\\{([^}]+)\\}\\s*= actions`));
      const wiring = root.match(new RegExp(`\\b${configure}\\(\\{([^}]+)\\}\\)`));
      assert.equal(owners.get(configure), file, configure);
      assert.ok(contract && wiring, `Missing action contract or registration: ${configure}`);
      assert.deepEqual(names(wiring[1]), names(contract[1]), configure);
      for (const action of names(contract[1])) {
        const owner = owners.get(action);
        assert.ok(owner, `${configure}: ${action} needs a named import`);
        assert.ok((layer.get(owner) ?? 0) > layer.get(file) || reaches(graph, owner, file),
          `${file} can import ${action} directly from ${owner}`);
      }
    }
  }
});

test("owner modules import only shared code, other owners, and presentation events", async () => {
  const graph = await loadGraph();
  for (const owner of OWNERS) {
    for (const dep of graph.get(owner) || []) {
      assert.ok(OWNER_ALLOWED.has(dep), `${owner} imports ${dep}`);
    }
  }
});

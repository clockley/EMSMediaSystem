// Minimal static server for local manual testing: node scripts/serve.mjs [--demo] [port]
//
// --demo swaps the pairing client and the WebRTC connection for stand-ins that
// play the EMS desktop inside the page (scripts/demo/), so the remote can be
// tried on localhost with a sample service order and Bible. Without it the page
// loads but cannot pair, because the Worker only accepts remote.ems.church.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const demo = args.includes("--demo");
const port = Number(args.find((arg) => /^\d+$/.test(arg))) || 8788;
const root = fileURLToPath(new URL("../public/", import.meta.url));
const demoRoot = fileURLToPath(new URL("./demo/", import.meta.url));
const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const swapped = new Set(["/api.mjs", "/connection.mjs"]);

createServer(async (req, res) => {
  const path = normalize(new URL(req.url, "http://x").pathname).replace(/^(\.\.[/\\])+/, "");
  // The demo must never be cached as the app shell.
  if (demo && path === "/sw.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" }).end("// no service worker in the demo\n");
    return;
  }
  const file = demo && swapped.has(path) ? join(demoRoot, path) : join(root, path === "/" ? "index.html" : path);
  try {
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream", "Cache-Control": "no-store" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/${demo ? " (demo: sample service order, no EMS computer needed)" : ""}`));

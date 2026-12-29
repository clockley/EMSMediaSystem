#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

function usage() {
  console.error(
    "Usage: node build-scripts/bundle-node-entry.cjs --entry <file> --out <file> [--external <specifier>]...",
  );
  process.exit(2);
}

let entry = null;
let out = null;
const externals = [];

for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--entry" && i + 1 < process.argv.length) {
    entry = process.argv[++i];
  } else if (arg === "--out" && i + 1 < process.argv.length) {
    out = process.argv[++i];
  } else if (arg === "--external" && i + 1 < process.argv.length) {
    externals.push(process.argv[++i]);
  } else {
    usage();
  }
}

if (!entry || !out) usage();

const entryDir = path.dirname(path.resolve(entry));
const outDir = path.dirname(path.resolve(out));

function toRelativeImport(fromDir, targetPath) {
  let rel = path.relative(fromDir, targetPath).split(path.sep).join("/");
  if (!rel.startsWith(".") && !rel.startsWith("/")) {
    rel = `./${rel}`;
  }
  return rel;
}

const packageExternals = [];
const externalBySourcePath = new Map();

for (const spec of externals) {
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const sourceRel = spec.replace(/\.min\.(m?js)$/, ".$1");
    const absSourcePath = path.resolve(entryDir, sourceRel);
    const absOutExternal = path.resolve(outDir, spec);
    externalBySourcePath.set(absSourcePath, toRelativeImport(outDir, absOutExternal));
  } else {
    packageExternals.push(spec);
  }
}

const resolveMinMjsAndExternals = {
  name: "resolve-min-mjs-and-externals",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\/.*\.m?js$/ }, (args) => {
      const sourceRel = args.path.replace(/\.min\.(m?js)$/, ".$1");
      const absSourcePath = path.resolve(args.resolveDir, sourceRel);
      if (externalBySourcePath.has(absSourcePath)) {
        return { path: externalBySourcePath.get(absSourcePath), external: true };
      }
      if (/\.min\.m?js$/.test(args.path) && fs.existsSync(absSourcePath)) {
        return { path: absSourcePath };
      }
      return undefined;
    });
  },
};

fs.mkdirSync(outDir, { recursive: true });

esbuild
  .build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    treeShaking: true,
    legalComments: "none",
    drop: ["debugger"],
    external: packageExternals,
    banner: {
      js: 'import { createRequire as __emsCreateRequire } from "node:module"; const require = __emsCreateRequire(import.meta.url);',
    },
    plugins: [resolveMinMjsAndExternals],
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });

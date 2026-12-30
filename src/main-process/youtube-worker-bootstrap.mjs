/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

// Separate entry point so Node's compile cache is enabled before
// youtube-worker.min.mjs is parsed and compiled in the utility process.
import module from "node:module";

const compileCacheDir = process.env.EMS_COMPILE_CACHE_DIR;
if (compileCacheDir) {
  try {
    module.enableCompileCache?.(compileCacheDir);
  } catch (error) {
    console.warn("YouTube worker Node compile cache unavailable:", error);
  }
}

await import("./youtube-worker.mjs");

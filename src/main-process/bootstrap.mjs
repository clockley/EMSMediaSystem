/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

// Separate entry point so Node's compile cache is enabled before main.min.mjs
// and its static ESM imports are parsed and compiled. Calling
// enableCompileCache() inside main.min.mjs itself would miss them.
import module from "node:module";
import path from "node:path";
import { app } from "electron";

// AppImage mounts app.asar at a random /tmp/.mount_... path on every launch,
// and Node's compile cache keys on resolved file path. Skip it under AppImage
// so every launch does not miss and accumulate unused cache files.
if (!process.env.APPIMAGE) {
  try {
    module.enableCompileCache?.(path.join(app.getPath("userData"), "compile-cache"));
  } catch (error) {
    console.warn("Node compile cache unavailable:", error);
  }
}

await import("./main.mjs");

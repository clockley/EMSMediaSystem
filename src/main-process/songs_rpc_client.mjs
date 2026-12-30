/*
Copyright (C) 2024-2026 Christian Lockley
*/

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { StdioRpcClient } from "./stdio_rpc_client.mjs";

const SONGS_RPC_BINARIES = Object.freeze({
  linux: Object.freeze({
    x64: "songs-rpc-linux-x64",
    arm64: "songs-rpc-linux-arm64",
  }),
  win32: Object.freeze({
    x64: "songs-rpc-win32-x64.exe",
    arm64: "songs-rpc-win32-arm64.exe",
  }),
});

export function platformBinaryName(platform = process.platform, arch = process.arch) {
  const platformBinaries = SONGS_RPC_BINARIES[platform];
  if (!platformBinaries) {
    throw new Error(`Unsupported Songs sidecar platform: ${platform}`);
  }
  const binaryName = platformBinaries[arch];
  if (!binaryName) {
    throw new Error(`Unsupported Songs sidecar architecture: ${platform}/${arch}`);
  }
  return binaryName;
}

export class SongsRpcClient extends StdioRpcClient {
  constructor({ app, devRoot, onInstalledImportFinished, modelsDir = undefined } = {}) {
    super({
      app,
      devRoot,
      binaryName: platformBinaryName,
      label: "Songs",
      maxRequestBytes: null,
      arrayParamsOnly: false,
      waitForSpawn: true,
      logStderr: true,
      captureStderr: true,
      stderrTag: "[Songs RPC]",
      redactParseErrors: false,
    });
    this.onInstalledImportFinished = onInstalledImportFinished;
    this.modelsDir = modelsDir;
  }

  databasePath() {
    if (this.app?.getPath) {
      return path.join(this.app.getPath("userData"), "songs", "songs-sqlite.db");
    }
    return path.join(this.resourcesRoot(), "songs", "songs-sqlite.db");
  }

  decksDirPath() {
    if (this.app?.getPath) {
      return path.join(this.app.getPath("userData"), "decks");
    }
    return "";
  }

  ensureDatabasePath() {
    const databasePath = this.databasePath();
    const dbDir = path.dirname(databasePath);
    if (!existsSync(dbDir)) {
      mkdirSync(dbDir, { recursive: true });
    }
    return databasePath;
  }

  getSpawnSpec() {
    const binaryPath = this.binaryPath();
    const databasePath = this.ensureDatabasePath();
    const modelPath = this.modelsDir !== undefined
      ? this.modelsDir
      : this.app?.isPackaged
        ? path.join(process.resourcesPath, "models")
        : path.resolve(this.devRoot, "..", "models");
    const decksDir = this.decksDirPath();
    const args = ["-db", databasePath];
    if (modelPath) {
      args.push("-models", modelPath);
    }
    if (decksDir) {
      args.push("-decks-dir", decksDir);
    }
    if (!existsSync(binaryPath) && !this.app?.isPackaged) {
      return {
        command: "go",
        args: ["run", ".", ...args],
        cwd: path.resolve(this.devRoot, "..", "sidecars", "songs-rpc"),
      };
    }
    return { command: binaryPath, args };
  }

  handleNotification(method, params) {
    if (method === "songs.installedImportFinished") {
      return this.onInstalledImportFinished?.();
    }
    return super.handleNotification(method, params);
  }

  async ready() {
    await this.call("songs.ready");
    return true;
  }

  close() {
    // EOF lets the Go process stop its import/index workers and close SQLite.
    return this.closeGracefully(2000);
  }
}

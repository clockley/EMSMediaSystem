/* Copyright (C) 2026 Christian Lockley — GPL-3.0-or-later */

import { existsSync } from "node:fs";
import path from "node:path";
import { StdioRpcClient } from "./stdio_rpc_client.mjs";

const RPC_TIMEOUT_MS = 15_000;

export class AtemRpcClient extends StdioRpcClient {
  constructor({ app, devRoot, onNotification = () => {} } = {}) {
    super({
      app,
      devRoot,
      label: "ATEM",
      defaultTimeoutMs: RPC_TIMEOUT_MS,
      maxRequestBytes: null,
      arrayParamsOnly: false,
      waitForSpawn: true,
      logStderr: true,
      captureStderr: false,
      stderrTag: "[atem-rpc]",
      redactParseErrors: false,
      onNotification,
    });
  }

  scriptPath() {
    return path.join(this.resourcesRoot(), "bin", "atem-rpc.cjs");
  }

  getSpawnSpec() {
    const scriptPath = this.scriptPath();
    if (!existsSync(scriptPath)) {
      throw new Error(`ATEM sidecar not found: ${scriptPath}`);
    }
    return {
      command: process.execPath,
      args: [scriptPath],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    };
  }

  async call(method, params = {}, options = {}) {
    return super.call(method, params, options);
  }
}

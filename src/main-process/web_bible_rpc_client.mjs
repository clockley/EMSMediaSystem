/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { StdioRpcClient } from "./stdio_rpc_client.mjs";

const WEB_BIBLE_RPC_BINARIES = Object.freeze({
  linux: Object.freeze({
    x64: "web-bible-rpc-linux-x64",
    arm64: "web-bible-rpc-linux-arm64",
  }),
  win32: Object.freeze({
    x64: "web-bible-rpc-win32-x64.exe",
    arm64: "web-bible-rpc-win32-arm64.exe",
  }),
});

export function webBiblePlatformBinaryName(platform = process.platform, arch = process.arch) {
  const platformBinaries = WEB_BIBLE_RPC_BINARIES[platform];
  if (!platformBinaries) {
    throw new Error(`Unsupported Web Bible sidecar platform: ${platform}`);
  }
  const binaryName = platformBinaries[arch];
  if (!binaryName) {
    throw new Error(`Unsupported Web Bible sidecar architecture: ${platform}/${arch}`);
  }
  return binaryName;
}

export class WebBibleRpcClient extends StdioRpcClient {
  constructor({ app, devRoot, allowLoopbackHttp = false, onSessionStart = null }) {
    super({
      app, devRoot, binaryName: webBiblePlatformBinaryName, label: "Web Bible",
      profileVariable: "EMS_BIBLE_PROFILE_DIR", args: allowLoopbackHttp ? ["--allow-loopback-http"] : [],
      onSessionStart,
    });
  }

  async ready() {
    await this.call("webBible.ready");
    return true;
  }
}

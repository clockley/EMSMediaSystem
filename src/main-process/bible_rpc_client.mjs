/*
Copyright (C) 2019-2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { existsSync } from "node:fs";
import path from "node:path";
import { StdioRpcClient } from "./stdio_rpc_client.mjs";

const BIBLE_RPC_BINARIES = Object.freeze({
  linux: Object.freeze({
    x64: "bible-rpc-linux-x64",
    arm64: "bible-rpc-linux-arm64",
  }),
  win32: Object.freeze({
    x64: "bible-rpc-win32-x64.exe",
    arm64: "bible-rpc-win32-arm64.exe",
  }),
});

export function platformBinaryName(platform = process.platform, arch = process.arch) {
  const platformBinaries = BIBLE_RPC_BINARIES[platform];
  if (!platformBinaries) {
    throw new Error(`Unsupported Bible sidecar platform: ${platform}`);
  }
  const binaryName = platformBinaries[arch];
  if (!binaryName) {
    throw new Error(`Unsupported Bible sidecar architecture: ${platform}/${arch}`);
  }
  return binaryName;
}

export class BibleRpcClient extends StdioRpcClient {
  constructor({ app, devRoot, includeInstalledEasyWorship = () => false } = {}) {
    super({
      app,
      devRoot,
      binaryName: platformBinaryName,
      label: "Bible",
      maxRequestBytes: null,
      waitForSpawn: false,
      logStderr: true,
      stderrTag: "[bible-rpc]",
      redactParseErrors: false,
    });
    this.includeInstalledEasyWorship = includeInstalledEasyWorship;
  }

  bundleDirectory() {
    return path.join(this.resourcesRoot(), "bible");
  }

  userBibleDirectory() {
    return path.join(this.app.getPath("userData"), "bibles");
  }

  getSpawnSpec() {
    const binaryPath = this.binaryPath();
    const bundleDirectory = this.bundleDirectory();
    if (!existsSync(binaryPath)) {
      throw new Error(`Bible sidecar not found: ${binaryPath}`);
    }
    if (!existsSync(path.join(bundleDirectory, "bundle.manifest.json"))) {
      throw new Error(`Bible bundle not found: ${bundleDirectory}`);
    }
    const userBibleDirectory = this.userBibleDirectory();
    return {
      command: binaryPath,
      args: [
        "--bundle-dir",
        bundleDirectory,
        "--user-packages-dir",
        path.join(userBibleDirectory, "packages"),
        "--cache-dir",
        path.join(userBibleDirectory, "cache"),
        "--ewb-dir",
        path.join(userBibleDirectory, "easyworship"),
        ...(this.includeInstalledEasyWorship() ? ["--include-installed-ewb"] : []),
      ],
    };
  }

  async ready() {
    await this.call("bible.ready");
    return true;
  }

  close() {
    this.closed = true;
    this.stop();
  }
}

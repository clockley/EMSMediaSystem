import { readFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { MediaLibraryRpcClient } from "../../src/main-process/media-library-rpc-client.mjs";
import { createMainWorkerClient } from "../../src/main-process/worker-client.mjs";

export function hostedWorker(t, stagingDir, { env, onWorker, themesDir, drafts = [] } = {}) {
  const mediaLibrary = new MediaLibraryRpcClient({
    app: { isPackaged: false }, devRoot: path.resolve(import.meta.dirname, "../../derived"),
  });
  const client = createMainWorkerClient({
    spawnWorker() {
      const worker = new Worker(new URL("../../src/main-process/worker.mjs", import.meta.url), {
        env: { ...process.env, ...env },
      });
      onWorker?.(worker);
      return worker;
    },
    onHostRequest(action, payload) {
      if (action === "themeLibraryContext") return { rootDir: themesDir, drafts };
      return mediaLibrary.handleWorkerRequest(action, payload, () => stagingDir);
    },
  });
  t.after(async () => { await client.close(); await mediaLibrary.closeGracefully(); });
  return { client, mediaLibrary };
}

export async function readStagingIndex(stagingDir) {
  return JSON.parse(await readFile(path.join(stagingDir, "staging-index.json"), "utf8"));
}

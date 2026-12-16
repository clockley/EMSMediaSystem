/*
Copyright (C) 2026 Christian Lockley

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

import path from "node:path";

export const PPTX_THUMBNAIL_PARTITION = "ems-pptx-thumbnails";

/**
 * Hosts `pptx-thumbnail.prod.html` inside a dedicated hidden BrowserWindow
 * backed by an isolated non-persistent session partition so 100% of PowerPoint
 * thumbnail DOM construction, CSS layout, paint recording, and WebP encoding
 * executes in a separate OS renderer process off the Control/Stage UI threads.
 */
export function createPptxThumbnailWindowService({
  BrowserWindow,
  MessageChannelMain,
  ipcMain,
  session,
  installEmsMediaProtocol,
  emsMediaProtocolHandler,
  derivedSrcDir,
  isAllowedSender = () => true,
}) {
  let thumbnailSession = null;
  let protocolReadyPromise = null;
  let thumbnailWindow = null;
  const windowLifetimes = new WeakMap();
  let windowReadyPromise = null;
  let nextClientId = 0;
  let nextCoverId = 0;
  const covers = new Map();
  ipcMain.handle("pptx-thumbnail-read-cover", (event, id) => {
    if (event.sender !== thumbnailWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Unauthorized thumbnail request");
    }
    const bytes = covers.get(id);
    if (!bytes) throw new Error("Thumbnail cover expired");
    covers.delete(id);
    return bytes;
  });
  const clientCleanups = new Map();
  let destroyed = false;

  async function ensureSession() {
    if (!protocolReadyPromise) {
      protocolReadyPromise = (async () => {
        thumbnailSession = session.fromPartition(PPTX_THUMBNAIL_PARTITION, { cache: false });
        if (installEmsMediaProtocol && emsMediaProtocolHandler) {
          await installEmsMediaProtocol(thumbnailSession, emsMediaProtocolHandler);
        }
        return thumbnailSession;
      })().catch((error) => {
        protocolReadyPromise = null;
        throw error;
      });
    }
    return protocolReadyPromise;
  }

  async function ensureWindow() {
    if (destroyed) throw new Error("PowerPoint thumbnail service is closed");
    if (windowReadyPromise) {
      if (!thumbnailWindow || !thumbnailWindow.isDestroyed()) {
        return windowReadyPromise;
      }
      thumbnailWindow = null;
      windowReadyPromise = null;
    }
    const currentPromise = (async () => {
      const targetSession = await ensureSession();
      if (destroyed) throw new Error("PowerPoint thumbnail service is closed");
      const win = new BrowserWindow({
        show: false,
        width: 640,
        height: 480,
        useContentSize: true,
        paintWhenInitiallyHidden: true,
        skipTaskbar: true,
        focusable: false,
        webPreferences: {
          session: targetSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          experimentalFeatures: true,
          preload: path.join(derivedSrcDir, "shared", "pptx-thumbnail-preload.min.js"),
        },
      });
      thumbnailWindow = win;
      const lifetime = new AbortController();
      windowLifetimes.set(win, lifetime.signal);
      const clearWindow = () => {
        lifetime.abort(new Error("PowerPoint thumbnail window closed"));
        if (thumbnailWindow === win) {
          thumbnailWindow = null;
        }
        if (windowReadyPromise === guardedPromise) {
          windowReadyPromise = null;
        }
      };
      win.on("closed", clearWindow);
      win.webContents.on("render-process-gone", () => {
        clearWindow();
        if (!win.isDestroyed()) {
          try { win.destroy(); } catch {}
        }
      });
      try {
        await win.loadFile(path.join(derivedSrcDir, "shared", "pptx-thumbnail.prod.html"));
      } catch (error) {
        clearWindow();
        if (!win.isDestroyed()) {
          try { win.destroy(); } catch {}
        }
        throw error;
      }
      if (destroyed || win.isDestroyed()) {
        if (!win.isDestroyed()) {
          try { win.destroy(); } catch {}
        }
        throw new Error("PowerPoint thumbnail service is closed");
      }
      return win;
    })();
    const guardedPromise = currentPromise.catch((error) => {
      if (windowReadyPromise === guardedPromise) {
        windowReadyPromise = null;
      }
      throw error;
    });
    windowReadyPromise = guardedPromise;
    return guardedPromise;
  }

  const handleConnect = async (event, payload) => {
    const sender = event?.sender;
    if (!sender || sender.isDestroyed() || destroyed) return;
    const requestId = String(payload?.requestId || "");
    if (!isAllowedSender(sender)) {
      sender.send("pptx-thumbnail-port-error", {
        requestId,
        message: "Unauthorized PowerPoint thumbnail client",
      });
      return;
    }
    try {
      const targetWin = await ensureWindow();
      if (destroyed || sender.isDestroyed() || targetWin.isDestroyed()) return;
      const clientId = `pptx-client-${++nextClientId}`;
      const { port1, port2 } = new MessageChannelMain();

      let notified = false;
      const detach = () => {
        clientCleanups.delete(clientId);
        targetWin.removeListener?.("closed", detach);
        sender.removeListener?.("destroyed", notifyDisconnect);
        sender.removeListener?.("render-process-gone", notifyDisconnect);
      };
      const notifyDisconnect = () => {
        if (notified) return;
        notified = true;
        detach();
        if (!destroyed && !targetWin.isDestroyed()) {
          try {
            targetWin.webContents.send("pptx-thumbnail-client-disconnect", { clientId });
          } catch {}
        }
      };
      try {
        targetWin.webContents.postMessage("pptx-thumbnail-client", { clientId }, [port2]);
        sender.postMessage("pptx-thumbnail-port", { requestId }, [port1]);
      } catch (error) {
        try { port1.close(); } catch {}
        try { port2.close(); } catch {}
        notifyDisconnect();
        throw error;
      }
      sender.once?.("destroyed", notifyDisconnect);
      sender.once?.("render-process-gone", notifyDisconnect);
      targetWin.once?.("closed", detach);
      clientCleanups.set(clientId, detach);
    } catch (error) {
      if (!sender.isDestroyed()) {
        sender.send("pptx-thumbnail-port-error", {
          requestId,
          message: String(error?.message ?? error),
        });
      }
    }
  };

  const handleClientClosed = (event, clientId) => {
    if (event.sender === thumbnailWindow?.webContents) clientCleanups.get(clientId)?.();
  };
  ipcMain?.on("pptx-thumbnail-client-closed", handleClientClosed);
  ipcMain?.on("pptx-thumbnail-connect", handleConnect);

  async function runRemoteEncoder(script) {
    const win = await ensureWindow();
    const signal = windowLifetimes.get(win);
    signal.throwIfAborted();
    const interrupted = Promise.withResolvers();
    const onClosed = () => interrupted.reject(signal.reason);
    signal.addEventListener("abort", onClosed, { once: true });
    try {
      return Buffer.from(await Promise.race([win.webContents.executeJavaScript(script), interrupted.promise]));
    } finally {
      signal.removeEventListener("abort", onClosed);
    }
  }

  return {
    ensureWindow,
    renderRemoteSlide(url, index) {
      return runRemoteEncoder(`window.renderRemotePptxSlide(${JSON.stringify(url)}, ${JSON.stringify(index)})`);
    },
    renderStageImage(url) {
      return runRemoteEncoder(`window.renderRemoteImage(${JSON.stringify(url)}, true)`);
    },
    renderRemoteImage(url) {
      return runRemoteEncoder(`window.renderRemoteImage(${JSON.stringify(url)})`);
    },
    async encodeRemoteCover(bytes) {
      const id = ++nextCoverId;
      covers.set(id, bytes);
      try {
        return await runRemoteEncoder(`window.encodeRemotePptxCover(${id})`);
      } finally {
        covers.delete(id);
      }
    },
    getWindow: () => thumbnailWindow,
    destroy() {
      destroyed = true;
      covers.clear();
      ipcMain.removeHandler("pptx-thumbnail-read-cover");
      ipcMain?.removeListener?.("pptx-thumbnail-connect", handleConnect);
      ipcMain?.removeListener?.("pptx-thumbnail-client-closed", handleClientClosed);
      for (const detach of clientCleanups.values()) detach();
      const current = thumbnailWindow;
      thumbnailWindow = null;
      windowReadyPromise = null;
      if (current && !current.isDestroyed()) {
        try { current.destroy(); } catch {}
      }
    },
  };
}

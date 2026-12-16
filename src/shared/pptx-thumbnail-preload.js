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

const { contextBridge, ipcRenderer } = require("electron/renderer");

contextBridge.exposeInMainWorld("readPptxThumbnailCover", id => ipcRenderer.invoke("pptx-thumbnail-read-cover", id));

contextBridge.exposeInMainWorld("notifyPptxThumbnailClientClosed", clientId => {
  ipcRenderer.send("pptx-thumbnail-client-closed", clientId);
});

ipcRenderer.on("pptx-thumbnail-client", (event, data) => {
  const port = event.ports?.[0];
  if (!port) return;
  window.postMessage(
    { emsPptxThumbnailClient: true, clientId: String(data?.clientId || "") },
    "*",
    [port],
  );
});

ipcRenderer.on("pptx-thumbnail-client-disconnect", (_event, data) => {
  window.postMessage(
    {
      emsPptxThumbnailClientDisconnect: true,
      clientId: String(data?.clientId || ""),
    },
    "*",
  );
});

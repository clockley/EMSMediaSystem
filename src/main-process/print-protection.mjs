/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

export function disablePrinting(app, sessions, preloadPath) {
  for (const session of sessions) {
    session.registerPreloadScript({ type: "frame", filePath: preloadPath });
  }
  // Cancel the shortcut before Electron dispatches it to a renderer or menu.
  app.on("web-contents-created", (_event, contents) => {
    contents.on("before-input-event", (event, input) => {
      const p = input.code === "KeyP" || input.key?.toLowerCase() === "p";
      // AltGr can arrive as Ctrl+Alt on international keyboards.
      if (input.key === "Print" || (p && !input.alt && (input.control || input.meta))) event.preventDefault();
    });
  });
}

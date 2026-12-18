/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

const { contextBridge, webFrame } = require("electron");

// Native print and PDF rendering can bypass window.print(). Keep the print
// document empty even if a page supplies its own print styles.
webFrame.insertCSS("@media print { :root { display: none !important; } }", { cssOrigin: "user" });
contextBridge.executeInMainWorld({
  func: () => {
    Object.defineProperty(window, "print", { value: () => {}, writable: false, configurable: false });
  },
});

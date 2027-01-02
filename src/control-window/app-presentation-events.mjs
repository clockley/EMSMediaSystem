/*
Copyright (C) 2019-2024 Christian Lockley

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

// Leaf module: owns `ems-presentation-changed` dispatch and batching. Listeners
// (remote bridge, remote stop) must run once, after every owner has new values.

let batchDepth = 0;
let pendingNotification = false;

function dispatchPresentationChanged() {
  window.dispatchEvent(new Event("ems-presentation-changed"));
}

export function notifyPresentationChanged() {
  if (batchDepth > 0) {
    pendingNotification = true;
    return;
  }
  dispatchPresentationChanged();
}

export function beginPresentationUpdate() {
  batchDepth += 1;
}

export function commitPresentationUpdate() {
  if (batchDepth === 0) return;
  batchDepth -= 1;
  if (batchDepth === 0 && pendingNotification) {
    pendingNotification = false;
    dispatchPresentationChanged();
  }
}

export function runPresentationUpdate(update) {
  beginPresentationUpdate();
  try {
    return update();
  } finally {
    commitPresentationUpdate();
  }
}

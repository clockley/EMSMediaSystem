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

// Owner of network-stream preview state: cue players and source/live-edge flags.
// Leaf module.

export let networkPreviewCueHlsInstance = null;
export let networkPreviewCueDashPlayer = null;
export let networkPreviewCueDashManifestObjectUrl = null;
export let networkPreviewCueSource = "";
export let networkPreviewMirrorSource = "";
export let networkPreviewMirrorLiveEdge = false;
export let networkPreviewCueLiveEdge = false;

export function setNetworkPreviewState(patch) {
  if (Object.hasOwn(patch, "networkPreviewCueHlsInstance")) networkPreviewCueHlsInstance = patch.networkPreviewCueHlsInstance;
  if (Object.hasOwn(patch, "networkPreviewCueDashPlayer")) networkPreviewCueDashPlayer = patch.networkPreviewCueDashPlayer;
  if (Object.hasOwn(patch, "networkPreviewCueDashManifestObjectUrl")) networkPreviewCueDashManifestObjectUrl = patch.networkPreviewCueDashManifestObjectUrl;
  if (Object.hasOwn(patch, "networkPreviewCueSource")) networkPreviewCueSource = patch.networkPreviewCueSource;
  if (Object.hasOwn(patch, "networkPreviewMirrorSource")) networkPreviewMirrorSource = patch.networkPreviewMirrorSource;
  if (Object.hasOwn(patch, "networkPreviewMirrorLiveEdge")) networkPreviewMirrorLiveEdge = patch.networkPreviewMirrorLiveEdge;
  if (Object.hasOwn(patch, "networkPreviewCueLiveEdge")) networkPreviewCueLiveEdge = patch.networkPreviewCueLiveEdge;
}

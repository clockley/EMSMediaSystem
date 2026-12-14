import { parsePairing } from "./protocol.mjs";

export function scannedPairingCode(text, origin) {
  try {
    const url = new URL(text);
    if (url.origin !== origin || url.username || url.password || url.pathname !== "/" ||
        url.search || !url.hash.startsWith("#pair=")) return null;
    return parsePairing(url.hash);
  } catch {
    return null;
  }
}

export function setupScanner(onPair) {
  const dialog = document.getElementById("scanner");
  const video = document.getElementById("scan-preview");
  const status = document.getElementById("scan-status");
  const canvas = document.createElement("canvas");
  let session = null;

  function stop() {
    if (!session) return;
    clearTimeout(session.timer);
    session.worker?.terminate();
    session.stream?.getTracks().forEach(track => track.stop());
    video.srcObject = null;
    session = null;
  }

  function close() {
    stop();
    if (dialog.open) dialog.close();
  }

  async function start() {
    if (dialog.open) return;
    dialog.showModal();
    status.textContent = "Allow camera access to scan the code.";
    const scan = {};
    session = scan;
    function fail(message) {
      if (session !== scan) return;
      stop();
      status.textContent = message;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      fail("Camera access is unavailable. Open the EMS pairing link on this phone.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }, audio: false,
      });
      if (session !== scan) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      scan.stream = stream;
      stream.getVideoTracks()[0]?.addEventListener("ended", () => fail("Camera disconnected. Close the scanner and try again."));
      video.srcObject = stream;
      await video.play();
      if (session !== scan) return;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      const worker = new Worker(new URL("./qr-worker.js", import.meta.url));
      scan.worker = worker;
      status.textContent = "Point the camera at the QR code in Mobile Remote.";
      const capture = () => {
        if (session !== scan) return;
        if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
          scan.timer = setTimeout(capture, 150);
          return;
        }
        const scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
        const width = Math.round(video.videoWidth * scale);
        const height = Math.round(video.videoHeight * scale);
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        context.drawImage(video, 0, 0, width, height);
        const frame = context.getImageData(0, 0, width, height);
        worker.postMessage(frame, [frame.data.buffer]);
      };
      worker.onmessage = ({ data }) => {
        if (session !== scan) return;
        if (data) {
          const code = scannedPairingCode(data, location.origin);
          if (code) {
            close();
            onPair(code);
            return;
          }
          status.textContent = "Use the pairing QR code shown in EMS Mobile Remote.";
        }
        scan.timer = setTimeout(capture, 150);
      };
      worker.onerror = () => fail("Could not read the camera image. Close the scanner and try again.");
      capture();
    } catch (error) {
      fail(error.name === "NotAllowedError"
        ? "Allow camera access in your browser settings, or open the EMS pairing link."
        : "Could not open the camera. Check that it is available, or open the EMS pairing link.");
    }
  }

  document.querySelectorAll("[data-scan-pair]").forEach(button => button.addEventListener("click", start));
  document.getElementById("scan-close").addEventListener("click", close);
  dialog.addEventListener("cancel", close);
  document.addEventListener("visibilitychange", () => { if (document.hidden) close(); });
  window.addEventListener("pagehide", close);
}

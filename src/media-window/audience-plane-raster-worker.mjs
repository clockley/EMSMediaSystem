// Persistent OffscreenCanvas 2D rasterizer worker for plane capture and
// picture warmup. Loaded as a static module to avoid synchronous BlobRegistry
// URL.createObjectURL IPC on the audience renderer's main thread.
let surface = null;
let ctx = null;

self.onmessage = ({ data }) => {
  if (!data) return;
  const { canvas, snapshot, warm, id } = data;
  let bitmap;
  try {
    if (canvas) {
      surface = canvas;
      ctx = surface.getContext("2d");
      return;
    }
    ctx.drawElementImage(snapshot, 0, 0, surface.width, surface.height);
    bitmap = surface.transferToImageBitmap();
    if (warm) self.postMessage({ id, warmed: true });
    else self.postMessage({ id, bitmap }, [bitmap]);
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  } finally {
    bitmap?.close();
    snapshot?.close();
  }
};

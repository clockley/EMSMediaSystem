
export function waitForMediaElementFrame(mediaEl, timeoutMs = 2500) {
  if (!mediaEl) return Promise.resolve();
  if (mediaEl.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      mediaEl.removeEventListener("loadeddata", finish);
      mediaEl.removeEventListener("canplay", finish);
      mediaEl.removeEventListener("playing", finish);
      mediaEl.removeEventListener("timeupdate", finish);
      if (timer !== null) window.clearTimeout(timer);
      resolve();
    };
    mediaEl.addEventListener("loadeddata", finish, { once: true });
    mediaEl.addEventListener("canplay", finish, { once: true });
    mediaEl.addEventListener("playing", finish, { once: true });
    mediaEl.addEventListener("timeupdate", finish, { once: true });
    timer = window.setTimeout(finish, timeoutMs);
  });
}

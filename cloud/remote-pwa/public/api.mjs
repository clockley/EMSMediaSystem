// Pairing Worker client. Secrets stay in memory or in this device's storage and
// are only ever sent to remote-api.ems.church as bearer credentials.

import { API_URL } from "./protocol.mjs";

export class ApiError extends Error {
  constructor(status, code) {
    super(code || `http_${status}`);
    this.status = status;
    this.code = code || "";
  }
}

function checkCredentials(d, creds) {
  if (creds?.role !== "remote" || !d.peerId || creds.selfId !== d.peerId ||
      creds.room !== `ems/${d.sessionId}` || typeof creds.hostPeerId !== "string" ||
      !creds.hostPeerId || creds.hostPeerId === d.peerId) {
    throw new ApiError(0, "invalid_credentials");
  }
  return creds;
}

export function createApi({ base = API_URL, fetchImpl = (...args) => fetch(...args), timeoutMs = 15000 } = {}) {
  async function call(method, path, { bearer, body, signal, probeSignal } = {}) {
    const headers = {};
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const controller = new AbortController();
    const abort = () => controller.abort();
    for (const source of [signal, probeSignal]) {
      if (source?.aborted) abort();
      else source?.addEventListener("abort", abort, { once: true });
    }
    const timer = setTimeout(abort, timeoutMs);
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method, signal: controller.signal,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new ApiError(res.status, typeof json?.error === "string" ? json.error : "");
      }
      return await res.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(0, "network");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      probeSignal?.removeEventListener("abort", abort);
    }
  }
  return {
    pair: (pairing, deviceName, signal) => call("POST", "/v1/pair", { body: { pairing, deviceName }, signal }),
    async status(d, signal, { wait = false } = {}) {
      const res = await call("GET", `/v1/sessions/${d.sessionId}/devices/${d.deviceId}${wait ? "?wait=1" : ""}`, { bearer: d.deviceSecret, signal });
      if (res.credentials) checkCredentials(d, res.credentials);
      return res;
    },
    async credentials(d, signal, probeSignal) {
      const creds = await call("POST", `/v1/sessions/${d.sessionId}/credentials`, { bearer: d.deviceSecret, signal, probeSignal, body: { deviceId: d.deviceId } });
      return checkCredentials(d, creds);
    },
  };
}

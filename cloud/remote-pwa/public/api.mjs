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

export function createApi({ base = API_URL, fetchImpl = (...args) => fetch(...args), timeoutMs = 15000 } = {}) {
  async function call(method, path, { bearer, body, signal } = {}) {
    const headers = {};
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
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
    }
  }
  return {
    pair: (pairing, deviceName) => call("POST", "/v1/pair", { body: { pairing, deviceName } }),
    status: (d, signal) => call("GET", `/v1/sessions/${d.sessionId}/devices/${d.deviceId}`, { bearer: d.deviceSecret, signal }),
    credentials: (d, signal) =>
      call("POST", `/v1/sessions/${d.sessionId}/credentials`, { bearer: d.deviceSecret, signal, body: { deviceId: d.deviceId } }),
  };
}

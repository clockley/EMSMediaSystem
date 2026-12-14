// Demo stand-in for public/api.mjs (see scripts/serve.mjs --demo): no network,
// and the page starts already paired. Open /?welcome to see the pairing screens.

const STORE_KEY = "ems-remote.device.v1";
const DEVICE = { sessionId: "demo", deviceId: "demo", deviceSecret: "demo", peerId: "demo", name: "Demo phone", previouslyConnected: true };

if (new URLSearchParams(location.search).has("welcome")) localStorage.removeItem(STORE_KEY);
else localStorage.setItem(STORE_KEY, JSON.stringify(DEVICE));

export class ApiError extends Error {
  constructor(status, code) {
    super(code || `http_${status}`);
    this.status = status;
    this.code = code || "";
  }
}

export function createApi() {
  return {
    pair: async () => DEVICE,
    status: async () => ({ status: "approved" }),
    credentials: async () => ({}),
  };
}

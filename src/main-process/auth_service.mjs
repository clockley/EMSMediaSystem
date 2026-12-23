import { StdioRpcClient } from "./stdio_rpc_client.mjs";
import { DEFAULT_EMS_BIBLE_WORKER_ORIGIN } from "../shared/bible-providers.mjs";

function binaryName() {
  const { platform, arch } = process;
  if (!["win32", "linux"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    throw new Error("Unsupported EMS account platform.");
  }
  return `auth-rpc-${platform}-${arch}${platform === "win32" ? ".exe" : ""}`;
}

const verificationUri = "https://accounts.ems.church/device";
const accountActions = new Set(["status", "start", "poll", "cancel", "refresh", "logout"]);

export class AuthService {
  constructor({ app, devRoot, openExternal, onChange, client }) {
    this.client = client ?? new StdioRpcClient({
      app, devRoot, binaryName, label: "EMS account", profileVariable: "EMS_AUTH_PROFILE_DIR",
    });
    this.openExternal = openExternal;
    this.onChange = onChange;
    this.pendingVerificationUrl = "";
  }

  // Only the trusted main process can request grants. Never send one to an
  // alternate Worker configured in Preferences, including a loopback server.
  webBibleGrant(origin) {
    if (origin !== DEFAULT_EMS_BIBLE_WORKER_ORIGIN) {
      throw new Error("Use https://bible-api.ems.church to access Web Bibles.");
    }
    return this.client.call("auth.grant", ["licensed_bible_translations"]);
  }

  async handle(action, privileged) {
    if (!privileged) throw new Error("Account management requires Preferences.");
    if (action === "plans") {
      await this.openExternal("https://auth-api.ems.church/plans");
      return;
    }
    if (action === "verify") {
      if (!this.pendingVerificationUrl) throw new Error("No active sign-in code.");
      await this.openExternal(this.pendingVerificationUrl);
      return { opened: true };
    }
    if (!accountActions.has(action)) throw new Error("Invalid account action.");
    let state;
    try {
      state = await this.client.call("auth." + action);
    } finally {
      if (action === "logout" || action === "cancel") {
        this.pendingVerificationUrl = "";
      }
      if (action === "logout") await this.onChange(false);
    }
    if (state.pending) {
      const { userCode, retryAfterMs } = state;
      if (state.verificationUri !== verificationUri || !/^[A-Z0-9-]{4,32}$/i.test(userCode)) {
        throw new Error("Invalid EMS sign-in response.");
      }
      this.pendingVerificationUrl = verificationUri + "?user_code=" + encodeURIComponent(userCode);
      if (action === "start") {
        // Leave the code visible for manual entry even without a browser.
        await this.openExternal(this.pendingVerificationUrl).catch(() => {});
      }
      return { pending: true, userCode, verificationUri, retryAfterMs };
    }
    this.pendingVerificationUrl = "";
    if (action === "poll" || action === "refresh") await this.onChange(state.webBibles === true);
    return {
      signedIn: state.signedIn === true,
      email: state.email || "",
      webBibles: state.webBibles === true,
      cloudSync: state.cloudSync === true,
      ...(action === "logout" ? { revoked: state.revoked === true } : {}),
    };
  }

  close() {
    this.client.close();
  }
}

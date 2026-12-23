import { spawnSync } from "node:child_process";

const endpoint = process.env.AZURE_SIGNING_ENDPOINT ?? "https://cus.codesigning.azure.net/";
const accountName = process.env.AZURE_SIGNING_ACCOUNT_NAME ?? "EMSMedia";
const profileName = process.env.AZURE_SIGNING_CERTIFICATE_PROFILE_NAME ?? "emskey";
const trustedSigningStore = "TRUSTEDSIGNING";
const timestampUrl = "http://timestamp.acs.microsoft.com/";
const edition = process.argv.includes("--edition=paid") ? "paid" : "free";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    ...options,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? "unknown"}`);
  }
}

function capture(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? "unknown"}: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function signFiles(accessToken, ...patterns) {
  run("jsign", [
    "--storetype", trustedSigningStore,
    "--keystore", endpoint,
    "--storepass", accessToken,
    "--alias", `${accountName}/${profileName}`,
    "--tsaurl", timestampUrl,
    "--tsmode", "RFC3161",
    "--replace",
    ...patterns,
  ]);
}

console.log(`Building the ${edition} Windows app with electron-builder...`);
run("yarn", [edition === "paid" ? "build-paid" : "build"]);
run("yarn", ["electron-builder", "--win", "dir", "--publish=never"]);

console.log("Getting a short-lived Azure access token via the logged-in Azure CLI...");
const accessToken = capture("az", [
  "account", "get-access-token",
  "--resource", "https://codesigning.azure.net",
  "--query", "accessToken",
  "--output", "tsv",
]);
if (!accessToken) throw new Error("Azure CLI returned an empty access token. Run `az login` and try again.");

console.log("Signing the packaged EMS app and sidecar executables and DLLs...");
signFiles(accessToken, "dist/win-unpacked/**/*.exe", "dist/win-unpacked/**/*.dll");

console.log("Building the NSIS installer from the signed app directory...");
run("yarn", [
  "electron-builder", "--win", "nsis",
  "--prepackaged", "dist/win-unpacked",
  "--publish=never",
]);

console.log("Signing the NSIS installer...");
signFiles(accessToken, "dist/*.exe");
console.log("Signed Windows build is ready in dist/.");

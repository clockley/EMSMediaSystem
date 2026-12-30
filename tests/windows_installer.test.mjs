import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const packageMetadata = require("../package.json");
const nsiPath = path.join(repoRoot, "build-scripts", "windows-installer.nsi");

function findCachedNsis() {
  const cacheRoot = path.join(os.homedir(), ".cache", "electron-builder");
  if (!existsSync(cacheRoot)) return null;

  let makensisPath = null;
  let nsisDir = null;
  let pluginsDir = null;

  const walk = (dir, depth = 0) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "x86-unicode" && existsSync(path.join(fullPath, "StdUtils.dll"))) {
          pluginsDir = fullPath;
        }
        walk(fullPath, depth + 1);
      } else if (
        entry.name === "makensis" &&
        path.basename(dir) === "linux" &&
        existsSync(path.join(path.dirname(dir), "Include", "MUI2.nsh"))
      ) {
        makensisPath = fullPath;
        nsisDir = path.dirname(dir);
      }
    }
  };

  walk(cacheRoot);
  if (!makensisPath || !nsisDir || !pluginsDir) return null;
  return { makensisPath, nsisDir, pluginsDir };
}

function findNsisTemplatesDir() {
  const storeDir = path.join(repoRoot, "node_modules", ".store");
  if (!existsSync(storeDir)) return null;
  for (const entry of readdirSync(storeDir)) {
    if (entry.startsWith("app-builder-lib-")) {
      const candidate = path.join(storeDir, entry, "package", "templates", "nsis");
      if (existsSync(candidate)) return candidate;
    }
  }
  const direct = path.join(repoRoot, "node_modules", "app-builder-lib", "templates", "nsis");
  return existsSync(direct) ? direct : null;
}

function buildTestScript(templatesDir, pluginsDir) {
  const scriptContent = readFileSync(nsiPath, "utf8");
  const flagMacros = ["updated", "force-run", "keep-shortcuts", "no-desktop-shortcut", "delete-app-data", "allusers", "currentuser"]
    .map((flagName) => {
      const varName = (
        flagName === "allusers" ? "isForAllUsers" :
        flagName === "currentuser" ? "isForCurrentUser" :
        "is" + flagName[0].toUpperCase() + flagName.slice(1)
      ).replace(/-+(\w)/g, (_, c) => c.toUpperCase());
      return `!macro _${varName} _a _b _t _f\n  \${StdUtils.TestParameter} $R9 "${flagName}"\n  StrCmp "$R9" "true" \`\${_t}\` \`\${_f}\`\n!macroend\n!define ${varName} \`"" ${varName} ""\``;
    })
    .join("\n");

  const langStrings = [
    ["win7Required", "Windows 7 and above is required"],
    ["x64WinRequired", "64-bit Windows is required"],
    ["appRunning", "${PRODUCT_NAME} is running."],
    ["appCannotBeClosed", "${PRODUCT_NAME} cannot be closed."],
    ["appClosing", "Closing running ${PRODUCT_NAME}..."],
    ["chooseInstallationOptions", "Choose Installation Options"],
    ["whoShouldThisApplicationBeInstalledFor", "Who should this application be installed for?"],
    ["selectUserMode", "Please select whether you wish to make this software available to all users or just yourself"],
    ["forAll", "Anyone who uses this computer (&all users)"],
    ["onlyForMe", "Only for &me"],
    ["freshInstallForCurrent", "Fresh install for current user only."],
    ["freshInstallForAll", "Fresh install for all users."],
    ["loginWithAdminAccount", "You need to login with an admin account."],
  ].map(([id, text]) => `LangString ${id} 1033 "${text}"`).join("\n");

  return [
    `!include "${path.join(templatesDir, "include", "StdUtils.nsh")}"`,
    `!addincludedir "${path.join(templatesDir, "include")}"`,
    `!addplugindir /x86-unicode "${pluginsDir}"`,
    flagMacros,
    `!macro addLangs\n  !insertmacro MUI_LANGUAGE "English"\n!macroend`,
    langStrings,
    `!include "${path.join(templatesDir, "include", "FileAssociation.nsh")}"`,
    scriptContent,
  ].join("\n\n");
}

function runMakensis(nsis, templatesDir, fullScript, args) {
  try {
    execFileSync(nsis.makensisPath, args, {
      input: fullScript,
      env: { ...process.env, NSISDIR: nsis.nsisDir },
      cwd: templatesDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    const stdout = error.stdout?.toString?.("utf8") ?? "";
    const stderr = error.stderr?.toString?.("utf8") ?? "";
    throw new Error(`makensis failed:\n${stdout}\n${stderr}`);
  }
}

test("package.json configures unversioned executable and dual-mode custom NSIS script", () => {
  const { build } = packageMetadata;
  assert.equal("extends" in build, false);
  assert.equal(build.files.includes("!derived/windows-installer.json"), false);
  assert.equal(build.appId, "church.ems.app");
  assert.equal(build.win.executableName, "EMS Media System");
  assert.deepEqual(build.win.fileAssociations, [
    {
      ext: "emproj",
      name: "EMS.MediaSystem.Project",
      description: "EMS Media System Project",
      role: "Editor",
    },
  ]);
  assert.equal(build.nsis.script, "build-scripts/windows-installer.nsi");
  assert.equal("include" in build.nsis, false);
  assert.equal(build.nsis.oneClick, false);
  assert.equal(build.nsis.perMachine, false);
  assert.equal(build.nsis.allowElevation, true);
  assert.equal(build.nsis.allowToChangeInstallationDirectory, true);
});

test("Makefile no longer generates derived/windows-installer.json", () => {
  const makefile = readFileSync(path.join(repoRoot, "Makefile"), "utf8");
  assert.doesNotMatch(makefile, /windows-installer\.json/);
  assert.doesNotMatch(makefile, /WINDOWS_INSTALLER_CONFIG/);
  assert.equal(existsSync(path.join(repoRoot, "build-scripts", "versioned-windows-installer.nsh")), false);
});

test("NSIS script implements merged mode/folder page, CLI flags, runtime vars, and marker file", () => {
  const script = readFileSync(nsiPath, "utf8");
  assert.match(script, /\/UPGRADE/);
  assert.match(script, /\/SIDEBYSIDE/);
  assert.match(script, /\/REGISTER_FILE_ASSOC/);
  assert.match(script, /\/NO_FILE_ASSOC/);
  assert.match(script, /InstallSlotPageCreate/);
  assert.match(script, /SlotPage\.FileAssoc/);
  assert.match(script, /NSD_CreateDirRequest/);
  assert.match(script, /NSD_CreateBrowseButton/);
  assert.match(script, /SelectFolderDialog/);
  assert.match(script, /SlotBrowseClicked/);
  assert.doesNotMatch(script, /MUI_PAGE_DIRECTORY/);
  assert.match(script, /Var installAppId/);
  assert.match(script, /Var installRegKey/);
  assert.match(script, /Var uninstallRegKey/);
  assert.match(script, /Var shortcutName/);
  assert.match(script, /Var uninstallDisplayName/);
  assert.match(script, /Var registerFileAssoc/);
  assert.match(script, /Var fileAssocProgId/);
  assert.match(script, /WriteINIStr "\$INSTDIR\\\$\{INSTALL_METADATA_FILENAME\}"/);
  assert.match(script, /ReadINIStr \$installSlotMode "\$INSTDIR\\\$\{INSTALL_METADATA_FILENAME\}"/);
  assert.match(script, /!ifmacrondef APP_ASSOCIATE/);
  assert.match(script, /Function setInstallSectionSpaceRequired/);
});

test("NSIS script compiles cleanly with makensis -WX (production defines and APP_BUILD_DIR)", (t) => {
  const nsis = findCachedNsis();
  const templatesDir = findNsisTemplatesDir();
  if (!nsis || !templatesDir) {
    t.skip("electron-builder cached makensis or templates not available");
    return;
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ems-nsis-test-"));
  try {
    const fullScript = buildTestScript(templatesDir, nsis.pluginsDir);
    const commonDefines = [
      "-WX",
      "-INPUTCHARSET", "UTF8",
      "-DAPP_ID=church.ems.app",
      "-DAPP_GUID=0da89450-e637-583d-91b7-1c3b02d70f8c",
      "-DUNINSTALL_APP_KEY=0da89450-e637-583d-91b7-1c3b02d70f8c",
      "-DPRODUCT_NAME=EMS Media System",
      "-DPRODUCT_FILENAME=EMS Media System",
      "-DAPP_FILENAME=EMS Media System",
      "-DAPP_DESCRIPTION=Church and worship media presentation software for Linux and Windows",
      `-DVERSION=${packageMetadata.version}`,
      `-DPROJECT_DIR=${repoRoot}`,
      `-DBUILD_RESOURCES_DIR=${path.join(repoRoot, "build")}`,
      `-DAPP_PACKAGE_NAME=${packageMetadata.name}`,
      "-DCOMPANY_NAME=Christian Lockley",
      "-DMULTIUSER_INSTALLMODE_ALLOW_ELEVATION",
      "-DINSTALL_MODE_PER_ALL_USERS_REQUIRED",
      "-DallowToChangeInstallationDirectory",
      "-DSHORTCUT_NAME=EMS Media System",
      `-DUNINSTALL_DISPLAY_NAME=EMS Media System ${packageMetadata.version}`,
      "-XUnicode true",
    ];

    // 1. Production electron-builder define set (embedded 7z + MUI bitmaps/icons + UNINSTALL_URL_* + UNINSTALLER_OUT_FILE)
    const dummy7z = path.join(tmpDir, `emsmediasystem-${packageMetadata.version}-x64.nsis.7z`);
    writeFileSync(dummy7z, "dummy-7z");
    const prodOutFile = path.join(tmpDir, `EMS Media System Setup ${packageMetadata.version}-prod.exe`);
    const iconPath = path.join(repoRoot, "build", "icon.ico");
    runMakensis(nsis, templatesDir, fullScript, [
      ...commonDefines,
      "-DUNINSTALL_URL_HELP=https://ems.church",
      "-DUNINSTALL_URL_INFO_ABOUT=https://ems.church",
      "-DUNINSTALL_URL_UPDATE_INFO=https://ems.church",
      "-DUNINSTALL_URL_README=https://ems.church",
      `-DMUI_ICON=${iconPath}`,
      `-DMUI_UNICON=${iconPath}`,
      `-DAPP_64=${dummy7z}`,
      `-DAPP_64_NAME=${path.basename(dummy7z)}`,
      `-DAPP_64_HASH=${"0".repeat(128)}`,
      "-DAPP_64_UNPACKED_SIZE=909054",
      "-DAPP_INSTALLER_STORE_FILE=emsmediasystem-updater\\installer.exe",
      "-DCOMPRESSION_METHOD=7z",
      "-DMUI_WELCOMEFINISHPAGE_BITMAP=${NSISDIR}\\Contrib\\Graphics\\Wizard\\nsis3-metro.bmp",
      "-DMUI_UNWELCOMEFINISHPAGE_BITMAP=${NSISDIR}\\Contrib\\Graphics\\Wizard\\nsis3-metro.bmp",
      "-DESTIMATED_SIZE=909053",
      "-DCOMPRESS=auto",
      "-DUNINSTALLER_OUT_FILE",
      `-XOutFile "${prodOutFile}"`,
      "-",
    ]);
    assert.equal(existsSync(prodOutFile), true);

    // 2. APP_BUILD_DIR build (used for Wine smoke testing)
    const appDir = path.join(tmpDir, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(path.join(appDir, "EMS Media System.exe"), "stub");
    const dirOutFile = path.join(tmpDir, `EMS Media System Setup ${packageMetadata.version}-dir.exe`);
    runMakensis(nsis, templatesDir, fullScript, [
      ...commonDefines,
      "-DAPP_64",
      `-DAPP_BUILD_DIR=${appDir}`,
      `-XOutFile "${dirOutFile}"`,
      "-",
    ]);
    assert.equal(existsSync(dirOutFile), true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

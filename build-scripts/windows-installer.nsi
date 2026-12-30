; EMS Media System dual-mode Windows NSIS installer (custom electron-builder nsis.script).
;
; Supports both:
;   - Upgrade / Standard install (default, unversioned slot: church.ems.app)
;   - Side-by-Side install (versioned slot: church.ems.app.<version>)
;
; Runtime switches (also available via the wizard):
;   /UPGRADE              Select Upgrade / Standard install (default)
;   /SIDEBYSIDE           Select Side-by-Side install for ${VERSION}
;   /REGISTER_FILE_ASSOC  Register .emproj file association
;   /NO_FILE_ASSOC        Skip .emproj file association
;   /allusers             Install/uninstall for all users (per-machine)
;   /currentuser          Install/uninstall for current user only (per-user)
;   /D=<path>             Override target directory (must be last, unquoted)
;
; electron-builder prepends StdUtils.nsh, flag macros, addLangs, plugin dirs,
; assisted/common message LangStrings, and FileAssociation.nsh (when configured).

!include "x64.nsh"
!include "WinVer.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"
!include "MUI2.nsh"
!include "UAC.nsh"
!include "extractAppPackage.nsh"

!ifmacrondef APP_ASSOCIATE
  !include "FileAssociation.nsh"
!endif

; ---------------------------------------------------------------------------
; Compile-time constants
; ---------------------------------------------------------------------------
!define INSTALL_METADATA_FILENAME "ems-install.ini"
!define APP_EXECUTABLE_FILENAME "${PRODUCT_FILENAME}.exe"
!define UNINSTALL_FILENAME "Uninstall ${PRODUCT_FILENAME}.exe"
!define DEFAULT_FILE_ASSOC_EXT "emproj"
!define DEFAULT_FILE_ASSOC_DESC "EMS Media System Project"
!define DEFAULT_BASE_APP_ID "church.ems.app"
!define DEFAULT_BASE_PROG_ID "EMS.MediaSystem"
!define FOLDERID_UserProgramFiles {5CD7AEE2-2219-4A67-B85D-6C9CE15660CB}
!define KF_FLAG_CREATE 0x00008000

!searchreplace _VERSION_ID_STEP1 "${VERSION}" "+" "-"
!searchreplace _VERSION_ID_STEP2 "${_VERSION_ID_STEP1}" " " "-"
!searchreplace VERSION_ID "${_VERSION_ID_STEP2}" "\" "-"

!define UPGRADE_APP_ID "${DEFAULT_BASE_APP_ID}"
!define UPGRADE_INSTALL_REG_KEY "Software\${UPGRADE_APP_ID}"
!define UPGRADE_UNINSTALL_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UPGRADE_APP_ID}"
!define UPGRADE_SHORTCUT_NAME "${PRODUCT_NAME}"
!define UPGRADE_DISPLAY_NAME "${PRODUCT_NAME}"
!define UPGRADE_PROG_ID "${DEFAULT_BASE_PROG_ID}.Project"

!define SBS_APP_ID "${DEFAULT_BASE_APP_ID}.${VERSION_ID}"
!define SBS_INSTALL_REG_KEY "Software\${SBS_APP_ID}"
!define SBS_UNINSTALL_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${SBS_APP_ID}"
!define SBS_SHORTCUT_NAME "${PRODUCT_NAME} ${VERSION}"
!define SBS_DISPLAY_NAME "${PRODUCT_NAME} ${VERSION}"
!define SBS_PROG_ID "${DEFAULT_BASE_PROG_ID}.${VERSION_ID}.Project"

!define LEGACY_INSTALL_REG_KEY "Software\${APP_GUID}"
!define LEGACY_UNINSTALL_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}"

BrandingText "${PRODUCT_NAME} ${VERSION}"
ShowInstDetails nevershow
ShowUninstDetails nevershow
FileBufSize 64
RequestExecutionLevel user

!searchreplace DoubleAmpersand "${PRODUCT_NAME}" "&" "&&"
Name "${PRODUCT_NAME}" "${DoubleAmpersand}"

; ---------------------------------------------------------------------------
; Runtime variables (shared declarations; installer/uninstaller hold separate state)
; ---------------------------------------------------------------------------
Var installMode                  ; "CurrentUser" or "all"
Var installSlotMode              ; "upgrade" or "sidebyside"
Var installAppId                 ; church.ems.app or church.ems.app.<version>
Var installRegKey                ; Software\<installAppId>
Var uninstallRegKey              ; Software\Microsoft\Windows\CurrentVersion\Uninstall\<installAppId>
Var shortcutName                 ; EMS Media System or EMS Media System <version>
Var uninstallDisplayName         ; EMS Media System or EMS Media System <version>
Var registerFileAssoc            ; "1" or "0"
Var fileAssocProgId              ; EMS.MediaSystem.Project or EMS.MediaSystem.<version>.Project

Var appExe
Var launchLink
Var newStartMenuLink
Var oldStartMenuLink
Var newDesktopLink
Var oldDesktopLink
Var oldShortcutName
Var keepShortcuts
Var isTryToKeepShortcuts
Var isDeleteAppData
Var explicitDirParam
Var lastAutoInstDir
Var forceScope                   ; "" | "all" | "current"
Var hasPerUserScope
Var hasPerMachineScope
Var perUserUpgradeFolder
Var perMachineUpgradeFolder
Var perUserSbsFolder
Var perMachineSbsFolder

Var ScopePage
Var ScopePage.Text
Var ScopePage.AllUsers
Var ScopePage.CurrentUser
Var ScopePage.HintLabel
Var ScopeHasTwoOptions

Var SlotPage
Var SlotPage.Text
Var SlotPage.Upgrade
Var SlotPage.SideBySide
Var SlotPage.FileAssoc
Var SlotPage.DirLabel
Var SlotPage.DirInput
Var SlotPage.BrowseBtn
Var SlotPage.HintLabel

Var IsPowerShellAvailable
Var CmdPath
Var PowerShellPath
Var currentPid
Var uninstallExitCode
Var uninstallRootKey
Var oldInstallRegKey
Var oldUninstallRegKey
Var oldInstallDir
Var oldUninstallString
Var oldUninstallFileName
Var oldUninstallTemp

; ---------------------------------------------------------------------------
; Helper macros
; ---------------------------------------------------------------------------
!macro quitSuccess
  SetErrorLevel 0
  Quit
!macroend

!macro check64BitAndSetRegView
  ${If} ${IsWin2000}
  ${OrIf} ${IsWinME}
  ${OrIf} ${IsWinXP}
  ${OrIf} ${IsWinVista}
    MessageBox MB_OK "$(win7Required)"
    Quit
  ${EndIf}

  !ifdef APP_ARM64
    ${If} ${RunningX64}
      SetRegView 64
    ${EndIf}
    ${If} ${IsNativeARM64}
      SetRegView 64
    ${EndIf}
  !else
    !ifdef APP_64
      ${If} ${RunningX64}
        SetRegView 64
      ${Else}
        !ifndef APP_32
          MessageBox MB_OK|MB_ICONEXCLAMATION "$(x64WinRequired)"
          Quit
        !endif
      ${EndIf}
    !endif
  !endif
!macroend

!macro setSpaceRequired SECTION_ID
  !ifdef APP_64_UNPACKED_SIZE
    !ifdef APP_32_UNPACKED_SIZE
      !ifdef APP_ARM64_UNPACKED_SIZE
        ${If} ${IsNativeARM64}
          SectionSetSize ${SECTION_ID} ${APP_ARM64_UNPACKED_SIZE}
        ${ElseIf} ${IsNativeAMD64}
          SectionSetSize ${SECTION_ID} ${APP_64_UNPACKED_SIZE}
        ${Else}
          SectionSetSize ${SECTION_ID} ${APP_32_UNPACKED_SIZE}
        ${EndIf}
      !else
        ${If} ${RunningX64}
          SectionSetSize ${SECTION_ID} ${APP_64_UNPACKED_SIZE}
        ${Else}
          SectionSetSize ${SECTION_ID} ${APP_32_UNPACKED_SIZE}
        ${EndIf}
      !endif
    !else
      SectionSetSize ${SECTION_ID} ${APP_64_UNPACKED_SIZE}
    !endif
  !else
    !ifdef APP_32_UNPACKED_SIZE
      SectionSetSize ${SECTION_ID} ${APP_32_UNPACKED_SIZE}
    !endif
  !endif
!macroend

; Parse /D=<path> manually because NSIS strips quotes/spaces around /D specially.
!macro GetDParameter outVar
  Push $R8
  Push $R9
  Push $R7
  Push $R6
  Push $R5

  ${StdUtils.GetAllParameters} $R8 "0"
  StrCpy $R9 ""

  StrLen $R7 $R8
  IntOp $R7 $R7 - 2
  StrCpy $R6 0

  ${Do}
    StrCpy $R5 $R8 3 $R6
    ${If} $R5 == "/D="
    ${OrIf} $R5 == "/d="
      IntOp $R6 $R6 + 3
      StrCpy $R9 $R8 "" $R6
      ${Break}
    ${EndIf}
    IntOp $R6 $R6 + 1
  ${LoopUntil} $R6 > $R7

  StrCpy ${outVar} $R9
  Pop $R5
  Pop $R6
  Pop $R7
  Pop $R9
  Pop $R8
!macroend

!macro copyFile FROM TO
  ${StdUtils.GetParentPath} $R5 `${TO}`
  CreateDirectory `$R5`
  ClearErrors
  CopyFiles /SILENT `${FROM}` `${TO}`
!macroend

!macro readReg VAR ROOT_KEY SUB_KEY NAME
  ${If} "${ROOT_KEY}" == "SHELL_CONTEXT"
    ReadRegStr "${VAR}" SHELL_CONTEXT "${SUB_KEY}" "${NAME}"
  ${ElseIf} "${ROOT_KEY}" == "HKEY_CURRENT_USER"
    ReadRegStr "${VAR}" HKEY_CURRENT_USER "${SUB_KEY}" "${NAME}"
  ${ElseIf} "${ROOT_KEY}" == "HKEY_LOCAL_MACHINE"
    ReadRegStr "${VAR}" HKEY_LOCAL_MACHINE "${SUB_KEY}" "${NAME}"
  ${EndIf}
!macroend

; Read default Programs root folder for the given mode ("CurrentUser" or "all") into OUTVAR.
!macro getProgramsRoot MODE OUTVAR
  ${If} "${MODE}" == "all"
    StrCpy ${OUTVAR} "$PROGRAMFILES"
    !ifdef APP_64
      ${If} ${RunningX64}
        StrCpy ${OUTVAR} "$PROGRAMFILES64"
      ${EndIf}
    !endif
  ${Else}
    StrCpy ${OUTVAR} "$LOCALAPPDATA\Programs"
    Push $1
    Push $2
    StrCpy $2 0
    System::Call 'SHELL32::SHGetKnownFolderPath(g "${FOLDERID_UserProgramFiles}", i ${KF_FLAG_CREATE}, p 0, *p .r2)i.r1'
    ${If} $1 == 0
      System::Call 'KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p'
      StrCpy ${OUTVAR} $0
    ${EndIf}
    ${If} $2 != 0
      System::Call 'OLE32::CoTaskMemFree(p r2)'
    ${EndIf}
    Pop $2
    Pop $1
  ${EndIf}
!macroend

; Single-instance installer mutex (skipped for elevated inner UAC instance).
!macro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
  !define _inst_uid ${__LINE__}
  BringToFront
  !define /ifndef SYSTYPE_PTR p
  System::Call 'kernel32::CreateMutex(${SYSTYPE_PTR}0, i1, t"${APP_GUID}")?e'
  Pop $0
  IntCmpU $0 183 0 _inst_launch_${_inst_uid} _inst_launch_${_inst_uid}
    StrLen $0 "$(^SetupCaption)"
    IntOp $0 $0 + 1
    StrCpy $1 ""
    _inst_loop_${_inst_uid}:
      FindWindow $1 "#32770" "" "" $1
      StrCmp 0 $1 _inst_notfound_${_inst_uid}
      System::Call 'user32::GetWindowText(${SYSTYPE_PTR}r1, t.r2, ir0)'
      StrCmp $2 "$(^SetupCaption)" 0 _inst_loop_${_inst_uid}
      SendMessage $1 0x112 0xF120 0 /TIMEOUT=2000
      System::Call "user32::SetForegroundWindow(${SYSTYPE_PTR}r1)"
    _inst_notfound_${_inst_uid}:
      Abort
  _inst_launch_${_inst_uid}:
  !undef _inst_uid
!macroend

; Path-scoped running-process check usable by both installer and uninstaller.
!macro DEFINE_APP_RUNNING_FUNCS PREFIX
  Function ${PREFIX}CheckAppRunning
    ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      Return
    ${EndIf}

    StrCpy $CmdPath "$SYSDIR\cmd.exe"
    StrCpy $PowerShellPath "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"

    System::Call 'kernel32::GetCurrentProcessId() i.r0'
    StrCpy $currentPid $0

    ; Verify PowerShell is genuinely functional (Wine ships a no-op stub that always exits 0)
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "exit 1"`
    Pop $0
    ${If} $0 == 1
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"`
      Pop $0
      ${If} $0 == 0
        nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "if ((Get-ExecutionPolicy -Scope Process) -eq 'Restricted') { exit 1 } else { exit 0 }"`
        Pop $0
      ${EndIf}
    ${Else}
      StrCpy $0 1
    ${EndIf}
    ${If} $0 != 0
      StrCpy $IsPowerShellAvailable "1"
    ${Else}
      StrCpy $IsPowerShellAvailable "0"
    ${EndIf}

    ${If} ${isUpdated}
      Sleep 300
    ${EndIf}

    Call ${PREFIX}FindAppProcess
    Pop $R0
    ${If} $R0 != 0
      Return
    ${EndIf}

    ${If} ${isUpdated}
      Sleep 1000
    ${Else}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +2
      Quit
    ${EndIf}

    DetailPrint "$(appClosing)"
    Push 0
    Call ${PREFIX}KillAppProcess
    Sleep 300

    StrCpy $R1 0
    ${Do}
      IntOp $R1 $R1 + 1
      Call ${PREFIX}FindAppProcess
      Pop $R0
      ${If} $R0 != 0
        ${Break}
      ${EndIf}

      Sleep 1000
      Push 1
      Call ${PREFIX}KillAppProcess
      Call ${PREFIX}FindAppProcess
      Pop $R0
      ${If} $R0 != 0
        ${Break}
      ${EndIf}

      DetailPrint `Waiting for "${PRODUCT_NAME}" to close.`
      Sleep 2000

      ${If} $R1 > 1
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +2
        Quit
        StrCpy $R1 0
      ${EndIf}
    ${Loop}
  FunctionEnd

  Function ${PREFIX}FindAppProcess
    ${If} $IsPowerShellAvailable == "0"
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$$p = '$INSTDIR'.TrimEnd('\') + '\'; if ((Get-CimInstance -ClassName Win32_Process | ? {$$_.ProcessId -ne $currentPid -and $$_.Path -and $$_.Path.StartsWith($$p, 'CurrentCultureIgnoreCase') -and $$_.Name -ine '${UNINSTALL_FILENAME}'}).Count -gt 0) { exit 0 } else { exit 1 }"`
      Pop $0
    ${Else}
      ${If} $installMode == "all"
        nsExec::Exec `"$CmdPath" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
      ${Else}
        nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
      ${EndIf}
      Pop $0
    ${EndIf}
    Push $0
  FunctionEnd

  Function ${PREFIX}KillAppProcess
    Exch $R2 ; 0 = graceful, 1 = force
    ${If} $IsPowerShellAvailable == "0"
      ${If} $R2 == 1
        nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$$p = '$INSTDIR'.TrimEnd('\') + '\'; Get-CimInstance -ClassName Win32_Process | ? {$$_.ProcessId -ne $currentPid -and $$_.Path -and $$_.Path.StartsWith($$p, 'CurrentCultureIgnoreCase') -and $$_.Name -ine '${UNINSTALL_FILENAME}'} | % { Stop-Process -Id $$_.ProcessId -Force }"`
      ${Else}
        nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$$p = '$INSTDIR'.TrimEnd('\') + '\'; Get-CimInstance -ClassName Win32_Process | ? {$$_.ProcessId -ne $currentPid -and $$_.Path -and $$_.Path.StartsWith($$p, 'CurrentCultureIgnoreCase') -and $$_.Name -ine '${UNINSTALL_FILENAME}'} | % { Stop-Process -Id $$_.ProcessId }"`
      ${EndIf}
    ${Else}
      ${If} $installMode == "all"
        ${If} $R2 == 1
          nsExec::Exec `taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $currentPid"`
        ${Else}
          nsExec::Exec `taskkill /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $currentPid"`
        ${EndIf}
      ${Else}
        ${If} $R2 == 1
          nsExec::Exec `"$CmdPath" /C taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $currentPid" /FI "USERNAME eq %USERNAME%"`
        ${Else}
          nsExec::Exec `"$CmdPath" /C taskkill /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $currentPid" /FI "USERNAME eq %USERNAME%"`
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Pop $R2
  FunctionEnd
!macroend

!macro setScopeVars MODE
  StrCpy $installMode "${MODE}"
  ${If} "${MODE}" == "all"
    SetShellVarContext all
  ${Else}
    SetShellVarContext current
  ${EndIf}
!macroend

; Apply the 4 runtime variables based on $installMode and $installSlotMode.
!macro APPLY_INSTALL_SLOT_VARS
  Call ApplyInstallSlotVariables
!macroend

; ---------------------------------------------------------------------------
; Wizard pages (Scope -> Install Mode -> InstFiles -> Finish)
; ---------------------------------------------------------------------------
; Page 1: Per-user vs All-users scope (triggers UAC elevation BEFORE Mode page)
PageEx custom
  PageCallbacks ScopePageCreate ScopePageLeave
  Caption " "
PageExEnd

; Page 2: Upgrade / Standard vs Side-by-Side mode + .emproj checkbox + folder picker
PageEx custom
  PageCallbacks InstallSlotPageCreate InstallSlotPageLeave
  Caption " "
PageExEnd

; Page 3: Installing files
!insertmacro MUI_PAGE_INSTFILES

; Page 4: Finish page with "Run EMS Media System" option
Function StartApp
  ${If} ${isUpdated}
    StrCpy $1 "--updated"
  ${Else}
    StrCpy $1 ""
  ${EndIf}
  ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
FunctionEnd

!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
!insertmacro MUI_PAGE_FINISH

; Uninstaller pages
!insertmacro MUI_UNPAGE_WELCOME
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

; electron-builder requires addLangs AFTER all page declarations.
!insertmacro addLangs

; ---------------------------------------------------------------------------
; Core installer helper functions
; ---------------------------------------------------------------------------
!insertmacro DEFINE_APP_RUNNING_FUNCS ""
!insertmacro DEFINE_APP_RUNNING_FUNCS "un."

Function RefreshInstalledFolders
  ReadRegStr $perUserUpgradeFolder HKCU "${UPGRADE_INSTALL_REG_KEY}" InstallLocation
  ${If} $perUserUpgradeFolder == ""
    ReadRegStr $perUserUpgradeFolder HKCU "${LEGACY_INSTALL_REG_KEY}" InstallLocation
  ${EndIf}
  ReadRegStr $perMachineUpgradeFolder HKLM "${UPGRADE_INSTALL_REG_KEY}" InstallLocation
  ${If} $perMachineUpgradeFolder == ""
    ReadRegStr $perMachineUpgradeFolder HKLM "${LEGACY_INSTALL_REG_KEY}" InstallLocation
  ${EndIf}

  ReadRegStr $perUserSbsFolder HKCU "${SBS_INSTALL_REG_KEY}" InstallLocation
  ReadRegStr $perMachineSbsFolder HKLM "${SBS_INSTALL_REG_KEY}" InstallLocation

  StrCpy $hasPerUserScope "0"
  ${If} $perUserUpgradeFolder != ""
  ${OrIf} $perUserSbsFolder != ""
    StrCpy $hasPerUserScope "1"
  ${EndIf}

  StrCpy $hasPerMachineScope "0"
  ${If} $perMachineUpgradeFolder != ""
  ${OrIf} $perMachineSbsFolder != ""
    StrCpy $hasPerMachineScope "1"
  ${EndIf}
FunctionEnd

; Compute the resolved target directory for the given slot mode into top of stack.
Function ComputeSlotDefaultDir
  Exch $R1 ; "upgrade" or "sidebyside"
  Push $0
  Push $R0

  ${If} $R1 == "sidebyside"
    ${If} $installMode == "all"
      StrCpy $R0 $perMachineSbsFolder
    ${Else}
      StrCpy $R0 $perUserSbsFolder
    ${EndIf}
    ${If} $R0 == ""
      !insertmacro getProgramsRoot $installMode $0
      StrCpy $R0 "$0\${SBS_SHORTCUT_NAME}"
    ${EndIf}
  ${Else}
    ${If} $installMode == "all"
      StrCpy $R0 $perMachineUpgradeFolder
    ${Else}
      StrCpy $R0 $perUserUpgradeFolder
    ${EndIf}
    ${If} $R0 == ""
      !insertmacro getProgramsRoot $installMode $0
      StrCpy $R0 "$0\${UPGRADE_SHORTCUT_NAME}"
    ${EndIf}
  ${EndIf}

  StrCpy $R1 $R0
  Pop $R0
  Pop $0
  Exch $R1
FunctionEnd

Function ApplyInstallSlotVariables
  ${If} $installSlotMode == "sidebyside"
    StrCpy $installAppId "${SBS_APP_ID}"
    StrCpy $installRegKey "${SBS_INSTALL_REG_KEY}"
    StrCpy $uninstallRegKey "${SBS_UNINSTALL_REG_KEY}"
    StrCpy $shortcutName "${SBS_SHORTCUT_NAME}"
    StrCpy $uninstallDisplayName "${SBS_DISPLAY_NAME}"
    StrCpy $fileAssocProgId "${SBS_PROG_ID}"
  ${Else}
    StrCpy $installAppId "${UPGRADE_APP_ID}"
    StrCpy $installRegKey "${UPGRADE_INSTALL_REG_KEY}"
    StrCpy $uninstallRegKey "${UPGRADE_UNINSTALL_REG_KEY}"
    StrCpy $shortcutName "${UPGRADE_SHORTCUT_NAME}"
    StrCpy $uninstallDisplayName "${UPGRADE_DISPLAY_NAME}"
    StrCpy $fileAssocProgId "${UPGRADE_PROG_ID}"
  ${EndIf}

  ; Preserve /D= and any custom path manually edited by the user on the Directory page.
  ${If} $explicitDirParam != ""
    StrCpy $INSTDIR $explicitDirParam
  ${ElseIf} $INSTDIR == ""
  ${OrIf} $INSTDIR == $lastAutoInstDir
    Push $installSlotMode
    Call ComputeSlotDefaultDir
    Pop $INSTDIR
    StrCpy $lastAutoInstDir $INSTDIR
  ${EndIf}
FunctionEnd

; ---------------------------------------------------------------------------
; .onInit
; ---------------------------------------------------------------------------
Function .onInit
  Call setInstallSectionSpaceRequired
  !insertmacro check64BitAndSetRegView

  ${IfNot} ${UAC_IsInnerInstance}
    !insertmacro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
  ${EndIf}

  ${If} ${UAC_IsInnerInstance}
  ${AndIfNot} ${UAC_IsAdmin}
    SetErrorLevel 0x666666
    Quit
  ${EndIf}

  ; Defaults
  StrCpy $installSlotMode "upgrade"
  StrCpy $registerFileAssoc "1"
  StrCpy $forceScope ""
  StrCpy $lastAutoInstDir ""
  !insertmacro GetDParameter $explicitDirParam

  ; Parse CLI switches
  ${GetParameters} $R0

  ClearErrors
  ${GetOptions} $R0 "/allusers" $R1
  ${IfNot} ${Errors}
    StrCpy $forceScope "all"
  ${EndIf}

  ClearErrors
  ${GetOptions} $R0 "/currentuser" $R1
  ${IfNot} ${Errors}
    StrCpy $forceScope "current"
  ${EndIf}

  ClearErrors
  ${GetOptions} $R0 "/SIDEBYSIDE" $R1
  ${IfNot} ${Errors}
    StrCpy $installSlotMode "sidebyside"
    StrCpy $registerFileAssoc "0"
  ${EndIf}

  ClearErrors
  ${GetOptions} $R0 "/UPGRADE" $R1
  ${IfNot} ${Errors}
    StrCpy $installSlotMode "upgrade"
    StrCpy $registerFileAssoc "1"
  ${EndIf}

  ClearErrors
  ${GetOptions} $R0 "/REGISTER_FILE_ASSOC" $R1
  ${IfNot} ${Errors}
    StrCpy $registerFileAssoc "1"
  ${EndIf}

  ClearErrors
  ${GetOptions} $R0 "/NO_FILE_ASSOC" $R1
  ${IfNot} ${Errors}
    StrCpy $registerFileAssoc "0"
  ${EndIf}

  ; Determine default scope from CLI or existing installations
  Call RefreshInstalledFolders
  ${If} $forceScope == "all"
    !insertmacro setScopeVars "all"
  ${ElseIf} $forceScope == "current"
    !insertmacro setScopeVars "CurrentUser"
  ${ElseIf} $hasPerMachineScope == "1"
  ${AndIf} $hasPerUserScope == "0"
    !insertmacro setScopeVars "all"
  ${Else}
    !insertmacro setScopeVars "CurrentUser"
  ${EndIf}

  ; Force initial auto-computed $INSTDIR (unless /D= was supplied)
  StrCpy $INSTDIR ""
  !insertmacro APPLY_INSTALL_SLOT_VARS
FunctionEnd

; ---------------------------------------------------------------------------
; Page 1: Per-user vs All-users scope
; ---------------------------------------------------------------------------
Function ScopePageCreate
  ${If} ${UAC_IsInnerInstance}
  ${AndIf} ${UAC_IsAdmin}
    !insertmacro setScopeVars "all"
    StrCpy $INSTDIR ""
    !insertmacro APPLY_INSTALL_SLOT_VARS
    Abort
  ${EndIf}

  ${If} $forceScope == "all"
    ${IfNot} ${UAC_IsAdmin}
      ShowWindow $HWNDPARENT ${SW_HIDE}
      !insertmacro UAC_RunElevated
      Quit
    ${EndIf}
    !insertmacro setScopeVars "all"
    StrCpy $INSTDIR ""
    !insertmacro APPLY_INSTALL_SLOT_VARS
    Abort
  ${EndIf}

  ${If} $forceScope == "current"
    !insertmacro setScopeVars "CurrentUser"
    StrCpy $INSTDIR ""
    !insertmacro APPLY_INSTALL_SLOT_VARS
    Abort
  ${EndIf}

  !insertmacro MUI_HEADER_TEXT "$(chooseInstallationOptions)" "$(whoShouldThisApplicationBeInstalledFor)"

  nsDialogs::Create 1018
  Pop $ScopePage
  ${If} $ScopePage == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0u 0u 300u 20u "$(selectUserMode)"
  Pop $ScopePage.Text

  ${NSD_CreateRadioButton} 10u 30u 280u 20u "$(forAll)"
  Pop $ScopePage.AllUsers

  System::Call "advapi32::GetUserName(t.r0,*i${NSIS_MAX_STRLEN})i"
  ${NSD_CreateRadioButton} 10u 50u 280u 20u "$(onlyForMe) ($0)"
  Pop $ScopePage.CurrentUser

  nsDialogs::SetUserData $ScopePage.AllUsers 1
  nsDialogs::SetUserData $ScopePage.CurrentUser 0

  ${IfNot} ${UAC_IsAdmin}
    !ifdef MULTIUSER_INSTALLMODE_ALLOW_ELEVATION
      StrCpy $ScopeHasTwoOptions "1"
    !else
      SendMessage $ScopePage.AllUsers ${WM_SETTEXT} 0 "STR:$(forAll) (must run as admin)"
      EnableWindow $ScopePage.AllUsers 0
      StrCpy $ScopeHasTwoOptions "0"
    !endif
  ${Else}
    StrCpy $ScopeHasTwoOptions "1"
  ${EndIf}

  ${If} $ScopeHasTwoOptions == "1"
    ${NSD_OnClick} $ScopePage.CurrentUser ScopePageChanged
    ${NSD_OnClick} $ScopePage.AllUsers ScopePageChanged
  ${EndIf}

  ${NSD_CreateLabel} 0u 100u 280u 40u ""
  Pop $ScopePage.HintLabel

  ${If} $installMode == "all"
    SendMessage $ScopePage.AllUsers ${BM_SETCHECK} ${BST_CHECKED} 0
    Push $ScopePage.AllUsers
    Call ScopePageChanged
  ${Else}
    SendMessage $ScopePage.CurrentUser ${BM_SETCHECK} ${BST_CHECKED} 0
    Push $ScopePage.CurrentUser
    Call ScopePageChanged
  ${EndIf}

  ; Restore "&Next >" button text when navigating Back from Page 2
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:&Next >"

  nsDialogs::Show
FunctionEnd

Function ScopePageChanged
  Pop $1
  nsDialogs::GetUserData $1
  Pop $1
  GetDlgItem $0 $HWNDPARENT 1

  ${If} $1 == "0"
    ${If} $hasPerUserScope == "1"
      StrCpy $7 "Existing per-user installation detected."
    ${Else}
      StrCpy $7 "$(freshInstallForCurrent)"
    ${EndIf}
    SendMessage $0 ${BCM_SETSHIELD} 0 0
  ${Else}
    ${If} $hasPerMachineScope == "1"
      StrCpy $7 "Existing per-machine installation detected."
    ${Else}
      StrCpy $7 "$(freshInstallForAll)"
    ${EndIf}
    ${IfNot} ${UAC_IsAdmin}
      SendMessage $0 ${BCM_SETSHIELD} 0 1
    ${Else}
      SendMessage $0 ${BCM_SETSHIELD} 0 0
    ${EndIf}
  ${EndIf}

  SendMessage $ScopePage.HintLabel ${WM_SETTEXT} 0 "STR:$7"
FunctionEnd

Function ScopePageLeave
  SendMessage $ScopePage.AllUsers ${BM_GETCHECK} 0 0 $0
  ${If} $0 = ${BST_CHECKED}
    ${IfNot} ${UAC_IsAdmin}
      ShowWindow $HWNDPARENT ${SW_HIDE}
      !insertmacro UAC_RunElevated
      ${Switch} $0
        ${Case} 0
          ${If} $1 = 1
            Quit
          ${EndIf}
          ${If} $1 = 3
          ${OrIf} $2 = 0x666666
            MessageBox MB_ICONSTOP|MB_TOPMOST|MB_SETFOREGROUND "$(loginWithAdminAccount)"
          ${EndIf}
          ${Break}
        ${Case} 1223
          ${Break}
        ${Case} 1062
          MessageBox MB_ICONSTOP|MB_TOPMOST|MB_SETFOREGROUND "Logon service not running, aborting!"
          ${Break}
        ${Default}
          MessageBox MB_ICONSTOP|MB_TOPMOST|MB_SETFOREGROUND "Unable to elevate, error $0"
          ${Break}
      ${EndSwitch}
      ShowWindow $HWNDPARENT ${SW_SHOW}
      BringToFront
      Abort
    ${EndIf}
    !insertmacro setScopeVars "all"
  ${Else}
    !insertmacro setScopeVars "CurrentUser"
  ${EndIf}

  ; Recompute auto $INSTDIR if the user has not customized it
  ${If} $INSTDIR == $lastAutoInstDir
    StrCpy $INSTDIR ""
  ${EndIf}
  !insertmacro APPLY_INSTALL_SLOT_VARS
FunctionEnd

; ---------------------------------------------------------------------------
; Page 2: Upgrade / Standard vs Side-by-Side mode + folder picker
; ---------------------------------------------------------------------------
Function UpdateSlotHint
  SendMessage $SlotPage.Upgrade ${BM_GETCHECK} 0 0 $0
  ${If} $0 = ${BST_CHECKED}
    ${If} $installMode == "all"
      StrCpy $R4 $perMachineUpgradeFolder
    ${Else}
      StrCpy $R4 $perUserUpgradeFolder
    ${EndIf}
    ${If} $R4 != ""
      StrCpy $7 "Will upgrade the standard installation.$\r$\nKeeps your pinned taskbar icon and shortcuts."
    ${Else}
      StrCpy $7 "Will install in the standard location.$\r$\nFuture upgrades will update this folder in place."
    ${EndIf}
  ${Else}
    ${If} $installMode == "all"
      StrCpy $R4 $perMachineSbsFolder
    ${Else}
      StrCpy $R4 $perUserSbsFolder
    ${EndIf}
    ${If} $R4 != ""
      StrCpy $7 "Will reinstall/update version ${VERSION}.$\r$\nOther installed versions remain untouched."
    ${Else}
      StrCpy $7 "Will install alongside existing versions.$\r$\nGets its own shortcut and Add/Remove Programs entry."
    ${EndIf}
  ${EndIf}

  SendMessage $SlotPage.HintLabel ${WM_SETTEXT} 0 "STR:$7"
FunctionEnd

Function SlotRadioChanged
  Pop $1
  SendMessage $SlotPage.Upgrade ${BM_GETCHECK} 0 0 $0
  ${If} $0 = ${BST_CHECKED}
    SendMessage $SlotPage.FileAssoc ${BM_SETCHECK} ${BST_CHECKED} 0
    StrCpy $R2 "upgrade"
  ${Else}
    SendMessage $SlotPage.FileAssoc ${BM_SETCHECK} ${BST_UNCHECKED} 0
    StrCpy $R2 "sidebyside"
  ${EndIf}

  ; Update folder box automatically unless user picked/typed a custom path or passed /D=
  ${NSD_GetText} $SlotPage.DirInput $0
  ${If} $explicitDirParam == ""
    ${If} $0 == ""
    ${OrIf} $0 == $lastAutoInstDir
      Push $R2
      Call ComputeSlotDefaultDir
      Pop $R3
      ${NSD_SetText} $SlotPage.DirInput "$R3"
      StrCpy $lastAutoInstDir $R3
    ${EndIf}
  ${EndIf}

  Call UpdateSlotHint
FunctionEnd

Function SlotBrowseClicked
  Pop $1
  ${NSD_GetText} $SlotPage.DirInput $0
  nsDialogs::SelectFolderDialog "Select installation folder for ${PRODUCT_NAME}" "$0"
  Pop $1
  ${If} $1 != "error"
  ${AndIf} $1 != ""
    ${NSD_SetText} $SlotPage.DirInput "$1"
    Call UpdateSlotHint
  ${EndIf}
FunctionEnd

Function InstallSlotPageCreate
  ${If} ${isUpdated}
    Abort
  ${EndIf}

  !insertmacro MUI_HEADER_TEXT "Installation Mode" "Choose how and where to install ${PRODUCT_NAME} ${VERSION}"

  nsDialogs::Create 1018
  Pop $SlotPage
  ${If} $SlotPage == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0u 0u 300u 14u "How would you like to install ${PRODUCT_NAME} ${VERSION}?"
  Pop $SlotPage.Text

  ${NSD_CreateRadioButton} 10u 18u 285u 14u "&Upgrade / Standard install (recommended)"
  Pop $SlotPage.Upgrade

  ${NSD_CreateRadioButton} 10u 34u 285u 14u "Install &side-by-side (${VERSION})"
  Pop $SlotPage.SideBySide

  ${NSD_CreateCheckbox} 10u 54u 285u 14u "&Register .${DEFAULT_FILE_ASSOC_EXT} project file association"
  Pop $SlotPage.FileAssoc

  ${NSD_CreateLabel} 0u 74u 300u 12u "Install folder:"
  Pop $SlotPage.DirLabel

  ${NSD_CreateDirRequest} 0u 87u 238u 14u "$INSTDIR"
  Pop $SlotPage.DirInput

  ${NSD_CreateBrowseButton} 242u 86u 58u 15u "&Browse..."
  Pop $SlotPage.BrowseBtn

  ${NSD_CreateLabel} 0u 106u 300u 32u ""
  Pop $SlotPage.HintLabel

  ${NSD_OnClick} $SlotPage.Upgrade SlotRadioChanged
  ${NSD_OnClick} $SlotPage.SideBySide SlotRadioChanged
  ${NSD_OnClick} $SlotPage.BrowseBtn SlotBrowseClicked

  ${If} $installSlotMode == "sidebyside"
    SendMessage $SlotPage.SideBySide ${BM_SETCHECK} ${BST_CHECKED} 0
  ${Else}
    SendMessage $SlotPage.Upgrade ${BM_SETCHECK} ${BST_CHECKED} 0
  ${EndIf}

  ${If} $registerFileAssoc == "1"
    SendMessage $SlotPage.FileAssoc ${BM_SETCHECK} ${BST_CHECKED} 0
  ${Else}
    SendMessage $SlotPage.FileAssoc ${BM_SETCHECK} ${BST_UNCHECKED} 0
  ${EndIf}

  Call UpdateSlotHint

  ; Set primary button to "&Install" and ensure no elevation shield remains from Page 1
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:&Install"
  SendMessage $0 ${BCM_SETSHIELD} 0 0

  nsDialogs::Show
FunctionEnd

Function InstallSlotPageLeave
  SendMessage $SlotPage.SideBySide ${BM_GETCHECK} 0 0 $0
  ${If} $0 = ${BST_CHECKED}
    StrCpy $installSlotMode "sidebyside"
  ${Else}
    StrCpy $installSlotMode "upgrade"
  ${EndIf}

  SendMessage $SlotPage.FileAssoc ${BM_GETCHECK} 0 0 $0
  ${If} $0 = ${BST_CHECKED}
    StrCpy $registerFileAssoc "1"
  ${Else}
    StrCpy $registerFileAssoc "0"
  ${EndIf}

  ${NSD_GetText} $SlotPage.DirInput $0
  ${If} $0 == ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "Please choose an installation folder."
    Abort
  ${EndIf}
  StrCpy $INSTDIR $0
  ${If} $0 != $explicitDirParam
    StrCpy $explicitDirParam ""
  ${EndIf}

  !insertmacro APPLY_INSTALL_SLOT_VARS
FunctionEnd

; ---------------------------------------------------------------------------
; Uninstall previous installation in the SAME slot only
; ---------------------------------------------------------------------------
Function UninstallExistingInSlot
  Pop $uninstallRootKey ; "SHELL_CONTEXT" or "HKEY_CURRENT_USER"
  Pop $oldUninstallRegKey ; target uninstall registry subkey
  Pop $oldInstallRegKey ; target install registry subkey

  ClearErrors
  !insertmacro readReg $oldUninstallString "$uninstallRootKey" "$oldUninstallRegKey" UninstallString
  ${If} $oldUninstallString == ""
    Return
  ${EndIf}

  ; Extract quoted path from UninstallString
  Push $oldUninstallString
  Call ExtractFirstQuoted
  Pop $oldUninstallFileName

  !insertmacro readReg $oldInstallDir "$uninstallRootKey" "$oldInstallRegKey" InstallLocation
  ${If} $oldInstallDir == ""
  ${AndIf} $oldUninstallFileName != ""
    ${StdUtils.GetParentPath} $oldInstallDir "$oldUninstallFileName"
  ${EndIf}

  ${If} $oldInstallDir == ""
  ${AndIf} $oldUninstallFileName == ""
    Return
  ${EndIf}

  ${IfNot} ${FileExists} "$oldUninstallFileName"
    Return
  ${EndIf}

  ${If} $installMode == "CurrentUser"
  ${OrIf} $uninstallRootKey == "HKEY_CURRENT_USER"
    StrCpy $0 "/currentuser"
  ${Else}
    StrCpy $0 "/allusers"
  ${EndIf}

  ${If} $isTryToKeepShortcuts == "true"
    !insertmacro readReg $R5 "$uninstallRootKey" "$oldInstallRegKey" KeepShortcuts
    ${If} $R5 == "true"
    ${AndIf} ${FileExists} "$appExe"
      StrCpy $0 "$0 --keep-shortcuts"
    ${EndIf}
  ${EndIf}

  StrCpy $0 "$0 --updated"

  StrCpy $oldUninstallTemp "$PLUGINSDIR\old-uninstaller.exe"
  !insertmacro copyFile "$oldUninstallFileName" "$oldUninstallTemp"

  StrCpy $R5 0
  StrCpy $uninstallExitCode 0
  ${Do}
    IntOp $R5 $R5 + 1
    ${If} $R5 > 5
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +2
      Return
      StrCpy $R5 1
    ${EndIf}

    ExecWait '"$oldUninstallTemp" /S /KEEP_APP_DATA $0 _?=$oldInstallDir' $uninstallExitCode
    IfErrors 0 +2
      ExecWait '"$oldUninstallFileName" /S /KEEP_APP_DATA $0 _?=$oldInstallDir' $uninstallExitCode

    IfErrors 0 +3
      DetailPrint "Uninstall was not successful. Not able to launch uninstaller!"
      Return

    ${If} $uninstallExitCode == 0
      Return
    ${EndIf}

    Sleep 1000
  ${Loop}
FunctionEnd

Function ExtractFirstQuoted
  Exch $R0
  Push $R1
  Push $R2

  StrCpy $R1 0
  ${Do}
    StrCpy $R2 $R0 1 $R1
    ${If} $R2 == ""
      StrCpy $R0 ""
      Goto _efq_done
    ${EndIf}
    ${If} $R2 == '"'
      ${Break}
    ${EndIf}
    IntOp $R1 $R1 + 1
  ${Loop}

  IntOp $R1 $R1 + 1
  StrCpy $R0 $R0 "" $R1

  StrCpy $R1 0
  ${Do}
    StrCpy $R2 $R0 1 $R1
    ${If} $R2 == ""
      StrCpy $R0 ""
      Goto _efq_done
    ${EndIf}
    ${If} $R2 == '"'
      StrCpy $R0 $R0 $R1
      ${Break}
    ${EndIf}
    IntOp $R1 $R1 + 1
  ${Loop}

_efq_done:
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

; ---------------------------------------------------------------------------
; Install Section
; ---------------------------------------------------------------------------
Section "install" INSTALL_SECTION_ID
  ; Elevate silently if upgrading a per-machine install in silent mode
  ${If} $installMode == "all"
  ${AndIf} ${Silent}
    ${IfNot} ${UAC_IsAdmin}
      ShowWindow $HWNDPARENT ${SW_HIDE}
      !insertmacro UAC_RunElevated
      Quit
    ${Else}
      !insertmacro setScopeVars "all"
    ${EndIf}
  ${EndIf}

  InitPluginsDir

  ${IfNot} ${Silent}
    SetDetailsPrint none
  ${EndIf}

  ; Re-apply runtime variables in case anything changed before section entry
  !insertmacro APPLY_INSTALL_SLOT_VARS
  StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"

  ; Check if this slot's app instance is running
  ${IfNot} ${UAC_IsInnerInstance}
    Call CheckAppRunning
  ${EndIf}

  ; Determine shortcut link paths
  ReadRegStr $oldShortcutName SHELL_CONTEXT "$installRegKey" ShortcutName
  ${If} $oldShortcutName == ""
    StrCpy $oldShortcutName "$shortcutName"
  ${EndIf}
  StrCpy $oldDesktopLink "$DESKTOP\$oldShortcutName.lnk"
  StrCpy $newDesktopLink "$DESKTOP\$shortcutName.lnk"
  StrCpy $oldStartMenuLink "$SMPROGRAMS\$oldShortcutName.lnk"
  StrCpy $newStartMenuLink "$SMPROGRAMS\$shortcutName.lnk"

  StrCpy $keepShortcuts "false"
  StrCpy $isTryToKeepShortcuts "false"
  ${If} ${isUpdated}
    StrCpy $isTryToKeepShortcuts "true"
    ReadRegStr $R1 SHELL_CONTEXT "$installRegKey" KeepShortcuts
    ${If} $R1 == "true"
    ${AndIf} ${FileExists} "$appExe"
      StrCpy $keepShortcuts "true"
    ${EndIf}
  ${EndIf}

  ; Uninstall previous installation in the SAME slot only
  Push "$installRegKey"
  Push "$uninstallRegKey"
  Push "SHELL_CONTEXT"
  Call UninstallExistingInSlot

  ${If} $installSlotMode == "upgrade"
    Push "${LEGACY_INSTALL_REG_KEY}"
    Push "${LEGACY_UNINSTALL_REG_KEY}"
    Push "SHELL_CONTEXT"
    Call UninstallExistingInSlot
  ${EndIf}

  ${If} $installMode == "all"
    Push "$installRegKey"
    Push "$uninstallRegKey"
    Push "HKEY_CURRENT_USER"
    Call UninstallExistingInSlot

    ${If} $installSlotMode == "upgrade"
      Push "${LEGACY_INSTALL_REG_KEY}"
      Push "${LEGACY_UNINSTALL_REG_KEY}"
      Push "HKEY_CURRENT_USER"
      Call UninstallExistingInSlot
    ${EndIf}
  ${EndIf}

  ; Extract application files
  SetOutPath "$INSTDIR"

  !ifdef UNINSTALLER_ICON
    File "/oname=uninstallerIcon.ico" "${UNINSTALLER_ICON}"
  !endif

  !ifdef APP_BUILD_DIR
    File /r "${APP_BUILD_DIR}\*.*"
  !else
    !insertmacro extractEmbeddedAppPackage
    ${If} $installMode == "all"
      SetShellVarContext current
    ${EndIf}
    !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  !endif

  ; Write uninstaller
  WriteUninstaller "$INSTDIR\${UNINSTALL_FILENAME}"

  ; Write marker file so Uninstall.exe knows its exact slot, registry keys, and shortcuts
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "Mode" "$installSlotMode"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "Scope" "$installMode"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "Version" "${VERSION}"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "AppId" "$installAppId"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "InstallRegistryKey" "$installRegKey"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "UninstallRegistryKey" "$uninstallRegKey"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "ShortcutName" "$shortcutName"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "UninstallDisplayName" "$uninstallDisplayName"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "FileAssocRegistered" "$registerFileAssoc"
  WriteINIStr "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "FileAssocProgId" "$fileAssocProgId"

  ; Write install and Add/Remove Programs registry entries
  WriteRegStr SHELL_CONTEXT "$installRegKey" "InstallLocation" "$INSTDIR"
  WriteRegStr SHELL_CONTEXT "$installRegKey" "KeepShortcuts" "true"
  WriteRegStr SHELL_CONTEXT "$installRegKey" "ShortcutName" "$shortcutName"

  ${If} $installMode == "all"
    StrCpy $0 "/allusers"
  ${Else}
    StrCpy $0 "/currentuser"
  ${EndIf}

  StrCpy $2 "$INSTDIR\${UNINSTALL_FILENAME}"
  WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "DisplayName" "$uninstallDisplayName"
  WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "UninstallString" '"$2" $0'
  WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "QuietUninstallString" '"$2" $0 /S'
  WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "DisplayVersion" "${VERSION}"
  !ifdef UNINSTALLER_ICON
    WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "DisplayIcon" "$INSTDIR\uninstallerIcon.ico"
  !else
    WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "DisplayIcon" "$appExe,0"
  !endif
  !ifdef COMPANY_NAME
    WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "Publisher" "${COMPANY_NAME}"
  !endif
  !ifdef APP_DESCRIPTION
    WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "Comments" "${APP_DESCRIPTION}"
  !endif
  !ifdef UNINSTALL_URL_HELP
    WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "HelpLink" "${UNINSTALL_URL_HELP}"
  !endif
  !ifdef UNINSTALL_URL_INFO_ABOUT
    WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "URLInfoAbout" "${UNINSTALL_URL_INFO_ABOUT}"
  !endif
  !ifdef UNINSTALL_URL_UPDATE_INFO
    WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "URLUpdateInfo" "${UNINSTALL_URL_UPDATE_INFO}"
  !endif
  !ifdef UNINSTALL_URL_README
    WriteRegStr SHELL_CONTEXT "$uninstallRegKey" "Readme" "${UNINSTALL_URL_README}"
  !endif
  WriteRegDWORD SHELL_CONTEXT "$uninstallRegKey" "NoModify" 1
  WriteRegDWORD SHELL_CONTEXT "$uninstallRegKey" "NoRepair" 1

  !ifdef ESTIMATED_SIZE
    IntFmt $0 "0x%08X" ${ESTIMATED_SIZE}
  !else
    ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
    IntFmt $0 "0x%08X" $0
  !endif
  WriteRegDWORD SHELL_CONTEXT "$uninstallRegKey" "EstimatedSize" "$0"

  ; Start Menu shortcut
  ${If} $keepShortcuts == "false"
    CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newStartMenuLink" "$installAppId"
  ${ElseIf} $oldStartMenuLink != $newStartMenuLink
  ${AndIf} ${FileExists} "$oldStartMenuLink"
    Rename "$oldStartMenuLink" "$newStartMenuLink"
    WinShell::UninstShortcut "$oldStartMenuLink"
    WinShell::SetLnkAUMI "$newStartMenuLink" "$installAppId"
  ${EndIf}

  ; Desktop shortcut
  ${IfNot} ${isNoDesktopShortcut}
    ${If} $keepShortcuts == "false"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newDesktopLink" "$installAppId"
    ${ElseIf} $oldDesktopLink != $newDesktopLink
    ${AndIf} ${FileExists} "$oldDesktopLink"
      Rename "$oldDesktopLink" "$newDesktopLink"
      WinShell::UninstShortcut "$oldDesktopLink"
      WinShell::SetLnkAUMI "$newDesktopLink" "$installAppId"
    ${EndIf}
  ${EndIf}

  ; Optional .emproj file association (default ON for Upgrade, OFF for Side-by-Side)
  ${If} $registerFileAssoc == "1"
    !insertmacro APP_ASSOCIATE "${DEFAULT_FILE_ASSOC_EXT}" "$fileAssocProgId" "${DEFAULT_FILE_ASSOC_DESC}" "$appExe,0" "Open with $shortcutName" "$\"$appExe$\" $\"%1$\""
    !insertmacro UPDATEFILEASSOC
  ${Else}
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
  ${EndIf}

  ${If} ${FileExists} "$newStartMenuLink"
    StrCpy $launchLink "$newStartMenuLink"
  ${Else}
    StrCpy $launchLink "$appExe"
  ${EndIf}

  ${If} ${isForceRun}
  ${AndIf} ${Silent}
    HideWindow
    Call StartApp
  ${EndIf}
SectionEnd

; Defined after INSTALL_SECTION_ID so ${INSTALL_SECTION_ID} is resolved cleanly.
Function setInstallSectionSpaceRequired
  !insertmacro setSpaceRequired ${INSTALL_SECTION_ID}
FunctionEnd

; ---------------------------------------------------------------------------
; Uninstaller
; ---------------------------------------------------------------------------
Function un.onInit
  !insertmacro check64BitAndSetRegView

  ${If} ${UAC_IsInnerInstance}
  ${AndIfNot} ${UAC_IsAdmin}
    SetErrorLevel 0x666666
    Quit
  ${EndIf}

  ; Parse CLI parameters
  ${GetParameters} $R0

  ClearErrors
  ${GetOptions} $R0 "/S" $R1
  ${IfNot} ${Errors}
    SetSilent silent
  ${EndIf}

  ; Read per-install marker file from $INSTDIR (falls back to standard Upgrade slot)
  ReadINIStr $installSlotMode "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "Mode"
  ReadINIStr $installMode "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "Scope"
  ReadINIStr $installAppId "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "AppId"
  ReadINIStr $installRegKey "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "InstallRegistryKey"
  ReadINIStr $uninstallRegKey "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "UninstallRegistryKey"
  ReadINIStr $shortcutName "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "ShortcutName"
  ReadINIStr $registerFileAssoc "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "FileAssocRegistered"
  ReadINIStr $fileAssocProgId "$INSTDIR\${INSTALL_METADATA_FILENAME}" "Install" "FileAssocProgId"

  ; Explicit scope flags override marker file
  ClearErrors
  ${GetOptions} $R0 "/allusers" $R1
  ${IfNot} ${Errors}
    StrCpy $installMode "all"
  ${EndIf}

  ClearErrors
  ${GetOptions} $R0 "/currentuser" $R1
  ${IfNot} ${Errors}
    StrCpy $installMode "CurrentUser"
  ${EndIf}

  ${If} $installMode == ""
    StrCpy $installMode "CurrentUser"
  ${EndIf}

  ${If} $installMode == "all"
    SetShellVarContext all
    ${IfNot} ${UAC_IsAdmin}
      ShowWindow $HWNDPARENT ${SW_HIDE}
      !insertmacro UAC_RunElevated
      Quit
    ${EndIf}
  ${Else}
    SetShellVarContext current
  ${EndIf}

  ; Fallbacks when ems-install.ini is missing (e.g., legacy/manual cleanup)
  ${If} $installAppId == ""
    StrCpy $installAppId "${UPGRADE_APP_ID}"
  ${EndIf}
  ${If} $installRegKey == ""
    StrCpy $installRegKey "${UPGRADE_INSTALL_REG_KEY}"
  ${EndIf}
  ${If} $uninstallRegKey == ""
    StrCpy $uninstallRegKey "${UPGRADE_UNINSTALL_REG_KEY}"
  ${EndIf}
  ${If} $shortcutName == ""
    ReadRegStr $shortcutName SHELL_CONTEXT "$installRegKey" ShortcutName
    ${If} $shortcutName == ""
      StrCpy $shortcutName "${UPGRADE_SHORTCUT_NAME}"
    ${EndIf}
  ${EndIf}
  ${If} $fileAssocProgId == ""
    ${If} $installSlotMode == "sidebyside"
      StrCpy $fileAssocProgId "${SBS_PROG_ID}"
    ${Else}
      StrCpy $fileAssocProgId "${UPGRADE_PROG_ID}"
    ${EndIf}
  ${EndIf}
  ${If} $registerFileAssoc == ""
    ${If} $installSlotMode == "sidebyside"
      StrCpy $registerFileAssoc "0"
    ${Else}
      StrCpy $registerFileAssoc "1"
    ${EndIf}
  ${EndIf}

  ${If} ${Silent}
    Call un.CheckAppRunning
  ${EndIf}
FunctionEnd

Function un.atomicRMDir
  Exch $R0
  Push $R1
  Push $R2
  Push $R3

  StrCpy $R3 "$INSTDIR$R0\*.*"
  FindFirst $R1 $R2 $R3

  loop:
    StrCmp $R2 "" break
    StrCmp $R2 "." continue
    StrCmp $R2 ".." continue

    IfFileExists "$INSTDIR$R0\$R2\*.*" isDir isNotDir

    isDir:
      CreateDirectory "$PLUGINSDIR\old-install$R0\$R2"
      Push "$R0\$R2"
      Call un.atomicRMDir
      Pop $R3
      ${If} $R3 != 0
        Goto done
      ${EndIf}
      Goto continue

    isNotDir:
      ClearErrors
      Rename "$INSTDIR$R0\$R2" "$PLUGINSDIR\old-install$R0\$R2"
      StrCmp "$R0\$R2" "${UNINSTALL_FILENAME}" 0 +2
      ClearErrors
      IfErrors 0 +3
      StrCpy $R3 "$INSTDIR$R0\$R2"
      Goto done

    continue:
      FindNext $R1 $R2
      Goto loop

  break:
    StrCpy $R3 0

  done:
    FindClose $R1
    StrCpy $R0 $R3
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
FunctionEnd

Function un.restoreFiles
  Exch $R0
  Push $R1
  Push $R2
  Push $R3

  StrCpy $R3 "$PLUGINSDIR\old-install$R0\*.*"
  FindFirst $R1 $R2 $R3

  loop:
    StrCmp $R2 "" break
    StrCmp $R2 "." continue
    StrCmp $R2 ".." continue

    IfFileExists "$PLUGINSDIR\old-install$R0\$R2\*.*" isDir isNotDir

    isDir:
      CreateDirectory "$INSTDIR$R0\$R2"
      Push "$R0\$R2"
      Call un.restoreFiles
      Pop $R3
      Goto continue

    isNotDir:
      Rename "$PLUGINSDIR\old-install$R0\$R2" "$INSTDIR$R0\$R2"

    continue:
      FindNext $R1 $R2
      Goto loop

  break:
    StrCpy $R0 0
    FindClose $R1
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
FunctionEnd

Section "Uninstall"
  SectionIn RO

  ${IfNot} ${Silent}
    Call un.CheckAppRunning
  ${EndIf}

  StrCpy $oldDesktopLink "$DESKTOP\$shortcutName.lnk"
  StrCpy $oldStartMenuLink "$SMPROGRAMS\$shortcutName.lnk"

  ${If} ${isUpdated}
    InitPluginsDir
    CreateDirectory "$PLUGINSDIR\old-install"
    Push ""
    Call un.atomicRMDir
    Pop $R0
    ${If} $R0 != 0
      DetailPrint "File is busy, aborting: $R0"
      Push ""
      Call un.restoreFiles
      Pop $R0
      Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
    ${EndIf}
  ${EndIf}

  SetOutPath "$TEMP"
  RMDir /r "$INSTDIR"

  ${IfNot} ${isKeepShortcuts}
    WinShell::UninstAppUserModelId "$installAppId"
    WinShell::UninstShortcut "$oldDesktopLink"
    Delete "$oldDesktopLink"
    WinShell::UninstShortcut "$oldStartMenuLink"
    Delete "$oldStartMenuLink"
  ${EndIf}

  ; Unregister .emproj ONLY if this installation registered it and it still owns the default
  ${If} $registerFileAssoc == "1"
  ${AndIf} $fileAssocProgId != ""
    !insertmacro APP_UNASSOCIATE "${DEFAULT_FILE_ASSOC_EXT}" "$fileAssocProgId"
    ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\.${DEFAULT_FILE_ASSOC_EXT}" ""
    ${If} $R0 == "$fileAssocProgId"
      DeleteRegValue SHELL_CONTEXT "Software\Classes\.${DEFAULT_FILE_ASSOC_EXT}" ""
    ${EndIf}
    !insertmacro UPDATEFILEASSOC
  ${Else}
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
  ${EndIf}

  StrCpy $isDeleteAppData "0"
  ClearErrors
  ${GetParameters} $R0
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    StrCpy $isDeleteAppData "1"
  ${EndIf}

  ${If} $isDeleteAppData == "1"
    ${If} $installMode == "all"
      SetShellVarContext current
    ${EndIf}
    RMDir /r "$APPDATA\${APP_FILENAME}"
    !ifdef APP_PRODUCT_FILENAME
      RMDir /r "$APPDATA\${APP_PRODUCT_FILENAME}"
    !endif
    !ifdef APP_PACKAGE_NAME
      RMDir /r "$APPDATA\${APP_PACKAGE_NAME}"
    !endif
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  ${EndIf}

  ; Delete ONLY this installation's registry keys
  DeleteRegKey SHELL_CONTEXT "$uninstallRegKey"
  DeleteRegKey SHELL_CONTEXT "$installRegKey"
SectionEnd

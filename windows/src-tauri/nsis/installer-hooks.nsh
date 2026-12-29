; The helper is a second Cargo binary. Registrations always point to its original name.
; Renaming the loaded image in the same directory lets stdio sessions finish normally.
!define KM_HELPER "$INSTDIR\kissmark-mcp.exe"
!define KM_RETIRED_HELPER "${KM_HELPER}.retired-"

; This file precedes MUI_LANGUAGE. Keep Korean first to match the configured fallback.
LangString kmHelperInstallFailed 1042 "Kissmark MCP 헬퍼를 교체할 수 없습니다. Kissmark에 연결된 에이전트 세션을 닫고 설치를 다시 실행하세요."
LangString kmHelperInstallFailed 1033 "Kissmark could not replace its MCP helper. Close agent sessions using Kissmark and run the installer again."
LangString un.kmHelperInUse 1042 "Kissmark MCP 헬퍼를 제거할 수 없습니다. Kissmark에 연결된 에이전트 세션을 닫고 제거를 다시 실행하세요."
LangString un.kmHelperInUse 1033 "Kissmark could not remove its MCP helper. Close agent sessions using Kissmark and run the uninstaller again."
LangString kmHelperInstallFailed 1041 "KissmarkのMCPヘルパーを置き換えられません。Kissmarkに接続しているエージェントのセッションを閉じてから、インストーラーをもう一度実行してください。"
LangString un.kmHelperInUse 1041 "KissmarkのMCPヘルパーを削除できません。Kissmarkに接続しているエージェントのセッションを閉じてから、アンインストーラーをもう一度実行してください。"
LangString kmHelperInstallFailed 2052 "无法替换 Kissmark 的 MCP 辅助程序。请关闭连接到 Kissmark 的智能体会话，然后重新运行安装程序。"
LangString un.kmHelperInUse 2052 "无法移除 Kissmark 的 MCP 辅助程序。请关闭连接到 Kissmark 的智能体会话，然后重新运行卸载程序。"

!macro KM_AbortHelperOperation message
  DetailPrint "${message}"
  MessageBox MB_OK|MB_ICONEXCLAMATION "${message}" /SD IDOK
  SetErrorLevel 1
  Abort
!macroend

!macro NSIS_HOOK_PREINSTALL
  ${If} ${FileExists} "${KM_HELPER}"
    ; Tauri checks the app after this hook. Do it before moving the helper too,
    ; so declining to close the app leaves the existing registration usable.
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    Push $0
    StrCpy $0 0
    ${While} ${FileExists} "${KM_RETIRED_HELPER}$0"
      IntOp $0 $0 + 1
    ${EndWhile}
    ClearErrors
    Rename "${KM_HELPER}" "${KM_RETIRED_HELPER}$0"
    Pop $0
    ${If} ${Errors}
      !insertmacro KM_AbortHelperOperation "$(kmHelperInstallFailed)"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Windows keeps an old image locked until its last session exits.
  Delete "${KM_RETIRED_HELPER}*"
  ClearErrors
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Delete "${KM_RETIRED_HELPER}*"
  ${If} ${FileExists} "${KM_RETIRED_HELPER}*"
    !insertmacro KM_AbortHelperOperation "$(un.kmHelperInUse)"
  ${EndIf}
  ; Check the helper lock before asking to close the app. Append mode leaves its bytes intact.
  ${If} ${FileExists} "${KM_HELPER}"
    Push $0
    ClearErrors
    FileOpen $0 "${KM_HELPER}" a
    ${If} ${Errors}
      Pop $0
      !insertmacro KM_AbortHelperOperation "$(un.kmHelperInUse)"
    ${EndIf}
    FileClose $0
    Pop $0
  ${EndIf}
  ; Check before deleting the helper, in case the user cancels closing the app.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Delete "${KM_HELPER}"
  ${If} ${FileExists} "${KM_HELPER}"
    !insertmacro KM_AbortHelperOperation "$(un.kmHelperInUse)"
  ${EndIf}
  ClearErrors
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; The export tokens are in Windows Credential Manager (`secrets` in export.rs), outside the app data folders.
  ; Same condition as the template's app data removal. 1 is CRED_TYPE_GENERIC; a missing entry is fine.
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    System::Call 'advapi32::CredDeleteW(w "Kissmark/notion.token", i 1, i 0)'
    System::Call 'advapi32::CredDeleteW(w "Kissmark/google.refreshToken", i 1, i 0)'
  ${EndIf}
!macroend

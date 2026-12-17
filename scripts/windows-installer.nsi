Unicode true
!include "x64.nsh"
Name "SynBeat ${VERSION}"
OutFile "${OUTPUT}"
RequestExecutionLevel user
SetCompressor zlib
InstallDir "$LOCALAPPDATA\Programs\SynBeat"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\SynBeat"
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "SynBeat requires 64-bit Windows."
    Abort
  ${EndIf}
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\SynBeat"
  MessageBox MB_OKCANCEL "Close SynBeat before installing version ${VERSION} for this account." /SD IDOK IDOK +2
  Abort
FunctionEnd

Section
  SetShellVarContext current
  IfFileExists "$INSTDIR\app\*.*" 0 install
  IfFileExists "$INSTDIR\app\Uninstall-SynBeat.exe" install
  MessageBox MB_ICONSTOP "The app directory is already in use." /SD IDOK
  Abort
install:
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors stop
  GetTempFileName $0 "$INSTDIR"
  IfErrors stop
  Delete "$0"
  IfErrors stop
  SetOutPath "$0"
  IfErrors stop
  File /r "${SOURCE}\*.*"
  WriteUninstaller "$0\Uninstall-SynBeat.exe"
  SetOutPath "$INSTDIR"
  IfErrors failed
  IfFileExists "$INSTDIR\app\*.*" 0 activate
  IfFileExists "$INSTDIR\previous\*.*" failed
  Rename "$INSTDIR\app" "$INSTDIR\previous"
  IfErrors failed
activate:
  Rename "$0" "$INSTDIR\app"
  IfErrors 0 shortcuts
  Rename "$INSTDIR\previous" "$INSTDIR\app"
failed:
  RMDir /r "$0"
stop:
  MessageBox MB_ICONSTOP "Could not update SynBeat. Close the application and try again." /SD IDOK
  Abort
shortcuts:
  IfFileExists "$INSTDIR\previous\Uninstall-SynBeat.exe" 0 +2
  RMDir /r "$INSTDIR\previous"
  CreateShortCut "$SMPROGRAMS\SynBeat.lnk" "$INSTDIR\app\SynBeat.exe"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "SynBeat"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\app\SynBeat.exe"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\app\Uninstall-SynBeat.exe"'
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\SynBeat\app" +2
  Abort
  Delete "$SMPROGRAMS\SynBeat.lnk"
  DeleteRegKey HKCU "${UNKEY}"
  RMDir /r "$INSTDIR"
  RMDir "$LOCALAPPDATA\Programs\SynBeat"
SectionEnd

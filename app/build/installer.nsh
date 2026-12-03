; Uninstall removes the "start at login" entry that Rozi writes (app.setLoginItemSettings, name "Rozi").
; Skipped during an update, so the setting survives; the new version writes it again on start.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Rozi"
  ${endIf}
!macroend

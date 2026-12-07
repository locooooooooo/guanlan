!macro GuanlanFileTypes ACTION
  !insertmacro ${ACTION} md
  !insertmacro ${ACTION} markdown
  !insertmacro ${ACTION} txt
  !insertmacro ${ACTION} log
  !insertmacro ${ACTION} json
  !insertmacro ${ACTION} csv
  !insertmacro ${ACTION} yaml
  !insertmacro ${ACTION} yml
  !insertmacro ${ACTION} toml
  !insertmacro ${ACTION} pdf
  !insertmacro ${ACTION} svg
  !insertmacro ${ACTION} png
  !insertmacro ${ACTION} jpg
  !insertmacro ${ACTION} jpeg
  !insertmacro ${ACTION} webp
  !insertmacro ${ACTION} gif
!macroend

!define GuanlanFileCommand '"$INSTDIR\guanlan-desktop.exe" --open-file "%1"'
!define GuanlanFileIcon '"$INSTDIR\guanlan-desktop.exe",0'

!macro GuanlanRegisterFile EXT
  WriteRegStr HKCU "Software\Classes\.${EXT}\OpenWithProgids" "Guanlan.Document" ""
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\GuanlanOpen" "" "使用观澜打开"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\GuanlanOpen" "Icon" '${GuanlanFileIcon}'
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\GuanlanOpen\command" "" '${GuanlanFileCommand}'
!macroend

!macro GuanlanUnregisterFile EXT
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "Guanlan.Document"
  DeleteRegKey /ifempty HKCU "Software\Classes\.${EXT}\OpenWithProgids"
  DeleteRegKey /ifempty HKCU "Software\Classes\.${EXT}"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\GuanlanOpen"
  DeleteRegKey /ifempty HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell"
  DeleteRegKey /ifempty HKCU "Software\Classes\SystemFileAssociations\.${EXT}"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\Guanlan.Document" "" "观澜文档"
  WriteRegStr HKCU "Software\Classes\Guanlan.Document\Application" "ApplicationName" "观澜"
  WriteRegStr HKCU "Software\Classes\Guanlan.Document\DefaultIcon" "" '${GuanlanFileIcon}'
  WriteRegStr HKCU "Software\Classes\Guanlan.Document\shell\open\command" "" '${GuanlanFileCommand}'
  !insertmacro GuanlanFileTypes GuanlanRegisterFile
  ; 1) 文件夹对象右键菜单：HKCU\Software\Classes\Directory\shell\GuanlanOpen
  WriteRegStr HKCU "Software\Classes\Directory\shell\GuanlanOpen" "" "用观澜打开此文件夹"
  WriteRegStr HKCU "Software\Classes\Directory\shell\GuanlanOpen" "Icon" "$INSTDIR\guanlan-desktop.exe,0"
  WriteRegStr HKCU "Software\Classes\Directory\shell\GuanlanOpen\command" "" '"$INSTDIR\guanlan-desktop.exe" --open "%1"'

  ; 2) 文件夹空白处右键菜单：HKCU\Software\Classes\Directory\Background\shell\GuanlanOpen
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GuanlanOpen" "" "用观澜打开此文件夹"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GuanlanOpen" "Icon" "$INSTDIR\guanlan-desktop.exe,0"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GuanlanOpen\command" "" '"$INSTDIR\guanlan-desktop.exe" --open "%V"'

  ; 3) guanlan:// 安全深链协议注册
  WriteRegStr HKCU "Software\Classes\guanlan" "" "URL:Guanlan Protocol"
  WriteRegStr HKCU "Software\Classes\guanlan" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\guanlan\DefaultIcon" "" '${GuanlanFileIcon}'
  WriteRegStr HKCU "Software\Classes\guanlan\shell\open\command" "" '"$INSTDIR\guanlan-desktop.exe" --deep-link "%1"'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro GuanlanFileTypes GuanlanUnregisterFile
  DeleteRegKey HKCU "Software\Classes\Guanlan.Document"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\GuanlanOpen"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\GuanlanOpen"
  DeleteRegKey HKCU "Software\Classes\guanlan"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

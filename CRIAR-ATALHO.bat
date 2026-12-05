@echo off
setlocal
set "DESKTOP=%USERPROFILE%\Desktop"
if not exist "%DESKTOP%" set "DESKTOP=%USERPROFILE%\OneDrive\Desktop"
powershell -NoProfile -Command ^
  "$s=(New-Object -COM WScript.Shell).CreateShortcut('%DESKTOP%\Offer.lnk');" ^
  "$s.TargetPath='%~dp0ABRIR.vbs';" ^
  "$s.WorkingDirectory='%~dp0';" ^
  "$s.Description='Abrir Offer';" ^
  "$s.Save()"
echo Atalho criado em: %DESKTOP%\Offer.lnk
pause

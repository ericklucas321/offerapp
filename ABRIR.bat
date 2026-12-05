@echo off
setlocal
call "%~dp0RUNTIME.bat"
if errorlevel 1 (
  pause
  exit /b 1
)

set "OFFER_PORT=3210"
if exist "%~dp0.env" for /f "usebackq tokens=1,* delims==" %%A in ("%~dp0.env") do if /i "%%A"=="PORT" set "OFFER_PORT=%%B"
set "OFFER_NODE=%OFFER_MACHINE_NODE%"
set "OFFER_DIR=%~dp0"
set "OFFER_BAT=%~f0"

rem Cria o atalho na area de trabalho na primeira vez, sobe o servidor escondido se ainda nao estiver rodando e abre o navegador.
start "" /min powershell -NoProfile -WindowStyle Hidden -Command ^
  "$lnk=Join-Path ([Environment]::GetFolderPath('Desktop')) 'Offer.lnk';" ^
  "if(-not(Test-Path $lnk)){$s=(New-Object -COM WScript.Shell).CreateShortcut($lnk);$s.TargetPath=$env:OFFER_BAT;$s.WorkingDirectory=$env:OFFER_DIR;$s.WindowStyle=7;$s.Save()};" ^
  "function Up{try{$c=New-Object Net.Sockets.TcpClient;$c.Connect('127.0.0.1',[int]$env:OFFER_PORT);$c.Close();$true}catch{$false}};" ^
  "if(-not(Up)){Start-Process -FilePath $env:OFFER_NODE -ArgumentList 'src\app.mjs' -WorkingDirectory $env:OFFER_DIR -WindowStyle Hidden;for($i=0;$i -lt 30 -and -not(Up);$i++){Start-Sleep -Milliseconds 500}};" ^
  "Start-Process ('http://127.0.0.1:'+$env:OFFER_PORT+'/')"

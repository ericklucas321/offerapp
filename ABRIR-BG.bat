@echo off
setlocal
call "%~dp0RUNTIME.bat"
if errorlevel 1 exit /b 1

set "PORT=3210"
if exist "%~dp0.env" (
  for /f "usebackq tokens=1,* delims==" %%A in ("%~dp0.env") do (
    if /i "%%A"=="PORT" set "PORT=%%B"
  )
)

start "" /b "%OFFER_MACHINE_NODE%" "%~dp0src\app.mjs"

set /a tries=0
:check
timeout /t 1 /nobreak >nul
powershell -NoProfile -Command "try{$c=New-Object Net.Sockets.TcpClient;$c.Connect('127.0.0.1',%PORT%);$c.Close();exit 0}catch{exit 1}" >nul 2>&1
if not errorlevel 1 goto :open
set /a tries+=1
if %tries% lss 15 goto :check

:open
start "" "http://127.0.0.1:%PORT%/"

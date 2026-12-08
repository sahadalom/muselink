@echo off
REM MuseLink PC Agent v3.4 - Windows starter.
REM Double-click this file. It installs, builds and starts the agent.
REM It creates the .env file itself - just paste the code, relay address and folder when asked.
title MuseLink PC Agent v3.4
cd /d "%~dp0"

if exist .env.txt del .env.txt

echo [1/4] Checking for .env file...
if not exist .env goto :makenv
findstr /C:"PASTE_THE_CODE_FROM_RENDER_DASHBOARD_HERE" .env >nul 2>&1
if not errorlevel 1 goto :makenv
echo .env found. OK.
goto :nodecheck

:makenv
echo.
echo The .env file needs three things: the secret code, your relay
echo address, and the folder Muse is allowed to work in.
echo.
echo   1. Open Chrome and go to dashboard.render.com
echo   2. Click your relay service
echo   3. Click Environment on the left
echo   4. Find RELAY_CODE, click the eye icon to reveal it, then Copy
echo   5. Come back here, RIGHT-CLICK in this window to paste, then press Enter
echo.
set /p PASTED_CODE=PASTE THE CODE HERE: 
set "MCP_CODE=%PASTED_CODE: =%"
if "%MCP_CODE%"=="" (
  echo.
  echo No code was pasted. Please try again.
  echo.
  pause
  exit /b 1
)
echo.
echo Now paste your relay address. It looks like
echo wss://your-service.onrender.com/  (note: wss, not https)
echo.
set /p PASTED_URL=PASTE THE RELAY ADDRESS HERE: 
set "RELAY_URL=%PASTED_URL: =%"
if "%RELAY_URL%"=="" (
  echo.
  echo No relay address was pasted. Please try again.
  echo.
  pause
  exit /b 1
)
echo.
echo Which folder is Muse allowed to work in?
echo Press Enter for the default: %USERPROFILE%\Documents
echo (or type a full folder path, then press Enter)
echo.
set /p PASTED_ROOT=ALLOWED FOLDER: 
if "%PASTED_ROOT%"=="" set "PASTED_ROOT=%USERPROFILE%\Documents"
echo # MuseLink PC Agent - created by start.bat > .env
echo RELAY_URL=%RELAY_URL% >> .env
echo MCP_CODE=%MCP_CODE% >> .env
echo ALLOWED_ROOTS=%PASTED_ROOT% >> .env
echo.
echo .env created. OK.
echo.

:nodecheck
echo [2/4] Checking Node.js...
node --version >nul 2>&1
if errorlevel 1 (
  echo.
  echo Node.js is NOT installed on this PC.
  echo Please install Node.js LTS from https://nodejs.org/
  echo ^(download the LTS version, run the installer, then double-click start.bat again.^)
  echo.
  pause
  exit /b 1
)
node --version
echo Node.js found. OK.

echo [3/4] Installing dependencies (first run only, needs internet)...
if not exist node_modules (
  call npm install
  if errorlevel 1 (
    echo.
    echo npm install FAILED. Check your internet and try again.
    echo.
    pause
    exit /b 1
  )
)
echo Dependencies OK.

echo [4/4] Building...
call npm run build
if errorlevel 1 (
  echo.
  echo Build FAILED. Please send a screenshot of the red text above to Muse.
  echo.
  pause
  exit /b 1
)

echo.
echo Starting MuseLink PC Agent...
echo Keep this window open. Close it (or press Ctrl+C) to stop the agent.
echo.
call npm start
echo.
echo The agent stopped.
pause

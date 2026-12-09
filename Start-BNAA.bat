@echo off
setlocal EnableExtensions
cd /d "%~dp0"

set "PORT=8000"
set "PY_RUN="

rem Prefer the Python launcher, but verify that Python 3 can import http.server.
where py >nul 2>nul
if not errorlevel 1 (
  py -3 -c "import http.server" >nul 2>nul
  if not errorlevel 1 set "PY_RUN=py -3"
)

rem Fall back to the python command if the launcher is missing or unusable.
if not defined PY_RUN (
  where python >nul 2>nul
  if not errorlevel 1 (
    python -c "import http.server" >nul 2>nul
    if not errorlevel 1 set "PY_RUN=python"
  )
)

if not defined PY_RUN (
  echo [ERROR] Python 3 or its http.server module was not found.
  echo Install Python 3, then run this file again.
  echo You can also read README.md for manual start instructions.
  pause
  exit /b 1
)

rem Find an available port in the 8000-8010 range.
:CHECK_PORT
powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; try {$c.Connect('127.0.0.1',%PORT%); exit 0} catch {exit 1} finally {$c.Dispose()}" >nul 2>nul
if errorlevel 1 goto PORT_AVAILABLE
set /a PORT+=1
if %PORT% GTR 8010 goto NO_PORT_AVAILABLE
goto CHECK_PORT

:PORT_AVAILABLE
echo Starting BNAA local server with %PY_RUN% on port %PORT% ...
start "BNAA Local Server" /D "%~dp0" cmd.exe /k "%PY_RUN% -m http.server %PORT% --bind 127.0.0.1"

set "TRY_COUNT=0"
:WAIT_SERVER
powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; try {$c.Connect('127.0.0.1',%PORT%); exit 0} catch {exit 1} finally {$c.Dispose()}" >nul 2>nul
if not errorlevel 1 goto SERVER_READY
set /a TRY_COUNT+=1
if %TRY_COUNT% GEQ 10 goto SERVER_FAILED
timeout /t 1 /nobreak >nul
goto WAIT_SERVER

:SERVER_READY
echo BNAA server is ready at http://localhost:%PORT%/
start "" "http://localhost:%PORT%/"
echo Keep the separate BNAA Local Server window open while using the application.
pause
exit /b 0

:SERVER_FAILED
echo [ERROR] The local server did not start.
echo Check the BNAA Local Server window for the Python error message.
echo Common causes: Python installation problem or unavailable port.
pause
exit /b 3

:NO_PORT_AVAILABLE
echo [ERROR] Ports 8000-8010 are all in use. Close another local web server and try again.
pause
exit /b 4

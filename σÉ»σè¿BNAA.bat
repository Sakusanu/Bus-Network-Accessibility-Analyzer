@echo off
setlocal
cd /d "%~dp0"

where py >nul 2>nul
if not errorlevel 1 (
  set "PYTHON_CMD=py"
) else (
  where python >nul 2>nul
  if not errorlevel 1 (
    set "PYTHON_CMD=python"
  ) else (
    echo 未找到 Python。请先安装 Python，或使用 README 中的其他启动方式。
    pause
    exit /b 1
  )
)

start "BNAA Local Server" /D "%~dp0" cmd /k "%PYTHON_CMD% -m http.server 8000"
timeout /t 2 /nobreak >nul
start "" "http://localhost:8000/"
endlocal

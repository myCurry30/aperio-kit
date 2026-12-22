@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if "%PHOTON_PORT%"=="" set PHOTON_PORT=8790
if "%PHOTON_HOST%"=="" set PHOTON_HOST=127.0.0.1
python -X utf8 -m uvicorn app.main:app --host %PHOTON_HOST% --port %PHOTON_PORT%
if errorlevel 1 (
  echo.
  echo 服务启动失败，请确认已安装 Python 3.10+ 与依赖：pip install fastapi uvicorn cryptography requests
  pause
)
exit /b %ERRORLEVEL%

@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if "%APERIO_PORT%"=="" set APERIO_PORT=8790
if "%APERIO_HOST%"=="" set APERIO_HOST=127.0.0.1
python -X utf8 -m uvicorn app.main:app --host %APERIO_HOST% --port %APERIO_PORT%
if errorlevel 1 (
  echo.
  echo 服务启动失败，请确认已安装 Python 3.10+ 与依赖：pip install fastapi uvicorn cryptography requests
  pause
)
exit /b %ERRORLEVEL%

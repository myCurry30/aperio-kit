@echo off
chcp 65001 >nul
setlocal
set ROOT=%~dp0
set TC=%ROOT%..\.toolchains
set "RUSTUP_HOME=%TC%\rustup"
set "CARGO_HOME=%TC%\cargo"
set "PATH=%TC%\cargo\bin;%PATH%"
if "%TEMP%"=="" set "TEMP=%ROOT%..\.tmp\cargo-temp"
if "%TMP%"=="" set "TMP=%TEMP%"
if not exist "%TEMP%" mkdir "%TEMP%"
cd /d "%ROOT%src-tauri"
cargo build --release %*
if errorlevel 1 exit /b %ERRORLEVEL%
rem 工作区目录带低完整性标签，构建出的 exe 会继承它，导致托盘图标无法注册；
rem 这里把产物改为正常（中等）完整性，资源管理器启动后托盘与任务栏图标才会正常显示。
icacls "%ROOT%src-tauri\target\release\aperio-kit.exe" /setintegritylevel Medium >nul
echo.
echo 构建完成：%ROOT%src-tauri\target\release\aperio-kit.exe
exit /b 0

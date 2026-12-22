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
echo.
echo 构建完成：%ROOT%src-tauri\target\release\photon-toolbox.exe
exit /b 0

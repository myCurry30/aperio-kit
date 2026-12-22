@echo off
chcp 65001 >nul
setlocal
set ROOT=%~dp0
start "" "%ROOT%src-tauri\target\release\photon-toolbox.exe"
exit /b 0

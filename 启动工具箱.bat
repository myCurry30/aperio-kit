@echo off
chcp 65001 >nul
setlocal
set ROOT=%~dp0
rem 修复从低完整性工作区目录继承来的 exe 标签，确保托盘图标能注册到系统托盘
icacls "%ROOT%src-tauri\target\release\aperio-kit.exe" /setintegritylevel Medium >nul 2>nul
start "" "%ROOT%src-tauri\target\release\aperio-kit.exe"
exit /b 0

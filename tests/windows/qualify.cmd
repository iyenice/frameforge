@echo off
rem FrameForge Windows qualification. Put this "qualify" folder next to FrameForge.exe and double-click this file.
rem Takes a few minutes; FrameForge windows open and close by themselves. The report is qualify-report.txt here.
chcp 65001 >nul
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\FrameForge.exe" "%~dp0qualify.js"
set ELECTRON_RUN_AS_NODE=
echo.
pause

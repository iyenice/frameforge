@echo off
rem FrameForge Windows qualification. Put this "qualify" folder next to FrameForge.exe and double-click this file.
rem Takes a few minutes; FrameForge windows open and close by themselves. The report is qualify-report.txt here.
rem Uses its own data folder inside qualify\work: your FrameForge settings, Undo list and videos are not touched.
rem Optional: set QUALIFY_EXTRA_DIRS=E:\test;\\nas\share\test to also test a USB drive or network share.
chcp 65001 >nul
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\FrameForge.exe" "%~dp0qualify.js"
set ELECTRON_RUN_AS_NODE=
echo.
pause

@echo off
title Drop it - local server
cd /d "%~dp0"
echo.
echo  Starting Drop it on your Wi-Fi...
echo.
where py >nul 2>nul
if %errorlevel% equ 0 (
  py -3 local_server.py 8080
) else (
  python local_server.py 8080
)
echo.
echo  Server stopped.
pause

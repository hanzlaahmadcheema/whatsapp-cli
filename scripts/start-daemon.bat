@echo off
setlocal

rem Keep this daemon on the reserved loopback port. Place this file in the
rem Windows Startup folder or configure Task Scheduler to run it at logon.
set "WA_HOST=127.0.0.1"
set "WA_PORT=47310"

cd /d "%~dp0.."
node src\daemon\index.js --foreground

@echo off
title Bucket list
cd /d "%~dp0server"
where node >nul 2>nul || (echo Node.js is needed. Install it from https://nodejs.org and try again. & pause & exit /b 1)
if not exist node_modules call npm install --no-fund --no-audit
node server.js
pause

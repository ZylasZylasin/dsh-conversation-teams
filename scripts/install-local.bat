@echo off
setlocal
cd /d "%~dp0.."

where dsh >nul 2>nul
if errorlevel 1 (
  echo dsh not found in PATH.
  echo Open DSH and add this folder as a local plugin:
  echo   %CD%
  pause
  exit /b 1
)

dsh plugin --profile web add "%CD%"
pause

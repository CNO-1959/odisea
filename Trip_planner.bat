@echo off
rem Double-click to start the trip planner and open it in the browser.
rem Keep the window open while you use the app; close it to stop.
title Trip planner
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  echo Python was not found. Install it from https://www.python.org/downloads/
  pause
  exit /b 1
)
python serve.py --open
if errorlevel 1 pause

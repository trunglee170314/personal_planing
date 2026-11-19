@echo off
rem Run the Documents service in this console (the UI is the Documents page of the myplan website, local mode).
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (echo [!] Run setup.cmd first. & exit /b 1)
".venv\Scripts\python.exe" -I app\server.py

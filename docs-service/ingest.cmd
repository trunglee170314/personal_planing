@echo off
cd /d "%~dp0"
".venv\Scripts\python.exe" -I app\ingest.py %*

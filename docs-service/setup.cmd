@echo off
rem One-time setup on a new Windows machine: creates .venv and installs dependencies.
cd /d "%~dp0"
where python >nul 2>nul || (echo [!] Chua co Python. Cai Python 3.11+ tu python.org roi chay lai. & exit /b 1)
if not exist ".venv\Scripts\python.exe" python -m venv .venv || exit /b 1
".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -r requirements.txt || exit /b 1
echo.
echo Xong. Buoc tiep theo:
echo   1. Sua "sources" trong config.json (thu muc chua docs goc)
echo   2. Chay serve.cmd  - server tu index va tu cap nhat khi docs thay doi
echo   (File .docx/.doc can co Microsoft Word tren may.)

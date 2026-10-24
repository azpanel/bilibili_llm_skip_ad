@echo off
setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"
set "PYTHON=local_transcriber\.venv\Scripts\python.exe"

if not exist "%PYTHON%" goto create_venv
"%PYTHON%" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if errorlevel 1 goto create_venv
goto venv_ready

:create_venv
call :find_bootstrap_python
if errorlevel 1 goto python_not_found
if exist "local_transcriber\.venv" (
    echo [Repair] The old Python environment cannot run. Backing it up under .local\venv-backups...
    !BOOTSTRAP_PYTHON! -c "from pathlib import Path; import uuid; source=Path('local_transcriber/.venv'); target=Path('.local/venv-backups')/uuid.uuid4().hex; target.parent.mkdir(parents=True, exist_ok=True); source.rename(target); print('Backup:', target)"
    if errorlevel 1 goto setup_failed
)
echo [Setup] Creating the Python virtual environment with %BOOTSTRAP_PYTHON%...
%BOOTSTRAP_PYTHON% -m venv local_transcriber\.venv
if errorlevel 1 goto setup_failed
"%PYTHON%" -c "import sys; print('Python:', sys.version.split()[0])"
if errorlevel 1 goto setup_failed

:venv_ready

set "REQUIREMENTS=local_transcriber\requirements.txt"
if /i "%BILI_TRANSCRIBER_DEVICE%"=="cpu" set "REQUIREMENTS=local_transcriber\requirements-cpu.txt"
if /i "%BILI_TRANSCRIBER_DEVICE%"=="npu" (
    set "REQUIREMENTS=local_transcriber\requirements-common.txt"
)
"%PYTHON%" -m local_transcriber.check_dependencies >nul 2>&1
if errorlevel 1 (
    echo [Setup] Installing Python dependencies. This may take several minutes...
    "%PYTHON%" -m pip --version >nul 2>&1
    if errorlevel 1 (
        "%PYTHON%" -m ensurepip --upgrade
        if errorlevel 1 goto setup_failed
    )
    "%PYTHON%" -m pip install --disable-pip-version-check -r "%REQUIREMENTS%"
    if errorlevel 1 goto setup_failed
    "%PYTHON%" -m local_transcriber.check_dependencies
    if errorlevel 1 goto setup_failed
)

if /i "%BILI_TRANSCRIBER_DEVICE%"=="npu" (
    "%PYTHON%" -c "import os; from local_transcriber.transcribe import Transcriber; Transcriber(os.getenv('BILI_TRANSCRIBER_MODEL', 'small'))._npu.validate()"
    if errorlevel 1 goto setup_failed
)

call :is_port_unavailable
if not errorlevel 1 goto start_service

echo Port 8765 is occupied, reserved, or unavailable. Waiting...
for /l %%I in (1,1,10) do (
    echo Retry %%I/10 in 3 seconds...
    timeout /t 3 /nobreak >nul
    call :is_port_unavailable
    if not errorlevel 1 goto start_service
)

for /l %%I in (1,1,6) do (
    echo Retry %%I/6 in 5 seconds...
    timeout /t 5 /nobreak >nul
    call :is_port_unavailable
    if not errorlevel 1 goto start_service
)

echo.
echo Port 8765 is still occupied, reserved, or unavailable after 16 retries.
echo Service was not started.
pause
exit /b 1

:start_service
echo Starting local transcription service at http://127.0.0.1:8765
"%PYTHON%" -m uvicorn local_transcriber.app:app --app-dir . --host 127.0.0.1 --port 8765

if errorlevel 1 (
    echo.
    echo Service failed to start.
    pause
)
endlocal
exit /b

:python_not_found
echo.
echo Python 3.10 or newer was not found.
echo Install Python from https://www.python.org/downloads/ and enable "Add Python to PATH".
pause
exit /b 1

:setup_failed
echo.
echo Initial setup failed. Check the error above, then run this file again.
pause
exit /b 1

:is_port_unavailable
"%PYTHON%" -c "import socket; s=socket.socket(); s.bind(('127.0.0.1',8765)); s.close()" >nul 2>&1
exit /b %errorlevel%

:find_bootstrap_python
set "BOOTSTRAP_PYTHON="
where py >nul 2>&1
if not errorlevel 1 (
    rem The launcher can retain entries for Python installations that were removed.
    for %%V in (3 3.14 3.13 3.12 3.11 3.10) do (
        py -%%V -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
        if not errorlevel 1 (
            set "BOOTSTRAP_PYTHON=py -%%V"
            exit /b 0
        )
    )
)
python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if errorlevel 1 exit /b 1
set "BOOTSTRAP_PYTHON=python"
exit /b 0

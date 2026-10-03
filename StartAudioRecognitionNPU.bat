@echo off
setlocal EnableExtensions
cd /d "%~dp0"
if not exist ".local\npu-env.cmd" (
    echo NPU setup is incomplete. Run PowerShell: .\SetupNPU.ps1
    pause
    exit /b 1
)
call ".local\npu-env.cmd"
if errorlevel 1 exit /b 1
cd /d "%~dp0"
set "BILI_TRANSCRIBER_DEVICE=npu"
if not defined BILI_TRANSCRIBER_MODEL set "BILI_TRANSCRIBER_MODEL=small"
echo AMD NPU encoder + CPU decoder, model=%BILI_TRANSCRIBER_MODEL%
call "StartAudioRecognition.bat"
exit /b %errorlevel%

@echo off
setlocal EnableExtensions
cd /d "%~dp0"
set "BILI_TRANSCRIBER_DEVICE=cpu"
set "BILI_TRANSCRIBER_COMPUTE_TYPE=int8"
if not defined BILI_TRANSCRIBER_MODEL set "BILI_TRANSCRIBER_MODEL=small"
if not defined BILI_TRANSCRIBER_CPU_THREADS set "BILI_TRANSCRIBER_CPU_THREADS=8"
echo CPU INT8, model=%BILI_TRANSCRIBER_MODEL%, threads=%BILI_TRANSCRIBER_CPU_THREADS%
call "StartAudioRecognition.bat"
exit /b %errorlevel%

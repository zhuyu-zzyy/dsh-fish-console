@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "work\app\FishCompanion.exe" goto error
if not exist "work\app\Runtime\Python\python.exe" goto error
start "" "work\app\FishCompanion.exe" --dev
if errorlevel 1 goto error
exit /b
:error
echo 小肥鱼开发版未能启动，请检查 work\evidence\build.log 和 "%LOCALAPPDATA%\FishCompanion\Windows-Dev\Logs"。
pause

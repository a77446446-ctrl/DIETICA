@echo off
cd /d "%~dp0"
chcp 65001 >nul
echo Очистка старой сборки и полная пересборка DIETICA...
if exist "dist" rmdir /s /q "dist"
call npm run build
if errorlevel 1 goto BUILD_ERR
:RUN_SERVER
echo Запуск сервера DIETICA на http://127.0.0.1:3001 ...
start /b cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:3001"
node server/index.mjs
pause
exit /b 0
:BUILD_ERR
echo.
echo Ошибка сборки интерфейса! Прочитайте сообщение выше.
pause
exit /b 1

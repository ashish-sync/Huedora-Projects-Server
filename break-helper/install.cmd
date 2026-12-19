@echo off
setlocal
title TYLO ONE Break Helper
set "SERVER=https://api.tylo.systems"
if not "%~1"=="" set "SERVER=%~1"
set "APP=%ProgramFiles%\TyloBreakHelper"
set "DATA=%ProgramData%\TyloBreakHelper"
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"

rem Asks Windows for permission, so a double-click is enough.
fltmc >nul 2>&1
if not errorlevel 1 goto allowed
set "SELF=%~f0"
powershell -NoProfile -Command "$q=[char]34; try { Start-Process cmd -Verb RunAs -ArgumentList ('/c '+$q+$q+$env:SELF+$q+' '+$env:SERVER+$q) -ErrorAction Stop } catch { exit 1 }"
if not errorlevel 1 exit /b 0
echo Windows permission is needed. Please try again and choose Yes.
pause
exit /b 1

:allowed
echo This tells TYLO ONE when this PC is locked or unlocked. Nothing else is sent.
echo.
set "CODE="
set /p "CODE=Type the code from Break Monitoring, PCs: "
if not defined CODE exit /b 1

sc query TyloBreakHelper >nul 2>&1
if not errorlevel 1 (
  sc stop TyloBreakHelper >nul 2>&1
  timeout /t 4 /nobreak >nul
  sc delete TyloBreakHelper >nul 2>&1
)

if not exist "%APP%" mkdir "%APP%"
if not exist "%DATA%" mkdir "%DATA%"
"%CSC%" /nologo /optimize+ /target:exe /out:"%APP%\TyloBreakHelper.exe" /r:System.ServiceProcess.dll /r:System.Security.dll "%~dp0TyloBreakHelper.cs"
if errorlevel 1 goto failed

rem Only Windows, administrators and the service's own account can open the key.
icacls "%DATA%" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-19:(OI)(CI)M >nul
if errorlevel 1 goto failed
del /q "%DATA%\key.bin" "%DATA%\helper.log" 2>nul
>"%DATA%\server.txt" echo %SERVER%
>"%DATA%\code.txt" echo %CODE%

sc create TyloBreakHelper binPath= "\"%APP%\TyloBreakHelper.exe\"" start= auto obj= "NT AUTHORITY\LocalService" DisplayName= "TYLO ONE Break Helper" >nul
if errorlevel 1 goto failed
sc description TyloBreakHelper "Tells TYLO ONE when this PC is locked or unlocked." >nul
sc failure TyloBreakHelper reset= 86400 actions= restart/5000/restart/30000/restart/60000 >nul
sc start TyloBreakHelper >nul
if errorlevel 1 goto failed

timeout /t 6 /nobreak >nul
echo.
if exist "%DATA%\key.bin" (
  echo Done. This PC is now connected to Break Monitoring.
) else (
  echo Installed, but not connected yet:
  type "%DATA%\helper.log"
)
pause
exit /b 0

:failed
echo.
echo The helper could not be installed.
pause
exit /b 1

@echo off
rem Asks Windows for permission, so a double-click is enough.
fltmc >nul 2>&1
if not errorlevel 1 goto allowed
set "SELF=%~f0"
powershell -NoProfile -Command "$q=[char]34; try { Start-Process cmd -Verb RunAs -ArgumentList ('/c '+$q+$q+$env:SELF+$q+$q) -ErrorAction Stop } catch { exit 1 }"
if not errorlevel 1 exit /b 0
echo Windows permission is needed. Please try again and choose Yes.
pause
exit /b 1

:allowed
sc stop TyloBreakHelper >nul 2>&1
timeout /t 4 /nobreak >nul
sc delete TyloBreakHelper >nul 2>&1
if exist "%ProgramFiles%\TyloBreakHelper" rmdir /s /q "%ProgramFiles%\TyloBreakHelper"
if exist "%ProgramData%\TyloBreakHelper" rmdir /s /q "%ProgramData%\TyloBreakHelper"
echo Removed.
pause

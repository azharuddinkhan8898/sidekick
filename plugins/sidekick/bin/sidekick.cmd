@echo off
REM The `sidekick` command for PowerShell and cmd.exe on Windows (Git Bash runs ./sidekick instead). It has no
REM execute bit, so on macOS and Linux it is never a command. The exit code passes straight through.
call "%~dp0..\cli\with-node.cmd" "%~dp0..\cli\sidekick.js" %*
exit /b %ERRORLEVEL%

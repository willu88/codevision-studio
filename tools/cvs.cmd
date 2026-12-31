@echo off
setlocal enableextensions
rem ============================================================
rem  CodeVision Studio launcher  (cvs)
rem    cvs                        open the app window
rem    cvs open "D:\proj"         open the app and load that project
rem                               (reuses the running window, no 2nd window)
rem    cvs agent "D:\proj"        print the MCP config block for any agent client
rem    cvs mcp "D:\proj"          run the stdio MCP server in this console
rem    cvs test "D:\proj"         self-check with the bundled python client
rem    cvs path                   print install dir / running instance info
rem ============================================================
set "HERE=%~dp0"
set "EXE=%HERE%CodeVisionStudio.exe"
set "SRV=%HERE%cvs-server.exe"
set "ARG=%~2"
if /I "%~1"=="open"  goto open
if /I "%~1"=="agent" goto agent
if /I "%~1"=="mcp"   goto mcp
if /I "%~1"=="test"  goto test
if /I "%~1"=="path"  goto info
goto launch

:launch
start "" "%EXE%" %*
goto :eof

:open
if "%ARG%"=="" (
  start "" "%EXE%"
) else (
  start "" "%EXE%" "%ARG%"
)
goto :eof

:agent
echo {
echo   "mcpServers": {
echo     "codevision": {
echo       "command": "%SRV:\=\\%",
if "%ARG%"=="" (
echo       "args": ["--mcp"],
) else (
echo       "args": ["--mcp", "--root", "%ARG:\=\\%"],
)
echo       "env": {}
echo     }
echo   }
echo }
goto :eof

:mcp
if "%ARG%"=="" (
  "%SRV%" --mcp
) else (
  "%SRV%" --mcp --root "%ARG%"
)
goto :eof

:test
set "PY="
where python >nul 2>nul && set "PY=python"
if not defined PY where py >nul 2>nul && set "PY=py"
if not defined PY (
  echo Python 3.8+ not found. Skip self-check.
  goto :eof
)
if "%ARG%"=="" (
  %PY% "%HERE%tools\cvs_client\cvs.py" smoke
) else (
  %PY% "%HERE%tools\cvs_client\cvs.py" -w "%ARG%" smoke
)
goto :eof

:info
echo install dir : %HERE%
echo server exe  : %SRV%
if exist "%LOCALAPPDATA%\CodeVision\run.json" (
  echo running     :
  type "%LOCALAPPDATA%\CodeVision\run.json"
) else (
  echo running     : not running
)
goto :eof

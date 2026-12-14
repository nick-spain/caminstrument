@echo off
REM Run caminstrument on Windows.
REM   run.bat                          -> camera source
REM   run.bat --synthetic              -> moving-blob demo (no camera)
REM   set HOST=0.0.0.0 ^&^& run.bat    -> also reachable from the LAN
cd /d %~dp0

if not exist .venv (
  echo Creating virtualenv...
  python -m venv .venv
)
call .venv\Scripts\python -m pip install --quiet --upgrade pip
call .venv\Scripts\python -m pip install --quiet -r requirements.txt

if not exist ..\site\dist (
  echo Building the website...
  pushd ..\site
  call npm install
  call npm run build
  popd
)

.venv\Scripts\python.exe server.py %*

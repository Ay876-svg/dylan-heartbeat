@echo off
title start heartbeat + linjian
echo [1/3] starting WSL services...
wsl -e bash -c "~/start_all.sh"

for /f "tokens=1" %%i in ('wsl -e bash -c "hostname -I"') do set WSLIP=%%i
echo [2/3] WSL IP: %WSLIP%

netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=8513 >nul 2>&1
netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=8787 >nul 2>&1
netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=8513 connectaddress=%WSLIP% connectport=8513
netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=8787 connectaddress=%WSLIP% connectport=8787

echo [3/3] done
ipconfig | findstr /i "IPv4"
pause

@echo off
wsl -e bash -c "~/start_all.sh"
for /f "tokens=1" %%i in ('wsl -e bash -c "hostname -I"') do set WSLIP=%%i
netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=8513 >nul 2>&1
netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=8787 >nul 2>&1
netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=8513 connectaddress=%WSLIP% connectport=8513
netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=8787 connectaddress=%WSLIP% connectport=8787

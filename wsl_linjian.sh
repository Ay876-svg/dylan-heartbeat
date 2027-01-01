#!/usr/bin/env bash
# 掌心窗搬家到笔记本 WSL —— 一键脚本（2027-01-02）
set -e
cd ~

echo "[1/7] 检查环境"
if ! command -v node >/dev/null 2>&1; then
  echo "没找到 node，先装 Node 20 ..."
  curl -fL --retry 3 -o /tmp/node.tar.xz https://cdn.npmmirror.com/binaries/node/v20.18.1/node-v20.18.1-linux-x64.tar.xz \
    || curl -fL --retry 3 -o /tmp/node.tar.xz https://nodejs.org/dist/v20.18.1/node-v20.18.1-linux-x64.tar.xz
  tar -xf /tmp/node.tar.xz -C ~
  mv -f ~/node-v20.18.1-linux-x64 ~/nodejs
  grep -q 'nodejs/bin' ~/.bashrc || echo 'export PATH=$HOME/nodejs/bin:$PATH' >> ~/.bashrc
  export PATH=$HOME/nodejs/bin:$PATH
fi
node -v
python3 -V

echo "[2/7] 拉掌心窗后端"
rm -rf ~/linjian /tmp/ljtmp /tmp/lj.zip
mkdir -p ~/linjian /tmp/ljtmp
curl -fL --retry 3 -o /tmp/lj.zip https://github.com/Ay876-svg/linjian-peek-public/archive/refs/heads/main.zip
python3 -m zipfile -e /tmp/lj.zip /tmp/ljtmp
cp -r /tmp/ljtmp/linjian-peek-public-main/. ~/linjian/
cd ~/linjian

echo "[3/7] 写 server 配置"
cat > server/.env <<EOF
LINJIAN_TOKEN=mm2027peek7h92kx5w
LINJIAN_HOST=0.0.0.0
LINJIAN_PORT=8513
LINJIAN_KEEP=3
LINJIAN_DEFAULT_DEVICE=android-phone
LINJIAN_DATA_DIR=./data
EOF

echo "[4/7] 启动 server (8513)"
pkill -f linjian_server.py 2>/dev/null || true
sleep 1
cd ~/linjian/server
nohup python3 linjian_server.py > ~/lj_server.log 2>&1 &
sleep 2
tail -5 ~/lj_server.log

echo "[5/7] 装 MCP 依赖"
cd ~/linjian/mcp
npm config set registry https://registry.npmmirror.com >/dev/null 2>&1 || true
npm install --no-audit --no-fund

echo "[6/7] 启动 MCP (8787)"
pkill -f "node server.js" 2>/dev/null || true
sleep 1
cd ~/linjian/mcp
LINJIAN_URL=http://127.0.0.1:8513 LINJIAN_TOKEN=mm2027peek7h92kx5w PORT=8787 nohup node server.js > ~/lj_mcp.log 2>&1 &
sleep 3
tail -5 ~/lj_mcp.log

echo
echo "[7/7] 地址和 Token"
echo "WSL IP: $(hostname -I | awk '{print $1}')"
echo "Token: mm2027peek7h92kx5w"
echo "--- 笔记本 WLAN IP（手机要连的那个）---"
ipconfig.exe 2>/dev/null | tr -d '\r' | grep -i "IPv4" | head -5 || true
echo
echo "=== 下一步：Windows 管理员 PowerShell 里贴下面四行（<WSLIP> 换成上面那个 IP）==="
echo "netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=8513 connectaddress=<WSLIP> connectport=8513"
echo "netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=8787 connectaddress=<WSLIP> connectport=8787"
echo "netsh advfirewall firewall add rule name=\"linjian8513\" dir=in action=allow protocol=TCP localport=8513"
echo "netsh advfirewall firewall add rule name=\"linjian8787\" dir=in action=allow protocol=TCP localport=8787"
echo
echo "手机 App 服务器地址: http://<笔记本WLAN的IP>:8513"
echo "Kelivo MCP 地址:    http://<笔记本WLAN的IP>:8787/mcp"

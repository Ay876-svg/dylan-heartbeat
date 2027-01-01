#!/usr/bin/env bash
# 心跳搬家到笔记本 WSL —— 一键脚本（2027-01-02 v2：心跳走中转站）
set -e
cd ~

echo "[1/5] 检查 Node"
if ! command -v node >/dev/null 2>&1; then
  echo "装 Node 20 ..."
  curl -fL --retry 3 -o /tmp/node.tar.xz https://cdn.npmmirror.com/binaries/node/v20.18.1/node-v20.18.1-linux-x64.tar.xz \
    || curl -fL --retry 3 -o /tmp/node.tar.xz https://nodejs.org/dist/v20.18.1/node-v20.18.1-linux-x64.tar.xz
  tar -xf /tmp/node.tar.xz -C ~
  mv -f ~/node-v20.18.1-linux-x64 ~/nodejs
  grep -q 'nodejs/bin' ~/.bashrc || echo 'export PATH=$HOME/nodejs/bin:$PATH' >> ~/.bashrc
  export PATH=$HOME/nodejs/bin:$PATH
fi
node -v

echo "[2/5] 拉代码"
rm -rf ~/hb
git clone -q https://github.com/Ay876-svg/dylan-heartbeat.git ~/hb
cd ~/hb

echo "[3/5] 装依赖"
npm config set registry https://registry.npmmirror.com >/dev/null 2>&1 || true
npm install --omit=dev --no-audit --no-fund

echo "[4/5] 写 .env"
RELAY_KEY="${1:-}"
OFFICIAL_KEY="${2:-}"
if [ -z "$RELAY_KEY" ]; then read -p "中转站 API Key: " RELAY_KEY; fi
if [ -z "$OFFICIAL_KEY" ]; then read -p "官端 API Key（查余额用，可留空）: " OFFICIAL_KEY; fi

cat > .env <<EOF
TARGET_API_URL=https://relay-cache.sharkielab.com/v1/chat/completions
TARGET_API_KEY=${RELAY_KEY}
MODEL_NAME=[次]deepseek-v4.1-flash-1214
DEEPSEEK_BALANCE_KEY=${OFFICIAL_KEY}
WAKE_FALLBACK_URL=https://api.deepseek.com/v1/chat/completions
WAKE_FALLBACK_KEY=${OFFICIAL_KEY}
WAKE_FALLBACK_MODEL=deepseek-flash
PUSH_PROVIDER=ntfy
NTFY_SERVER_URL=https://ntfy.sh
NTFY_TOPIC=ycm_mianmian_7h92kx5w
QQ_IN_TOPIC=ycm_qq_in_7h92kx5w
QQ_OUT_TOPIC=ycm_qq_out_7h92kx5w
TIME_ZONE=Asia/Shanghai
PORT=3100
GATEWAY_BASE_URL=http://localhost:3100
DATA_DIR=
DIARY_ENABLED=true
DIARY_DIR=diary
DAY_WAKE_AFTER_MINUTES=60
NIGHT_WAKE_AFTER_MINUTES=120
DAY_CHECK_INTERVAL_MINUTES=2
NIGHT_CHECK_INTERVAL_MINUTES=120
WAKE_DAY_START_HOUR=10
WAKE_DAY_END_HOUR=24
WEATHER_ENABLED=true
WEATHER_LOCATION_NAME=毕节
WEATHER_LAT=27.3
WEATHER_LON=105.29
WEATHER_UNITS=metric
ALLOW_PUBLIC_API=false
ADMIN_USER=admin
ADMIN_PASSWORD=jicimian2027
AI_DISPLAY_NAME=季辞眠
USER_DISPLAY_NAME=瑶瑶
EOF

echo "[5/5] 启动"
pkill -f railway_start.js 2>/dev/null || true
sleep 1
nohup node railway_start.js > ~/hb.log 2>&1 &
sleep 4
tail -25 ~/hb.log
echo "-----"
echo "跑起来了。看日志: tail -f ~/hb.log"

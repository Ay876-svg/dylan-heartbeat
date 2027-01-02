#!/usr/bin/env bash
# 开机后一键起全部：心跳 + 掌心窗 server + MCP
cd ~

# 心跳
if pgrep -f railway_start.js >/dev/null; then
  echo "心跳：已在跑"
else
  cd ~/hb && nohup node railway_start.js > ~/hb.log 2>&1 &
  echo "心跳：已起"
fi

# 掌心窗 server
if pgrep -f linjian_server.py >/dev/null; then
  echo "掌心窗 server：已在跑"
else
  cd ~/linjian/server && nohup python3 linjian_server.py > ~/lj_server.log 2>&1 &
  echo "掌心窗 server：已起"
fi

# 掌心窗 MCP
if pgrep -f "linjian/mcp" >/dev/null; then
  echo "MCP：已在跑"
else
  cd ~/linjian/mcp && LINJIAN_URL=http://127.0.0.1:8513 LINJIAN_TOKEN=mm2027peek7h92kx5w PORT=8787 nohup node server.js > ~/lj_mcp.log 2>&1 &
  echo "MCP：已起"
fi

sleep 3
echo "--- 进程 ---"
pgrep -af "railway_start|linjian_server|linjian/mcp" | head -5
echo "--- 端口 ---"
ss -ltnp 2>/dev/null | grep -E "3100|8513|8787" | head -5

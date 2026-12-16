#!/bin/bash
# 双击切换：没在运行就后台启动，已在运行就停止。日志写入 server.log
# 常驻（开机自启、崩溃重启）请用 com.genstudio.server.plist，二者不要同时用
cd "$(dirname "$0")"
# 找 node：装了 nvm 就用它的默认版本，否则用 PATH 里的 node（含 Homebrew）
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
if ! command -v node >/dev/null 2>&1; then
  echo "找不到 node，请先安装 Node.js 18 或更高版本"
  read -n 1 -s -r -p "按任意键关闭"
  exit 1
fi
PORT="${PORT:-7860}"

PID=$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1)
if [ -n "$PID" ]; then
  if ps -o command= -p "$PID" | grep -q "server.js"; then
    kill "$PID"
    echo "GenStudio 已停止（端口 $PORT，进程 $PID）"
  else
    echo "端口 $PORT 被其他程序占用：$(ps -o command= -p "$PID")"
  fi
  sleep 2
  exit
fi

nohup node server.js --no-open >> server.log 2>&1 &
for i in $(seq 1 20); do
  sleep 0.5
  if lsof -tiTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "GenStudio 已在后台启动（再次双击可停止）"
    for ip in $(ipconfig getifaddr en0) $(ipconfig getifaddr en1); do echo "局域网访问：http://$ip:$PORT"; done
    sleep 3
    exit
  fi
done
echo "启动失败，最后几行日志："
tail -15 server.log
read -n 1 -s -r -p "按任意键关闭"

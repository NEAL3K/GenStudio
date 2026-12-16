#!/bin/bash
# 双击重启 GenStudio：改了 server.js / library.js 之后用。日志写入 server.log
# 常驻运行（com.genstudio.server.plist）时用 launchctl 重启；否则停掉旧进程再在后台启动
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
LABEL="com.genstudio.server"

wait_up() {
  for i in $(seq 1 30); do
    sleep 0.5
    if lsof -tiTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
      echo "GenStudio 已重启：http://127.0.0.1:$PORT"
      for ip in $(ipconfig getifaddr en0) $(ipconfig getifaddr en1); do echo "局域网访问：http://$ip:$PORT"; done
      echo "刷新网页即可使用新版本。"
      sleep 3
      exit 0
    fi
  done
  echo "启动失败，最后几行日志："
  tail -20 server.log
  read -n 1 -s -r -p "按任意键关闭"
  exit 1
}

# 1. 常驻服务
if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  echo "正在重启常驻服务 $LABEL …"
  launchctl kickstart -k "gui/$(id -u)/$LABEL"
  sleep 1
  wait_up
fi

# 2. 手动运行（start.command 启动的）
PID=$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1)
if [ -n "$PID" ]; then
  if ! ps -o command= -p "$PID" | grep -q "server.js"; then
    echo "端口 $PORT 被其他程序占用：$(ps -o command= -p "$PID")"
    read -n 1 -s -r -p "按任意键关闭"
    exit 1
  fi
  echo "正在停止旧进程 $PID …"
  kill "$PID"
  for i in $(seq 1 20); do
    kill -0 "$PID" 2>/dev/null || break
    sleep 0.25
  done
  kill -0 "$PID" 2>/dev/null && kill -9 "$PID"
else
  echo "GenStudio 没在运行，直接启动 …"
fi

nohup node server.js --no-open >> server.log 2>&1 &
wait_up

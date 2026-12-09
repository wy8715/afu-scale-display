#!/usr/bin/env bash
# 安装并启动 AntAF 服务（后台运行 + 开机自启）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE="afu-scale.service"

if [[ $EUID -ne 0 ]]; then
  echo "请使用 sudo 运行：sudo $0"
  exit 1
fi

# 已安装时先停掉，避免自身占用端口
systemctl stop "$SERVICE" 2>/dev/null || true

if ss -ltn 2>/dev/null | awk 'NR>1 {print $4}' | grep -qE '[:.]8765$'; then
  echo "错误：8765 端口已被占用。"
  echo "请先停止手动运行的 server.py（在对应终端按 Ctrl+C），再重新执行本脚本。"
  ss -ltnp 2>/dev/null | grep 8765 || true
  exit 1
fi

# 按当前仓库路径与执行安装的用户渲染 systemd 单元
APP_USER="${SUDO_USER:-$(stat -c %U "$ROOT")}"
APP_GROUP="$(id -gn "$APP_USER" 2>/dev/null || stat -c %G "$ROOT")"
APP_DIR_ESC="${ROOT//&/\\&}"
APP_DIR_ESC="${APP_DIR_ESC//|/\\|}"
UNIT_TMP="$(mktemp)"
trap 'rm -f "$UNIT_TMP"' EXIT
sed -e "s|__APP_DIR__|$APP_DIR_ESC|g" \
    -e "s|__APP_USER__|$APP_USER|g" \
    -e "s|__APP_GROUP__|$APP_GROUP|g" \
    "$ROOT/deploy/afu-scale.service" > "$UNIT_TMP"

install -m 0644 "$UNIT_TMP" "/etc/systemd/system/$SERVICE"
systemctl daemon-reload
systemctl enable --now "$SERVICE"
sleep 1
systemctl --no-pager --full status "$SERVICE" || true

echo
echo "安装完成。常用命令："
echo "  sudo systemctl restart $SERVICE"
echo "  sudo systemctl status $SERVICE"
echo "  journalctl -u $SERVICE -f"

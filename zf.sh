#!/bin/sh
# FORWARDZ_ZF_MENU
# =====================================================================
#  zf —— ForwardZ 面板 / 节点端 快捷管理菜单
#
#  兼容 systemd（Debian / Ubuntu / CentOS / Rocky）与 OpenRC（Alpine Linux），
#  纯 POSIX sh 编写，无需预装 bash。
#  由 panel_install.sh 和 install.sh 安装到 /usr/local/bin/zf，SSH 里输入 zf 打开。
# =====================================================================

REPO="qqlikegi/forwardz"
RELEASE_URL="https://github.com/${REPO}/releases/latest/download"
RAW_BASE_URL="https://raw.githubusercontent.com/${REPO}/main"
SYSTEMD_DIR="${FORWARDZ_SYSTEMD_DIR:-/etc/systemd/system}"
OPENRC_DIR="${FORWARDZ_OPENRC_DIR:-/etc/init.d}"
AGENT_ROOT="${FORWARDZ_AGENT_ROOT:-/etc}"   # 节点端实例目录的上级目录（仅测试时覆盖）
ZF_BIN="${FORWARDZ_ZF_BIN:-/usr/local/bin/zf}"

PANEL_DIR="${FORWARDZ_PANEL_DIR:-/opt/forwardz-panel}"
PANEL_UNIT="forwardz-panel"
PANEL_BIN="${PANEL_DIR}/forwardz-panel"
PANEL_ENV="${PANEL_DIR}/forwardz-panel.env"

AGENT_PREFIX="forwardz_agent"
CONF_NAME="forwardz.json"
INIT_SYS=""
PANEL_SVC=""
BACK_LABEL="退出"

if [ "$(id -u)" -ne 0 ]; then
  echo "❌ 请使用 root 用户运行 zf"
  exit 1
fi

# ---------------------------------------------------------------------
# 服务管理器探测与统一封装（systemd / OpenRC）
# ---------------------------------------------------------------------
detect_init_system() {
  if [ -n "${FORWARDZ_INIT_SYS:-}" ]; then
    INIT_SYS="$FORWARDZ_INIT_SYS"
    return 0
  fi
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    INIT_SYS="systemd"
  elif command -v rc-service >/dev/null 2>&1 || [ -x /sbin/openrc-run ] || [ -f /etc/alpine-release ]; then
    INIT_SYS="openrc"
  elif command -v systemctl >/dev/null 2>&1; then
    INIT_SYS="systemd"
  else
    INIT_SYS="openrc"
  fi
}

detect_init_system

svc_state() {
  if [ "$INIT_SYS" = "openrc" ]; then
    if rc-service "$1" status >/dev/null 2>&1; then
      echo "active"
    else
      echo "inactive"
    fi
  else
    systemctl is-active "$1" 2>/dev/null || true
  fi
}

svc_is_active() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-service "$1" status >/dev/null 2>&1
  else
    systemctl is-active --quiet "$1" >/dev/null 2>&1
  fi
}

svc_start() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-service "$1" start
  else
    systemctl start "$1"
  fi
}

svc_stop() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-service "$1" stop >/dev/null 2>&1 || true
  else
    systemctl stop "$1" >/dev/null 2>&1 || true
  fi
}

svc_restart() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-service "$1" restart
  else
    systemctl restart "$1"
  fi
}

svc_disable() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-update del "$1" default >/dev/null 2>&1 || true
  else
    systemctl disable "$1" >/dev/null 2>&1 || true
  fi
}

svc_remove_unit() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rm -f "$OPENRC_DIR/$1"
  else
    rm -f "$SYSTEMD_DIR/$1.service"
  fi
}

svc_daemon_reload() {
  if [ "$INIT_SYS" = "systemd" ]; then
    systemctl daemon-reload
  fi
}

svc_show() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-service "$1" status 2>/dev/null || true
    if [ -f "/var/log/${1}.log" ]; then
      echo ""
      echo "最近日志（/var/log/${1}.log）："
      tail -n 12 "/var/log/${1}.log" 2>/dev/null || true
    fi
    echo ""
    echo "📜 实时日志: tail -f /var/log/${1}.log"
  else
    systemctl status "$1" --no-pager -l 2>/dev/null | head -n 12
    echo ""
    echo "📜 实时日志: journalctl -u $1 -f"
  fi
}

svc_stop_cmd_hint() {
  if [ "$INIT_SYS" = "openrc" ]; then
    echo "rc-service $1 stop"
  else
    echo "systemctl stop $1"
  fi
}

svc_start_cmd_hint() {
  if [ "$INIT_SYS" = "openrc" ]; then
    echo "rc-service $1 start"
  else
    echo "systemctl start $1"
  fi
}

svc_log_hint() {
  if [ "$INIT_SYS" = "openrc" ]; then
    echo "tail -n 50 /var/log/${1}.log"
  else
    echo "journalctl -u ${1} -n 50"
  fi
}

# ---------------------------------------------------------------------
# 通用工具
# ---------------------------------------------------------------------
pause() {
  echo ""
  printf '按回车键继续...'
  read -r _
}

now() { date +%Y%m%d-%H%M%S; }

arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "" ;;
  esac
}

is_digits() {
  printf '%s\n' "$1" | grep -Eq '^[0-9]+$'
}

count_lines() {
  if [ -z "$1" ]; then
    echo 0
  else
    printf '%s\n' "$1" | wc -l | tr -d '[:space:]'
  fi
}

nth_line() {
  printf '%s\n' "$1" | sed -n "${2}p"
}

trim_ws() {
  printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

http_get_text() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 5 "$1" 2>/dev/null || true
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- -T 5 "$1" 2>/dev/null || true
  else
    true
  fi
}

GH_PROXY_DONE=0
GH_PROXY=""
gh_proxy() {
  if [ "$GH_PROXY_DONE" -eq 0 ]; then
    GH_PROXY_DONE=1
    if [ "$(http_get_text https://ipinfo.io/country | tr -d '\r\n[:space:]')" = "CN" ]; then
      GH_PROXY="https://ghfast.top/"
    fi
  fi
  echo "$GH_PROXY"
}

download() {
  dl_url="$1"
  dl_out="$2"
  echo "⬇️ 下载: $dl_url"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --connect-timeout 15 -o "$dl_out" "$dl_url" && [ -s "$dl_out" ]
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$dl_out" "$dl_url" && [ -s "$dl_out" ]
  else
    echo "❌ 未找到 curl 或 wget"
    return 1
  fi
}

# 更新 zf 自身（失败不影响其他操作）
update_zf() {
  uz_tmp=$(mktemp)
  uz_proxy=$(gh_proxy)
  if command -v curl >/dev/null 2>&1; then
    curl -fsL --retry 2 --connect-timeout 15 -o "$uz_tmp" "${uz_proxy}${RELEASE_URL}/zf.sh" 2>/dev/null || true
    if [ "$INIT_SYS" = "openrc" ] && ! grep -q "OPENRC_DIR" "$uz_tmp" 2>/dev/null; then
      curl -fsL --retry 2 --connect-timeout 15 -o "$uz_tmp" "${uz_proxy}${RAW_BASE_URL}/zf.sh" 2>/dev/null || true
    fi
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$uz_tmp" "${uz_proxy}${RELEASE_URL}/zf.sh" 2>/dev/null || true
    if [ "$INIT_SYS" = "openrc" ] && ! grep -q "OPENRC_DIR" "$uz_tmp" 2>/dev/null; then
      wget -qO "$uz_tmp" "${uz_proxy}${RAW_BASE_URL}/zf.sh" 2>/dev/null || true
    fi
  fi
  if [ -s "$uz_tmp" ] && grep -q "FORWARDZ_ZF_MENU" "$uz_tmp" && sh -n "$uz_tmp" 2>/dev/null; then
    mkdir -p "$(dirname "$ZF_BIN")"
    cp -f "$uz_tmp" "$ZF_BIN" && chmod 755 "$ZF_BIN" && echo "⌨️ zf 菜单已同步到最新版"
  fi
  rm -f "$uz_tmp"
}

# 询问保存目录，结果在 $TARGET_DIR
ask_dir() {
  TARGET_DIR=""
  printf '请输入保存目录（例如 /root，直接回车取消）: '
  read -r ad_p
  ad_p=$(trim_ws "$ad_p")
  if [ -z "$ad_p" ]; then
    echo "❌ 已取消"
    return 1
  fi
  case "$ad_p" in
    "~") ad_p="$HOME" ;;
    "~/"*) ad_p="$HOME/${ad_p#\~/}" ;;
  esac
  case "$ad_p" in
    /*) ;;
    *) ad_p="$PWD/$ad_p" ;;
  esac
  while [ "${#ad_p}" -gt 1 ]; do
    case "$ad_p" in
      */) ad_p="${ad_p%/}" ;;
      *) break ;;
    esac
  done

  if [ -e "$ad_p" ] && [ ! -d "$ad_p" ]; then
    echo "❌ $ad_p 已存在，但它是文件而不是文件夹"
    return 1
  fi
  if [ ! -d "$ad_p" ]; then
    echo "⚠️ 目标文件夹 $ad_p 不存在，需要新建文件夹，是否继续？"
    echo "  1. 继续"
    echo "  2. 取消"
    printf '请输入选项 (1-2): '
    read -r ad_c
    if [ "$ad_c" != "1" ]; then
      echo "❌ 已取消"
      return 1
    fi
    if ! mkdir -p "$ad_p"; then
      echo "❌ 新建文件夹失败: $ad_p"
      return 1
    fi
    echo "📁 已新建文件夹: $ad_p"
  fi
  TARGET_DIR="$ad_p"
}

confirm() {
  printf '%s (y/N): ' "$1"
  read -r cf_c
  [ "$cf_c" = "y" ] || [ "$cf_c" = "Y" ]
}

# 本机没有任何 ForwardZ 服务时删除 zf 自身
cleanup_zf() {
  detect_panel
  if [ -z "$(list_agents)" ] && [ -z "$PANEL_SVC" ]; then
    rm -f "$ZF_BIN"
    echo "🧹 本机已没有 ForwardZ 服务，zf 菜单已一并删除"
    exit 0
  fi
}

# ---------------------------------------------------------------------
# 发现本机服务
# ---------------------------------------------------------------------
detect_panel() {
  PANEL_SVC=""
  if [ -f "$SYSTEMD_DIR/${PANEL_UNIT}.service" ] || [ -f "$OPENRC_DIR/${PANEL_UNIT}" ] || [ -x "$PANEL_BIN" ]; then
    PANEL_SVC="$PANEL_UNIT"
  fi
}

is_agent_name() {
  printf '%s\n' "$1" | grep -Eq "^${AGENT_PREFIX}([0-9]+|_[A-Za-z0-9_-]+)?$"
}

list_agents() {
  {
    for f in "$SYSTEMD_DIR"/${AGENT_PREFIX}*.service; do
      [ -f "$f" ] || continue
      an=$(basename "$f" .service)
      is_agent_name "$an" && echo "$an"
    done
    for f in "$OPENRC_DIR"/${AGENT_PREFIX}*; do
      [ -f "$f" ] || continue
      an=$(basename "$f")
      is_agent_name "$an" && echo "$an"
    done
    for f in "$AGENT_ROOT"/${AGENT_PREFIX}*/config.json; do
      [ -f "$f" ] || continue
      an=$(basename "$(dirname "$f")")
      is_agent_name "$an" && echo "$an"
    done
  } | sort -u
}

agent_conf() {
  sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$AGENT_ROOT/$1/config.json" 2>/dev/null | head -n1
}
agent_addr() { agent_conf "$1" addr; }
agent_fp() {
  af=$(agent_conf "$1" fingerprint)
  echo "${af:--}"
}
agent_bin() { echo "$AGENT_ROOT/$1/$AGENT_PREFIX"; }
agent_conf_file() { echo "$AGENT_ROOT/$1/$CONF_NAME"; }

# ---------------------------------------------------------------------
# 面板
# ---------------------------------------------------------------------
panel_env_get() {
  grep -E "^$1=" "$PANEL_ENV" 2>/dev/null | tail -n1 | cut -d= -f2-
}

panel_db() {
  pd=$(panel_env_get DB_PATH)
  echo "${pd:-${PANEL_DIR}/data/forwardz.db}"
}

panel_bin_supports() {
  "$PANEL_BIN" -h 2>&1 | grep -q -- "-$1"
}

panel_fp() {
  pf=""
  panel_bin_supports fingerprint && pf=$(panel_cli -fingerprint 2>/dev/null)
  echo "${pf:--}"
}

panel_cli() {
  (set -a; [ -f "$PANEL_ENV" ] && . "$PANEL_ENV"; set +a; "$PANEL_BIN" "$@")
}

panel_update() {
  pu_tmp=$(mktemp)
  if ! download "$(gh_proxy)${RELEASE_URL}/panel_install.sh" "$pu_tmp"; then
    echo "❌ 下载更新脚本失败，请检查网络"
    rm -f "$pu_tmp"
    return 1
  fi
  if command -v bash >/dev/null 2>&1; then
    bash "$pu_tmp" update
  else
    sh "$pu_tmp" update
  fi
  rm -f "$pu_tmp"
  detect_panel
  update_zf
}

panel_backup() {
  ask_dir || return 1
  pb_db=$(panel_db)
  pb_file="${TARGET_DIR}/forwardz-panel-backup-$(now).db"
  if [ ! -f "$pb_db" ]; then
    echo "❌ 找不到数据库文件: $pb_db"
    return 1
  fi
  if panel_bin_supports backup; then
    panel_cli -backup "$pb_file" || return 1
  elif command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$pb_db" ".backup '$pb_file'" || return 1
  else
    echo "ℹ️ 当前面板版本较旧，需要短暂停止面板来复制数据库"
    svc_stop "$PANEL_SVC"
    cp -f "$pb_db" "$pb_file"
    pb_rc=$?
    svc_start "$PANEL_SVC" >/dev/null 2>&1 || true
    [ "$pb_rc" -eq 0 ] || return 1
  fi
  echo "✅ 数据库已备份到: $pb_file ($(du -h "$pb_file" | cut -f1))"
  echo "💡 恢复方法: $(svc_stop_cmd_hint "$PANEL_SVC") && cp \"$pb_file\" \"$pb_db\" && rm -f \"$pb_db-wal\" \"$pb_db-shm\" && $(svc_start_cmd_hint "$PANEL_SVC")"
}

panel_export() {
  ask_dir || return 1
  pe_db=$(panel_db)
  pe_file="${TARGET_DIR}/forwardz-panel-export-$(now).sql"
  if [ ! -f "$pe_db" ]; then
    echo "❌ 找不到数据库文件: $pe_db"
    return 1
  fi
  if panel_bin_supports export; then
    panel_cli -export "$pe_file" || return 1
  elif command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$pe_db" .dump > "$pe_file" || { rm -f "$pe_file"; return 1; }
  else
    echo "❌ 当前面板版本不支持导出，请先选择“更新到最新版”"
    return 1
  fi
  echo "✅ 数据库已导出为 SQL: $pe_file ($(du -h "$pe_file" | cut -f1))"
  echo "💡 导入方法: forwardz-panel -restore \"$pe_file\"（同样兼容 CF 面板 .sql.gz 备份）"
}

panel_restore() {
  pr_was_active=0
  printf '请输入备份文件完整路径（支持 .sql.gz / .sql / .db.gz / .db，回车取消）: '
  read -r pr_src
  pr_src=$(trim_ws "$pr_src")
  if [ -z "$pr_src" ]; then
    echo "❌ 已取消"
    return 1
  fi
  if [ ! -f "$pr_src" ]; then
    echo "❌ 文件不存在: $pr_src"
    return 1
  fi
  if ! panel_bin_supports restore; then
    echo "❌ 当前面板版本不支持 -restore，请先选择“更新到最新版”"
    return 1
  fi
  confirm "确认从 $pr_src 恢复数据库吗？当前数据库会自动留存 .bak 备份" || { echo "❌ 已取消"; return 1; }
  if svc_is_active "$PANEL_SVC"; then
    pr_was_active=1
    svc_stop "$PANEL_SVC"
  fi
  if panel_cli -restore "$pr_src"; then
    echo "✅ 数据库已恢复完成"
    [ "$pr_was_active" -eq 1 ] && svc_start "$PANEL_SVC" && echo "✅ 面板已重新启动"
  else
    echo "❌ 恢复失败，原数据库未被破坏"
    [ "$pr_was_active" -eq 1 ] && svc_start "$PANEL_SVC"
    return 1
  fi
}

panel_uninstall() {
  confirm "确认卸载面板吗？" || { echo "❌ 已取消"; return 1; }
  svc_stop "$PANEL_SVC"
  svc_disable "$PANEL_SVC"
  svc_remove_unit "$PANEL_SVC"
  svc_daemon_reload
  if confirm "是否同时删除数据库（用户、节点、转发等数据，删除后无法恢复）？"; then
    rm -rf "$PANEL_DIR"
    echo "🧹 已删除 ${PANEL_DIR}（含数据库）"
  else
    find "$PANEL_DIR" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} + 2>/dev/null
    echo "🧹 已删除程序文件，数据库保留在 ${PANEL_DIR}/data"
  fi
  echo "✅ 面板已卸载"
  cleanup_zf
  return 0
}

panel_menu() {
  while true; do
    detect_panel
    [ -z "$PANEL_SVC" ] && return 0
    clear 2>/dev/null || true
    echo "==============================================="
    echo "          ForwardZ 面板 快捷管理（zf）"
    echo "==============================================="
    echo "  版本: $("$PANEL_BIN" -v 2>/dev/null | awk '{print $2}')    状态: $(svc_state "$PANEL_SVC")    端口: $(panel_env_get SERVER_PORT)"
    echo "  面板指纹: $(panel_fp)（系统配置里可查看和修改）"
    echo "-----------------------------------------------"
    echo "  1. 更新到最新版（GitHub）"
    echo "  2. 启动"
    echo "  3. 停止运行"
    echo "  4. 重启"
    echo "  5. 查看状态"
    echo "  6. 备份数据库"
    echo "  7. 导出数据库（SQL）"
    echo "  8. 恢复数据库（兼容 CF/VPS 备份）"
    echo "  9. 卸载"
    echo "  0. $BACK_LABEL"
    echo "==============================================="
    printf '请输入选项: '
    read -r pm_c
    case "$pm_c" in
      1) panel_update; pause ;;
      2) svc_start "$PANEL_SVC" && echo "✅ 已启动"; pause ;;
      3) svc_stop "$PANEL_SVC" && echo "🛑 已停止运行"; pause ;;
      4) svc_restart "$PANEL_SVC" && echo "✅ 已重启"; pause ;;
      5) svc_show "$PANEL_SVC"; pause ;;
      6) panel_backup; pause ;;
      7) panel_export; pause ;;
      8) panel_restore; pause ;;
      9) panel_uninstall && { pause; return 0; }; pause ;;
      0) return 0 ;;
      *) echo "❌ 无效选项"; sleep 1 ;;
    esac
  done
}

# ---------------------------------------------------------------------
# 节点端实例
# ---------------------------------------------------------------------
agent_update_one() {
  au_name="$1"
  au_bin="$2"
  au_exe="$AGENT_ROOT/$au_name/$AGENT_PREFIX"
  echo "🔄 更新实例 ${au_name} ..."
  [ -f "$au_exe" ] && cp -f "$au_exe" "$au_exe.bak"
  svc_stop "$au_name"
  cp -f "$au_bin" "$au_exe" && chmod +x "$au_exe"
  svc_start "$au_name" || true
  sleep 2
  if svc_is_active "$au_name"; then
    rm -f "$au_exe.bak"
    echo "✅ ${au_name} 已更新: $("$au_exe" -V 2>/dev/null)"
  elif [ -f "$au_exe.bak" ]; then
    echo "❌ ${au_name} 新版本启动失败，回滚到旧版本"
    svc_stop "$au_name"
    mv -f "$au_exe.bak" "$au_exe"
    svc_start "$au_name" || true
  else
    echo "❌ ${au_name} 启动失败，请查看日志: $(svc_log_hint "$au_name")"
  fi
}

agent_update() {
  agu_name="$1"
  agu_arch=$(arch)
  [ -z "$agu_arch" ] && { echo "❌ 不支持的架构: $(uname -m)"; return 1; }
  agu_targets="$agu_name"
  agu_others=$(list_agents | grep -vx "$agu_name" || true)
  agu_other_cnt=$(count_lines "$agu_others")
  if [ "$agu_other_cnt" -gt 0 ]; then
    echo "本机还有 ${agu_other_cnt} 个节点端实例: $(echo "$agu_others" | tr '\n' ' ')"
    echo "  1. 只更新 ${agu_name}"
    echo "  2. 全部一起更新"
    printf '请输入选项 (1-2，默认 1): '
    read -r agu_c
    if [ "$agu_c" = "2" ]; then
      agu_targets=$(printf '%s\n%s\n' "$agu_name" "$agu_others")
    fi
  fi
  agu_tmp=$(mktemp)
  if [ -n "${AGENT_BINARY:-}" ]; then
    cp -f "$AGENT_BINARY" "$agu_tmp"
  elif ! download "$(gh_proxy)${RELEASE_URL}/forwardz-agent-${agu_arch}" "$agu_tmp"; then
    echo "❌ 下载失败，请检查网络"
    rm -f "$agu_tmp"
    return 1
  fi
  chmod +x "$agu_tmp"
  if ! "$agu_tmp" -V >/dev/null 2>&1; then
    echo "❌ 下载的程序无法运行（文件损坏或架构不匹配）"
    rm -f "$agu_tmp"
    return 1
  fi
  for agu_item in $agu_targets; do
    agent_update_one "$agu_item" "$agu_tmp"
  done
  rm -f "$agu_tmp"
  [ -z "${AGENT_BINARY:-}" ] && update_zf
}

agent_backup() {
  ab_name="$1"
  ab_dir="$AGENT_ROOT/$1"
  ask_dir || return 1
  ab_conf=$(basename "$(agent_conf_file "$ab_name")")
  ab_file="${TARGET_DIR}/${ab_name}-backup-$(now).tar.gz"
  if ! tar -czf "$ab_file" -C "$AGENT_ROOT" "$ab_name/config.json" "$ab_name/$ab_conf" 2>/dev/null; then
    rm -f "$ab_file"
    echo "❌ 备份失败，请确认 ${ab_dir} 下存在 config.json 和 ${ab_conf}"
    return 1
  fi
  chmod 600 "$ab_file"
  echo "✅ 节点配置已备份到: $ab_file"
  echo "💡 恢复方法: $(svc_stop_cmd_hint "$ab_name") && tar -xzf \"$ab_file\" -C $AGENT_ROOT && $(svc_start_cmd_hint "$ab_name")"
}

agent_export() {
  ae_name="$1"
  ask_dir || return 1
  ae_src=$(agent_conf_file "$ae_name")
  ae_file="${TARGET_DIR}/${ae_name}-forward-config-$(now).json"
  if ! cp "$ae_src" "$ae_file" 2>/dev/null; then
    echo "❌ 导出失败: 找不到 ${ae_src}"
    return 1
  fi
  chmod 600 "$ae_file"
  echo "✅ 转发配置已导出到: $ae_file"
}

agent_uninstall() {
  ad_name="$1"
  confirm "确认卸载节点端实例 ${ad_name}（面板 $(agent_addr "$ad_name")）吗？该实例的所有文件将被删除" || { echo "❌ 已取消"; return 1; }
  svc_stop "$ad_name"
  svc_disable "$ad_name"
  svc_remove_unit "$ad_name"
  [ -n "$ad_name" ] && [ -d "$AGENT_ROOT/$ad_name" ] && rm -rf "$AGENT_ROOT/$ad_name"
  rm -f "/var/log/${ad_name}.log"
  svc_daemon_reload
  echo "✅ 实例 ${ad_name} 已卸载"
  cleanup_zf
  return 0
}

agent_menu() {
  CURRENT_AGENT="$1"
  while true; do
    am_name="$CURRENT_AGENT"
    clear 2>/dev/null || true
    echo "==============================================="
    echo "     ForwardZ 节点端 ${am_name} 快捷管理（zf）"
    echo "==============================================="
    echo "  面板: $(agent_addr "$am_name")    指纹: $(agent_fp "$am_name")    状态: $(svc_state "$am_name") (${INIT_SYS})"
    echo "  目录: $AGENT_ROOT/${am_name}    版本: $("$(agent_bin "$am_name")" -V 2>/dev/null | head -n1)"
    echo "-----------------------------------------------"
    echo "  1. 更新到最新版（GitHub）"
    echo "  2. 启动"
    echo "  3. 停止运行"
    echo "  4. 重启"
    echo "  5. 查看状态与日志"
    echo "  6. 备份数据库（节点配置）"
    echo "  7. 导出数据库（转发配置）"
    echo "  8. 卸载"
    echo "  0. $BACK_LABEL"
    echo "==============================================="
    printf '请输入选项: '
    read -r am_c
    case "$am_c" in
      1) agent_update "$am_name"; pause ;;
      2) svc_start "$am_name" && echo "✅ 已启动"; pause ;;
      3) svc_stop "$am_name" && echo "🛑 已停止运行"; pause ;;
      4) svc_restart "$am_name" && echo "✅ 已重启"; pause ;;
      5) svc_show "$am_name"; pause ;;
      6) agent_backup "$am_name"; pause ;;
      7) agent_export "$am_name"; pause ;;
      8) agent_uninstall "$am_name" && { pause; return 0; }; pause ;;
      0) return 0 ;;
      *) echo "❌ 无效选项"; sleep 1 ;;
    esac
  done
}

# ---------------------------------------------------------------------
# 入口：只有一个服务时直接进入；多个时先列出来选择
# ---------------------------------------------------------------------
main() {
  while true; do
    detect_panel
    m_targets=""
    m_agents=$(list_agents)
    if [ -n "$PANEL_SVC" ]; then
      m_targets="panel"
    fi
    for m_n in $m_agents; do
      if [ -z "$m_targets" ]; then
        m_targets="$m_n"
      else
        m_targets=$(printf '%s\n%s' "$m_targets" "$m_n")
      fi
    done

    m_cnt=$(count_lines "$m_targets")
    if [ "$m_cnt" -eq 0 ]; then
      echo "ℹ️ 本机没有检测到 ForwardZ 面板或节点端"
      exit 0
    fi

    if [ "$m_cnt" -eq 1 ]; then
      m_pick=$(nth_line "$m_targets" 1)
      BACK_LABEL="退出"
    else
      BACK_LABEL="返回上一级"
      clear 2>/dev/null || true
      echo "==============================================="
      echo "  zf 快捷管理：本机检测到 ${m_cnt} 个 ForwardZ 服务"
      echo "==============================================="
      m_idx=1
      for m_t in $m_targets; do
        if [ "$m_t" = "panel" ]; then
          printf '  %d. %-24s 状态: %-10s 指纹: %-9s 端口: %s\n' \
            "$m_idx" "面板 ${PANEL_SVC}" "$(svc_state "$PANEL_SVC")" "$(panel_fp)" "$(panel_env_get SERVER_PORT)"
        else
          printf '  %d. %-24s 状态: %-10s 指纹: %-9s 面板: %s\n' \
            "$m_idx" "节点 ${m_t}" "$(svc_state "$m_t")" "$(agent_fp "$m_t")" "$(agent_addr "$m_t")"
        fi
        m_idx=$((m_idx + 1))
      done
      echo "  0. 退出"
      echo "==============================================="
      printf '请选择要管理的服务: '
      read -r m_c
      [ "$m_c" = "0" ] && exit 0
      if ! is_digits "$m_c" || [ "$m_c" -lt 1 ] || [ "$m_c" -gt "$m_cnt" ]; then
        echo "❌ 无效选项"
        sleep 1
        continue
      fi
      m_pick=$(nth_line "$m_targets" "$m_c")
    fi

    if [ "$m_pick" = "panel" ]; then
      panel_menu
    else
      agent_menu "$m_pick"
    fi
    [ "$m_cnt" -eq 1 ] && exit 0
  done
}

main "$@"

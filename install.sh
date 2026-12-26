#!/bin/sh
# =====================================================================
#  ForwardZ 节点端（forwardz_agent）安装脚本
#
#  兼容 Debian / Ubuntu / CentOS / Rocky / Alpine Linux（纯 POSIX sh，
#  自动识别 systemd 与 OpenRC，无需预先安装 bash）。
#
#  一台机器可以安装多个节点端实例，分别对接不同的面板（多面板共存）：
#    实例名 = 服务名，统一以 forwardz_agent 开头，例如 forwardz_agent、forwardz_agent2、forwardz_agent_b
#    每个实例的目录为 /etc/<实例名>
#      - systemd: /etc/systemd/system/<实例名>.service
#      - OpenRC:  /etc/init.d/<实例名>（supervise-daemon 自动拉起，支持面板远程更新）
#
#  识别规则（面板的安装命令会带上 -f 面板指纹）：
#    本机没有实例 → 全新安装
#    某个实例的面板指纹相同 → 同一个面板，覆盖更新该实例（保留转发配置）
#    某个实例的节点密钥相同 → 同一个节点（面板改过指纹/地址），覆盖更新并写入新指纹
#    都对不上 → 另一个面板，询问：共存安装（默认）/ 覆盖已有实例 / 取消
#
#  用法：
#    ./install.sh -a 面板地址 -s 密钥 -f 面板指纹  安装（面板「节点管理 → 安装」复制的命令）
#    ./install.sh -a 面板地址 -s 密钥 -n 名称      直接安装到指定实例（不存在则新建，存在则覆盖）
#    ./install.sh                                  交互式菜单（安装 / 更新 / 卸载）
#
#  安装完成后，在 SSH 里输入 zf 即可打开快捷管理菜单。
#  离线安装：AGENT_BINARY=/path/to/forwardz-agent-amd64 ./install.sh -a ... -s ...
# =====================================================================

REPO="qqlikegi/forwardz"          # 发布 Release 的 GitHub 仓库
SVC_PREFIX="forwardz_agent"       # 实例名 / 服务名前缀，也是程序文件名
CONF_NAME="forwardz.json"         # 面板下发的转发配置
PANEL_SVC="forwardz-panel"
SYSTEMD_DIR="${FORWARDZ_SYSTEMD_DIR:-/etc/systemd/system}"
OPENRC_DIR="${FORWARDZ_OPENRC_DIR:-/etc/init.d}"
AGENT_ROOT="${FORWARDZ_AGENT_ROOT:-/etc}"   # 实例目录的上级目录（仅测试时覆盖）
ZF_BIN="${FORWARDZ_ZF_BIN:-/usr/local/bin/zf}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" 2>/dev/null && pwd)"
RAW_BASE_URL="https://raw.githubusercontent.com/${REPO}/main"
RELEASE_URL="https://github.com/${REPO}/releases/latest/download"

SERVER_ADDR=""
SECRET=""
INSTANCE=""
FINGERPRINT=""
INIT_SYS=""
GH_PROXY=""
GH_PROXY_DONE=0

# ---------------------------------------------------------------------
# 基础环境与下载封装（兼容 curl 与 BusyBox wget）
# ---------------------------------------------------------------------
is_alpine() {
  [ -f /etc/alpine-release ]
}

ensure_alpine_base() {
  is_alpine || return 0
  command -v apk >/dev/null 2>&1 || return 0
  # 裸 Alpine 常缺少 CA 根证书与 curl：缺少 CA 会导致下载 HTTPS 与 Agent 连接 wss:// 失败
  if [ ! -f /etc/ssl/certs/ca-certificates.crt ] || ! command -v curl >/dev/null 2>&1; then
    echo "📦 检测到 Alpine Linux，正在补齐基础依赖（ca-certificates / curl）..."
    apk add --no-cache ca-certificates curl >/dev/null 2>&1 || true
  fi
}

get_architecture() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "amd64" ;;
  esac
}

http_get_text() {
  url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 5 "$url" 2>/dev/null || true
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- -T 5 "$url" 2>/dev/null || true
  else
    true
  fi
}

http_download() {
  url="$1"
  out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --connect-timeout 15 "$url" -o "$out"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$out" "$url"
  else
    echo "❌ 未找到 curl 或 wget，请先安装其中之一后重试。" >&2
    return 1
  fi
}

detect_gh_proxy() {
  if [ "$GH_PROXY_DONE" -eq 0 ]; then
    GH_PROXY_DONE=1
    if [ -z "${AGENT_BINARY:-}" ]; then
      country=$(http_get_text "https://ipinfo.io/country" | tr -d '\r\n[:space:]')
      if [ "$country" = "CN" ]; then
        GH_PROXY="https://ghfast.top/"
      fi
    fi
  fi
}

# ---------------------------------------------------------------------
# 服务管理器抽象（systemd / OpenRC 自动识别）
# ---------------------------------------------------------------------
detect_init_system() {
  if [ -n "${FORWARDZ_INIT_SYS:-}" ]; then
    INIT_SYS="$FORWARDZ_INIT_SYS"
    return 0
  fi
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    INIT_SYS="systemd"
    return 0
  fi
  if command -v rc-service >/dev/null 2>&1 || [ -x /sbin/openrc-run ] || is_alpine; then
    INIT_SYS="openrc"
    if ! command -v rc-service >/dev/null 2>&1; then
      if is_alpine && command -v apk >/dev/null 2>&1; then
        echo "📦 检测到 Alpine Linux 未安装 openrc，正在安装..."
        apk add --no-cache openrc >/dev/null 2>&1 || true
      fi
    fi
    if ! command -v rc-service >/dev/null 2>&1; then
      echo "❌ 检测到 OpenRC 环境但未找到 rc-service，请先执行: apk add openrc"
      exit 1
    fi
    return 0
  fi
  if command -v systemctl >/dev/null 2>&1; then
    INIT_SYS="systemd"
    return 0
  fi
  echo "❌ 未检测到受支持的服务管理器（需要 systemd 或 OpenRC）。"
  exit 1
}

svc_unit_exists() {
  if [ "$INIT_SYS" = "openrc" ]; then
    [ -f "$OPENRC_DIR/$1" ]
  else
    [ -f "$SYSTEMD_DIR/$1.service" ]
  fi
}

svc_is_active() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-service "$1" status >/dev/null 2>&1
  else
    systemctl is-active --quiet "$1" >/dev/null 2>&1
  fi
}

instance_state() {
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

svc_daemon_reload() {
  if [ "$INIT_SYS" = "systemd" ]; then
    systemctl daemon-reload
  fi
}

svc_enable() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-update add "$1" default >/dev/null 2>&1 || true
  else
    systemctl enable "$1" >/dev/null 2>&1
  fi
}

svc_disable() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rc-update del "$1" default >/dev/null 2>&1 || true
  else
    systemctl disable "$1" >/dev/null 2>&1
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

svc_remove_unit() {
  if [ "$INIT_SYS" = "openrc" ]; then
    rm -f "$OPENRC_DIR/$1"
  else
    rm -f "$SYSTEMD_DIR/$1.service"
  fi
}

svc_log_hint() {
  if [ "$INIT_SYS" = "openrc" ]; then
    echo "tail -n 50 /var/log/${1}.log"
  else
    echo "journalctl -u ${1} -n 50 --no-pager"
  fi
}

svc_display_name() {
  if [ "$INIT_SYS" = "openrc" ]; then
    echo "$OPENRC_DIR/$1"
  else
    echo "${1}.service"
  fi
}

# 写入实例的 systemd 或 OpenRC 服务文件
write_unit() {
  name="$1"
  addr="$2"
  fp="$3"
  dir="$AGENT_ROOT/$1"
  desc="ForwardZ Agent (${name}, panel ${addr}${fp:+, fingerprint ${fp}})"

  if [ "$INIT_SYS" = "openrc" ]; then
    mkdir -p "$OPENRC_DIR" /var/log
    if command -v supervise-daemon >/dev/null 2>&1; then
      cat > "$OPENRC_DIR/${name}" <<EOF
#!/sbin/openrc-run

name="${name}"
description="${desc}"
command="${dir}/${SVC_PREFIX}"
directory="${dir}"
supervisor="supervise-daemon"
respawn_delay=3
respawn_max=0
output_log="/var/log/${name}.log"
error_log="/var/log/${name}.log"

depend() {
  need net
  after firewall
}
EOF
    else
      cat > "$OPENRC_DIR/${name}" <<EOF
#!/sbin/openrc-run

name="${name}"
description="${desc}"
command="${dir}/${SVC_PREFIX}"
directory="${dir}"
command_background="yes"
pidfile="/run/\${RC_SVCNAME}.pid"
output_log="/var/log/${name}.log"
error_log="/var/log/${name}.log"

depend() {
  need net
  after firewall
}
EOF
    fi
    chmod 755 "$OPENRC_DIR/${name}"
  else
    mkdir -p "$SYSTEMD_DIR"
    cat > "$SYSTEMD_DIR/${name}.service" <<EOF
[Unit]
Description=${desc}
After=network.target

[Service]
WorkingDirectory=$dir
ExecStart=$dir/$SVC_PREFIX
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
  fi
}

# ---------------------------------------------------------------------
# 交互输入：通过管道执行脚本时也从终端读取
# ---------------------------------------------------------------------
HAS_TTY=0
if [ -t 0 ]; then
  HAS_TTY=1
elif ( : </dev/tty ) 2>/dev/null; then
  HAS_TTY=2
fi

# ask "提示" → 结果在 $REPLY；没有终端时返回 1
ask() {
  REPLY=""
  case "$HAS_TTY" in
    1)
      printf '%s' "$1"
      read -r REPLY
      ;;
    2)
      printf '%s' "$1" >/dev/tty
      read -r REPLY </dev/tty
      ;;
    *)
      return 1
      ;;
  esac
}

# ---------------------------------------------------------------------
# 实例管理
# ---------------------------------------------------------------------
valid_instance_name() {
  n="$1"
  [ -n "$n" ] || return 1
  [ "${#n}" -le 48 ] || return 1
  printf '%s\n' "$n" | grep -Eq "^${SVC_PREFIX}([0-9]+|_[A-Za-z0-9_-]+)?$"
}

is_digits() {
  printf '%s\n' "$1" | grep -Eq '^[0-9]+$'
}

# 列出本机全部节点端实例（兼容 systemd、OpenRC 以及带 config.json 的目录）
list_instances() {
  {
    for f in "$SYSTEMD_DIR"/${SVC_PREFIX}*.service; do
      [ -f "$f" ] || continue
      name=$(basename "$f" .service)
      valid_instance_name "$name" && echo "$name"
    done
    for f in "$OPENRC_DIR"/${SVC_PREFIX}*; do
      [ -f "$f" ] || continue
      name=$(basename "$f")
      valid_instance_name "$name" && echo "$name"
    done
    for f in "$AGENT_ROOT"/${SVC_PREFIX}*/config.json; do
      [ -f "$f" ] || continue
      name=$(basename "$(dirname "$f")")
      valid_instance_name "$name" && echo "$name"
    done
  } | sort -u
}

instance_exists() {
  svc_unit_exists "$1" || [ -d "$AGENT_ROOT/$1" ]
}

# 读取实例 config.json 中的字段
instance_conf() {
  file="$AGENT_ROOT/$1/config.json"
  [ -f "$file" ] || return 0
  sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | head -n1
}

# 实例是否属于本次安装的面板：指纹相同，或节点密钥相同，或没有指纹的实例地址相同
same_panel() {
  fp=$(instance_conf "$1" fingerprint)
  if [ -n "$FINGERPRINT" ] && [ "$fp" = "$FINGERPRINT" ]; then
    return 0
  fi
  if [ "$(instance_conf "$1" secret)" = "$SECRET" ]; then
    return 0
  fi
  if [ -z "$fp" ] && [ "$(instance_conf "$1" addr)" = "$SERVER_ADDR" ]; then
    return 0
  fi
  return 1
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

print_instances_list() {
  list_str="$1"
  i=1
  for name in $list_str; do
    printf "  %d. %-22s 面板: %-24s 指纹: %-9s 状态: %s\n" \
      "$i" "$name" "$(instance_conf "$name" addr)" "$(instance_conf "$name" fingerprint || true)" "$(instance_state "$name")"
    i=$((i + 1))
  done
}

# 把用户输入的名称规范成实例名：不以 forwardz_agent 开头时自动加前缀 forwardz_agent_
normalize_name() {
  n=$(printf '%s' "$1" | tr -d '[:space:]')
  [ -n "$n" ] || return 1
  case "$n" in
    ${SVC_PREFIX}*) ;;
    *) n="${SVC_PREFIX}_${n}" ;;
  esac
  valid_instance_name "$n" || return 1
  echo "$n"
}

next_free_name() {
  i=2
  while instance_exists "${SVC_PREFIX}${i}"; do
    i=$((i + 1))
  done
  echo "${SVC_PREFIX}${i}"
}

first_free_name() {
  if instance_exists "$SVC_PREFIX"; then
    next_free_name
  else
    echo "$SVC_PREFIX"
  fi
}

# 从换行分隔列表中选择一个实例，结果在 $PICKED；只有一个时直接返回
pick_instance() {
  prompt="$1"
  list_str="$2"
  PICKED=""
  cnt=$(count_lines "$list_str")
  if [ "$cnt" -eq 1 ]; then
    PICKED=$(nth_line "$list_str" 1)
    return 0
  fi
  print_instances_list "$list_str"
  ask "$prompt" || return 1
  if is_digits "$REPLY" && [ "$REPLY" -ge 1 ] && [ "$REPLY" -le "$cnt" ]; then
    PICKED=$(nth_line "$list_str" "$REPLY")
    return 0
  fi
  echo "❌ 无效选项"
  return 1
}

# 询问新实例名称（共存安装）
ask_new_instance() {
  def=$(first_free_name)
  while true; do
    if ! ask "请输入新实例名称（直接回车使用 ${def}）: "; then
      INSTANCE="$def"
      return 0
    fi
    if [ -z "$REPLY" ]; then
      n="$def"
    elif ! n=$(normalize_name "$REPLY"); then
      echo "❌ 名称只能包含字母、数字、下划线和短横线"
      continue
    fi
    if instance_exists "$n"; then
      echo "❌ 实例 $n 已存在，请换一个名称"
      continue
    fi
    INSTANCE="$n"
    echo "📛 新实例: 服务 $(svc_display_name "$n")，目录 $AGENT_ROOT/${n}"
    return 0
  done
}

# 决定本次安装到哪个实例，结果在 $INSTANCE
choose_install_instance() {
  if [ -n "$INSTANCE" ]; then
    if ! n=$(normalize_name "$INSTANCE"); then
      echo "❌ 实例名称无效: $INSTANCE（只能包含字母、数字、下划线和短横线）"
      exit 1
    fi
    INSTANCE="$n"
    return 0
  fi

  existing=$(list_instances)
  cnt=$(count_lines "$existing")
  if [ "$cnt" -eq 0 ]; then
    INSTANCE=$(first_free_name)
    return 0
  fi

  # ① 面板指纹相同：同一个面板，覆盖更新（优先选密钥也相同的那个实例）
  if [ -n "$FINGERPRINT" ]; then
    m=""
    for name in $existing; do
      [ "$(instance_conf "$name" fingerprint)" = "$FINGERPRINT" ] || continue
      [ -z "$m" ] && m="$name"
      if [ "$(instance_conf "$name" secret)" = "$SECRET" ]; then
        m="$name"
        break
      fi
    done
    if [ -n "$m" ]; then
      echo "🔍 面板指纹 ${FINGERPRINT} 相同，本机实例 ${m} 属于这个面板，将覆盖更新该实例"
      INSTANCE="$m"
      return 0
    fi
  fi

  # ② 节点密钥相同：同一个节点（面板改过指纹 / 换过地址，或没带指纹安装的实例），覆盖更新
  for name in $existing; do
    if [ "$(instance_conf "$name" secret)" = "$SECRET" ]; then
      echo "🔍 本机已安装过这个节点（实例 ${name}），将覆盖更新该实例"
      INSTANCE="$name"
      return 0
    fi
  done

  # ③ 都对不上：另一个面板的节点
  echo ""
  echo "⚠️ 检测到本机已经安装了 ${cnt} 个节点端实例，但都不属于这个面板："
  print_instances_list "$existing"
  echo ""
  echo "本次安装的节点（面板 ${SERVER_ADDR}${FINGERPRINT:+，指纹 ${FINGERPRINT}}）要如何处理？"
  echo "  1. 共存安装（新建一个实例，原有实例继续运行，适合一台机器对接多个面板）"
  echo "  2. 覆盖已有实例（原实例的连接配置会被替换）"
  echo "  3. 取消安装"
  if ! ask "请输入选项 (1-3，默认 1): "; then
    INSTANCE=$(first_free_name)
    echo "ℹ️ 当前没有可交互的终端，自动共存安装为实例 ${INSTANCE}"
    return 0
  fi
  case "${REPLY:-1}" in
    1)
      ask_new_instance
      echo "⚠️ 提醒：多个面板在同一台机器上分配的端口范围不能重叠，否则端口冲突会导致转发失败"
      ;;
    2)
      if [ "$cnt" -gt 1 ]; then
        echo "请选择要覆盖的实例："
      fi
      pick_instance "请输入序号: " "$existing" || exit 1
      INSTANCE="$PICKED"
      ask "确认覆盖实例 ${INSTANCE}（当前对接面板 $(instance_conf "$INSTANCE" addr)）？(y/N): " || true
      if [ "$REPLY" != "y" ] && [ "$REPLY" != "Y" ]; then
        echo "❌ 已取消"
        exit 0
      fi
      ;;
    *)
      echo "❌ 已取消安装"
      exit 0
      ;;
  esac
}

# ---------------------------------------------------------------------
# zf 快捷管理菜单
# ---------------------------------------------------------------------
install_zf() {
  tmp=$(mktemp)
  if [ -n "${ZF_SCRIPT:-}" ] && [ -f "$ZF_SCRIPT" ]; then
    cp -f "$ZF_SCRIPT" "$tmp"
  elif [ -f "$SCRIPT_DIR/zf.sh" ]; then
    cp -f "$SCRIPT_DIR/zf.sh" "$tmp"
  else
    detect_gh_proxy
    http_download "${GH_PROXY}${RELEASE_URL}/zf.sh" "$tmp" >/dev/null 2>&1 || true
    # 若在 OpenRC 系统上下载到的 Release 版 zf.sh 尚未兼容 OpenRC，自动回退拉取 main 分支新版
    if [ "$INIT_SYS" = "openrc" ] && ! grep -q "OPENRC_DIR" "$tmp" 2>/dev/null; then
      http_download "${GH_PROXY}${RAW_BASE_URL}/zf.sh" "$tmp" >/dev/null 2>&1 || true
    fi
  fi
  if [ -s "$tmp" ] && grep -q "FORWARDZ_ZF_MENU" "$tmp"; then
    mkdir -p "$(dirname "$ZF_BIN")"
    cp -f "$tmp" "$ZF_BIN" && chmod 755 "$ZF_BIN" && echo "⌨️ 已安装快捷菜单：在 SSH 里输入 zf 即可管理"
  else
    echo "⚠️ 快捷菜单 zf 下载失败（不影响节点运行）"
  fi
  rm -f "$tmp"
}

cleanup_zf() {
  if [ -z "$(list_instances)" ] && [ ! -f "$SYSTEMD_DIR/${PANEL_SVC}.service" ] && [ ! -f "$OPENRC_DIR/${PANEL_SVC}" ]; then
    rm -f "$ZF_BIN"
  fi
}

# ---------------------------------------------------------------------
# 菜单与辅助工具
# ---------------------------------------------------------------------
show_menu() {
  echo "==============================================="
  echo "          ForwardZ 节点端管理脚本"
  echo "==============================================="
  echo "请选择操作："
  echo "1. 安装"
  echo "2. 更新"
  echo "3. 卸载"
  echo "4. 退出"
  echo "==============================================="
}

delete_self() {
  echo ""
  echo "🗑️ 操作已完成，正在清理脚本文件..."
  SCRIPT_PATH=$(readlink -f "$0" 2>/dev/null || realpath "$0" 2>/dev/null || echo "$0")
  sleep 1
  rm -f "$SCRIPT_PATH" && echo "✅ 脚本文件已删除" || echo "❌ 删除脚本文件失败"
}

check_and_install_tcpkill() {
  if command -v tcpkill >/dev/null 2>&1; then
    return 0
  fi
  OS_TYPE=$(uname -s)
  if [ "$(id -u)" -ne 0 ]; then
    SUDO_CMD="sudo"
  else
    SUDO_CMD=""
  fi
  if [ "$OS_TYPE" = "Darwin" ]; then
    if command -v brew >/dev/null 2>&1; then
      brew install dsniff >/dev/null 2>&1 || true
    fi
    return 0
  fi
  if [ -f /etc/os-release ]; then
    DISTRO=$(. /etc/os-release && echo "$ID")
  elif [ -f /etc/redhat-release ]; then
    DISTRO="rhel"
  elif [ -f /etc/debian_version ]; then
    DISTRO="debian"
  elif [ -f /etc/alpine-release ]; then
    DISTRO="alpine"
  else
    return 0
  fi
  case "$DISTRO" in
    ubuntu|debian)
      $SUDO_CMD apt update >/dev/null 2>&1 || true
      $SUDO_CMD apt install -y dsniff >/dev/null 2>&1 || true
      ;;
    centos|rhel|fedora|rocky|almalinux)
      if command -v dnf >/dev/null 2>&1; then
        $SUDO_CMD dnf install -y dsniff >/dev/null 2>&1 || true
      elif command -v yum >/dev/null 2>&1; then
        $SUDO_CMD yum install -y dsniff >/dev/null 2>&1 || true
      fi
      ;;
    alpine)
      $SUDO_CMD apk add --no-cache dsniff >/dev/null 2>&1 || true
      ;;
    arch|manjaro)
      $SUDO_CMD pacman -S --noconfirm dsniff >/dev/null 2>&1 || true
      ;;
    opensuse*|sles)
      $SUDO_CMD zypper install -y dsniff >/dev/null 2>&1 || true
      ;;
    gentoo)
      $SUDO_CMD emerge --ask=n net-analyzer/dsniff >/dev/null 2>&1 || true
      ;;
    void)
      $SUDO_CMD xbps-install -Sy dsniff >/dev/null 2>&1 || true
      ;;
  esac
  return 0
}

get_config_params() {
  if [ -z "$SERVER_ADDR" ] || [ -z "$SECRET" ]; then
    echo "请输入配置参数："
    if [ -z "$SERVER_ADDR" ]; then
      ask "服务器地址: " && SERVER_ADDR="$REPLY"
    fi
    if [ -z "$SECRET" ]; then
      ask "密钥: " && SECRET="$REPLY"
    fi
    if [ -z "$SERVER_ADDR" ] || [ -z "$SECRET" ]; then
      echo "❌ 参数不完整，操作取消。"
      exit 1
    fi
  fi
}

# 解析命令行参数
while getopts "a:s:n:f:" opt; do
  case "$opt" in
    a) SERVER_ADDR="$OPTARG" ;;
    s) SECRET="$OPTARG" ;;
    n) INSTANCE="$OPTARG" ;;
    f) FINGERPRINT="$OPTARG" ;;
    *) echo "❌ 无效参数"; exit 1 ;;
  esac
done
if [ -n "$FINGERPRINT" ] && ! printf '%s\n' "$FINGERPRINT" | grep -Eq '^[A-Za-z0-9]{8}$'; then
  echo "⚠️ 面板指纹格式不正确（应为 8 位英文字母或数字），本次忽略指纹，仅按节点密钥识别"
  FINGERPRINT=""
fi

# 下载节点端程序到临时文件，成功后输出路径
fetch_agent_binary() {
  tmp=$(mktemp)
  if [ -n "${AGENT_BINARY:-}" ]; then
    echo "📦 使用本地文件: $AGENT_BINARY" >&2
    cp -f "$AGENT_BINARY" "$tmp"
  else
    detect_gh_proxy
    download_url="${GH_PROXY}${RELEASE_URL}/forwardz-agent-$(get_architecture)"
    echo "⬇️ 下载 ForwardZ 节点端: $download_url" >&2
    http_download "$download_url" "$tmp" >&2 || {
      rm -f "$tmp"
      echo "❌ 下载失败，请检查网络或下载链接。" >&2
      return 1
    }
  fi
  if [ ! -s "$tmp" ]; then
    echo "❌ 下载失败，请检查网络或下载链接。" >&2
    rm -f "$tmp"
    return 1
  fi
  chmod +x "$tmp"
  echo "$tmp"
}

# ---------------------------------------------------------------------
# 安装
# ---------------------------------------------------------------------
install_agent() {
  ensure_alpine_base
  detect_init_system
  get_config_params
  choose_install_instance

  same=0
  old_addr=""
  if [ -f "$AGENT_ROOT/$INSTANCE/config.json" ]; then
    same_panel "$INSTANCE" && same=1
    old_addr=$(instance_conf "$INSTANCE" addr)
    if [ -z "$FINGERPRINT" ] && [ "$same" -eq 1 ]; then
      FINGERPRINT=$(instance_conf "$INSTANCE" fingerprint)
    fi
  fi

  check_and_install_tcpkill
  bin=$(fetch_agent_binary) || exit 1
  echo "✅ 下载完成"

  dir="$AGENT_ROOT/${INSTANCE}"
  svc="${INSTANCE}"
  echo "🚀 开始安装 ForwardZ 节点端（实例 ${INSTANCE}，服务管理器: ${INIT_SYS}）..."

  if svc_unit_exists "$svc"; then
    echo "🔍 检测到已存在的 ${svc} 服务，先停止"
    svc_stop "$svc" && echo "🛑 停止服务"
  fi

  mkdir -p "$dir"
  if [ -n "$old_addr" ] && [ "$same" -eq 0 ] && [ -f "$dir/$CONF_NAME" ]; then
    echo "🧹 原实例对接的是另一个面板 ${old_addr}，清空旧的转发配置（已改名为 ${CONF_NAME}.old）"
    mv -f "$dir/$CONF_NAME" "$dir/$CONF_NAME.old"
  fi

  mv -f "$bin" "$dir/$SVC_PREFIX"
  chmod +x "$dir/$SVC_PREFIX"
  echo "🔎 节点端版本：$("$dir/$SVC_PREFIX" -V 2>/dev/null)"

  echo "📄 写入连接配置: config.json"
  cat > "$dir/config.json" <<EOF
{
  "addr": "$SERVER_ADDR",
  "secret": "$SECRET",
  "fingerprint": "$FINGERPRINT"
}
EOF
  if [ -f "$dir/$CONF_NAME" ]; then
    echo "⏭️ 保留转发配置: ${CONF_NAME}"
  else
    echo "{}" > "$dir/$CONF_NAME"
  fi
  chmod 600 "$dir"/*.json

  write_unit "$svc" "$SERVER_ADDR" "$FINGERPRINT"
  svc_daemon_reload
  svc_enable "$svc"
  svc_start "$svc" || true

  install_zf

  echo "🔄 检查服务状态..."
  sleep 1
  if svc_is_active "$svc"; then
    echo "✅ 安装完成，${svc} 服务已启动并设置为开机启动。"
    echo "📁 配置目录: $dir"
    echo "🔧 服务名称: ${svc}（${INIT_SYS}）    状态: $(instance_state "$svc")"
    count=$(count_lines "$(list_instances)")
    if [ "$count" -gt 1 ]; then
      echo "📚 本机共有 ${count} 个节点端实例，输入 zf 可选择管理"
    fi
  else
    echo "❌ ${svc} 服务启动失败，请执行以下命令查看日志："
    svc_log_hint "$svc"
    if [ "$INIT_SYS" = "openrc" ] && [ -s "/var/log/${svc}.log" ]; then
      echo "--- 最近日志 (/var/log/${svc}.log) ---"
      tail -n 20 "/var/log/${svc}.log" || true
    fi
    exit 1
  fi
}

# ---------------------------------------------------------------------
# 更新
# ---------------------------------------------------------------------
update_one() {
  name="$1"
  bin="$2"
  exe="$AGENT_ROOT/$name/$SVC_PREFIX"
  echo "🔄 更新实例 ${name} ..."
  [ -f "$exe" ] && cp -f "$exe" "$exe.bak"
  svc_stop "$name"
  cp -f "$bin" "$exe"
  chmod +x "$exe"
  svc_start "$name" || true
  sleep 2
  if svc_is_active "$name"; then
    rm -f "$exe.bak"
    echo "✅ ${name} 已更新：$("$exe" -V 2>/dev/null)"
  elif [ -f "$exe.bak" ]; then
    echo "❌ ${name} 新版本启动失败，回滚到旧版本"
    svc_stop "$name"
    mv -f "$exe.bak" "$exe"
    svc_start "$name" || true
  else
    echo "❌ ${name} 启动失败，请查看日志: $(svc_log_hint "$name")"
  fi
}

update_agent() {
  ensure_alpine_base
  detect_init_system
  existing=$(list_instances)
  cnt=$(count_lines "$existing")
  if [ "$cnt" -eq 0 ]; then
    echo "❌ 节点端未安装，请先选择安装。"
    return 1
  fi
  if [ "$cnt" -eq 1 ]; then
    targets="$existing"
  else
    echo "本机有 ${cnt} 个节点端实例："
    print_instances_list "$existing"
    echo "  0. 全部更新"
    ask "请选择要更新的实例 (默认 0): " || REPLY=0
    if [ -z "$REPLY" ] || [ "$REPLY" = "0" ]; then
      targets="$existing"
    elif is_digits "$REPLY" && [ "$REPLY" -ge 1 ] && [ "$REPLY" -le "$cnt" ]; then
      targets=$(nth_line "$existing" "$REPLY")
    else
      echo "❌ 无效选项"
      return 1
    fi
  fi

  check_and_install_tcpkill
  bin=$(fetch_agent_binary) || return 1
  for name in $targets; do
    update_one "$name" "$bin"
  done
  rm -f "$bin"
  install_zf
}

# ---------------------------------------------------------------------
# 卸载
# ---------------------------------------------------------------------
uninstall_one() {
  name="$1"
  svc_stop "$name"
  svc_disable "$name"
  svc_remove_unit "$name"
  [ -n "$name" ] && [ -d "$AGENT_ROOT/$name" ] && rm -rf "$AGENT_ROOT/$name"
  rm -f "/var/log/${name}.log"
  echo "🧹 已卸载实例 ${name}"
}

uninstall_agent() {
  detect_init_system
  existing=$(list_instances)
  cnt=$(count_lines "$existing")
  if [ "$cnt" -eq 0 ]; then
    echo "ℹ️ 节点端未安装"
    return 0
  fi
  if [ "$cnt" -gt 1 ]; then
    echo "本机有 ${cnt} 个节点端实例，请选择要卸载的："
  fi
  pick_instance "请输入序号: " "$existing" || return 1
  name="$PICKED"
  ask "确认卸载实例 ${name}（面板 $(instance_conf "$name" addr)）吗？此操作将删除该实例的所有文件 (y/N): " || true
  if [ "$REPLY" != "y" ] && [ "$REPLY" != "Y" ]; then
    echo "❌ 取消卸载"
    return 0
  fi
  uninstall_one "$name"
  svc_daemon_reload
  cleanup_zf
  echo "✅ 卸载完成"
}

# ---------------------------------------------------------------------
# 主逻辑
# ---------------------------------------------------------------------
main() {
  if [ -n "$SERVER_ADDR" ] && [ -n "$SECRET" ]; then
    install_agent
    delete_self
    exit 0
  fi

  while true; do
    show_menu
    ask "请输入选项 (1-4): " || { echo "❌ 没有可交互的终端，请使用 -a 和 -s 参数安装"; exit 1; }
    case "$REPLY" in
      1) install_agent; delete_self; exit 0 ;;
      2) update_agent; delete_self; exit 0 ;;
      3) uninstall_agent; delete_self; exit 0 ;;
      4) echo "👋 退出脚本"; delete_self; exit 0 ;;
      *) echo "❌ 无效选项，请输入 1-4"; echo "" ;;
    esac
  done
}

main

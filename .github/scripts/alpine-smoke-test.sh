#!/bin/sh
# CI Alpine Linux 冒烟测试：在裸 alpine:3.20 容器（无 bash，纯 BusyBox sh + OpenRC + supervise-daemon）
# 中验证 install.sh / zf.sh / forwardz-agent 全链路安装、上线、崩溃自动拉起与多实例共存。
set -eu

PANEL_ADDR="${1:?missing panel addr}"
SECRET1="${2:?missing secret1}"
SECRET2="${3:?missing secret2}"
FP="${4:?missing fingerprint}"
TOKEN="${5:?missing panel token}"

step() { echo ""; echo "==== [Alpine] $* ===="; }
fail() { echo "❌ [Alpine] $*"; exit 1; }

step "校验纯 BusyBox sh 环境（未安装 bash）及脚本语法"
if command -v bash >/dev/null 2>&1; then
  fail "期望裸 Alpine 容器未预装 bash"
fi
sh -n /src/install.sh || fail "install.sh POSIX sh 语法检查失败"
sh -n /src/zf.sh || fail "zf.sh POSIX sh 语法检查失败"

step "安装 OpenRC 并初始化容器运行环境"
apk add --no-cache openrc >/dev/null
sed -i 's/^#rc_sys=""/rc_sys="docker"/' /etc/rc.conf 2>/dev/null || true
grep -q '^rc_sys=' /etc/rc.conf || echo 'rc_sys="docker"' >> /etc/rc.conf
echo 'rc_provide="loopback net"' >> /etc/rc.conf
mkdir -p /run/openrc/exclusive /run/openrc/started /run/openrc/starting /run/openrc/stopping \
  /run/openrc/inactive /run/openrc/wasinactive /run/openrc/failed /run/openrc/scheduled \
  /run/openrc/daemons /run/openrc/options /run/openrc/env
echo "default" > /run/openrc/softlevel
openrc default >/dev/null 2>&1 || true

step "执行 install.sh 安装第一个节点端实例（OpenRC + supervise-daemon）"
cp /src/install.sh /tmp/install.sh
chmod +x /tmp/install.sh
AGENT_BINARY=/art/forwardz-agent-amd64 ZF_SCRIPT=/src/zf.sh \
  /tmp/install.sh -a "$PANEL_ADDR" -s "$SECRET1" -f "$FP" </dev/null

[ ! -f /tmp/install.sh ] || fail "install.sh 执行后未清理自身"
[ -x /etc/init.d/forwardz_agent ] || fail "未生成 OpenRC 服务脚本 /etc/init.d/forwardz_agent"
grep -q 'supervisor="supervise-daemon"' /etc/init.d/forwardz_agent || fail "OpenRC 服务未启用 supervise-daemon"
grep -q "\"fingerprint\": \"$FP\"" /etc/forwardz_agent/config.json || fail "config.json 未写入面板指纹"
rc-service forwardz_agent status || fail "forwardz_agent 服务未处于运行状态"
[ -x /usr/local/bin/zf ] || fail "zf 快捷菜单未安装到 /usr/local/bin/zf"
sh -n /usr/local/bin/zf || fail "安装后的 /usr/local/bin/zf 语法校验失败"

step "校验 Alpine 节点成功连接面板上线并产生日志"
online=0
i=0
while [ "$i" -lt 25 ]; do
  if curl -fsS -X POST "http://${PANEL_ADDR}/api/v1/node/list" \
    -H "Authorization: ${TOKEN}" -H "Content-Type: application/json" -d '{}' \
    | grep -Eq '"name":"ci-alpine"[^}]*"status":1|"status":1[^}]*"name":"ci-alpine"'; then
    online=1
    break
  fi
  i=$((i + 1))
  sleep 1
done
[ "$online" -eq 1 ] || { cat /var/log/forwardz_agent.log 2>/dev/null || true; fail "Alpine 节点未能连上面板上线"; }
[ -s /var/log/forwardz_agent.log ] || fail "节点日志 /var/log/forwardz_agent.log 为空"
echo "✅ Alpine 节点已成功上线"

step "模拟远程更新退出（kill -9），验证 supervise-daemon 自动拉起进程"
agent_pid() {
  ps -o pid,comm | awk '$2 == "forwardz_agent" { print $1; exit }'
}
old_pid=$(agent_pid || true)
[ -n "$old_pid" ] || fail "找不到运行中的 forwardz_agent 进程 PID"
kill -9 "$old_pid"
respawned=0
i=0
while [ "$i" -lt 15 ]; do
  sleep 1
  new_pid=$(agent_pid || true)
  if [ -n "$new_pid" ] && [ "$new_pid" != "$old_pid" ]; then
    respawned=1
    break
  fi
  i=$((i + 1))
done
[ "$respawned" -eq 1 ] || fail "supervise-daemon 未在退出后自动拉起新进程"
rc-service forwardz_agent status || fail "自动拉起后 OpenRC 服务状态异常"
echo "✅ supervise-daemon 自动拉起正常（PID ${old_pid} -> ${new_pid}）"

step "验证多实例共存安装与同指纹覆盖重装"
cp /src/install.sh /tmp/install.sh
chmod +x /tmp/install.sh
AGENT_BINARY=/art/forwardz-agent-amd64 ZF_SCRIPT=/src/zf.sh \
  /tmp/install.sh -a "$PANEL_ADDR" -s "$SECRET2" -f Alpine99 </dev/null
rc-service forwardz_agent2 status || fail "第二实例 forwardz_agent2 未运行"
rc-service forwardz_agent status || fail "共存安装影响了原实例"

cp /src/install.sh /tmp/install.sh
chmod +x /tmp/install.sh
AGENT_BINARY=/art/forwardz-agent-amd64 ZF_SCRIPT=/src/zf.sh \
  /tmp/install.sh -a "$PANEL_ADDR" -s "$SECRET1" -f "$FP" </dev/null
[ ! -d /etc/forwardz_agent3 ] || fail "同指纹重装不应新建第三个实例"
rc-service forwardz_agent status || fail "同指纹重装后原实例未运行"

step "验证服务停止"
rc-service forwardz_agent stop
rc-service forwardz_agent2 stop

echo ""
echo "🎉 Alpine (BusyBox sh + OpenRC + supervise-daemon) 冒烟测试全部通过"

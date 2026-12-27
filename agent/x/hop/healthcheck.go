package hop

import (
	"context"
	"sync"
	"time"

	"github.com/qqlikegi/forwardz/agent/x/lib/core/chain"
	"github.com/qqlikegi/forwardz/agent/x/lib/core/logger"
	xnet "github.com/qqlikegi/forwardz/agent/x/internal/net"
	net_dialer "github.com/qqlikegi/forwardz/agent/x/internal/net/dialer"
)

const (
	DefaultHealthCheckInterval = 5 * time.Second
	DefaultHealthCheckTimeout  = 2 * time.Second
	minHealthCheckInterval     = 50 * time.Millisecond
)

// PeerHealthCallback 在多节点转发链后台探活检测到对端健康状态变化（健康→故障 或 故障→恢复）时触发，
// 仅在状态跃迁瞬间回调，稳态期间零触发。
type PeerHealthCallback func(hopName, nodeName, addr string, healthy bool)

var (
	peerHealthCbMu sync.RWMutex
	peerHealthCb   PeerHealthCallback
)

// SetPeerHealthCallback 注册全局对端节点健康状态变化回调（用于入口/中转节点秒级通知面板）
func SetPeerHealthCallback(cb PeerHealthCallback) {
	peerHealthCbMu.Lock()
	peerHealthCb = cb
	peerHealthCbMu.Unlock()
}

func notifyPeerHealthChange(hopName, nodeName, addr string, healthy bool) {
	peerHealthCbMu.RLock()
	cb := peerHealthCb
	peerHealthCbMu.RUnlock()
	if cb != nil {
		go cb(hopName, nodeName, addr, healthy)
	}
}

// healthCheckLoop 在独立后台协程中对多节点 Hop 做 TCP 主动探活：
//   - 对已标记故障的节点，每轮（默认 5 秒）探活一次：
//     * 若仍不可达，刷新其 failTime，使 FailFilter 持续跳过该节点，业务请求永远只打健康节点（避免周期性 5s 首包慢）；
//     * 一旦探活连通，立刻 Reset() 失败标记，恢复均衡轮询 / 主备回切 / 随机分发。
//   - 对健康节点，每 2 轮（默认 10 秒）轻探测一次；连续失败 2 次即提前标记故障隔离，避免业务连接撞超时。
//   - 单节点 Hop 不执行后台探活，零额外开销；Hop Close() 时通过 ctx 自动退出，无协程泄漏。
func (p *chainHop) healthCheckLoop(ctx context.Context) {
	interval := p.options.healthCheckInterval
	if interval < minHealthCheckInterval {
		interval = minHealthCheckInterval
	}
	timeout := p.options.healthCheckTimeout
	if timeout <= 0 {
		timeout = DefaultHealthCheckTimeout
	}

	log := p.options.logger
	if log == nil {
		log = logger.Default()
	}
	if log == nil {
		log = logger.LoggerGroup()
	}

	var mu sync.Mutex
	healthyFails := make(map[*chain.Node]int)

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	tick := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			tick++
			nodes := p.Nodes()
			if len(nodes) <= 1 {
				continue
			}

			var wg sync.WaitGroup
			for _, node := range nodes {
				if node == nil || node.Addr == "" {
					continue
				}
				if node.Options().Network == "unix" {
					continue
				}
				marker := node.Marker()
				if marker == nil {
					continue
				}

				isFailed := marker.Count() > 0
				mu.Lock()
				prevFails := healthyFails[node]
				mu.Unlock()

				// 故障节点每轮必探（保持隔离并快速恢复）；健康节点每 2 轮探一次（若上次刚失败则下一轮紧跟复检）
				if !isFailed && prevFails == 0 && tick%2 != 0 {
					continue
				}

				wg.Add(1)
				go func(n *chain.Node, failed bool) {
					defer wg.Done()
					ok := p.probeNode(ctx, n, timeout, log)
					if ctx.Err() != nil {
						return
					}
					m := n.Marker()
					if m == nil {
						return
					}

					mu.Lock()
					defer mu.Unlock()

					if ok {
						healthyFails[n] = 0
						if m.Count() > 0 {
							m.Reset()
							log.Infof("health check: node %s (%s) recovered", n.Name, n.Addr)
							notifyPeerHealthChange(p.options.name, n.Name, n.Addr, true)
						}
						return
					}

					if failed || m.Count() > 0 {
						// 仍不可达：刷新失败时间戳，阻止业务流量在 failTimeout 过期后去撞死节点
						m.Mark()
						healthyFails[n] = 0
						return
					}

					healthyFails[n]++
					if healthyFails[n] >= 2 {
						m.Mark()
						healthyFails[n] = 0
						log.Warnf("health check: node %s (%s) marked unhealthy", n.Name, n.Addr)
						notifyPeerHealthChange(p.options.name, n.Name, n.Addr, false)
					}
				}(node, isFailed)
			}
			wg.Wait()
		}
	}
}

func (p *chainHop) probeNode(ctx context.Context, node *chain.Node, timeout time.Duration, log logger.Logger) bool {
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	addr, err := xnet.Resolve(probeCtx, "ip", node.Addr, node.Options().Resolver, node.Options().HostMapper, log)
	if err != nil {
		return false
	}

	netd := net_dialer.Dialer{
		Logger: log,
	}
	if tr := node.Options().Transport; tr != nil {
		if opts := tr.Options(); opts != nil {
			netd.Interface = opts.IfceName
			netd.Netns = opts.Netns
			if opts.SockOpts != nil {
				netd.Mark = opts.SockOpts.Mark
			}
		}
	}

	conn, err := netd.Dial(probeCtx, "tcp", addr)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	cfDNSConfigKey         = "cf_dns_config"
	tunnelDNSPoliciesKey   = "tunnel_dns_policies"
	cfAPIBaseURL           = "https://api.cloudflare.com/client/v4"
	defaultDNSTTL          = 60
	defaultDNSCooldownSec  = 180
	defaultPeakDurationSec = 30
	ttlPropagationBufSec   = 30
	ttlTailMarginMaxRatio  = 0.15
	largeDLActiveMbps      = 16.0
	largeDLIdleMbps        = 8.0
	largeDLSustainedMs     = 20_000
)

func ttlGraceDurationMs(ttl int) int64 {
	eff := ttl
	if eff == 1 {
		eff = 300
	} else if eff < 60 {
		eff = defaultDNSTTL
	}
	return int64(eff+ttlPropagationBufSec) * 1000
}

var (
	dnsDomainRe  = regexp.MustCompile(`^(?i)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)
	cfGlobalHexRe = regexp.MustCompile(`^[0-9a-fA-F]{32,40}$`)
	cfHTTPClient = &http.Client{Timeout: 15 * time.Second}
)

type CfZoneItem struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status,omitempty"`
}

type CfDNSConfig struct {
	AuthMode  string       `json:"authMode"`
	Email     string       `json:"email"`
	APIKey    string       `json:"apiKey"`
	Zones     []CfZoneItem `json:"zones"`
	UpdatedAt int64        `json:"updatedAt"`
}

type TunnelDNSPolicy struct {
	Enabled              bool             `json:"enabled"`
	Domain               string           `json:"domain"`
	ZoneID               string           `json:"zoneId"`
	ZoneName             string           `json:"zoneName"`
	RecordID             string           `json:"recordId"`
	TTL                  int              `json:"ttl"`
	SyncInIP             bool             `json:"syncInIp"`
	PeakBandwidthMbps    float64          `json:"peakBandwidthMbps"`
	PeakDurationSec          int              `json:"peakDurationSec"`
	TrafficLimitMB           float64          `json:"trafficLimitMb"`
	CooldownSec              int              `json:"cooldownSec"`
	DeferOnLargeDownload     bool             `json:"deferOnLargeDownload"`
	ActiveNodeID             int64            `json:"activeNodeId"`
	ActiveIP                 string           `json:"activeIp"`
	ActiveSinceMs            int64            `json:"activeSinceMs"`
	ActiveTrafficBytes       int64            `json:"activeTrafficBytes"`
	LastSampleUpBytes        int64            `json:"lastSampleUpBytes"`
	LastSampleDownBytes      int64            `json:"lastSampleDownBytes"`
	HighBwSinceMs            int64            `json:"highBwSinceMs"`
	SustainedTransferSinceMs int64            `json:"sustainedTransferSinceMs"`
	PendingSwitchReason      string           `json:"pendingSwitchReason"`
	PropagationUntil         int64            `json:"propagationUntil"`
	DrainingNodeID           int64            `json:"drainingNodeId"`
	CurrentBandwidthMbps     float64          `json:"currentBandwidthMbps"`
	CooldownUntil            map[string]int64 `json:"cooldownUntil"`
	LastSwitchAt             int64            `json:"lastSwitchAt"`
	LastSwitchReason         string           `json:"lastSwitchReason"`
	LastError                string           `json:"lastError"`
}

type TunnelDNSPolicyInput struct {
	Enabled              bool     `json:"enabled"`
	Domain               string   `json:"domain"`
	PreferredNodeID      *int64   `json:"preferredNodeId"`
	ActiveNodeID         *int64   `json:"activeNodeId"`
	PeakBandwidthMbps    *float64 `json:"peakBandwidthMbps"`
	PeakDurationSec      *int     `json:"peakDurationSec"`
	TrafficLimitMB       *float64 `json:"trafficLimitMb"`
	CooldownSec          *int     `json:"cooldownSec"`
	DeferOnLargeDownload *bool    `json:"deferOnLargeDownload"`
	TTL                  *int     `json:"ttl"`
	SyncInIP             *bool    `json:"syncInIp"`
}

type cfAPIResponse struct {
	Success    bool            `json:"success"`
	Result     json.RawMessage `json:"result"`
	ResultInfo struct {
		Page       int `json:"page"`
		PerPage    int `json:"per_page"`
		TotalCount int `json:"total_count"`
		TotalPages int `json:"total_pages"`
	} `json:"result_info"`
	Errors []struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"errors"`
}

type cfRecordItem struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Type    string `json:"type"`
	Content string `json:"content"`
	TTL     int    `json:"ttl"`
	Proxied bool   `json:"proxied"`
}

func isValidIPv4(raw string) bool {
	ip := net.ParseIP(strings.TrimSpace(raw))
	return ip != nil && ip.To4() != nil
}

func normalizeDNSDomain(raw string) string {
	return strings.TrimRight(strings.ToLower(strings.TrimSpace(raw)), ".")
}

func isValidDNSDomain(raw string) bool {
	d := normalizeDNSDomain(raw)
	if len(d) == 0 || len(d) > 253 {
		return false
	}
	return dnsDomainRe.MatchString(d)
}

func maskDNSSecret(raw string) string {
	v := strings.TrimSpace(raw)
	if v == "" {
		return ""
	}
	if len(v) <= 8 {
		return "****"
	}
	return v[:4] + "****" + v[len(v)-4:]
}

func detectCFAuthMode(mode, email, apiKey string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "global", "0":
		return "global"
	case "token", "1":
		return "token"
	}
	if cfGlobalHexRe.MatchString(apiKey) && strings.TrimSpace(email) != "" {
		return "global"
	}
	return "token"
}

func loadCfDNSConfig() CfDNSConfig {
	raw := strings.TrimSpace(getSetting(cfDNSConfigKey))
	if raw == "" {
		return CfDNSConfig{AuthMode: "token", Zones: []CfZoneItem{}}
	}
	var cfg CfDNSConfig
	if json.Unmarshal([]byte(raw), &cfg) != nil {
		return CfDNSConfig{AuthMode: "token", Zones: []CfZoneItem{}}
	}
	cfg.Email = strings.TrimSpace(cfg.Email)
	cfg.APIKey = strings.TrimSpace(cfg.APIKey)
	cfg.AuthMode = detectCFAuthMode(cfg.AuthMode, cfg.Email, cfg.APIKey)
	clean := make([]CfZoneItem, 0, len(cfg.Zones))
	for _, z := range cfg.Zones {
		id := strings.TrimSpace(z.ID)
		name := normalizeDNSDomain(z.Name)
		if id != "" && name != "" {
			st := z.Status
			if st == "" {
				st = "active"
			}
			clean = append(clean, CfZoneItem{ID: id, Name: name, Status: st})
		}
	}
	cfg.Zones = clean
	return cfg
}

func saveCfDNSConfig(cfg CfDNSConfig) {
	if cfg.Zones == nil {
		cfg.Zones = []CfZoneItem{}
	}
	b, _ := json.Marshal(cfg)
	setSetting(cfDNSConfigKey, string(b))
}

func publicCfDNSConfig(cfg CfDNSConfig) map[string]any {
	zones := cfg.Zones
	if zones == nil {
		zones = []CfZoneItem{}
	}
	return map[string]any{
		"authMode":   cfg.AuthMode,
		"email":      cfg.Email,
		"hasApiKey":  cfg.APIKey != "",
		"apiKeyMask": maskDNSSecret(cfg.APIKey),
		"zones":      zones,
		"updatedAt":  cfg.UpdatedAt,
	}
}

func round2(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	return math.Round(v*100) / 100
}

func normalizeDNSPolicy(p *TunnelDNSPolicy) *TunnelDNSPolicy {
	if p == nil {
		return nil
	}
	cp := *p
	cp.Domain = normalizeDNSDomain(cp.Domain)
	cp.ZoneID = strings.TrimSpace(cp.ZoneID)
	cp.ZoneName = normalizeDNSDomain(cp.ZoneName)
	cp.RecordID = strings.TrimSpace(cp.RecordID)
	cp.ActiveIP = strings.TrimSpace(cp.ActiveIP)
	if cp.TTL != 1 && cp.TTL < 60 {
		cp.TTL = defaultDNSTTL
	}
	cp.PeakBandwidthMbps = round2(cp.PeakBandwidthMbps)
	if cp.PeakDurationSec < 5 {
		cp.PeakDurationSec = defaultPeakDurationSec
	}
	cp.TrafficLimitMB = round2(cp.TrafficLimitMB)
	if cp.CooldownSec < 0 {
		cp.CooldownSec = defaultDNSCooldownSec
	}
	if cp.ActiveTrafficBytes < 0 {
		cp.ActiveTrafficBytes = 0
	}
	cp.CurrentBandwidthMbps = round2(cp.CurrentBandwidthMbps)
	cleanCool := map[string]int64{}
	for k, v := range cp.CooldownUntil {
		if _, err := strconv.ParseInt(k, 10, 64); err == nil && v > 0 {
			cleanCool[k] = v
		}
	}
	cp.CooldownUntil = cleanCool
	return &cp
}

func loadTunnelDNSPoliciesMap() map[int64]*TunnelDNSPolicy {
	out := map[int64]*TunnelDNSPolicy{}
	raw := strings.TrimSpace(getSetting(tunnelDNSPoliciesKey))
	if raw == "" {
		return out
	}
	var parsed map[string]*TunnelDNSPolicy
	if json.Unmarshal([]byte(raw), &parsed) != nil {
		return out
	}
	for k, v := range parsed {
		id, err := strconv.ParseInt(k, 10, 64)
		if err == nil && id > 0 && v != nil {
			out[id] = normalizeDNSPolicy(v)
		}
	}
	return out
}

func saveTunnelDNSPoliciesMap(m map[int64]*TunnelDNSPolicy) {
	out := map[string]*TunnelDNSPolicy{}
	for id, p := range m {
		if id > 0 && p != nil {
			out[strconv.FormatInt(id, 10)] = p
		}
	}
	b, _ := json.Marshal(out)
	setSetting(tunnelDNSPoliciesKey, string(b))
}

func matchZoneForDomain(domain string, zones []CfZoneItem) *CfZoneItem {
	norm := normalizeDNSDomain(domain)
	if norm == "" {
		return nil
	}
	var best *CfZoneItem
	for _, z := range zones {
		zn := normalizeDNSDomain(z.Name)
		if zn == "" {
			continue
		}
		if norm == zn || strings.HasSuffix(norm, "."+zn) {
			if best == nil || len(zn) > len(best.Name) {
				cp := z
				cp.Name = zn
				best = &cp
			}
		}
	}
	return best
}

// ---------- Cloudflare API v4 客户端 ----------

func cfAPIRequest(cfg CfDNSConfig, method, path string, query url.Values, payload any) (*cfAPIResponse, error) {
	if cfg.APIKey == "" {
		return nil, fmt.Errorf("请先在系统设置中配置 Cloudflare API 凭证")
	}
	if cfg.AuthMode == "global" && cfg.Email == "" {
		return nil, fmt.Errorf("Global API Key 模式必须填写 Cloudflare 账号邮箱")
	}
	u := cfAPIBaseURL + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	var bodyReader io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		bodyReader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, u, bodyReader)
	if err != nil {
		return nil, err
	}
	if cfg.AuthMode == "global" {
		req.Header.Set("X-Auth-Email", cfg.Email)
		req.Header.Set("X-Auth-Key", cfg.APIKey)
	} else {
		req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := cfHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, err
	}
	var parsed cfAPIResponse
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("Cloudflare 返回解析失败 (HTTP %d)", resp.StatusCode)
	}
	if !parsed.Success {
		msg := fmt.Sprintf("Cloudflare API 错误 (HTTP %d)", resp.StatusCode)
		if len(parsed.Errors) > 0 && parsed.Errors[0].Message != "" {
			msg = parsed.Errors[0].Message
		}
		return nil, fmt.Errorf("%s", msg)
	}
	return &parsed, nil
}

func listCFZones(cfg CfDNSConfig) ([]CfZoneItem, error) {
	all := []CfZoneItem{}
	for page := 1; page <= 20; page++ {
		q := url.Values{}
		q.Set("page", strconv.Itoa(page))
		q.Set("per_page", "50")
		res, err := cfAPIRequest(cfg, http.MethodGet, "/zones", q, nil)
		if err != nil {
			return nil, err
		}
		var rows []struct {
			ID     string `json:"id"`
			Name   string `json:"name"`
			Status string `json:"status"`
		}
		if err := json.Unmarshal(res.Result, &rows); err != nil {
			return nil, err
		}
		for _, r := range rows {
			if r.ID != "" && r.Name != "" {
				st := r.Status
				if st == "" {
					st = "active"
				}
				all = append(all, CfZoneItem{ID: r.ID, Name: normalizeDNSDomain(r.Name), Status: st})
			}
		}
		totalPages := res.ResultInfo.TotalPages
		if totalPages <= 0 {
			totalPages = 1
		}
		if page >= totalPages || len(rows) == 0 {
			break
		}
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Name < all[j].Name })
	return all, nil
}

func replaceCFARecord(cfg CfDNSConfig, zoneID, domain, ipv4 string, ttl int) (string, error) {
	normDomain := normalizeDNSDomain(domain)
	ip := strings.TrimSpace(ipv4)
	if !isValidDNSDomain(normDomain) {
		return "", fmt.Errorf("策略域名格式无效: %s", domain)
	}
	if !isValidIPv4(ip) {
		return "", fmt.Errorf("入口节点 IP (%s) 不是有效的 IPv4 地址，无法创建 A 记录", ipv4)
	}
	if ttl != 1 && ttl < 60 {
		ttl = defaultDNSTTL
	}

	q := url.Values{}
	q.Set("name", normDomain)
	q.Set("per_page", "100")
	res, err := cfAPIRequest(cfg, http.MethodGet, "/zones/"+zoneID+"/dns_records", q, nil)
	if err != nil {
		return "", err
	}
	var existing []cfRecordItem
	_ = json.Unmarshal(res.Result, &existing)
	for _, rec := range existing {
		if rec.ID != "" && normalizeDNSDomain(rec.Name) == normDomain {
			if _, delErr := cfAPIRequest(cfg, http.MethodDelete, "/zones/"+zoneID+"/dns_records/"+rec.ID, nil, nil); delErr != nil {
				return "", delErr
			}
		}
	}

	createdRes, err := cfAPIRequest(cfg, http.MethodPost, "/zones/"+zoneID+"/dns_records", nil, map[string]any{
		"type":    "A",
		"name":    normDomain,
		"content": ip,
		"ttl":     ttl,
		"proxied": false,
		"comment": "ForwardZ Strategy DNS",
	})
	if err != nil {
		return "", err
	}
	var created cfRecordItem
	if err := json.Unmarshal(createdRes.Result, &created); err != nil {
		return "", err
	}
	return created.ID, nil
}

func updateOrReplaceCFARecord(cfg CfDNSConfig, zoneID, recordID, domain, ipv4 string, ttl int) (string, error) {
	normDomain := normalizeDNSDomain(domain)
	ip := strings.TrimSpace(ipv4)
	if !isValidIPv4(ip) {
		return "", fmt.Errorf("目标入口节点 IP (%s) 不是有效的 IPv4 地址", ipv4)
	}
	if ttl != 1 && ttl < 60 {
		ttl = defaultDNSTTL
	}
	if recordID != "" {
		res, err := cfAPIRequest(cfg, http.MethodPatch, "/zones/"+zoneID+"/dns_records/"+recordID, nil, map[string]any{
			"type":    "A",
			"name":    normDomain,
			"content": ip,
			"ttl":     ttl,
			"proxied": false,
			"comment": "ForwardZ Strategy DNS",
		})
		if err == nil {
			var updated cfRecordItem
			if json.Unmarshal(res.Result, &updated) == nil && updated.ID != "" {
				return updated.ID, nil
			}
			return recordID, nil
		}
	}
	return replaceCFARecord(cfg, zoneID, normDomain, ip, ttl)
}

func deleteCFRecordBestEffort(cfg CfDNSConfig, zoneID, recordID string) {
	if cfg.APIKey == "" || zoneID == "" || recordID == "" {
		return
	}
	_, _ = cfAPIRequest(cfg, http.MethodDelete, "/zones/"+zoneID+"/dns_records/"+recordID, nil, nil)
}

// ---------- 系统设置 HTTP 接口 ----------

func dnsConfigGet(c *Ctx) any {
	return ok(publicCfDNSConfig(loadCfDNSConfig()))
}

func dnsConfigSave(c *Ctx) any {
	var d struct {
		Clear     bool   `json:"clear"`
		AuthMode  string `json:"authMode"`
		Email     string `json:"email"`
		APIKey    string `json:"apiKey"`
		SyncZones *bool  `json:"syncZones"`
	}
	c.bind(&d)
	if d.Clear {
		empty := CfDNSConfig{AuthMode: "token", Zones: []CfZoneItem{}, UpdatedAt: nowMs()}
		saveCfDNSConfig(empty)
		return ok(publicCfDNSConfig(empty))
	}
	prev := loadCfDNSConfig()
	email := strings.TrimSpace(d.Email)
	if email == "" && prev.Email != "" && d.AuthMode == "" {
		email = prev.Email
	}
	rawKey := strings.TrimSpace(d.APIKey)
	apiKey := prev.APIKey
	if rawKey != "" && !strings.Contains(rawKey, "****") {
		apiKey = rawKey
	}
	mode := d.AuthMode
	if mode == "" {
		mode = prev.AuthMode
	}
	authMode := detectCFAuthMode(mode, email, apiKey)
	if apiKey == "" {
		return fail("请输入 Cloudflare API Token 或 Global API Key")
	}
	if authMode == "global" && email == "" {
		return fail("Global API Key 模式需要填写 Cloudflare 账号邮箱")
	}

	next := CfDNSConfig{
		AuthMode:  authMode,
		Email:     email,
		APIKey:    apiKey,
		Zones:     prev.Zones,
		UpdatedAt: nowMs(),
	}
	shouldSync := d.SyncZones == nil || *d.SyncZones
	if shouldSync {
		zones, err := listCFZones(next)
		if err != nil {
			return fail("连接 Cloudflare 获取域名失败: " + err.Error())
		}
		next.Zones = zones
	}
	saveCfDNSConfig(next)
	return ok(publicCfDNSConfig(next))
}

func dnsZonesSync(c *Ctx) any {
	var d struct {
		AuthMode string `json:"authMode"`
		Email    string `json:"email"`
		APIKey   string `json:"apiKey"`
		Save     *bool  `json:"save"`
	}
	if len(bytes.TrimSpace(c.Body)) > 0 {
		c.bind(&d)
	}
	prev := loadCfDNSConfig()
	email := strings.TrimSpace(d.Email)
	if email == "" {
		email = prev.Email
	}
	rawKey := strings.TrimSpace(d.APIKey)
	apiKey := prev.APIKey
	if rawKey != "" && !strings.Contains(rawKey, "****") {
		apiKey = rawKey
	}
	mode := d.AuthMode
	if mode == "" {
		mode = prev.AuthMode
	}
	authMode := detectCFAuthMode(mode, email, apiKey)
	if apiKey == "" {
		return fail("请先输入 Cloudflare API 凭证")
	}
	if authMode == "global" && email == "" {
		return fail("Global API Key 模式需要填写 Cloudflare 账号邮箱")
	}
	next := CfDNSConfig{
		AuthMode:  authMode,
		Email:     email,
		APIKey:    apiKey,
		Zones:     prev.Zones,
		UpdatedAt: nowMs(),
	}
	zones, err := listCFZones(next)
	if err != nil {
		return fail("获取 Cloudflare 域名失败: " + err.Error())
	}
	next.Zones = zones
	if d.Save == nil || *d.Save {
		saveCfDNSConfig(next)
	}
	return ok(publicCfDNSConfig(next))
}

func tunnelDNSSwitch(c *Ctx) any {
	var d struct {
		TunnelID     Num `json:"tunnelId"`
		TargetNodeID Num `json:"targetNodeId"`
	}
	c.bind(&d)
	notNull(d.TunnelID, "隧道ID不能为空")
	var target int64
	if d.TargetNodeID.Valid {
		target = d.TargetNodeID.Int()
	}
	pol, errMsg := dnsEngine.performSwitch(d.TunnelID.Int(), "手动切换入口", target, true, true)
	if errMsg != "" {
		return fail(errMsg)
	}
	return ok(pol)
}

// ---------- 运行时策略 DNS 引擎 ----------

type StrategyDNSEngine struct {
	mu          sync.Mutex
	loaded      bool
	policies    map[int64]*TunnelDNSPolicy
	dirty       bool
	lastPersist int64
	switching   map[int64]bool
}

var dnsEngine = &StrategyDNSEngine{
	policies:  map[int64]*TunnelDNSPolicy{},
	switching: map[int64]bool{},
}

func (e *StrategyDNSEngine) ensureLoadedLocked() {
	if e.loaded {
		return
	}
	e.policies = loadTunnelDNSPoliciesMap()
	e.loaded = true
}

func (e *StrategyDNSEngine) reload() {
	e.mu.Lock()
	e.policies = loadTunnelDNSPoliciesMap()
	e.loaded = true
	e.dirty = false
	e.mu.Unlock()
}

func (e *StrategyDNSEngine) snapshotMap() map[int64]*TunnelDNSPolicy {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.ensureLoadedLocked()
	out := make(map[int64]*TunnelDNSPolicy, len(e.policies))
	for k, v := range e.policies {
		if v != nil {
			out[k] = normalizeDNSPolicy(v)
		}
	}
	return out
}

func (e *StrategyDNSEngine) flush() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.dirty || !e.loaded {
		return
	}
	saveTunnelDNSPoliciesMap(e.policies)
	e.dirty = false
	e.lastPersist = nowMs()
}

func (e *StrategyDNSEngine) persistLocked(force bool) {
	now := nowMs()
	if force || now-e.lastPersist >= 30_000 {
		saveTunnelDNSPoliciesMap(e.policies)
		e.dirty = false
		e.lastPersist = now
	} else {
		e.dirty = true
	}
}

func entranceNodeIDsForTunnel(tunnelID int64) []int64 {
	chains := entryChains(tunnelID)
	ids := make([]int64, 0, len(chains))
	for _, c := range chains {
		ids = append(ids, c.NodeID)
	}
	return ids
}

func activeStrategyDNSNodeSet() map[int64]bool {
	set := map[int64]bool{}
	for tid, pol := range dnsEngine.snapshotMap() {
		if pol == nil || !pol.Enabled || pol.ActiveNodeID <= 0 {
			continue
		}
		if pol.PeakBandwidthMbps <= 0 && pol.TrafficLimitMB <= 0 {
			continue
		}
		if len(entranceNodeIDsForTunnel(tid)) >= 2 {
			set[pol.ActiveNodeID] = true
		}
	}
	return set
}

func pickNextEntranceNodeGo(
	entranceIDs []int64,
	currentNodeID int64,
	cooldownUntil map[string]int64,
	now int64,
	ignoreCooldownOnForce bool,
	bypassCooldownCompletely bool,
) (nodeID int64, ip, name string, found bool) {
	if len(entranceIDs) <= 1 {
		return 0, "", "", false
	}
	pausedMap := loadNodePauseMap()
	curIdx := -1
	for i, id := range entranceIDs {
		if id == currentNodeID {
			curIdx = i
			break
		}
	}
	startOffset := 0
	if curIdx >= 0 {
		startOffset = curIdx + 1
	}

	var fbID int64
	var fbIP, fbName string
	var fbUntil int64

	for step := 0; step < len(entranceIDs); step++ {
		nid := entranceIDs[(startOffset+step)%len(entranceIDs)]
		if nid == currentNodeID {
			continue
		}
		n := getNode(nid)
		if n == nil || n.Status != 1 {
			continue
		}
		if isNodePaused(pausedMap, nid, now) {
			continue
		}
		nIP := strings.TrimSpace(n.ServerIP)
		if !isValidIPv4(nIP) {
			continue
		}
		if bypassCooldownCompletely {
			return nid, nIP, n.Name, true
		}
		until := cooldownUntil[strconv.FormatInt(nid, 10)]
		if until <= now {
			return nid, nIP, n.Name, true
		}
		if ignoreCooldownOnForce && (fbID == 0 || until < fbUntil) {
			fbID, fbIP, fbName, fbUntil = nid, nIP, n.Name, until
		}
	}
	if fbID > 0 {
		return fbID, fbIP, fbName, true
	}
	return 0, "", "", false
}

func applyTunnelDNSPolicyOnSave(tunnelID int64, entranceIDs []int64, input *TunnelDNSPolicyInput) error {
	if input == nil {
		return nil
	}
	policies := loadTunnelDNSPoliciesMap()
	prev := policies[tunnelID]
	cfCfg := loadCfDNSConfig()

	if !input.Enabled {
		if prev != nil {
			deleteCFRecordBestEffort(cfCfg, prev.ZoneID, prev.RecordID)
			delete(policies, tunnelID)
			saveTunnelDNSPoliciesMap(policies)
			dnsEngine.reload()
			hub.syncAllNodeReportIntervals(loadFlowReportPolicy())
		}
		return nil
	}

	domain := normalizeDNSDomain(input.Domain)
	if domain == "" && prev != nil {
		domain = prev.Domain
	}
	if !isValidDNSDomain(domain) {
		return fmt.Errorf("请输入有效的策略域名（例如 entry.example.com）")
	}
	if cfCfg.APIKey == "" {
		return fmt.Errorf("请先在「系统设置 → 策略 DNS (Cloudflare)」配置 Cloudflare 凭证并获取域名")
	}

	zone := matchZoneForDomain(domain, cfCfg.Zones)
	if zone == nil {
		freshZones, err := listCFZones(cfCfg)
		if err != nil {
			return fmt.Errorf("无法匹配域名所属 Cloudflare Zone，且同步域名列表失败: %v", err)
		}
		cfCfg.Zones = freshZones
		cfCfg.UpdatedAt = nowMs()
		saveCfDNSConfig(cfCfg)
		zone = matchZoneForDomain(domain, freshZones)
	}
	if zone == nil {
		return fmt.Errorf("域名 %s 未匹配到当前 Cloudflare 账号下的任何根域名，请先在系统设置同步域名", domain)
	}

	for otherID, otherPol := range policies {
		if otherID != tunnelID && otherPol != nil && otherPol.Enabled && otherPol.Domain == domain {
			return fmt.Errorf("策略域名 %s 已被隧道 #%d 使用，请更换子域名", domain, otherID)
		}
	}
	if len(entranceIDs) == 0 {
		return fmt.Errorf("隧道至少需要 1 个入口节点才能配置策略 DNS")
	}

	inSet := map[int64]bool{}
	for _, id := range entranceIDs {
		inSet[id] = true
	}
	var chosenID int64
	if input.PreferredNodeID != nil && inSet[*input.PreferredNodeID] {
		chosenID = *input.PreferredNodeID
	} else if input.ActiveNodeID != nil && inSet[*input.ActiveNodeID] {
		chosenID = *input.ActiveNodeID
	} else if prev != nil && inSet[prev.ActiveNodeID] {
		chosenID = prev.ActiveNodeID
	}

	now := nowMs()
	pausedMap := loadNodePauseMap()
	if chosenID == 0 {
		for _, id := range entranceIDs {
			n := getNode(id)
			if n != nil && n.Status == 1 && !isNodePaused(pausedMap, id, now) && isValidIPv4(n.ServerIP) {
				chosenID = id
				break
			}
		}
		if chosenID == 0 {
			chosenID = entranceIDs[0]
		}
	}

	chosenNode := getNode(chosenID)
	if chosenNode == nil {
		return fmt.Errorf("选中的入口节点不存在")
	}
	targetIP := strings.TrimSpace(chosenNode.ServerIP)
	if !isValidIPv4(targetIP) {
		return fmt.Errorf("入口节点「%s」的 IP (%s) 不是有效 IPv4，无法创建 A 记录", chosenNode.Name, targetIP)
	}

	ttl := defaultDNSTTL
	if prev != nil && (prev.TTL == 1 || prev.TTL >= 60) {
		ttl = prev.TTL
	}
	if input.TTL != nil && (*input.TTL == 1 || *input.TTL >= 60) {
		ttl = *input.TTL
	}

	sameManagedDomain := prev != nil && prev.RecordID != "" && prev.Domain == domain && prev.ZoneID == zone.ID
	if prev != nil && prev.RecordID != "" && !sameManagedDomain {
		deleteCFRecordBestEffort(cfCfg, prev.ZoneID, prev.RecordID)
	}

	var recordID string
	var err error
	if sameManagedDomain {
		recordID, err = updateOrReplaceCFARecord(cfCfg, zone.ID, prev.RecordID, domain, targetIP, ttl)
	} else {
		recordID, err = replaceCFARecord(cfCfg, zone.ID, domain, targetIP, ttl)
	}
	if err != nil {
		return fmt.Errorf("Cloudflare 创建/更新 A 记录失败: %v", err)
	}

	sameActive := prev != nil && prev.ActiveNodeID == chosenID
	switchedSameDomain := sameManagedDomain && prev.ActiveNodeID > 0 && !sameActive
	graceMs := ttlGraceDurationMs(ttl)
	syncInIP := true
	if input.SyncInIP != nil {
		syncInIP = *input.SyncInIP
	}
	peakBw := 0.0
	if prev != nil {
		peakBw = prev.PeakBandwidthMbps
	}
	if input.PeakBandwidthMbps != nil {
		peakBw = *input.PeakBandwidthMbps
	}
	peakDur := defaultPeakDurationSec
	if prev != nil && prev.PeakDurationSec >= 5 {
		peakDur = prev.PeakDurationSec
	}
	if input.PeakDurationSec != nil {
		peakDur = *input.PeakDurationSec
	}
	trafficLimit := 0.0
	if prev != nil {
		trafficLimit = prev.TrafficLimitMB
	}
	if input.TrafficLimitMB != nil {
		trafficLimit = *input.TrafficLimitMB
	}
	cooldown := defaultDNSCooldownSec
	if prev != nil && prev.CooldownSec >= 0 {
		cooldown = prev.CooldownSec
	}
	if input.CooldownSec != nil {
		cooldown = *input.CooldownSec
	}

	deferDL := true
	if prev != nil {
		deferDL = prev.DeferOnLargeDownload
	}
	if input.DeferOnLargeDownload != nil {
		deferDL = *input.DeferOnLargeDownload
	}

	next := &TunnelDNSPolicy{
		Enabled:              true,
		Domain:               domain,
		ZoneID:               zone.ID,
		ZoneName:             zone.Name,
		RecordID:             recordID,
		TTL:                  ttl,
		SyncInIP:             syncInIP,
		PeakBandwidthMbps:    peakBw,
		PeakDurationSec:      peakDur,
		TrafficLimitMB:       trafficLimit,
		CooldownSec:          cooldown,
		DeferOnLargeDownload: deferDL,
		ActiveNodeID:         chosenID,
		ActiveIP:             targetIP,
		CooldownUntil:        map[string]int64{},
	}
	if sameActive {
		next.ActiveSinceMs = prev.ActiveSinceMs
		if next.ActiveSinceMs == 0 {
			next.ActiveSinceMs = now
		}
		next.ActiveTrafficBytes = prev.ActiveTrafficBytes
		next.LastSampleUpBytes = prev.LastSampleUpBytes
		next.LastSampleDownBytes = prev.LastSampleDownBytes
		next.HighBwSinceMs = prev.HighBwSinceMs
		next.SustainedTransferSinceMs = prev.SustainedTransferSinceMs
		next.PendingSwitchReason = prev.PendingSwitchReason
		next.PropagationUntil = prev.PropagationUntil
		next.DrainingNodeID = prev.DrainingNodeID
		next.CurrentBandwidthMbps = prev.CurrentBandwidthMbps
		next.LastSwitchAt = prev.LastSwitchAt
		next.LastSwitchReason = prev.LastSwitchReason
	} else {
		snap := hub.getTelemetryMap()[chosenID]
		next.ActiveSinceMs = now
		if snap != nil {
			next.LastSampleUpBytes = snap.UploadTraffic
			next.LastSampleDownBytes = snap.DownloadTraffic
		}
		next.LastSwitchAt = now
		next.LastSwitchReason = "初始化指向 " + chosenNode.Name
		if switchedSameDomain {
			next.PropagationUntil = now + graceMs
			next.DrainingNodeID = prev.ActiveNodeID
		}
	}
	if prev != nil {
		for k, until := range prev.CooldownUntil {
			if nid, err := strconv.ParseInt(k, 10, 64); err == nil && inSet[nid] && until > now {
				next.CooldownUntil[k] = until
			}
		}
	}

	policies[tunnelID] = normalizeDNSPolicy(next)
	saveTunnelDNSPoliciesMap(policies)
	dnsEngine.reload()
	hub.syncAllNodeReportIntervals(loadFlowReportPolicy())
	return nil
}

func cleanupTunnelDNSPolicyOnDelete(tunnelID int64) {
	policies := loadTunnelDNSPoliciesMap()
	prev := policies[tunnelID]
	if prev == nil {
		return
	}
	cfCfg := loadCfDNSConfig()
	deleteCFRecordBestEffort(cfCfg, prev.ZoneID, prev.RecordID)
	delete(policies, tunnelID)
	saveTunnelDNSPoliciesMap(policies)
	dnsEngine.reload()
	hub.syncAllNodeReportIntervals(loadFlowReportPolicy())
}

// syncStrategyDNSOnNodeIPChange 节点换 IP 后联动 PATCH 所有以该节点为当前活跃入口的策略 DNS A 记录
func syncStrategyDNSOnNodeIPChange(nodeID int64, newIP string) (int, []string) {
	ip := strings.TrimSpace(newIP)
	policies := loadTunnelDNSPoliciesMap()
	if len(policies) == 0 {
		return 0, nil
	}
	var targetTIDs []int64
	for tid, pol := range policies {
		if pol != nil && pol.Enabled && pol.ActiveNodeID == nodeID && strings.TrimSpace(pol.ActiveIP) != ip {
			targetTIDs = append(targetTIDs, tid)
		}
	}
	if len(targetTIDs) == 0 {
		return 0, nil
	}
	var errs []string
	if !isValidIPv4(ip) {
		for _, tid := range targetTIDs {
			pol := policies[tid]
			msg := fmt.Sprintf("策略域名 %s 未同步：新 IP (%s) 不是有效 IPv4", pol.Domain, ip)
			pol.LastError = msg
			errs = append(errs, fmt.Sprintf("隧道#%d %s", tid, msg))
		}
		saveTunnelDNSPoliciesMap(policies)
		dnsEngine.reload()
		return 0, errs
	}
	cfCfg := loadCfDNSConfig()
	updated := 0
	now := nowMs()
	for _, tid := range targetTIDs {
		pol := policies[tid]
		nextRecID, err := updateOrReplaceCFARecord(cfCfg, pol.ZoneID, pol.RecordID, pol.Domain, ip, pol.TTL)
		if err != nil {
			pol.LastError = "入口换 IP 同步 CF 解析失败: " + err.Error()
			errs = append(errs, fmt.Sprintf("隧道#%d (%s): %s", tid, pol.Domain, err.Error()))
			continue
		}
		pol.RecordID = nextRecID
		pol.ActiveIP = ip
		pol.LastSwitchAt = now
		pol.LastSwitchReason = "入口节点更换 IP，自动更新解析 → " + ip
		pol.LastError = ""
		updated++
	}
	saveTunnelDNSPoliciesMap(policies)
	dnsEngine.reload()
	return updated, errs
}

func (e *StrategyDNSEngine) onTelemetrySample(nodeID int64, snap *NodeSystemInfo) {
	if snap == nil {
		return
	}
	now := nowMs()
	bwMbps := math.Max(snap.UploadSpeed, snap.DownloadSpeed) * 8.0 / 1_000_000.0

	type pendingTrigger struct {
		tunnelID int64
		reason   string
	}
	var triggers []pendingTrigger

	e.mu.Lock()
	e.ensureLoadedLocked()
	changed := false
	for tid, pol := range e.policies {
		if pol == nil || !pol.Enabled || pol.ActiveNodeID != nodeID {
			continue
		}
		changed = true
		pol.CurrentBandwidthMbps = round2(bwMbps)
		if pol.LastSampleUpBytes == 0 && pol.LastSampleDownBytes == 0 {
			pol.LastSampleUpBytes = snap.UploadTraffic
			pol.LastSampleDownBytes = snap.DownloadTraffic
		} else {
			upDelta := snap.UploadTraffic
			if snap.UploadTraffic >= pol.LastSampleUpBytes {
				upDelta = snap.UploadTraffic - pol.LastSampleUpBytes
			}
			downDelta := snap.DownloadTraffic
			if snap.DownloadTraffic >= pol.LastSampleDownBytes {
				downDelta = snap.DownloadTraffic - pol.LastSampleDownBytes
			}
			pol.ActiveTrafficBytes += upDelta + downDelta
			pol.LastSampleUpBytes = snap.UploadTraffic
			pol.LastSampleDownBytes = snap.DownloadTraffic
		}
		for k, until := range pol.CooldownUntil {
			if until <= now {
				delete(pol.CooldownUntil, k)
			}
		}
		if pol.PropagationUntil > 0 && pol.PropagationUntil <= now {
			pol.PropagationUntil = 0
			pol.DrainingNodeID = 0
		}

		if bwMbps >= largeDLActiveMbps {
			if pol.SustainedTransferSinceMs == 0 {
				pol.SustainedTransferSinceMs = now
			}
		} else if bwMbps < largeDLIdleMbps {
			pol.SustainedTransferSinceMs = 0
		}

		// TTL 传播稳定期内禁止触发自动再切换，防止 DNS 未生效前发生乒乓震荡
		if pol.PropagationUntil > now {
			pol.HighBwSinceMs = 0
			continue
		}

		isLargeTransferActive := pol.DeferOnLargeDownload &&
			pol.SustainedTransferSinceMs > 0 &&
			now-pol.SustainedTransferSinceMs >= largeDLSustainedMs

		reason := pol.PendingSwitchReason
		if pol.PeakBandwidthMbps > 0 {
			if bwMbps >= pol.PeakBandwidthMbps {
				if pol.HighBwSinceMs == 0 {
					pol.HighBwSinceMs = now
				}
				sustainedMs := now - pol.HighBwSinceMs
				if reason == "" && sustainedMs >= int64(pol.PeakDurationSec)*1000 {
					sec := int(math.Max(1, math.Round(float64(sustainedMs)/1000.0)))
					reason = fmt.Sprintf("峰值带宽持续 %ds 达标 (%.1f ≥ %.1f Mbps)", sec, bwMbps, pol.PeakBandwidthMbps)
				}
			} else {
				pol.HighBwSinceMs = 0
			}
		} else {
			pol.HighBwSinceMs = 0
		}

		if reason == "" && pol.TrafficLimitMB > 0 {
			limitBytes := pol.TrafficLimitMB * 1024 * 1024
			effTTLSec := float64(pol.TTL)
			if pol.TTL == 1 {
				effTTLSec = 300
			} else if pol.TTL < 60 {
				effTTLSec = defaultDNSTTL
			}
			totalBps := math.Max(0, snap.UploadSpeed) + math.Max(0, snap.DownloadSpeed)
			tailBytes := math.Min(limitBytes*ttlTailMarginMaxRatio, totalBps*(effTTLSec*0.5))
			if float64(pol.ActiveTrafficBytes)+tailBytes >= limitBytes {
				usedMB := float64(pol.ActiveTrafficBytes) / (1024.0 * 1024.0)
				if float64(pol.ActiveTrafficBytes) >= limitBytes {
					reason = fmt.Sprintf("累计流量达标 (%.1f ≥ %.1f MB)", usedMB, pol.TrafficLimitMB)
				} else {
					tailMB := tailBytes / (1024.0 * 1024.0)
					reason = fmt.Sprintf("累计流量预留 TTL 排空余量达标 (%.1f + 预计尾流 %.0f ≥ %.1f MB)", usedMB, tailMB, pol.TrafficLimitMB)
				}
			}
		}

		if reason != "" {
			if isLargeTransferActive {
				pol.PendingSwitchReason = reason
				e.persistLocked(true)
			} else {
				triggers = append(triggers, pendingTrigger{tunnelID: tid, reason: reason})
			}
		}
	}
	if changed {
		e.persistLocked(false)
	}
	e.mu.Unlock()

	for _, tr := range triggers {
		if _, errMsg := e.performSwitch(tr.tunnelID, tr.reason, 0, false, false); errMsg != "" {
			log.Printf("策略 DNS 隧道 %d 自动切换跳过: %s", tr.tunnelID, errMsg)
		}
	}
}

func (e *StrategyDNSEngine) checkHealthAndFailover(onlyNodeID int64) {
	now := nowMs()
	pausedMap := loadNodePauseMap()
	snaps := e.snapshotMap()
	for tid, pol := range snaps {
		if pol == nil || !pol.Enabled {
			continue
		}
		if onlyNodeID > 0 && pol.ActiveNodeID != onlyNodeID {
			continue
		}
		cur := getNode(pol.ActiveNodeID)
		unhealthy := cur == nil || cur.Status != 1 || isNodePaused(pausedMap, pol.ActiveNodeID, now)
		if !unhealthy {
			if curIP := strings.TrimSpace(cur.ServerIP); curIP != "" && curIP != strings.TrimSpace(pol.ActiveIP) {
				_, _ = syncStrategyDNSOnNodeIPChange(cur.ID, curIP)
			}
			continue
		}
		reason := "原入口节点已删除，自动切换"
		if cur != nil {
			if isNodePaused(pausedMap, pol.ActiveNodeID, now) {
				reason = fmt.Sprintf("入口「%s」已暂停，自动切换", cur.Name)
			} else {
				reason = fmt.Sprintf("入口「%s」离线，自动切换", cur.Name)
			}
		}
		if _, errMsg := e.performSwitch(tid, reason, 0, true, false); errMsg != "" {
			log.Printf("策略 DNS 隧道 %d 故障切换跳过: %s", tid, errMsg)
		}
	}
}

func (e *StrategyDNSEngine) performSwitch(tunnelID int64, reason string, targetNodeID int64, forceIgnoreCooldown, isManual bool) (*TunnelDNSPolicy, string) {
	e.mu.Lock()
	e.ensureLoadedLocked()
	if e.switching[tunnelID] {
		e.mu.Unlock()
		return nil, "该隧道正在切换入口，请稍候"
	}
	pol := e.policies[tunnelID]
	if pol == nil || !pol.Enabled {
		e.mu.Unlock()
		return nil, "该隧道未启用策略 DNS"
	}
	polCopy := normalizeDNSPolicy(pol)
	e.switching[tunnelID] = true
	e.mu.Unlock()

	defer func() {
		e.mu.Lock()
		delete(e.switching, tunnelID)
		e.mu.Unlock()
	}()

	entranceIDs := entranceNodeIDsForTunnel(tunnelID)
	if len(entranceIDs) < 2 {
		return nil, "该隧道入口节点不足 2 个，无法切换"
	}

	now := nowMs()
	var nextID int64
	var nextIP, nextName string
	var found bool
	if targetNodeID > 0 {
		inEntrance := false
		for _, id := range entranceIDs {
			if id == targetNodeID {
				inEntrance = true
				break
			}
		}
		if !inEntrance {
			return nil, "目标节点不是该隧道的入口节点"
		}
		if targetNodeID == polCopy.ActiveNodeID {
			return nil, "目标节点已是当前入口"
		}
		n := getNode(targetNodeID)
		if n == nil || !isValidIPv4(n.ServerIP) {
			return nil, "目标入口节点不存在或 IPv4 无效"
		}
		nextID, nextIP, nextName, found = n.ID, strings.TrimSpace(n.ServerIP), n.Name, true
	} else {
		nextID, nextIP, nextName, found = pickNextEntranceNodeGo(entranceIDs, polCopy.ActiveNodeID, polCopy.CooldownUntil, now, forceIgnoreCooldown, isManual)
	}
	if !found {
		return nil, "暂无可用备用入口（可能均在冷却期或离线/暂停）"
	}

	cfCfg := loadCfDNSConfig()
	nextRecID, err := updateOrReplaceCFARecord(cfCfg, polCopy.ZoneID, polCopy.RecordID, polCopy.Domain, nextIP, polCopy.TTL)
	if err != nil {
		e.mu.Lock()
		if cur := e.policies[tunnelID]; cur != nil {
			cur.LastError = err.Error()
			e.persistLocked(true)
		}
		e.mu.Unlock()
		return nil, "切换 Cloudflare DNS 失败: " + err.Error()
	}

	nextSnap := hub.getTelemetryMap()[nextID]
	e.mu.Lock()
	cur := e.policies[tunnelID]
	if cur != nil {
		oldID := cur.ActiveNodeID
		oldName := ""
		if oldID > 0 {
			if on := getNode(oldID); on != nil {
				oldName = on.Name
			} else {
				oldName = fmt.Sprintf("#%d", oldID)
			}
		}
		graceMs := ttlGraceDurationMs(cur.TTL)
		if !isManual && oldID > 0 && oldID != nextID && cur.CooldownSec > 0 {
			if cur.CooldownUntil == nil {
				cur.CooldownUntil = map[string]int64{}
			}
			effCooldownMs := int64(cur.CooldownSec) * 1000
			if effCooldownMs < graceMs {
				effCooldownMs = graceMs
			}
			cur.CooldownUntil[strconv.FormatInt(oldID, 10)] = now + effCooldownMs
		}
		if cur.CooldownUntil != nil {
			delete(cur.CooldownUntil, strconv.FormatInt(nextID, 10))
		}
		for k, until := range cur.CooldownUntil {
			if until <= now {
				delete(cur.CooldownUntil, k)
			}
		}
		cur.RecordID = nextRecID
		cur.ActiveNodeID = nextID
		cur.ActiveIP = nextIP
		cur.ActiveSinceMs = now
		cur.ActiveTrafficBytes = 0
		if nextSnap != nil {
			cur.LastSampleUpBytes = nextSnap.UploadTraffic
			cur.LastSampleDownBytes = nextSnap.DownloadTraffic
		} else {
			cur.LastSampleUpBytes = 0
			cur.LastSampleDownBytes = 0
		}
		cur.HighBwSinceMs = 0
		cur.SustainedTransferSinceMs = 0
		cur.PendingSwitchReason = ""
		cur.PropagationUntil = now + graceMs
		if oldID > 0 && oldID != nextID {
			cur.DrainingNodeID = oldID
		} else {
			cur.DrainingNodeID = 0
		}
		cur.CurrentBandwidthMbps = 0
		cur.LastSwitchAt = now
		if oldName != "" {
			cur.LastSwitchReason = fmt.Sprintf("%s：%s → %s", reason, oldName, nextName)
		} else {
			cur.LastSwitchReason = reason + " → " + nextName
		}
		cur.LastError = ""
		e.persistLocked(true)
		polCopy = normalizeDNSPolicy(cur)
	}
	e.mu.Unlock()

	hub.syncAllNodeReportIntervals(loadFlowReportPolicy())
	log.Printf("策略 DNS 隧道 %d (%s) 已切换至入口 %s (%s): %s", tunnelID, polCopy.Domain, nextName, nextIP, reason)
	return polCopy, ""
}

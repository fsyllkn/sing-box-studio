// Package service 解析 service-control.sh snapshot 视图输出的单行文本。
// 约束：仅 Go 标准库；Parse 是纯函数，不读文件、环境变量或系统状态，
// 不启动进程、不联网；错误文案固定，不透传任何原文。
package service

import (
	"errors"
	"math"
	"strings"
)

// Snapshot 是 snapshot 行解析后的安全投影：仅保留固定词汇与换算后的数字，
// secret 只以布尔呈现，原文一概不出现在结果或错误中。
type Snapshot struct {
	Service          string   `json:"service"`
	Status           string   `json:"status"`
	ElapsedMs        int64    `json:"elapsedMs"`
	Timings          *Timings `json:"timings,omitempty"`
	SelectedComplete bool     `json:"selectedComplete"`
	FallbackEmpty    bool     `json:"fallbackEmpty"`
	Source           string   `json:"source"`
	ProviderCount    int64    `json:"providerCount"`
	PanelPort        int      `json:"panelPort"`
	HasSecret        bool     `json:"hasSecret"`
}

// Timings 是可选的三个阶段耗时（毫秒）：三列要么完整出现，要么整体缺失。
type Timings struct {
	BuildMs  int64 `json:"buildMs"`
	LaunchMs int64 `json:"launchMs"`
	RepairMs int64 `json:"repairMs"`
}

// 解析失败原因（固定文案，不含输入内容）。
var (
	ErrFormat       = errors.New("snapshot: 行格式无效")
	ErrService      = errors.New("snapshot: 服务列取值无效")
	ErrNumber       = errors.New("snapshot: 数字列非法")
	ErrOverflow     = errors.New("snapshot: 数字超出可表示范围")
	ErrInconsistent = errors.New("snapshot: 服务列与运行状态不一致")
	ErrTimings      = errors.New("snapshot: 耗时三列不完整")
	ErrKey          = errors.New("snapshot: 键值对格式无效")
	ErrDuplicateKey = errors.New("snapshot: 键重复")
	ErrValue        = errors.New("snapshot: 键取值无效")
)

// parseUint 解析规范十进制非负整数：仅数字、无符号、无前导零（"0" 本身合法）。
// 累加时逐步防溢出，结果不超过 math.MaxInt64。
func parseUint(s string) (uint64, error) {
	if s == "" || (len(s) > 1 && s[0] == '0') {
		return 0, ErrNumber
	}
	var n uint64
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, ErrNumber
		}
		d := uint64(c - '0')
		if n > (math.MaxInt64-d)/10 {
			return 0, ErrOverflow
		}
		n = n*10 + d
	}
	return n, nil
}

// parseTenths 把十分之一秒计数换算为毫秒；换算前先检查 ×100 的上限，严格防溢出。
func parseTenths(s string) (int64, error) {
	n, err := parseUint(s)
	if err != nil {
		return 0, err
	}
	if n > math.MaxInt64/100 {
		return 0, ErrOverflow
	}
	return int64(n * 100), nil
}

// isService 校验服务列的六个固定取值。
func isService(s string) bool {
	switch s {
	case "on", "off", "recovering", "stopping", "blocked", "unknown":
		return true
	}
	return false
}

// mapStatus 只接受十二个已知状态；其他取值一律映射为 unknown，不回显原文。
func mapStatus(s string) string {
	switch s {
	case "running", "running_default_providers", "fallback", "default", "setup",
		"building", "starting", "preparing", "error", "exited", "stopped", "unknown":
		return s
	}
	return "unknown"
}

// isRunningStatus 判断是否为五个运行状态；服务为 on 时状态必须是其中之一，
// 否则拒绝。非 on 服务（off/stopping 等读到 stop 标记时磁盘状态可能仍为
// running 等历史值）允许这些状态，且不得据此把服务列改写成 on。
func isRunningStatus(s string) bool {
	switch s {
	case "running", "running_default_providers", "fallback", "default", "setup":
		return true
	}
	return false
}

// Parse 解析 service-control.sh snapshot 视图的单行输出：
//
//	service status elapsed [build launch repair] [key=value ...]
//
// 行尾可带一个 LF。三列必选；build/launch/repair 与 elapsed 同单位
// （十分之一秒，换算毫秒），三列必须完整。可选键为 selected=complete、
// fallback=empty、source=complete|web:N|primary:N、panel=1..65535、
// secret=1。重复键、未知键与非法数字一律拒绝；服务 on 必须配五个运行状态
// 之一，非 on 服务允许滞后的历史运行状态（service_state 已发现 stop 标记
// 而 app-whitelist.sh 读到的磁盘状态仍为 running 等），不从 selected 推断
// source。
func Parse(raw string) (Snapshot, error) {
	snap := Snapshot{Source: "unknown"}
	line := raw
	if strings.HasSuffix(line, "\n") {
		line = line[:len(line)-1]
	}
	if line == "" || strings.ContainsAny(line, "\n\r") {
		return snap, ErrFormat
	}
	fields := strings.Split(line, " ")
	for _, f := range fields {
		if f == "" {
			return snap, ErrFormat
		}
	}
	if len(fields) < 3 {
		return snap, ErrFormat
	}

	if !isService(fields[0]) {
		return snap, ErrService
	}
	snap.Service = fields[0]
	snap.Status = mapStatus(fields[1])
	// 仅服务 on 强制配运行状态：非 on 时快照可能读到滞后的历史运行状态
	// （stop 标记已置、磁盘状态未更新），不能错误拒绝，也不得改写服务列。
	if snap.Service == "on" && !isRunningStatus(snap.Status) {
		return snap, ErrInconsistent
	}
	elapsed, err := parseTenths(fields[2])
	if err != nil {
		return snap, err
	}
	snap.ElapsedMs = elapsed

	rest := fields[3:]
	if len(rest) > 0 && !strings.Contains(rest[0], "=") {
		// 耗时三列：完整出现或整体缺失，且与 elapsed 同单位。
		if len(rest) < 3 {
			return snap, ErrTimings
		}
		build, err := parseTenths(rest[0])
		if err != nil {
			return snap, err
		}
		launch, err := parseTenths(rest[1])
		if err != nil {
			return snap, err
		}
		repair, err := parseTenths(rest[2])
		if err != nil {
			return snap, err
		}
		snap.Timings = &Timings{BuildMs: build, LaunchMs: launch, RepairMs: repair}
		rest = rest[3:]
	}

	seen := make(map[string]bool, len(rest))
	for _, kv := range rest {
		key, value, ok := strings.Cut(kv, "=")
		if !ok || key == "" || value == "" || strings.Contains(value, "=") {
			return snap, ErrKey
		}
		if seen[key] {
			return snap, ErrDuplicateKey
		}
		seen[key] = true
		switch key {
		case "selected":
			if value != "complete" {
				return snap, ErrValue
			}
			snap.SelectedComplete = true
		case "fallback":
			if value != "empty" {
				return snap, ErrValue
			}
			snap.FallbackEmpty = true
		case "source":
			switch {
			case value == "complete":
				snap.Source = "complete"
			case strings.HasPrefix(value, "web:"), strings.HasPrefix(value, "primary:"):
				n, err := parseUint(value[strings.IndexByte(value, ':')+1:])
				if err != nil {
					return snap, err
				}
				snap.Source = value[:strings.IndexByte(value, ':')]
				snap.ProviderCount = int64(n)
			default:
				return snap, ErrValue
			}
		case "panel":
			n, err := parseUint(value)
			if err != nil {
				return snap, err
			}
			if n < 1 || n > 65535 {
				return snap, ErrValue
			}
			snap.PanelPort = int(n)
		case "secret":
			if value != "1" {
				return snap, ErrValue
			}
			snap.HasSecret = true
		default:
			return snap, ErrKey
		}
	}
	return snap, nil
}

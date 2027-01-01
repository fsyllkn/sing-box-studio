package service

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// TestParseSuccess 覆盖成功路径：三列必选、耗时三列、全部可选键与状态映射。
func TestParseSuccess(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want Snapshot
	}{
		{
			name: "最小三列带换行",
			raw:  "off stopped 12\n",
			want: Snapshot{Service: "off", Status: "stopped", ElapsedMs: 1200, Source: "unknown"},
		},
		{
			name: "最小三列无换行",
			raw:  "off stopped 12",
			want: Snapshot{Service: "off", Status: "stopped", ElapsedMs: 1200, Source: "unknown"},
		},
		{
			name: "零值数字均合法",
			raw:  "on running 0 0 0 0",
			want: Snapshot{
				Service: "on", Status: "running", ElapsedMs: 0, Source: "unknown",
				Timings: &Timings{BuildMs: 0, LaunchMs: 0, RepairMs: 0},
			},
		},
		{
			name: "耗时三列十分秒换算毫秒",
			raw:  "off stopped 12 3 4 5 selected=complete",
			want: Snapshot{
				Service: "off", Status: "stopped", ElapsedMs: 1200, SelectedComplete: true,
				Source: "unknown", Timings: &Timings{BuildMs: 300, LaunchMs: 400, RepairMs: 500},
			},
		},
		{
			name: "仅耗时三列无键",
			raw:  "off stopped 12 3 4 5",
			want: Snapshot{
				Service: "off", Status: "stopped", ElapsedMs: 1200, Source: "unknown",
				Timings: &Timings{BuildMs: 300, LaunchMs: 400, RepairMs: 500},
			},
		},
		{
			name: "全字段快照",
			raw:  "on running 42 5 6 7 selected=complete fallback=empty source=web:3 panel=9090 secret=1\n",
			want: Snapshot{
				Service: "on", Status: "running", ElapsedMs: 4200, SelectedComplete: true,
				FallbackEmpty: true, Source: "web", ProviderCount: 3, PanelPort: 9090,
				HasSecret: true, Timings: &Timings{BuildMs: 500, LaunchMs: 600, RepairMs: 700},
			},
		},
		{
			name: "可选键顺序任意",
			raw:  "on setup 1 secret=1 panel=65535 source=primary:7 fallback=empty selected=complete",
			want: Snapshot{
				Service: "on", Status: "setup", ElapsedMs: 100, SelectedComplete: true,
				FallbackEmpty: true, Source: "primary", ProviderCount: 7, PanelPort: 65535,
				HasSecret: true,
			},
		},
		{
			name: "五个运行状态配服务on",
			raw:  "on running_default_providers 9",
			want: Snapshot{Service: "on", Status: "running_default_providers", ElapsedMs: 900, Source: "unknown"},
		},
		{
			name: "off允许历史运行状态不改写服务列",
			raw:  "off running 1",
			want: Snapshot{Service: "off", Status: "running", ElapsedMs: 100, Source: "unknown"},
		},
		{
			name: "recovering允许历史运行状态",
			raw:  "recovering fallback 1",
			want: Snapshot{Service: "recovering", Status: "fallback", ElapsedMs: 100, Source: "unknown"},
		},
		{
			name: "stopping允许历史运行状态",
			raw:  "stopping running 1",
			want: Snapshot{Service: "stopping", Status: "running", ElapsedMs: 100, Source: "unknown"},
		},
		{
			name: "blocked允许历史运行状态",
			raw:  "blocked default 1",
			want: Snapshot{Service: "blocked", Status: "default", ElapsedMs: 100, Source: "unknown"},
		},
		{
			name: "unknown服务允许历史运行状态",
			raw:  "unknown setup 1",
			want: Snapshot{Service: "unknown", Status: "setup", ElapsedMs: 100, Source: "unknown"},
		},
		{
			name: "历史运行状态携带完整键仍不改写服务列",
			raw:  "stopping running 42 5 6 7 selected=complete fallback=empty source=web:3 panel=9090 secret=1",
			want: Snapshot{
				Service: "stopping", Status: "running", ElapsedMs: 4200, SelectedComplete: true,
				FallbackEmpty: true, Source: "web", ProviderCount: 3, PanelPort: 9090,
				HasSecret: true, Timings: &Timings{BuildMs: 500, LaunchMs: 600, RepairMs: 700},
			},
		},
		{
			name: "非运行状态配非on服务",
			raw:  "recovering building 9",
			want: Snapshot{Service: "recovering", Status: "building", ElapsedMs: 900, Source: "unknown"},
		},
		{
			name: "其余服务与状态组合",
			raw:  "blocked preparing 3",
			want: Snapshot{Service: "blocked", Status: "preparing", ElapsedMs: 300, Source: "unknown"},
		},
		{
			name: "unknown服务与exited状态",
			raw:  "unknown exited 1",
			want: Snapshot{Service: "unknown", Status: "exited", ElapsedMs: 100, Source: "unknown"},
		},
		{
			name: "未知状态映射unknown不回显",
			raw:  "off readiness_timeout 5",
			want: Snapshot{Service: "off", Status: "unknown", ElapsedMs: 500, Source: "unknown"},
		},
		{
			name: "未知状态含大写与符号同样映射",
			raw:  "off Bad*State 5",
			want: Snapshot{Service: "off", Status: "unknown", ElapsedMs: 500, Source: "unknown"},
		},
		{
			name: "source为primary计数值",
			raw:  "off stopped 1 source=primary:12",
			want: Snapshot{Service: "off", Status: "stopped", ElapsedMs: 100, Source: "primary", ProviderCount: 12},
		},
		{
			name: "source为complete无计数值",
			raw:  "off stopped 1 source=complete",
			want: Snapshot{Service: "off", Status: "stopped", ElapsedMs: 100, Source: "complete"},
		},
		{
			name: "不从selected推断source",
			raw:  "off stopped 1 selected=complete",
			want: Snapshot{Service: "off", Status: "stopped", ElapsedMs: 100, SelectedComplete: true, Source: "unknown"},
		},
		{
			name: "source计数值为零仍为合法数字",
			raw:  "off stopped 1 source=web:0",
			want: Snapshot{Service: "off", Status: "stopped", ElapsedMs: 100, Source: "web", ProviderCount: 0},
		},
		{
			name: "仅selected与panel",
			raw:  "off stopped 1 selected=complete panel=1",
			want: Snapshot{Service: "off", Status: "stopped", ElapsedMs: 100, SelectedComplete: true, PanelPort: 1, Source: "unknown"},
		},
		{
			name: "secret只呈现布尔",
			raw:  "on fallback 2 secret=1",
			want: Snapshot{Service: "on", Status: "fallback", ElapsedMs: 200, HasSecret: true, Source: "unknown"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Parse(tt.raw)
			if err != nil {
				t.Fatalf("Parse(%q) 意外失败：%v", tt.raw, err)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("Parse(%q) = %+v, want %+v", tt.raw, got, tt.want)
			}
		})
	}
}

// TestParseErrors 覆盖异常与脏数据：结构、一致性、数字与键的各类拒绝。
func TestParseErrors(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want error
	}{
		// 结构
		{"空输入", "", ErrFormat},
		{"仅换行", "\n", ErrFormat},
		{"多行内容", "off stopped 1\non running 2", ErrFormat},
		{"连续换行", "off stopped 1\n\n", ErrFormat},
		{"回车拒绝", "off stopped 1\r\n", ErrFormat},
		{"列数不足", "off stopped", ErrFormat},
		{"仅服务列", "off", ErrFormat},
		{"前导空格", " off stopped 1", ErrFormat},
		{"行尾空格", "off stopped 1 ", ErrFormat},
		{"连续空格", "off  stopped 1", ErrFormat},
		{"中间空列", "off stopped  1", ErrFormat},
		{"制表符混入", "off\tstopped 1", ErrFormat},
		// 服务列
		{"未知服务列", "paused stopped 1", ErrService},
		{"服务列大写", "On stopped 1", ErrService},
		// 服务与运行状态一致性：仅 on 强制配运行状态
		{"on配非运行状态", "on stopped 1", ErrInconsistent},
		{"on配building", "on building 1", ErrInconsistent},
		{"on配映射后的unknown", "on nonsense_status 1", ErrInconsistent},
		// 数字列
		{"elapsed非数字", "off stopped x", ErrNumber},
		{"elapsed负数", "off stopped -1", ErrNumber},
		{"elapsed小数", "off stopped 1.5", ErrNumber},
		{"elapsed带符号", "off stopped +3", ErrNumber},
		{"elapsed前导零", "off stopped 012", ErrNumber},
		{"elapsed溢出", "off stopped 99999999999999999999999", ErrOverflow},
		{"elapsed换算后溢出", "off stopped 922337203685477581", ErrOverflow},
		// 耗时三列
		{"耗时三列仅一列", "off stopped 1 2", ErrTimings},
		{"耗时三列仅两列后接键", "off stopped 1 2 selected=complete", ErrTimings},
		{"耗时三列后多余裸数字", "off stopped 1 2 3 4 5", ErrKey},
		{"耗时列非法", "off stopped 1 2 3 x", ErrNumber},
		{"耗时列溢出", "off stopped 1 99999999999999999999 3 4", ErrOverflow},
		// 键
		{"单词裸列按不完整耗时拒绝", "off stopped 1 selected", ErrTimings},
		{"裸键无等号", "off stopped 1 secret=1 selected", ErrKey},
		{"空键", "off stopped 1 =1", ErrKey},
		{"空值", "off stopped 1 selected=", ErrKey},
		{"值内多个等号", "off stopped 1 selected=complete=x", ErrKey},
		{"未知键", "off stopped 1 foo=bar", ErrKey},
		{"数值列混入等号键", "off stopped 1 2=3", ErrKey},
		{"重复键相同值", "off stopped 1 selected=complete selected=complete", ErrDuplicateKey},
		{"重复键不同值", "off stopped 1 source=web:1 source=primary:2", ErrDuplicateKey},
		{"重复panel键", "off stopped 1 panel=1 panel=2", ErrDuplicateKey},
		{"panel为零", "off stopped 1 panel=0", ErrValue},
		{"panel超上限", "off stopped 1 panel=65536", ErrValue},
		{"panel非数字", "off stopped 1 panel=x", ErrNumber},
		{"panel前导零", "off stopped 1 panel=09090", ErrNumber},
		{"panel空值", "off stopped 1 panel=", ErrKey},
		{"selected取值非法", "off stopped 1 selected=partial", ErrValue},
		{"fallback取值非法", "off stopped 1 fallback=set", ErrValue},
		{"source取值非法", "off stopped 1 source=web", ErrValue},
		{"source计数值空", "off stopped 1 source=web:", ErrNumber},
		{"source计数值非法", "off stopped 1 source=primary:x", ErrNumber},
		{"source计数值前导零", "off stopped 1 source=web:03", ErrNumber},
		{"source计数值溢出", "off stopped 1 source=web:99999999999999999999", ErrOverflow},
		{"secret取值非法", "off stopped 1 secret=0", ErrValue},
		{"secret空值", "off stopped 1 secret=", ErrKey},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := Parse(tt.raw)
			if !errors.Is(err, tt.want) {
				t.Fatalf("Parse(%q) 错误 = %v, want %v", tt.raw, err, tt.want)
			}
		})
	}
}

// TestParseErrorNoEcho 确保错误信息不透传原文。
func TestParseErrorNoEcho(t *testing.T) {
	for _, raw := range []string{
		"SECRETVALUE leaked stopped 1",
		"off stopped 1 token=abc",
		"off stopped 999888777666555444333",
	} {
		_, err := Parse(raw)
		if err == nil {
			t.Fatalf("Parse(%q) 意外成功", raw)
		}
		if strings.Contains(err.Error(), "SECRETVALUE") || strings.Contains(err.Error(), "token=abc") ||
			strings.Contains(err.Error(), "999888777666555444333") {
			t.Errorf("错误信息透传了原文：%v", err)
		}
	}
}

// TestSnapshotJSON 校验 JSON 字段名、可选 timings 的省略与默认 source。
func TestSnapshotJSON(t *testing.T) {
	minimal, err := Parse("off stopped 12\n")
	if err != nil {
		t.Fatalf("Parse 意外失败：%v", err)
	}
	b, err := json.Marshal(minimal)
	if err != nil {
		t.Fatalf("Marshal 意外失败：%v", err)
	}
	want := `{"service":"off","status":"stopped","elapsedMs":1200,` +
		`"selectedComplete":false,"fallbackEmpty":false,` +
		`"source":"unknown","providerCount":0,"panelPort":0,"hasSecret":false}`
	if string(b) != want {
		t.Errorf("最小快照 JSON = %s, want %s", b, want)
	}
	if strings.Contains(string(b), "timings") {
		t.Errorf("无耗时三列时不应输出 timings：%s", b)
	}

	full, err := Parse("on running 42 5 6 7 selected=complete fallback=empty source=web:3 panel=9090 secret=1")
	if err != nil {
		t.Fatalf("Parse 意外失败：%v", err)
	}
	b, err = json.Marshal(full)
	if err != nil {
		t.Fatalf("Marshal 意外失败：%v", err)
	}
	want = `{"service":"on","status":"running","elapsedMs":4200,` +
		`"timings":{"buildMs":500,"launchMs":600,"repairMs":700},` +
		`"selectedComplete":true,"fallbackEmpty":true,` +
		`"source":"web","providerCount":3,"panelPort":9090,"hasSecret":true}`
	if string(b) != want {
		t.Errorf("全字段快照 JSON = %s, want %s", b, want)
	}
	// secret 只以布尔呈现，不回显取值。
	if strings.Contains(string(b), `"secret":"1"`) || strings.Contains(string(b), `"secret":1`) {
		t.Errorf("JSON 不应包含 secret 原值：%s", b)
	}
}

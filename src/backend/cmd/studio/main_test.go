package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"sing-box-studio/backend/internal/core"
	"sing-box-studio/backend/internal/service"
)

// setBuildInfo 在测试内临时替换包级变量 buildInfo，测试结束自动还原。
func setBuildInfo(t *testing.T, value string) {
	t.Helper()
	old := buildInfo
	buildInfo = value
	t.Cleanup(func() { buildInfo = old })
}

// inject 以 R09 约定的注入格式（原始无填充 URL-safe base64 的 JSON）设置 buildInfo。
func inject(t *testing.T, payload string) {
	t.Helper()
	setBuildInfo(t, base64.RawURLEncoding.EncodeToString([]byte(payload)))
}

// decodedEnvelope 把输出解析回通用结构，data 保留原始 JSON 以便精确断言 null。
type decodedEnvelope struct {
	Schema  int             `json:"schema"`
	OK      bool            `json:"ok"`
	Code    string          `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

// runAndDecode 执行 run 并返回退出码、原始输出与解析后的信封。
func runAndDecode(t *testing.T, args []string, buildInfoValue string) (int, string, decodedEnvelope) {
	t.Helper()
	setBuildInfo(t, buildInfoValue)
	var buf bytes.Buffer
	code := run(args, &buf)
	out := buf.String()
	var env decodedEnvelope
	if err := json.Unmarshal([]byte(strings.TrimSuffix(out, "\n")), &env); err != nil {
		t.Fatalf("输出不是合法 JSON：%q：%v", out, err)
	}
	return code, out, env
}

// assertSingleLine 校验输出为恰好一条以换行结尾的单行 JSON。
func assertSingleLine(t *testing.T, out string) {
	t.Helper()
	if !strings.HasPrefix(out, "{") {
		t.Errorf("输出应以 { 开头，实际 %q", out)
	}
	if strings.Count(out, "\n") != 1 || !strings.HasSuffix(out, "\n") {
		t.Errorf("输出应为恰好一行、以单个换行结尾，实际 %q", out)
	}
}

// assertErrorEnvelope 校验错误信封：data 为 null、message 为固定中文、不回显输入。
func assertErrorEnvelope(t *testing.T, out string, env decodedEnvelope, wantCode string, wantMsg string) {
	t.Helper()
	if env.Code != wantCode {
		t.Errorf("code = %q，期望 %q", env.Code, wantCode)
	}
	if env.OK {
		t.Errorf("ok 应为 false，实际输出 %q", out)
	}
	if string(env.Data) != "null" {
		t.Errorf("错误信封 data 应为 null，实际 %q", string(env.Data))
	}
	if env.Message != wantMsg {
		t.Errorf("message = %q，期望固定文案 %q", env.Message, wantMsg)
	}
	assertSingleLine(t, out)
}

// TestRunVersionInjected 验证注入含中文与空格的版本信息后成功输出。
func TestRunVersionInjected(t *testing.T) {
	in := `{"version":"1.2.3 内测 版","versionCode":42,"codename":"雪 原 计划"}`
	code, out, env := runAndDecode(t, []string{"version"}, base64.RawURLEncoding.EncodeToString([]byte(in)))
	if code != 0 {
		t.Fatalf("退出码 = %d，期望 0；输出 %q", code, out)
	}
	if env.Schema != 1 {
		t.Errorf("schema = %d，期望 1", env.Schema)
	}
	if !env.OK {
		t.Errorf("ok 应为 true，输出 %q", out)
	}
	if env.Code != codeVersionOK {
		t.Errorf("code = %q，期望 %q", env.Code, codeVersionOK)
	}
	var d versionData
	if err := json.Unmarshal(env.Data, &d); err != nil {
		t.Fatalf("data 解析失败：%v；输出 %q", err, out)
	}
	if d.Version != "1.2.3 内测 版" {
		t.Errorf("version = %q，期望保留原文（含空格）", d.Version)
	}
	if d.VersionCode != 42 {
		t.Errorf("versionCode = %d，期望 42", d.VersionCode)
	}
	if d.Codename != "雪 原 计划" {
		t.Errorf("codename = %q，期望保留原文（含空格）", d.Codename)
	}
	assertSingleLine(t, out)
}

// TestRunVersionNotInjected 验证未注入 buildInfo 时不得伪称正式版本。
func TestRunVersionNotInjected(t *testing.T) {
	code, out, env := runAndDecode(t, []string{"version"}, "")
	if code != 1 {
		t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
	}
	assertErrorEnvelope(t, out, env, codeBuildBad, msgBuildBad)
	for _, fake := range []string{"0.0.0", "dev", "unknown", "v1"} {
		if strings.Contains(out, fake) {
			t.Errorf("未注入时不得出现伪称版本 %q，输出 %q", fake, out)
		}
	}
}

// TestRunVersionBadData 覆盖各类非法注入数据。
func TestRunVersionBadData(t *testing.T) {
	badBase64 := "!!!非base64!!!"
	cases := []struct {
		name string
		info string
	}{
		{"非base64", badBase64},
		{"空白buildInfo", "   "},
		{"base64包裹非JSON", base64.RawURLEncoding.EncodeToString([]byte("SECRET-这不是JSON"))},
		{"JSON数组", base64.RawURLEncoding.EncodeToString([]byte(`[1,2,3]`))},
		{"缺version", base64.RawURLEncoding.EncodeToString([]byte(`{"versionCode":1,"codename":"x"}`))},
		{"空白version", base64.RawURLEncoding.EncodeToString([]byte(`{"version":"   ","versionCode":1,"codename":"x"}`))},
		{"缺codename", base64.RawURLEncoding.EncodeToString([]byte(`{"version":"1.0","versionCode":1}`))},
		{"空白codename", base64.RawURLEncoding.EncodeToString([]byte(`{"version":"1.0","versionCode":1,"codename":"  "}`))},
		{"versionCode为零", base64.RawURLEncoding.EncodeToString([]byte(`{"version":"1.0","versionCode":0,"codename":"x"}`))},
		{"versionCode为负", base64.RawURLEncoding.EncodeToString([]byte(`{"version":"1.0","versionCode":-3,"codename":"x"}`))},
		{"versionCode为字符串", base64.RawURLEncoding.EncodeToString([]byte(`{"version":"1.0","versionCode":"7","codename":"x"}`))},
		{"带填充base64", "eyJ2ZXJzaW9uIjoiMS4wIiwidmVyc2lvbkNvZGUiOjEsImNvZGVuYW1lIjoieCJ9=="},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out, env := runAndDecode(t, []string{"version"}, tc.info)
			if code != 1 {
				t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeBuildBad, msgBuildBad)
			if strings.Contains(out, "SECRET") {
				t.Errorf("错误输出不得回显注入数据，输出 %q", out)
			}
		})
	}
}

// TestRunUsageErrors 覆盖缺参数/多参数/未知命令，并校验不回显敏感输入。
// 用法文案本身含 version/service/status 等命令字面量，故只断言 SECRET 标记不外泄。
func TestRunUsageErrors(t *testing.T) {
	cases := []struct {
		name string
		args []string
	}{
		{"缺参数", nil},
		{"多参数", []string{"version", "SECRET-EXTRA"}},
		{"未知命令", []string{"SECRET-CMD"}},
		{"未知命令多参数", []string{"SECRET-CMD", "x"}},
		{"仅service", []string{"service"}},
		{"service子命令错", []string{"service", "SECRET-BAD-SUB"}},
		{"service多余参数", []string{"service", "status", "SECRET-EXTRA"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out, env := runAndDecode(t, tc.args, "")
			if code != 2 {
				t.Fatalf("退出码 = %d，期望 2；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeUsage, msgUsage)
			for _, arg := range tc.args {
				if strings.Contains(arg, "SECRET") && strings.Contains(out, arg) {
					t.Errorf("错误输出不得回显参数 %q，输出 %q", arg, out)
				}
			}
		})
	}
}

// fakeReader 是可注入的假读取器：记录调用次数，返回预置数据或错误。
// 测试中严禁调用真实设备命令，一律经 runWithReader 注入 fakeReader。
type fakeReader struct {
	calls int
	data  []byte
	err   error
}

func (r *fakeReader) read() ([]byte, error) {
	r.calls++
	if r.err != nil {
		return nil, r.err
	}
	return r.data, nil
}

// runServiceAndDecode 以注入读取器执行 runWithReader 并解析输出。
func runServiceAndDecode(t *testing.T, reader func() ([]byte, error), args []string) (int, string, decodedEnvelope) {
	t.Helper()
	var buf bytes.Buffer
	code := runWithReader(args, &buf, reader)
	out := buf.String()
	var env decodedEnvelope
	if err := json.Unmarshal([]byte(strings.TrimSuffix(out, "\n")), &env); err != nil {
		t.Fatalf("输出不是合法 JSON：%q：%v", out, err)
	}
	return code, out, env
}

// TestServiceStatusSuccess 验证读取到合法 snapshot 行时输出服务状态快照。
// 数据取自模块真实协议样例（off 服务允许滞后的 stopped 历史状态）。
func TestServiceStatusSuccess(t *testing.T) {
	r := &fakeReader{data: []byte("off stopped 12 3 4 5 selected=complete\n")}
	code, out, env := runServiceAndDecode(t, r.read, []string{"service", "status"})
	if code != 0 {
		t.Fatalf("退出码 = %d，期望 0；输出 %q", code, out)
	}
	if r.calls != 1 {
		t.Fatalf("读取器调用次数 = %d，期望 1", r.calls)
	}
	if env.Schema != 1 {
		t.Errorf("schema = %d，期望 1", env.Schema)
	}
	if !env.OK {
		t.Errorf("ok 应为 true，输出 %q", out)
	}
	if env.Code != codeServiceOK {
		t.Errorf("code = %q，期望 %q", env.Code, codeServiceOK)
	}
	if env.Message != msgServiceOK {
		t.Errorf("message = %q，期望 %q", env.Message, msgServiceOK)
	}
	var snap service.Snapshot
	if err := json.Unmarshal(env.Data, &snap); err != nil {
		t.Fatalf("data 解析失败：%v；输出 %q", err, out)
	}
	if snap.Service != "off" || snap.Status != "stopped" || snap.ElapsedMs != 1200 {
		t.Errorf("快照基本字段不符：%+v", snap)
	}
	if snap.Timings == nil || snap.Timings.BuildMs != 300 || snap.Timings.LaunchMs != 400 || snap.Timings.RepairMs != 500 {
		t.Errorf("耗时字段不符：%+v", snap.Timings)
	}
	if !snap.SelectedComplete || snap.FallbackEmpty || snap.Source != "unknown" || snap.HasSecret {
		t.Errorf("可选字段不符：%+v", snap)
	}
	assertSingleLine(t, out)
}

// TestServiceStatusSuccessFull 覆盖含全部可选键的合法行。
func TestServiceStatusSuccessFull(t *testing.T) {
	r := &fakeReader{data: []byte("on running 7 1 2 3 selected=complete fallback=empty source=web:9 panel=9090 secret=1")}
	code, out, env := runServiceAndDecode(t, r.read, []string{"service", "status"})
	if code != 0 {
		t.Fatalf("退出码 = %d，期望 0；输出 %q", code, out)
	}
	var snap service.Snapshot
	if err := json.Unmarshal(env.Data, &snap); err != nil {
		t.Fatalf("data 解析失败：%v；输出 %q", err, out)
	}
	if snap.Service != "on" || snap.Status != "running" || snap.ElapsedMs != 700 {
		t.Errorf("快照基本字段不符：%+v", snap)
	}
	if !snap.FallbackEmpty || snap.Source != "web" || snap.ProviderCount != 9 || snap.PanelPort != 9090 || !snap.HasSecret {
		t.Errorf("可选字段不符：%+v", snap)
	}
}

// TestServiceStatusTimeout 验证读取器超时错误（含包裹形态）归类为 service.timeout。
func TestServiceStatusTimeout(t *testing.T) {
	cases := []struct {
		name string
		err  error
	}{
		{"裸超时哨兵", context.DeadlineExceeded},
		{"os超时哨兵", os.ErrDeadlineExceeded},
		{"包裹超时", fmt.Errorf("SECRET-INTERNAL: %w", context.DeadlineExceeded)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := &fakeReader{err: tc.err}
			code, out, env := runServiceAndDecode(t, r.read, []string{"service", "status"})
			if code != 1 {
				t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeServiceTimeout, msgServiceTimeout)
		})
	}
}

// TestServiceStatusReadError 验证非超时读取错误归类为 service.unavailable，
// 且不回显错误原文。
func TestServiceStatusReadError(t *testing.T) {
	r := &fakeReader{err: errors.New("SECRET-READ-ERROR")}
	code, out, env := runServiceAndDecode(t, r.read, []string{"service", "status"})
	if code != 1 {
		t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
	}
	assertErrorEnvelope(t, out, env, codeServiceUnavailable, msgServiceUnavailable)
	if strings.Contains(out, "SECRET") {
		t.Errorf("错误输出不得回显读取错误原文，输出 %q", out)
	}
}

// TestServiceStatusParseError 验证解析被拒绝的原始数据归类为 service.invalid，
// 且不泄露任何原始字节。
func TestServiceStatusParseError(t *testing.T) {
	cases := []struct {
		name string
		data string
	}{
		{"空输出", ""},
		{"非法行", "SECRET-BAD-LINE"},
		{"多行输出", "on running 1\nSECRET-SECOND-LINE"},
		{"on配非运行状态", "on stopped 1"},
		{"未知键", "off stopped 1 SECRET-KEY=1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := &fakeReader{data: []byte(tc.data)}
			code, out, env := runServiceAndDecode(t, r.read, []string{"service", "status"})
			if code != 1 {
				t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeServiceInvalid, msgServiceInvalid)
			if strings.Contains(out, "SECRET") {
				t.Errorf("错误输出不得泄露原始快照数据，输出 %q", out)
			}
		})
	}
}

// TestServiceUsageErrorsDoNotCallReader 验证未知/多余参数 exit 2 且不调用读取器。
func TestServiceUsageErrorsDoNotCallReader(t *testing.T) {
	cases := []struct {
		name string
		args []string
	}{
		{"仅service", []string{"service"}},
		{"service子命令错", []string{"service", "state"}},
		{"service多余参数", []string{"service", "status", "SECRET-EXTRA"}},
		{"status单命令", []string{"status"}},
		{"未知命令", []string{"SECRET-CMD"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := &fakeReader{data: []byte("on running 1"), err: errors.New("SECRET-SHOULD-NOT-RUN")}
			code, out, env := runServiceAndDecode(t, r.read, tc.args)
			if code != 2 {
				t.Fatalf("退出码 = %d，期望 2；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeUsage, msgUsage)
			if r.calls != 0 {
				t.Errorf("用法错误时不得调用读取器，实际调用 %d 次", r.calls)
			}
			if strings.Contains(out, "SECRET") {
				t.Errorf("错误输出不得回显输入，输出 %q", out)
			}
		})
	}
}

// TestVersionViaRunWithReader 验证 run 委托 runWithReader 后 version 行为不变。
func TestVersionViaRunWithReader(t *testing.T) {
	inject(t, `{"version":"1.0.0","versionCode":1,"codename":"代号"}`)
	var buf bytes.Buffer
	code := runWithReader([]string{"version"}, &buf, func() ([]byte, error) {
		t.Fatal("version 命令不得调用读取器")
		return nil, nil
	})
	if code != 0 {
		t.Fatalf("退出码 = %d，期望 0", code)
	}
	assertSingleLine(t, buf.String())
}

// setCorePin 在测试内临时替换包级变量 corePin，测试结束自动还原。
func setCorePin(t *testing.T, value string) {
	t.Helper()
	old := corePin
	corePin = value
	t.Cleanup(func() { corePin = old })
}

// serviceSpyReader 返回假服务读取器与调用计数：core status 全程不得触碰
// 服务读取路径，任何调用都计入并由 runCoreWithPin 断言为零。
func serviceSpyReader() (func() ([]byte, error), *int) {
	calls := 0
	reader := func() ([]byte, error) {
		calls++
		return nil, errors.New("SECRET-SHOULD-NOT-RUN")
	}
	return reader, &calls
}

// runCoreWithPin 以给定 corePin 原值、参数与二进制路径执行 runDispatch 并
// 解析输出：测试严禁触达固定常量真实设备路径，一律经临时路径注入；
// 同时断言 core 分支不调用服务读取器。
func runCoreWithPin(t *testing.T, pinValue string, args []string, binPath string) (int, string, decodedEnvelope) {
	t.Helper()
	setCorePin(t, pinValue)
	reader, calls := serviceSpyReader()
	var buf bytes.Buffer
	code := runDispatch(args, &buf, reader, binPath)
	out := buf.String()
	var env decodedEnvelope
	if err := json.Unmarshal([]byte(strings.TrimSuffix(out, "\n")), &env); err != nil {
		t.Fatalf("输出不是合法 JSON：%q：%v", out, err)
	}
	if *calls != 0 {
		t.Errorf("core status 不得调用服务读取器，实际调用 %d 次", *calls)
	}
	return code, out, env
}

// runCoreStatusWithPayload 以注入格式载荷（JSON 字符串）执行
// studio core status 并解析输出。
func runCoreStatusWithPayload(t *testing.T, payload string, binPath string) (int, string, decodedEnvelope) {
	t.Helper()
	return runCoreWithPin(t, base64.RawURLEncoding.EncodeToString([]byte(payload)), []string{"core", "status"}, binPath)
}

// decodedCoreData 是 core.status 成功信封 data 的解析结构；
// current 保留原始 JSON 以便精确断言按需省略的键。
type decodedCoreData struct {
	Builtin coreBuiltin     `json:"builtin"`
	Current json.RawMessage `json:"current"`
}

// currentKeys 解析 data.current 的键集合。
func currentKeys(t *testing.T, raw json.RawMessage) map[string]json.RawMessage {
	t.Helper()
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("current 不是合法 JSON 对象：%q：%v", string(raw), err)
	}
	return m
}

// hashContent 返回内容的 SHA-256 小写十六进制摘要。
func hashContent(t *testing.T, content string) string {
	t.Helper()
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

// pinPayloadJSON 构造注入载荷 JSON {version,sha256}。
func pinPayloadJSON(version, sum string) string {
	return fmt.Sprintf(`{"version":%q,"sha256":%q}`, version, sum)
}

// writeTempCore 在临时目录写入内容并返回其路径，作为被检查的"核心二进制"。
func writeTempCore(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "sing-box")
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatalf("写入临时二进制失败：%v", err)
	}
	return path
}

// TestCoreStatusBuiltin 验证当前文件哈希与注入 pin 匹配时成功输出：
// builtin 为注入清单，current.state=builtin 且版本与哈希一致。
func TestCoreStatusBuiltin(t *testing.T) {
	sum := hashContent(t, "fake-core-builtin-内容")
	bin := writeTempCore(t, "fake-core-builtin-内容")
	for _, version := range []string{
		"1.2.3-reF1nd",
		"0.11.21-reF1nd.3",
		"1.3.0-alpha.4-reF1nd",
		"2.0.0-beta.1-reF1nd.7",
	} {
		t.Run(version, func(t *testing.T) {
			code, out, env := runCoreStatusWithPayload(t, pinPayloadJSON(version, sum), bin)
			if code != 0 {
				t.Fatalf("退出码 = %d，期望 0；输出 %q", code, out)
			}
			if env.Schema != 1 || !env.OK || env.Code != codeCoreOK {
				t.Fatalf("信封头部不符：schema=%d ok=%v code=%q，输出 %q", env.Schema, env.OK, env.Code, out)
			}
			if env.Message != msgCoreOK {
				t.Errorf("message = %q，期望 %q", env.Message, msgCoreOK)
			}
			var d decodedCoreData
			if err := json.Unmarshal(env.Data, &d); err != nil {
				t.Fatalf("data 解析失败：%v；输出 %q", err, out)
			}
			if d.Builtin.Version != version || d.Builtin.SHA256 != sum {
				t.Errorf("builtin 不符：%+v，期望 version=%q sha256=%q", d.Builtin, version, sum)
			}
			var cur core.Identity
			if err := json.Unmarshal(d.Current, &cur); err != nil {
				t.Fatalf("current 解析失败：%v", err)
			}
			if cur.State != core.StateBuiltin || cur.Version != version || cur.SHA256 != sum {
				t.Errorf("current 不符：%+v", cur)
			}
			keys := currentKeys(t, d.Current)
			if len(keys) != 3 {
				t.Errorf("builtin 态应恰有 state/version/sha256 三键，实际 %v", keys)
			}
			assertSingleLine(t, out)
		})
	}
}

// TestCoreStatusUnknown 验证文件存在但哈希不匹配时 current.state=unknown：
// 仅带实测 sha256、不带版本，builtin 仍为注入清单。
func TestCoreStatusUnknown(t *testing.T) {
	bin := writeTempCore(t, "other-core-content")
	payload := pinPayloadJSON("1.2.3-reF1nd", hashContent(t, "builtin-content"))
	code, out, env := runCoreStatusWithPayload(t, payload, bin)
	if code != 0 {
		t.Fatalf("退出码 = %d，期望 0；输出 %q", code, out)
	}
	if env.Code != codeCoreOK || !env.OK {
		t.Fatalf("code = %q ok = %v，输出 %q", env.Code, env.OK, out)
	}
	var d decodedCoreData
	if err := json.Unmarshal(env.Data, &d); err != nil {
		t.Fatalf("data 解析失败：%v；输出 %q", err, out)
	}
	if d.Builtin.Version != "1.2.3-reF1nd" || d.Builtin.SHA256 != hashContent(t, "builtin-content") {
		t.Errorf("builtin 应保留注入清单：%+v", d.Builtin)
	}
	var cur core.Identity
	if err := json.Unmarshal(d.Current, &cur); err != nil {
		t.Fatalf("current 解析失败：%v", err)
	}
	if cur.State != core.StateUnknown || cur.Version != "" || cur.SHA256 != hashContent(t, "other-core-content") {
		t.Errorf("unknown 态应仅带实测哈希：%+v", cur)
	}
	keys := currentKeys(t, d.Current)
	if len(keys) != 2 {
		t.Errorf("unknown 态应恰有 state/sha256 两键（version 省略），实际 %v", keys)
	}
	if _, ok := keys["version"]; ok {
		t.Errorf("unknown 态不得带 version 键：%v", keys)
	}
}

// TestCoreStatusMissing 验证路径不存在时 current.state=missing：
// 仅 state 一键，builtin 仍为注入清单。
func TestCoreStatusMissing(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "absent", "sing-box")
	payload := pinPayloadJSON("1.2.3-reF1nd", hashContent(t, "builtin-content"))
	code, out, env := runCoreStatusWithPayload(t, payload, bin)
	if code != 0 {
		t.Fatalf("退出码 = %d，期望 0；输出 %q", code, out)
	}
	if env.Code != codeCoreOK || !env.OK {
		t.Fatalf("code = %q ok = %v，输出 %q", env.Code, env.OK, out)
	}
	var d decodedCoreData
	if err := json.Unmarshal(env.Data, &d); err != nil {
		t.Fatalf("data 解析失败：%v；输出 %q", err, out)
	}
	var cur core.Identity
	if err := json.Unmarshal(d.Current, &cur); err != nil {
		t.Fatalf("current 解析失败：%v", err)
	}
	if cur.State != core.StateMissing || cur.Version != "" || cur.SHA256 != "" {
		t.Errorf("missing 态应仅 state：%+v", cur)
	}
	keys := currentKeys(t, d.Current)
	if len(keys) != 1 {
		t.Errorf("missing 态应恰有 state 一键，实际 %v", keys)
	}
	if string(keys["state"]) != `"missing"` {
		t.Errorf("state = %s，期望 \"missing\"", string(keys["state"]))
	}
}

// TestCoreStatusBadPin 覆盖各类非法 corePin：解码/JSON/版本形态在解析层
// 拒绝，非法哈希经 core.Inspect 的 ErrInvalidPin 拒绝，一律 build.invalid。
func TestCoreStatusBadPin(t *testing.T) {
	sum := hashContent(t, "fake-core-builtin-内容")
	upper := strings.ToUpper(sum)
	cases := []struct {
		name string
		pin  string
	}{
		{"未注入", ""},
		{"空白pin", "   "},
		{"非base64", "!!!非base64!!!"},
		{"带填充base64", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3-reF1nd", sum))) + "=="},
		{"base64包裹非JSON", base64.RawURLEncoding.EncodeToString([]byte("SECRET-这不是JSON"))},
		{"JSON数组", base64.RawURLEncoding.EncodeToString([]byte(`[1,2,3]`))},
		{"缺version", base64.RawURLEncoding.EncodeToString([]byte(`{"sha256":"` + sum + `"}`))},
		{"缺sha256", base64.RawURLEncoding.EncodeToString([]byte(`{"version":"1.2.3-reF1nd"}`))},
		{"version缺reF1nd后缀", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3", sum)))},
		{"version带前导v", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("v1.2.3-reF1nd", sum)))},
		{"version尾随空格", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3-reF1nd ", sum)))},
		{"version预发布非法", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3-rc.1-reF1nd", sum)))},
		{"version含SECRET标记", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3-SECRET-reF1nd", sum)))},
		{"sha256大写", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3-reF1nd", upper)))},
		{"sha256过短", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3-reF1nd", "abc")))},
		{"sha256非十六进制", base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3-reF1nd", strings.Repeat("z", 64))))},
	}
	// 目标文件真实存在且与 sum 匹配：若 pin 被误放行将得到 core.status，
	// 以此证明 pin 校验先于（且独立于）文件读取。
	bin := writeTempCore(t, "fake-core-builtin-内容")
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out, env := runCoreWithPin(t, tc.pin, []string{"core", "status"}, bin)
			if code != 1 {
				t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeBuildBad, msgCoreBuildBad)
			if strings.Contains(out, "SECRET") {
				t.Errorf("错误输出不得回显注入数据，输出 %q", out)
			}
		})
	}
}

// TestCoreStatusUnsafePath 验证非普通文件目标（符号链接、断链、目录）
// 归类为 core.unavailable，且不泄露路径或哈希原文。
func TestCoreStatusUnsafePath(t *testing.T) {
	dir := t.TempDir()
	content := "fake-core-builtin-内容"
	target := filepath.Join(dir, "real-core")
	if err := os.WriteFile(target, []byte(content), 0o755); err != nil {
		t.Fatalf("写入临时目标失败：%v", err)
	}
	link := filepath.Join(dir, "core-link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("创建符号链接失败：%v", err)
	}
	broken := filepath.Join(dir, "broken-link")
	if err := os.Symlink(filepath.Join(dir, "absent"), broken); err != nil {
		t.Fatalf("创建断链失败：%v", err)
	}
	payload := pinPayloadJSON("1.2.3-reF1nd", hashContent(t, content))
	cases := []struct {
		name string
		path string
	}{
		{"符号链接", link},
		{"断链", broken},
		{"目录", dir},
	}
	encoded := base64.RawURLEncoding.EncodeToString([]byte(payload))
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out, env := runCoreStatusWithPayload(t, payload, tc.path)
			if code != 1 {
				t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeCoreUnavailable, msgCoreUnavailable)
			for _, leak := range []string{tc.path, dir, encoded} {
				if leak != "" && strings.Contains(out, leak) {
					t.Errorf("错误输出不得泄露路径或注入数据，输出 %q", out)
				}
			}
		})
	}
}

// TestCoreStatusUsageErrors 验证 core 相关未知/多余参数 exit 2 且不读取：
// 注入与文件均合法，若分发误触读取将得到 core.status 而非 cli.usage。
func TestCoreStatusUsageErrors(t *testing.T) {
	sum := hashContent(t, "fake-core-builtin-内容")
	bin := writeTempCore(t, "fake-core-builtin-内容")
	cases := []struct {
		name string
		args []string
	}{
		{"仅core", []string{"core"}},
		{"core子命令错", []string{"core", "SECRET-BAD-SUB"}},
		{"core多余参数", []string{"core", "status", "SECRET-EXTRA"}},
		{"core四参数", []string{"core", "status", "x", "y"}},
		{"status单命令", []string{"status"}},
		{"未知命令", []string{"SECRET-CMD"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out, env := runCoreWithPin(t,
				base64.RawURLEncoding.EncodeToString([]byte(pinPayloadJSON("1.2.3-reF1nd", sum))),
				tc.args, bin)
			if code != 2 {
				t.Fatalf("退出码 = %d，期望 2；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeUsage, msgUsage)
			for _, arg := range tc.args {
				if strings.Contains(arg, "SECRET") && strings.Contains(out, arg) {
					t.Errorf("错误输出不得回显参数 %q，输出 %q", arg, out)
				}
			}
		})
	}
}

// runAutostartAndDecode 以注入的临时 autostart 根与假服务读取器执行
// runDispatchBase 并解析输出：测试严禁触达固定常量真实生产路径
// /data/adb/sh_singbox_studio，一律经临时目录注入；coreBinPath 亦传
// 临时路径（autostart 分支不得读取）；同时断言 autostart 分支不调用
// 服务读取器。
func runAutostartAndDecode(t *testing.T, base string, args []string) (int, string, decodedEnvelope) {
	t.Helper()
	reader, calls := serviceSpyReader()
	var buf bytes.Buffer
	code := runDispatchBase(args, &buf, reader, filepath.Join(t.TempDir(), "sing-box"), base)
	out := buf.String()
	var env decodedEnvelope
	if err := json.Unmarshal([]byte(strings.TrimSuffix(out, "\n")), &env); err != nil {
		t.Fatalf("输出不是合法 JSON：%q：%v", out, err)
	}
	if *calls != 0 {
		t.Errorf("autostart 命令不得调用服务读取器，实际调用 %d 次", *calls)
	}
	return code, out, env
}

// assertAutostartData 校验成功信封 data 恰为 {"enabled":want} 单键。
func assertAutostartData(t *testing.T, out string, env decodedEnvelope, want bool) {
	t.Helper()
	var m map[string]json.RawMessage
	if err := json.Unmarshal(env.Data, &m); err != nil {
		t.Fatalf("data 解析失败：%v；输出 %q", err, out)
	}
	if len(m) != 1 {
		t.Errorf("data 应恰有 enabled 一键，实际 %v", m)
	}
	raw, ok := m["enabled"]
	if !ok {
		t.Fatalf("data 缺少 enabled 键：%q", string(env.Data))
	}
	wantJSON := "false"
	if want {
		wantJSON = "true"
	}
	if string(raw) != wantJSON {
		t.Errorf("enabled = %s，期望 %s", string(raw), wantJSON)
	}
}

// TestAutostartProductionRootFixed 静态断言生产根为固定常量
// /data/adb/sh_singbox_studio（与核心二进制同根），不触达该路径。
func TestAutostartProductionRootFixed(t *testing.T) {
	if autostartBasePath != "/data/adb/sh_singbox_studio" {
		t.Errorf("autostartBasePath = %q，期望固定生产根 /data/adb/sh_singbox_studio", autostartBasePath)
	}
	if coreBinaryPath != autostartBasePath+"/bin/sing-box" {
		t.Errorf("coreBinaryPath = %q，期望位于 autostartBasePath/bin 下", coreBinaryPath)
	}
}

// TestAutostartStatusDefaultOff 验证临时根下无状态文件时 status 成功、
// 默认返回关。
func TestAutostartStatusDefaultOff(t *testing.T) {
	base := t.TempDir()
	code, out, env := runAutostartAndDecode(t, base, []string{"autostart", "status"})
	if code != 0 {
		t.Fatalf("退出码 = %d，期望 0；输出 %q", code, out)
	}
	if env.Schema != 1 || !env.OK || env.Code != codeAutostartStatusOK {
		t.Fatalf("信封头部不符：schema=%d ok=%v code=%q，输出 %q", env.Schema, env.OK, env.Code, out)
	}
	if env.Message != msgAutostartStatusOK {
		t.Errorf("message = %q，期望 %q", env.Message, msgAutostartStatusOK)
	}
	assertAutostartData(t, out, env, false)
	assertSingleLine(t, out)
}

// TestAutostartSetOnOffRoundtrip 验证 set on/set off 的写入与回读：
// 状态文件按 internal/autostart 约定落盘（内容 "1\n"），关时删除，
// status 全程反映实际状态。
func TestAutostartSetOnOffRoundtrip(t *testing.T) {
	base := t.TempDir()
	state := filepath.Join(base, "studio-autostart")

	code, out, env := runAutostartAndDecode(t, base, []string{"autostart", "set", "on"})
	if code != 0 {
		t.Fatalf("set on 退出码 = %d，期望 0；输出 %q", code, out)
	}
	if env.Code != codeAutostartSetOK || env.Message != msgAutostartSetOK {
		t.Errorf("code/message 不符：%q/%q，输出 %q", env.Code, env.Message, out)
	}
	assertAutostartData(t, out, env, true)
	assertSingleLine(t, out)
	got, err := os.ReadFile(state)
	if err != nil || string(got) != "1\n" {
		t.Errorf("状态文件应为启用标记 \"1\\n\"，实际 err=%v content=%q", err, string(got))
	}

	if code, out, env = runAutostartAndDecode(t, base, []string{"autostart", "status"}); code != 0 || env.Code != codeAutostartStatusOK {
		t.Fatalf("status 退出码 = %d code = %q，输出 %q", code, env.Code, out)
	}
	assertAutostartData(t, out, env, true)

	// 幂等：重复 set on 仍成功。
	if code, out, env = runAutostartAndDecode(t, base, []string{"autostart", "set", "on"}); code != 0 {
		t.Fatalf("重复 set on 退出码 = %d，期望 0；输出 %q", code, out)
	}
	assertAutostartData(t, out, env, true)

	code, out, env = runAutostartAndDecode(t, base, []string{"autostart", "set", "off"})
	if code != 0 {
		t.Fatalf("set off 退出码 = %d，期望 0；输出 %q", code, out)
	}
	if env.Code != codeAutostartSetOK {
		t.Errorf("code = %q，期望 %q", env.Code, codeAutostartSetOK)
	}
	assertAutostartData(t, out, env, false)
	if _, err := os.Lstat(state); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("set off 后状态文件应被删除，实际 err=%v", err)
	}

	if code, out, env = runAutostartAndDecode(t, base, []string{"autostart", "status"}); code != 0 {
		t.Fatalf("status 退出码 = %d，期望 0；输出 %q", code, out)
	}
	assertAutostartData(t, out, env, false)

	// 幂等：状态文件缺失时重复 set off 仍成功。
	if code, out, env = runAutostartAndDecode(t, base, []string{"autostart", "set", "off"}); code != 0 {
		t.Fatalf("重复 set off 退出码 = %d，期望 0；输出 %q", code, out)
	}
	assertAutostartData(t, out, env, false)
}

// TestAutostartStatusErrorSanitized 验证 status 的各类读取失败一律
// 归类为 autostart.unavailable，固定脱敏文案，不泄露路径或原始错误。
func TestAutostartStatusErrorSanitized(t *testing.T) {
	dir := t.TempDir()
	fileBase := filepath.Join(dir, "not-a-dir")
	if err := os.WriteFile(fileBase, []byte("SECRET-BASE"), 0o600); err != nil {
		t.Fatalf("写入非法 base 失败：%v", err)
	}
	linkBase := filepath.Join(dir, "link-base")
	if err := os.Symlink(dir, linkBase); err != nil {
		t.Fatalf("创建符号链接 base 失败：%v", err)
	}
	corruptBase := t.TempDir()
	if err := os.WriteFile(filepath.Join(corruptBase, "studio-autostart"), []byte("SECRET-CORRUPT"), 0o600); err != nil {
		t.Fatalf("写入损坏状态失败：%v", err)
	}
	linkStateBase := t.TempDir()
	if err := os.Symlink(filepath.Join(dir, "absent"), filepath.Join(linkStateBase, "studio-autostart")); err != nil {
		t.Fatalf("创建符号链接状态失败：%v", err)
	}
	cases := []struct {
		name string
		base string
	}{
		{"base为普通文件", fileBase},
		{"base为符号链接", linkBase},
		{"状态内容损坏", corruptBase},
		{"状态为符号链接", linkStateBase},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out, env := runAutostartAndDecode(t, tc.base, []string{"autostart", "status"})
			if code != 1 {
				t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeAutostartUnavailable, msgAutostartUnavailable)
			for _, leak := range []string{tc.base, dir, "SECRET", "absent"} {
				if leak != "" && strings.Contains(out, leak) {
					t.Errorf("错误输出不得泄露路径或原文 %q，输出 %q", leak, out)
				}
			}
		})
	}
}

// TestAutostartSetErrorSanitized 验证 set 的各类写入失败一律归类为
// autostart.unavailable，且不产生任何状态文件或临时文件残留。
func TestAutostartSetErrorSanitized(t *testing.T) {
	dir := t.TempDir()
	fileBase := filepath.Join(dir, "not-a-dir")
	if err := os.WriteFile(fileBase, []byte("SECRET-BASE"), 0o600); err != nil {
		t.Fatalf("写入非法 base 失败：%v", err)
	}
	linkStateBase := t.TempDir()
	linkState := filepath.Join(linkStateBase, "studio-autostart")
	if err := os.Symlink(filepath.Join(dir, "absent"), linkState); err != nil {
		t.Fatalf("创建符号链接状态失败：%v", err)
	}
	t.Run("base无效", func(t *testing.T) {
		code, out, env := runAutostartAndDecode(t, fileBase, []string{"autostart", "set", "on"})
		if code != 1 {
			t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
		}
		assertErrorEnvelope(t, out, env, codeAutostartUnavailable, msgAutostartUnavailable)
		if strings.Contains(out, "SECRET") || strings.Contains(out, fileBase) {
			t.Errorf("错误输出不得泄露路径或原文，输出 %q", out)
		}
	})
	t.Run("状态为符号链接", func(t *testing.T) {
		code, out, env := runAutostartAndDecode(t, linkStateBase, []string{"autostart", "set", "on"})
		if code != 1 {
			t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
		}
		assertErrorEnvelope(t, out, env, codeAutostartUnavailable, msgAutostartUnavailable)
		// 符号链接必须原样保留，不得被 Rename 替换。
		info, err := os.Lstat(linkState)
		if err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Errorf("符号链接状态不得被改写，实际 err=%v mode=%v", err, info.Mode())
		}
		// base 下不得残留任何临时文件。
		entries, err := os.ReadDir(linkStateBase)
		if err != nil || len(entries) != 1 || entries[0].Name() != "studio-autostart" {
			t.Errorf("base 下应仅剩原符号链接，实际 err=%v entries=%v", err, entries)
		}
	})
}

// TestAutostartUsageErrorsDoNotWrite 验证 autostart 相关未知/多余/非法
// 参数 exit 2 且既不调用服务读取器，也不在 base 下产生任何文件。
func TestAutostartUsageErrorsDoNotWrite(t *testing.T) {
	base := t.TempDir()
	cases := []struct {
		name string
		args []string
	}{
		{"仅autostart", []string{"autostart"}},
		{"autostart子命令错", []string{"autostart", "SECRET-BAD-SUB"}},
		{"autostart多余参数", []string{"autostart", "status", "SECRET-EXTRA"}},
		{"set缺开关", []string{"autostart", "set"}},
		{"set开关非法", []string{"autostart", "set", "SECRET-BAD-VAL"}},
		{"set开关大写", []string{"autostart", "set", "ON"}},
		{"set开关为1", []string{"autostart", "set", "1"}},
		{"set开关为true", []string{"autostart", "set", "true"}},
		{"set多余参数", []string{"autostart", "set", "on", "SECRET-EXTRA"}},
		{"status单命令", []string{"status"}},
		{"未知命令", []string{"SECRET-CMD"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out, env := runAutostartAndDecode(t, base, tc.args)
			if code != 2 {
				t.Fatalf("退出码 = %d，期望 2；输出 %q", code, out)
			}
			assertErrorEnvelope(t, out, env, codeUsage, msgUsage)
			for _, arg := range tc.args {
				if strings.Contains(arg, "SECRET") && strings.Contains(out, arg) {
					t.Errorf("错误输出不得回显参数 %q，输出 %q", arg, out)
				}
			}
		})
	}
	entries, err := os.ReadDir(base)
	if err != nil || len(entries) != 0 {
		t.Errorf("非法参数不得写入任何文件，base 下实际 err=%v entries=%v", err, entries)
	}
}

// TestServiceTimeoutWithRealSubprocess 在 Android 下以临时 sh 脚本
// exec /system/bin/sleep 2 作为真实子进程，经 runWithReader 核对：
// 超时（约 100ms 上下文）归类为 service.timeout 且及时返回
// （WaitDelay 保证被杀进程/管道等待不拖到 sleep 结束）。
// 全程只使用临时脚本与 /system/bin/sleep，绝不调用真实服务脚本。
func TestServiceTimeoutWithRealSubprocess(t *testing.T) {
	if runtime.GOOS != "android" {
		t.Skip("仅 Android 平台执行：依赖 /system/bin/sh 与 /system/bin/sleep")
	}
	script := filepath.Join(t.TempDir(), "snapshot-timeout.sh")
	content := "exec /system/bin/sleep 2\n"
	if err := os.WriteFile(script, []byte(content), 0o700); err != nil {
		t.Fatalf("写入临时脚本失败：%v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	code, out, env := runServiceAndDecode(t, func() ([]byte, error) {
		return runSnapshotCommand(ctx, script)
	}, []string{"service", "status"})
	elapsed := time.Since(start)
	if code != 1 {
		t.Fatalf("退出码 = %d，期望 1；输出 %q", code, out)
	}
	assertErrorEnvelope(t, out, env, codeServiceTimeout, msgServiceTimeout)
	if elapsed >= 1500*time.Millisecond {
		t.Errorf("超时应及时返回（远早于 sleep 2 结束），实际耗时 %v", elapsed)
	}
}

// TestOutputSingleLineAndKeys 校验成功输出为单行且仅含约定键。
func TestOutputSingleLineAndKeys(t *testing.T) {
	inject(t, `{"version":"1.0.0","versionCode":1,"codename":"代号"}`)
	var buf bytes.Buffer
	if code := run([]string{"version"}, &buf); code != 0 {
		t.Fatalf("退出码 = %d，期望 0", code)
	}
	out := buf.String()
	assertSingleLine(t, out)
	var m map[string]json.RawMessage
	if err := json.Unmarshal([]byte(strings.TrimSuffix(out, "\n")), &m); err != nil {
		t.Fatalf("JSON 解析失败：%v", err)
	}
	wantKeys := []string{"schema", "ok", "code", "message", "data"}
	if len(m) != len(wantKeys) {
		t.Errorf("顶层键数量 = %d，期望 %d（%v）", len(m), len(wantKeys), m)
	}
	for _, k := range wantKeys {
		if _, ok := m[k]; !ok {
			t.Errorf("缺少顶层键 %q，输出 %q", k, out)
		}
	}
}

// TestOutputWriteError 验证输出流错误时退出 1。
func TestOutputWriteError(t *testing.T) {
	inject(t, `{"version":"1.0.0","versionCode":1,"codename":"代号"}`)
	errOut := &failingWriter{err: errors.New("SECRET-STREAM-ERROR")}
	if code := run([]string{"version"}, errOut); code != 1 {
		t.Fatalf("输出流错误时退出码 = %d，期望 1", code)
	}
	if strings.Contains(errOut.written, "SECRET") {
		t.Errorf("不应回显内部错误细节，实际写入 %q", errOut.written)
	}
}

// failingWriter 是始终写出失败的 io.Writer。
type failingWriter struct {
	err     error
	written string
}

func (w *failingWriter) Write(p []byte) (int, error) {
	w.written += string(p)
	return 0, w.err
}

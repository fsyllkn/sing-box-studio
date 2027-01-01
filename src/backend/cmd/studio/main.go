// Package main 实现 sing-box-studio 后端 CLI 的命令：
//   - studio version：输出注入的构建版本信息，纯计算，不触达设备；
//   - studio service status：只读获取服务状态快照，经固定协议调用
//     模块 service-control.sh 的 snapshot 视图（与 state 输出一致且零副作用）；
//   - studio core status：解码注入的 corePin 得到内置核心清单，再只读哈希
//     固定路径的本地二进制，经 internal/core 比对身份。不执行目标二进制，
//     不提供候选管理命令；
//   - studio autostart status / studio autostart set on|off：经
//     internal/autostart 读写固定生产根下的开机自启动偏好文件，仅存取
//     偏好标记，不实际启停服务。
//
// 约束：仅 Go 标准库 + internal/service + internal/core + internal/autostart；
// version 不读设备、文件、环境变量，不启动进程、不联网；service status 仅按
// 固定常量启动一次读取进程；core status 只读取与哈希固定路径，不接受参数
// 或环境覆盖；autostart 的生产根固定为常量 autostartBasePath，不从用户
// 参数或环境取路径，临时根仅供 Go 包内测试经私有分派注入。
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"sing-box-studio/backend/internal/autostart"
	"sing-box-studio/backend/internal/core"
	"sing-box-studio/backend/internal/service"
)

// buildInfo 由构建阶段经 -X main.buildInfo=<原始无填充 URL-safe base64 的 JSON>
// 注入，默认为空字符串；未注入或非法时不得伪称正式版本。
var buildInfo string

// corePin 由构建阶段经 -X main.corePin=<原始无填充 URL-safe base64 的
// {version,sha256} JSON> 注入（version 已去前导 v），默认为空字符串；
// 未注入或非法时不得伪称内置核心清单。
var corePin string

const (
	schemaVersion = 1

	codeVersionOK          = "studio.version"
	codeBuildBad           = "build.invalid"
	codeUsage              = "cli.usage"
	codeServiceOK          = "service.status"
	codeServiceTimeout     = "service.timeout"
	codeServiceUnavailable = "service.unavailable"
	codeServiceInvalid     = "service.invalid"
	codeCoreOK             = "core.status"
	codeCoreUnavailable    = "core.unavailable"

	codeAutostartStatusOK    = "autostart.status"
	codeAutostartSetOK       = "autostart.set"
	codeAutostartUnavailable = "autostart.unavailable"

	msgVersionOK          = "版本信息获取成功"
	msgBuildBad           = "构建信息无效或未注入，无法提供版本信息"
	msgUsage              = "用法：studio version | studio service status | studio core status | studio autostart status | studio autostart set on|off（不支持其他命令或额外参数）"
	msgServiceOK          = "服务状态获取成功"
	msgServiceTimeout     = "读取服务状态超时"
	msgServiceUnavailable = "服务状态暂不可用"
	msgServiceInvalid     = "服务状态数据无效"
	msgCoreOK             = "核心状态获取成功"
	msgCoreBuildBad       = "构建信息无效或未注入，无法提供核心状态"
	msgCoreUnavailable    = "核心状态暂不可用"

	msgAutostartStatusOK    = "开机自启动状态获取成功"
	msgAutostartSetOK       = "开机自启动偏好写入成功"
	msgAutostartUnavailable = "开机自启动状态暂不可用"
)

// service status 的读取端点为现行 Android 模块协议的固定值：
// 只允许 /system/bin/sh 解释执行固定路径的模块脚本 snapshot 视图；
// 不拼 shell、不接受参数或环境覆盖（cmd.Env 仅 PATH=/system/bin），
// stderr 丢弃。独立成组便于审查，运行期不可被任何输入改写。
const (
	serviceControlShell  = "/system/bin/sh"
	serviceControlScript = "/data/adb/modules/A_sh_singbox_studio/scripts/service-control.sh"
	serviceControlView   = "snapshot"
	serviceControlEnv    = "PATH=/system/bin"
	serviceReadTimeout   = 10 * time.Second
	serviceWaitDelay     = 250 * time.Millisecond
)

// core status 的检查端点为现行模块部署的固定值：只经 internal/core 读取并
// 流式哈希该路径上的普通文件，不执行目标二进制，不提供任何候选管理命令；
// 运行期不可被任何输入（参数或环境变量）改写。
const coreBinaryPath = "/data/adb/sh_singbox_studio/bin/sing-box"

// autostartBasePath 是 studio autostart 命令的生产根：模块用户数据根
// /data/adb/sh_singbox_studio。仅经 internal/autostart 在其下读写固定状态
// 文件，不实际启停服务；不从用户参数或环境变量取路径，运行期不可被任何
// 外部输入改写（core status 的核心二进制亦位于该根的 bin/ 子目录下）。
const autostartBasePath = "/data/adb/sh_singbox_studio"

// envelope 是 stdout 单行 JSON 的统一外层结构。
type envelope struct {
	Schema  int    `json:"schema"`
	OK      bool   `json:"ok"`
	Code    string `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data"`
}

// versionData 是 studio version 成功时 data 字段的结构。
type versionData struct {
	Version     string `json:"version"`
	VersionCode int    `json:"versionCode"`
	Codename    string `json:"codename"`
}

// coreBuiltin 是 studio core status 成功时 data.builtin 的结构：
// 内置核心清单（注入 pin 解码所得）的版本与 SHA-256。
type coreBuiltin struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

// coreData 是 studio core status 成功时 data 字段的结构：
// builtin 为内置清单，current 为 core.Inspect 对当前文件的安全投影。
type coreData struct {
	Builtin coreBuiltin   `json:"builtin"`
	Current core.Identity `json:"current"`
}

// autostartData 是 studio autostart status/set 成功时 data 字段的结构：
// 仅含 enabled 一个布尔字段。
type autostartData struct {
	Enabled bool `json:"enabled"`
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout))
}

// run 解析 args 并向 out 写入单行 JSON 信封，返回进程退出码：
//   - 0：成功（studio.version / service.status / core.status /
//     autostart.status / autostart.set）
//   - 1：构建信息无效（build.invalid）、服务状态失败
//     （service.timeout / service.unavailable / service.invalid）、
//     核心状态失败（core.unavailable）、自启动存取失败
//     （autostart.unavailable）或输出流错误
//   - 2：用法错误（cli.usage：缺参数/多参数/未知命令/非法开关值），
//     此时既不调用读取器，也不读写自启动状态
//
// 错误信封 data 恒为 null，message 为固定中文文案，不回显任何输入或原始数据。
func run(args []string, out io.Writer) int {
	return runWithReader(args, out, readServiceSnapshot)
}

// runWithReader 是 run 的可注入形态：读取器参数仅在 studio service status
// 分支被调用一次，便于单测以假 reader 替代真实设备命令；core status 分支
// 使用固定常量 coreBinaryPath，autostart 分支使用固定常量 autostartBasePath，
// 均不接受任何参数或环境变量覆盖。
func runWithReader(args []string, out io.Writer, readSnapshot func() ([]byte, error)) int {
	return runDispatch(args, out, readSnapshot, coreBinaryPath)
}

// runDispatch 保留原签名作为稳定入口：coreBinPath 仅供 Go 包内测试注入
// 临时二进制路径；autostart 的 base 在此固定为常量 autostartBasePath，
// 临时根仅供测试经 runDispatchBase 注入。生产路径运行期不可被任何外部
// 输入改写。
func runDispatch(args []string, out io.Writer, readSnapshot func() ([]byte, error), coreBinPath string) int {
	return runDispatchBase(args, out, readSnapshot, coreBinPath, autostartBasePath)
}

// runDispatchBase 是带 autostart 根的完整私有分派函数：coreBinPath 与
// autostartBase 仅供 Go 包内测试注入临时路径（如 t.TempDir），生产恒经
// runDispatch 固定为常量 coreBinaryPath 与 autostartBasePath，运行期不可
// 被任何外部输入改写。
func runDispatchBase(args []string, out io.Writer, readSnapshot func() ([]byte, error), coreBinPath, autostartBase string) int {
	if len(args) == 1 && args[0] == "version" {
		return runVersion(out)
	}
	if len(args) == 2 && args[0] == "service" && args[1] == "status" {
		return runServiceStatus(out, readSnapshot)
	}
	if len(args) == 2 && args[0] == "core" && args[1] == "status" {
		return runCoreStatus(out, coreBinPath)
	}
	if len(args) == 2 && args[0] == "autostart" && args[1] == "status" {
		return runAutostartStatus(out, autostartBase)
	}
	if len(args) == 3 && args[0] == "autostart" && args[1] == "set" && (args[2] == "on" || args[2] == "off") {
		return runAutostartSet(out, autostartBase, args[2] == "on")
	}
	return writeEnvelope(out, 2, envelope{
		Schema:  schemaVersion,
		Code:    codeUsage,
		Message: msgUsage,
	})
}

// runVersion 输出 studio version 的信封（成功或 build.invalid）。
func runVersion(out io.Writer) int {
	data, ok := parseBuildInfo()
	if !ok {
		return writeEnvelope(out, 1, envelope{
			Schema:  schemaVersion,
			Code:    codeBuildBad,
			Message: msgBuildBad,
		})
	}
	return writeEnvelope(out, 0, envelope{
		Schema:  schemaVersion,
		OK:      true,
		Code:    codeVersionOK,
		Message: msgVersionOK,
		Data:    data,
	})
}

// runServiceStatus 读取并解析服务状态快照，写 studio service status 的信封：
//   - 读取超时（context.DeadlineExceeded / os.ErrDeadlineExceeded）：service.timeout
//   - 其他读取错误：service.unavailable
//   - 解析被 internal/service.Parse 拒绝：service.invalid
//
// 三类失败均 exit 1、data null、固定中文文案，不携带读取器返回的任何原始字节。
func runServiceStatus(out io.Writer, readSnapshot func() ([]byte, error)) int {
	raw, err := readSnapshot()
	if err != nil {
		code, msg := codeServiceUnavailable, msgServiceUnavailable
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
			code, msg = codeServiceTimeout, msgServiceTimeout
		}
		return writeEnvelope(out, 1, envelope{
			Schema:  schemaVersion,
			Code:    code,
			Message: msg,
		})
	}
	snap, err := service.Parse(string(raw))
	if err != nil {
		return writeEnvelope(out, 1, envelope{
			Schema:  schemaVersion,
			Code:    codeServiceInvalid,
			Message: msgServiceInvalid,
		})
	}
	return writeEnvelope(out, 0, envelope{
		Schema:  schemaVersion,
		OK:      true,
		Code:    codeServiceOK,
		Message: msgServiceOK,
		Data:    snap,
	})
}

// runCoreStatus 解码注入的 corePin 并识别 binPath 当前指向的本地核心二进制，
// 写 studio core status 的信封：
//   - pin 解码或版本形态非法（含 core.Inspect 拒绝 pin，如哈希非 64 位
//     小写十六进制）：build.invalid
//   - 其他读取/校验失败（core.ErrUnsafeFile、core.ErrReadFailed）：core.unavailable
//   - 成功：core.status，data = {builtin:{version,sha256},current:Identity}
//
// 仅读取与流式哈希，不执行目标二进制、不联网；失败一律 exit 1、data null、
// 固定中文文案，不回显路径或原始数据。binPath 由内部分发传入，生产恒为
// 固定常量。
func runCoreStatus(out io.Writer, binPath string) int {
	pin, ok := parseCorePin()
	if !ok {
		return writeEnvelope(out, 1, envelope{
			Schema:  schemaVersion,
			Code:    codeBuildBad,
			Message: msgCoreBuildBad,
		})
	}
	current, err := core.Inspect(binPath, core.Pin{Version: pin.Version, SHA256: pin.SHA256})
	if err != nil {
		code, msg := codeCoreUnavailable, msgCoreUnavailable
		if errors.Is(err, core.ErrInvalidPin) {
			code, msg = codeBuildBad, msgCoreBuildBad
		}
		return writeEnvelope(out, 1, envelope{
			Schema:  schemaVersion,
			Code:    code,
			Message: msg,
		})
	}
	return writeEnvelope(out, 0, envelope{
		Schema:  schemaVersion,
		OK:      true,
		Code:    codeCoreOK,
		Message: msgCoreOK,
		Data: coreData{
			Builtin: coreBuiltin{Version: pin.Version, SHA256: pin.SHA256},
			Current: current,
		},
	})
}

// runAutostartStatus 经 internal/autostart 读取开机自启动偏好，写
// studio autostart status 的信封：
//   - 任何读取失败（base 无效、状态非普通文件、内容损坏、读取失败）：
//     autostart.unavailable
//   - 成功（含状态文件缺失视为默认关）：autostart.status，data = {enabled}
//
// 仅读固定状态文件，不实际启停服务；失败一律 exit 1、data null、固定中文
// 文案，不回显 base 路径或原始错误。base 由内部分发传入，生产恒为固定
// 常量 autostartBasePath。
func runAutostartStatus(out io.Writer, base string) int {
	enabled, err := autostart.Enabled(base)
	if err != nil {
		return writeAutostartUnavailable(out)
	}
	return writeEnvelope(out, 0, envelope{
		Schema:  schemaVersion,
		OK:      true,
		Code:    codeAutostartStatusOK,
		Message: msgAutostartStatusOK,
		Data:    autostartData{Enabled: enabled},
	})
}

// runAutostartSet 经 internal/autostart 写入开机自启动偏好并回读确认，写
// studio autostart set on|off 的信封：
//   - 写入失败（base 无效、状态非普通文件、写入/删除失败）或写入后回读
//     不一致：autostart.unavailable
//   - 成功：autostart.set，data = {enabled}（为写入后的实际状态）
//
// 仅写固定状态文件，不实际启停服务；on/off 已由分发严格校验（仅此二字面
// 量，其他一律 cli.usage exit 2 且不写任何文件）。失败一律 exit 1、
// data null、固定中文文案，不回显 base 路径或原始错误。base 由内部分发
// 传入，生产恒为固定常量 autostartBasePath。
func runAutostartSet(out io.Writer, base string, on bool) int {
	if err := autostart.Set(base, on); err != nil {
		return writeAutostartUnavailable(out)
	}
	enabled, err := autostart.Enabled(base)
	if err != nil || enabled != on {
		return writeAutostartUnavailable(out)
	}
	return writeEnvelope(out, 0, envelope{
		Schema:  schemaVersion,
		OK:      true,
		Code:    codeAutostartSetOK,
		Message: msgAutostartSetOK,
		Data:    autostartData{Enabled: enabled},
	})
}

// writeAutostartUnavailable 输出 autostart.unavailable 的固定脱敏错误信封
// （exit 1、data null、固定中文文案）。
func writeAutostartUnavailable(out io.Writer) int {
	return writeEnvelope(out, 1, envelope{
		Schema:  schemaVersion,
		Code:    codeAutostartUnavailable,
		Message: msgAutostartUnavailable,
	})
}

// corePinVersionRe 约束注入 pin 的 version 形态：
// 数字.数字.数字[-alpha.N|-beta.N]-reF1nd[.N]（构建注入前已去前导 v），
// 与 build/build-cli.py 的 PIN_VERSION_RE 去前导 v 后一致。
var corePinVersionRe = regexp.MustCompile(
	`^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta)\.[0-9]+)?-reF1nd(\.[0-9]+)?$`)

// corePinPayload 是 corePin 解码后的 JSON 载荷形态。
type corePinPayload struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

// parseCorePin 解码并校验注入的 corePin：
// 必须是原始无填充 URL-safe base64（base64.RawURLEncoding）包裹的合法 JSON
// {version,sha256}，且 version 形态匹配 corePinVersionRe；SHA256 形态交由
// core.Inspect 校验（非法时返回 core.ErrInvalidPin，上层归类 build.invalid）。
// 未注入或非法时判定无效，不得伪称内置核心清单。
func parseCorePin() (corePinPayload, bool) {
	var p corePinPayload
	if strings.TrimSpace(corePin) == "" {
		return p, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(corePin)
	if err != nil {
		return p, false
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return p, false
	}
	if !corePinVersionRe.MatchString(p.Version) {
		return p, false
	}
	return p, true
}

// runSnapshotCommand 以给定上下文执行固定协议的 snapshot 视图：
// /system/bin/sh <script> snapshot，环境仅 PATH=/system/bin，不拼 shell、
// 不接受参数或环境覆盖；stderr 保持 nil 即按 exec 语义写入 /dev/null（丢弃）。
// script 参数仅供 Go 包内测试注入临时脚本路径，生产调用固定常量
// serviceControlScript，运行期不可被任何外部输入改写。
//
// 超时时 CommandContext 只杀掉直接子进程，Run 对被杀进程通常返回
// *exec.ExitError（signal: killed）而非上下文错误，且继承了 stdout 管道的
// 后代进程会令 Run 继续等待输出关闭。因此设置 WaitDelay 限制等待时长，
// 并在 Run 返回后优先以 ctx.Err() 判定超时：超时一律返回 ctx.Err()
// （context.DeadlineExceeded），确保上层能归类为 service.timeout。
func runSnapshotCommand(ctx context.Context, script string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, serviceControlShell, script, serviceControlView)
	cmd.Env = []string{serviceControlEnv}
	cmd.WaitDelay = serviceWaitDelay
	var buf bytes.Buffer
	cmd.Stdout = &buf
	if err := cmd.Run(); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, err
	}
	return buf.Bytes(), nil
}

// readServiceSnapshot 是生产读取器：以 10 秒超时经 runSnapshotCommand
// 调用一次固定协议
// /system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/service-control.sh
// snapshot，超时返回 context.DeadlineExceeded，由 runServiceStatus 归类为
// service.timeout。
func readServiceSnapshot() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), serviceReadTimeout)
	defer cancel()
	return runSnapshotCommand(ctx, serviceControlScript)
}

// parseBuildInfo 解码并校验注入的 buildInfo：
// 必须是原始无填充 URL-safe base64（base64.RawURLEncoding）包裹的合法 JSON，
// 且 version、codename 非空白、versionCode 为正整数，否则判定无效。
func parseBuildInfo() (versionData, bool) {
	var d versionData
	if strings.TrimSpace(buildInfo) == "" {
		return d, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(buildInfo)
	if err != nil {
		return d, false
	}
	if err := json.Unmarshal(raw, &d); err != nil {
		return d, false
	}
	if strings.TrimSpace(d.Version) == "" || d.VersionCode <= 0 || strings.TrimSpace(d.Codename) == "" {
		return d, false
	}
	return d, true
}

// writeEnvelope 将信封序列化为单行 JSON（末尾换行）写入 out；
// 序列化或写出失败（输出流错误）时返回 1，否则返回 exit。
func writeEnvelope(out io.Writer, exit int, env envelope) int {
	line, err := json.Marshal(env)
	if err != nil {
		return 1
	}
	if _, err := fmt.Fprintln(out, string(line)); err != nil {
		return 1
	}
	return exit
}

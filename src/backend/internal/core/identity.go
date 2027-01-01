// Package core 校验本地二进制的构建身份。
// 约束：仅 Go 标准库；Pin 由外部注入（后续从构建清单获得），不硬编码哈希；
// Inspect 只读取本地普通文件做流式 SHA-256，不执行、不修改文件、不联网；
// 错误文案固定，不泄露路径等原文。
package core

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"strings"
	"unicode"
)

// Pin 是外部传入的构建身份：版本号与期望的 SHA-256（64 位小写十六进制）。
type Pin struct {
	Version string
	SHA256  string
}

// Identity 的 state 取值。
const (
	StateMissing = "missing" // 路径不存在
	StateUnknown = "unknown" // 存在但哈希与 pin 不匹配，仅带实测 sha256
	StateBuiltin = "builtin" // 实测哈希与 pin 匹配，带版本与哈希
)

// Identity 是 Inspect 的安全投影：state 必有，version 与 sha256 按需省略。
type Identity struct {
	State   string `json:"state"`
	Version string `json:"version,omitempty"`
	SHA256  string `json:"sha256,omitempty"`
}

// 固定错误文案（不含路径等输入内容）。
var (
	// ErrInvalidPin 表示 pin 非法：版本空白或哈希不是 64 位小写十六进制。
	ErrInvalidPin = errors.New("identity: pin 无效")
	// ErrUnsafeFile 表示目标不是普通文件：符号链接（含断链）、目录或特殊文件。
	ErrUnsafeFile = errors.New("identity: 目标不是普通文件")
	// ErrReadFailed 表示打开、读取失败或读取期间文件发生变化。
	ErrReadFailed = errors.New("identity: 读取或校验文件失败")
)

// isLowerHex 判断 s 是否恰为 64 位小写十六进制。
func isLowerHex(s string) bool {
	if len(s) != sha256.Size*2 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// validPin 校验 pin：版本非空白（且不含任何 Unicode 空白字符）、
// SHA256 为 64 位小写十六进制。
func validPin(p Pin) bool {
	return p.Version != "" &&
		strings.IndexFunc(p.Version, unicode.IsSpace) < 0 &&
		isLowerHex(p.SHA256)
}

// verifySameRegular 复核 path 当前仍指向 info 记录的同一普通文件：
// 重新 Lstat 须为普通文件，且与 info 同一文件（Dev/Ino）、大小与修改时间一致。
// 任何不符（含 Lstat 失败，例如被 rename 覆盖或删除）都视为已变化，返回 false。
func verifySameRegular(path string, info os.FileInfo) bool {
	fi2, err := os.Lstat(path)
	return err == nil &&
		fi2.Mode().IsRegular() &&
		os.SameFile(info, fi2) &&
		fi2.Size() == info.Size() &&
		fi2.ModTime().Equal(info.ModTime())
}

// Inspect 对照 pin 识别 path 指向的本地二进制：
// 先校验 pin；再 Lstat 拒绝符号链接（含断链）、目录与特殊文件；
// 缺失返回 state=missing；随后以只读方式打开并核对仍是同一普通文件，
// 流式计算 SHA-256（不整读入内存），与 pin 匹配返回 state=builtin，
// 否则 state=unknown。打开、读取失败或读取期间文件变化返回固定错误。
func Inspect(path string, builtin Pin) (Identity, error) {
	if !validPin(builtin) {
		return Identity{}, ErrInvalidPin
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Identity{State: StateMissing}, nil
		}
		return Identity{}, ErrReadFailed
	}
	if !info.Mode().IsRegular() {
		return Identity{}, ErrUnsafeFile
	}

	f, err := os.Open(path)
	if err != nil {
		return Identity{}, ErrReadFailed
	}
	defer f.Close()

	// 打开后核对：仍是普通文件，且与 Lstat 看到的是同一个文件，
	// 防止 Lstat 与 Open 之间路径被替换成链接或其他类型。
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() ||
		!os.SameFile(info, fi) {
		return Identity{}, ErrReadFailed
	}

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return Identity{}, ErrReadFailed
	}
	sum := hex.EncodeToString(h.Sum(nil))

	// 读取结束后以路径重新 Lstat 复核：path 仍指向刚哈希过的同一普通文件，
	// 防止读取期间被原子 rename 换成其他文件（旧 fd 的 Stat 看不到换核）。
	if !verifySameRegular(path, fi) {
		return Identity{}, ErrReadFailed
	}

	if sum == builtin.SHA256 {
		return Identity{State: StateBuiltin, Version: builtin.Version, SHA256: sum}, nil
	}
	return Identity{State: StateUnknown, SHA256: sum}, nil
}

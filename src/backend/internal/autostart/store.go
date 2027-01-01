// Package autostart 存取模块级的开机自启动偏好。
// 约束：仅 Go 标准库；base 为调用方提供的已存在受信任用户数据根，
// 本包拒绝根本身为符号链接或非目录；只读写 base 下固定文件
// studio-autostart，不涉及实际启停服务；错误文案固定，不含路径等原文。
package autostart

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

// 状态文件名与启用状态下的精确内容（仅此内容视为启用）。
const (
	stateName    = "studio-autostart"
	stateEnabled = "1\n"
)

// 固定错误文案（不含路径等输入内容）。
var (
	// ErrInvalidBase 表示 base 无效：不存在、是符号链接或不是目录。
	ErrInvalidBase = errors.New("autostart: base 无效")
	// ErrUnsafeState 表示状态不是普通文件：符号链接（含断链）、目录或特殊文件。
	ErrUnsafeState = errors.New("autostart: 状态不是普通文件")
	// ErrCorruptState 表示状态文件存在但内容不是精确的启用标记。
	ErrCorruptState = errors.New("autostart: 状态内容损坏")
	// ErrReadState 表示状态文件 Lstat 或读取失败。
	ErrReadState = errors.New("autostart: 读取状态失败")
	// ErrWriteState 表示写入状态失败：临时文件创建、写入、关闭或原子替换失败。
	ErrWriteState = errors.New("autostart: 写入状态失败")
	// ErrRemoveState 表示删除状态文件失败。
	ErrRemoveState = errors.New("autostart: 删除状态失败")
	// ErrUpdateGuard 表示无法安全获取写入许可，或安装尚未结束。
	ErrUpdateGuard = errors.New("autostart: 暂不可修改状态")
)

// statePath 返回 base 下固定状态文件的路径。
func statePath(base string) string {
	return filepath.Join(base, stateName)
}

// validBase 校验 base：Lstat 不跟随链接，必须存在、
// 不是符号链接且是目录，否则视为无效。
func validBase(base string) error {
	info, err := os.Lstat(base)
	if err != nil || !info.Mode().IsDir() {
		return ErrInvalidBase
	}
	return nil
}

// Enabled 读取开机自启动偏好：状态文件缺失时为默认 false、无错误；
// 仅当状态文件是普通文件且内容精确为 "1\n" 时视为启用；
// 符号链接、非普通文件或内容损坏均拒绝，返回 false 与固定错误。
func Enabled(base string) (bool, error) {
	if err := validBase(base); err != nil {
		return false, err
	}
	path := statePath(base)
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, ErrReadState
	}
	if !info.Mode().IsRegular() {
		return false, ErrUnsafeState
	}
	f, err := os.Open(path)
	if err != nil {
		return false, ErrReadState
	}
	defer f.Close()
	// 打开后核对：仍是同一普通文件，防止 Lstat 与 Open 之间路径被替换。
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || !os.SameFile(info, fi) {
		return false, ErrUnsafeState
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return false, ErrReadState
	}
	if string(data) != stateEnabled {
		return false, ErrCorruptState
	}
	return true, nil
}

// Set 写入开机自启动偏好，不涉及实际启停。
// 开：先 Lstat 状态文件，仅缺失或普通文件才允许替换（非普通返回
// ErrUnsafeState，其他检查错误拒绝），再在 base 同目录用 CreateTemp
// （0600）完整写入、关闭后原子 Rename 到状态文件，
// 任何失败都会清理临时文件；
// 关：仅删除普通状态文件，缺失视为幂等成功；
// 状态为符号链接或非普通文件时拒绝操作。
// 全程持有 base 目录共享锁，与升级排他锁互斥；安装 journal 存在时拒绝。
func Set(base string, on bool) error {
	if err := validBase(base); err != nil {
		return err
	}
	f, err := os.Open(base)
	if err != nil {
		return ErrUpdateGuard
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_SH|syscall.LOCK_NB); err != nil {
		return ErrUpdateGuard
	}
	// Close 释放锁；锁内核对路径仍指向已锁定的同一真实目录。
	opened, err := f.Stat()
	if err != nil || !opened.IsDir() {
		return ErrUpdateGuard
	}
	current, err := os.Lstat(base)
	if err != nil || !current.IsDir() || !os.SameFile(opened, current) {
		return ErrUpdateGuard
	}
	if _, err := os.Lstat(filepath.Clean(base) + ".install-lock"); !errors.Is(err, os.ErrNotExist) {
		return ErrUpdateGuard
	}
	if on {
		return enable(base)
	}
	return disable(statePath(base))
}

// enable 原子写入启用状态：先 Lstat 确认目标缺失或为普通文件，
// 防止 Rename 直接替换既有的符号链接或 FIFO 等非普通条目；
// 临时文件与目标同在 base 下，Rename 保证读端要么看到旧状态、
// 要么看到完整新状态。
func enable(base string) error {
	info, err := os.Lstat(statePath(base))
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return ErrReadState
		}
	} else if !info.Mode().IsRegular() {
		return ErrUnsafeState
	}
	f, err := os.CreateTemp(base, "."+stateName+".tmp-*")
	if err != nil {
		return ErrWriteState
	}
	tmp := f.Name()
	done := false
	defer func() {
		if !done {
			os.Remove(tmp)
		}
	}()
	if _, err := f.WriteString(stateEnabled); err != nil {
		f.Close()
		return ErrWriteState
	}
	if err := f.Close(); err != nil {
		return ErrWriteState
	}
	if err := os.Rename(tmp, statePath(base)); err != nil {
		return ErrWriteState
	}
	done = true
	return nil
}

// disable 删除状态文件：缺失幂等成功；非普通文件或符号链接不得操作。
func disable(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return ErrRemoveState
	}
	if !info.Mode().IsRegular() {
		return ErrUnsafeState
	}
	if err := os.Remove(path); err != nil {
		return ErrRemoveState
	}
	return nil
}

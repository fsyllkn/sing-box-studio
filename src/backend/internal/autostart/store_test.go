package autostart

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// mustWriteFile 在测试目录写入辅助文件，失败即终止。
func mustWriteFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("写入辅助文件 %s 失败: %v", filepath.Base(path), err)
	}
}

// readState 直接读取状态文件内容，失败即终止。
func readState(t *testing.T, base string) string {
	t.Helper()
	data, err := os.ReadFile(statePath(base))
	if err != nil {
		t.Fatalf("读取状态文件失败: %v", err)
	}
	return string(data)
}

// stateInfo 返回状态文件的 Lstat 结果，失败即终止。
func stateInfo(t *testing.T, base string) os.FileInfo {
	t.Helper()
	info, err := os.Lstat(statePath(base))
	if err != nil {
		t.Fatalf("Lstat 状态文件失败: %v", err)
	}
	return info
}

// entryNames 返回目录下全部条目名，失败即终止。
func entryNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir %s 失败: %v", dir, err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

// TestEnabledDefault 覆盖默认路径：base 下状态文件缺失时返回 false、nil。
func TestEnabledDefault(t *testing.T) {
	base := t.TempDir()
	got, err := Enabled(base)
	if err != nil {
		t.Fatalf("缺失状态时报错: %v", err)
	}
	if got {
		t.Fatalf("缺失状态应返回 false")
	}
}

func TestSetUpgradeExclusiveLock(t *testing.T) {
	for _, initial := range []bool{false, true} {
		t.Run(map[bool]string{false: "disabled", true: "enabled"}[initial], func(t *testing.T) {
			base := filepath.Join(t.TempDir(), "base")
			if err := os.Mkdir(base, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := Set(base, initial); err != nil {
				t.Fatal(err)
			}
			lock, err := os.Open(base)
			if err != nil {
				t.Fatal(err)
			}
			defer lock.Close()
			if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
				t.Fatal(err)
			}
			for _, on := range []bool{false, true} {
				if err := Set(base, on); !errors.Is(err, ErrUpdateGuard) {
					t.Fatalf("排他锁内 Set(%v) = %v", on, err)
				}
				if got, err := Enabled(base); err != nil || got != initial {
					t.Fatalf("排他锁内读取 = (%v, %v), want %v", got, err, initial)
				}
			}
			if err := lock.Close(); err != nil {
				t.Fatal(err)
			}
			if err := Set(base, !initial); err != nil {
				t.Fatalf("释放排他锁后写入失败: %v", err)
			}
			if got, err := Enabled(base); err != nil || got != !initial {
				t.Fatalf("释放锁后读取 = (%v, %v)", got, err)
			}
		})
	}
}

func TestSetInstallJournalRefusesAndPreservesState(t *testing.T) {
	for _, kind := range []string{"directory", "file", "dangling-symlink"} {
		for _, initial := range []bool{false, true} {
			name := kind + map[bool]string{false: "/disabled", true: "/enabled"}[initial]
			t.Run(name, func(t *testing.T) {
				base := filepath.Join(t.TempDir(), "base")
				if err := os.Mkdir(base, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := Set(base, initial); err != nil {
					t.Fatal(err)
				}
				journal := base + ".install-lock"
				switch kind {
				case "directory":
					if err := os.Mkdir(journal, 0o700); err != nil {
						t.Fatal(err)
					}
					mustWriteFile(t, filepath.Join(journal, "sentinel"), "keep")
				case "file":
					mustWriteFile(t, journal, "keep")
				case "dangling-symlink":
					if err := os.Symlink("missing-target", journal); err != nil {
						t.Fatal(err)
					}
				}
				before, err := os.Lstat(journal)
				if err != nil {
					t.Fatal(err)
				}
				for _, on := range []bool{false, true} {
					// 带尾分隔符仍须检查同一个相邻 journal。
					if err := Set(base+string(os.PathSeparator), on); !errors.Is(err, ErrUpdateGuard) {
						t.Fatalf("journal 存在时 Set(%v) = %v", on, err)
					}
					if got, err := Enabled(base); err != nil || got != initial {
						t.Fatalf("拒绝后读取 = (%v, %v), want %v", got, err, initial)
					}
					if initial && readState(t, base) != stateEnabled {
						t.Fatal("原启用内容被改变")
					}
					if !initial {
						if _, err := os.Lstat(statePath(base)); !errors.Is(err, os.ErrNotExist) {
							t.Fatalf("原缺失状态被改变: %v", err)
						}
					}
				}
				after, err := os.Lstat(journal)
				if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() {
					t.Fatalf("journal 被改变: %v", err)
				}
				switch kind {
				case "directory", "file":
					path := journal
					if kind == "directory" {
						path = filepath.Join(journal, "sentinel")
					}
					if data, err := os.ReadFile(path); err != nil || string(data) != "keep" {
						t.Fatalf("journal 内容被改变: %v", err)
					}
				case "dangling-symlink":
					if target, err := os.Readlink(journal); err != nil || target != "missing-target" {
						t.Fatalf("journal 链接被改变: %v", err)
					}
				}
			})
		}
	}
}

// TestSetRoundTrip 覆盖往返：开 → 启用且内容精确 "1\n"，关 → 缺失且默认 false。
func TestSetRoundTrip(t *testing.T) {
	base := t.TempDir()
	if err := Set(base, true); err != nil {
		t.Fatalf("Set(true) 失败: %v", err)
	}
	got, err := Enabled(base)
	if err != nil || !got {
		t.Fatalf("Set(true) 后 Enabled = (%v, %v)，want (true, nil)", got, err)
	}
	if content := readState(t, base); content != "1\n" {
		t.Fatalf("状态内容 = %q, want %q", content, "1\n")
	}
	if err := Set(base, false); err != nil {
		t.Fatalf("Set(false) 失败: %v", err)
	}
	got, err = Enabled(base)
	if err != nil || got {
		t.Fatalf("Set(false) 后 Enabled = (%v, %v)，want (false, nil)", got, err)
	}
	if _, err := os.Lstat(statePath(base)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Set(false) 后状态文件应缺失，got %v", err)
	}
	if names := entryNames(t, base); len(names) != 0 {
		t.Fatalf("往返后 base 应无残留，got %v", names)
	}
}

// TestEnablePermissions 覆盖权限：写入的状态文件须为 0600 的普通文件。
func TestEnablePermissions(t *testing.T) {
	base := t.TempDir()
	if err := Set(base, true); err != nil {
		t.Fatalf("Set(true) 失败: %v", err)
	}
	info := stateInfo(t, base)
	if !info.Mode().IsRegular() {
		t.Fatalf("状态文件应为普通文件，mode = %v", info.Mode())
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("状态文件权限 = %o, want 600", perm)
	}
}

// TestEnabledCorrupt 覆盖损坏：普通文件内容非精确 "1\n" 一律拒绝。
func TestEnabledCorrupt(t *testing.T) {
	tests := []struct {
		name    string
		content string
	}{
		{"空文件", ""},
		{"仅 1", "1"},
		{"仅换行", "\n"},
		{"零", "0\n"},
		{"双 1", "11\n"},
		{"多尾换行", "1\n\n"},
		{"回车换行", "1\r\n"},
		{"前导空格", " 1\n"},
		{"单词", "true\n"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			base := t.TempDir()
			mustWriteFile(t, statePath(base), tt.content)
			got, err := Enabled(base)
			if got {
				t.Fatalf("内容 %q 不应启用", tt.content)
			}
			if !errors.Is(err, ErrCorruptState) {
				t.Fatalf("内容 %q 应报 ErrCorruptState，got %v", tt.content, err)
			}
		})
	}
}

// TestSymlinkState 覆盖链接：状态为符号链接时读取、写关与写开都拒绝，
// 且不动链接及其目标。
func TestSymlinkState(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "target.txt")
	// 目标内容本身合法，但经链接也必须拒绝。
	mustWriteFile(t, target, "1\n")
	link := statePath(base)
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("创建符号链接失败: %v", err)
	}
	got, err := Enabled(base)
	if got {
		t.Fatalf("符号链接状态不应启用")
	}
	if !errors.Is(err, ErrUnsafeState) {
		t.Fatalf("Enabled 应报 ErrUnsafeState，got %v", err)
	}
	if err := Set(base, false); !errors.Is(err, ErrUnsafeState) {
		t.Fatalf("Set(false) 对链接应报 ErrUnsafeState，got %v", err)
	}
	if err := Set(base, true); !errors.Is(err, ErrUnsafeState) {
		t.Fatalf("Set(true) 对链接应报 ErrUnsafeState，got %v", err)
	}
	if _, err := os.Lstat(link); err != nil {
		t.Fatalf("链接不应被删除或被替换: %v", err)
	}
	if content, err := os.ReadFile(target); err != nil || string(content) != "1\n" {
		t.Fatalf("链接目标不应被改动 = (%q, %v)", string(content), err)
	}
	if names := entryNames(t, base); len(names) != 2 {
		t.Fatalf("写开拒绝后 base 应仍仅含链接与目标，got %v", names)
	}
}

// TestDirectoryState 覆盖目录：状态为目录时读取、写关、写开全部拒绝
// （写开在创建临时文件前即拒绝），目录保留且无临时文件残留。
func TestDirectoryState(t *testing.T) {
	base := t.TempDir()
	if err := os.Mkdir(statePath(base), 0o700); err != nil {
		t.Fatalf("创建目录状态失败: %v", err)
	}
	got, err := Enabled(base)
	if got {
		t.Fatalf("目录状态不应启用")
	}
	if !errors.Is(err, ErrUnsafeState) {
		t.Fatalf("Enabled 应报 ErrUnsafeState，got %v", err)
	}
	if err := Set(base, false); !errors.Is(err, ErrUnsafeState) {
		t.Fatalf("Set(false) 对目录应报 ErrUnsafeState，got %v", err)
	}
	if info, err := os.Lstat(statePath(base)); err != nil || !info.IsDir() {
		t.Fatalf("目录状态应保留 = (%v, %v)", info, err)
	}
	if err := Set(base, true); !errors.Is(err, ErrUnsafeState) {
		t.Fatalf("Set(true) 对目录应报 ErrUnsafeState，got %v", err)
	}
	if info, err := os.Lstat(statePath(base)); err != nil || !info.IsDir() {
		t.Fatalf("Set(true) 拒绝后目录应保留 = (%v, %v)", info, err)
	}
	if names := entryNames(t, base); len(names) != 1 || names[0] != stateName {
		t.Fatalf("写开拒绝后不应有临时文件残留，got %v", names)
	}
}

// TestIdempotent 覆盖幂等：对缺失状态重复写关、对已有状态重复写开均成功且无残留。
func TestIdempotent(t *testing.T) {
	base := t.TempDir()
	for i := 0; i < 2; i++ {
		if err := Set(base, false); err != nil {
			t.Fatalf("第 %d 次 Set(false) 失败: %v", i+1, err)
		}
	}
	if names := entryNames(t, base); len(names) != 0 {
		t.Fatalf("重复写关后 base 应为空，got %v", names)
	}
	for i := 0; i < 2; i++ {
		if err := Set(base, true); err != nil {
			t.Fatalf("第 %d 次 Set(true) 失败: %v", i+1, err)
		}
		got, err := Enabled(base)
		if err != nil || !got {
			t.Fatalf("第 %d 次写开后 Enabled = (%v, %v)", i+1, got, err)
		}
		if content := readState(t, base); content != "1\n" {
			t.Fatalf("第 %d 次写开后内容 = %q", i+1, content)
		}
		if names := entryNames(t, base); len(names) != 1 || names[0] != stateName {
			t.Fatalf("第 %d 次写开后 base 应仅含状态文件，got %v", i+1, names)
		}
	}
}

// TestNeighborUntouched 覆盖不改旁文件：启停往返不影响 base 下其他文件。
func TestNeighborUntouched(t *testing.T) {
	base := t.TempDir()
	neighbor := filepath.Join(base, "keep.txt")
	const wantContent = "keep\n"
	mustWriteFile(t, neighbor, wantContent)
	wantInfo, err := os.Lstat(neighbor)
	if err != nil {
		t.Fatalf("Lstat 旁文件失败: %v", err)
	}
	if err := Set(base, true); err != nil {
		t.Fatalf("Set(true) 失败: %v", err)
	}
	if _, err := Enabled(base); err != nil {
		t.Fatalf("Enabled 失败: %v", err)
	}
	if err := Set(base, false); err != nil {
		t.Fatalf("Set(false) 失败: %v", err)
	}
	gotInfo, err := os.Lstat(neighbor)
	if err != nil {
		t.Fatalf("旁文件应仍存在: %v", err)
	}
	if content, err := os.ReadFile(neighbor); err != nil || string(content) != wantContent {
		t.Fatalf("旁文件内容被改动 = (%q, %v)", string(content), err)
	}
	if !os.SameFile(wantInfo, gotInfo) || gotInfo.Mode() != wantInfo.Mode() {
		t.Fatalf("旁文件元数据被改动: mode %v → %v", wantInfo.Mode(), gotInfo.Mode())
	}
	names := entryNames(t, base)
	if len(names) != 1 || names[0] != "keep.txt" {
		t.Fatalf("启停往返后 base 应仅剩旁文件，got %v", names)
	}
}

// TestBaseInvalid 覆盖 base 校验：缺失、普通文件、指向目录的符号链接均拒绝，
// 且符号链接 base 不在其目标内产生任何文件。
func TestBaseInvalid(t *testing.T) {
	t.Run("缺失", func(t *testing.T) {
		base := filepath.Join(t.TempDir(), "missing")
		if _, err := Enabled(base); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Enabled 对缺失 base 应报 ErrInvalidBase，got %v", err)
		}
		if err := Set(base, true); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Set(true) 对缺失 base 应报 ErrInvalidBase，got %v", err)
		}
		if err := Set(base, false); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Set(false) 对缺失 base 应报 ErrInvalidBase，got %v", err)
		}
	})
	t.Run("普通文件", func(t *testing.T) {
		base := filepath.Join(t.TempDir(), "file-base")
		mustWriteFile(t, base, "not a dir")
		if _, err := Enabled(base); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Enabled 对文件 base 应报 ErrInvalidBase，got %v", err)
		}
		if err := Set(base, true); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Set(true) 对文件 base 应报 ErrInvalidBase，got %v", err)
		}
		if err := Set(base, false); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Set(false) 对文件 base 应报 ErrInvalidBase，got %v", err)
		}
	})
	t.Run("指向目录的符号链接", func(t *testing.T) {
		real := t.TempDir()
		root := t.TempDir()
		base := filepath.Join(root, "link-base")
		if err := os.Symlink(real, base); err != nil {
			t.Fatalf("创建符号链接失败: %v", err)
		}
		if _, err := Enabled(base); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Enabled 对链接 base 应报 ErrInvalidBase，got %v", err)
		}
		if err := Set(base, true); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Set(true) 对链接 base 应报 ErrInvalidBase，got %v", err)
		}
		if err := Set(base, false); !errors.Is(err, ErrInvalidBase) {
			t.Fatalf("Set(false) 对链接 base 应报 ErrInvalidBase，got %v", err)
		}
		if names := entryNames(t, real); len(names) != 0 {
			t.Fatalf("链接 base 不应在目标内产生文件，got %v", names)
		}
	})
}

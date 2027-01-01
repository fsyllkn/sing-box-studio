package core

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// writeBin 在临时目录写入一个小的普通文件并返回其路径。
func writeBin(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "sing-box")
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatalf("写入测试文件失败: %v", err)
	}
	return path
}

// sumHex 计算 content 的 SHA-256 并返回 64 位小写十六进制。
func sumHex(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

// TestInspectMatch 匹配路径：实测哈希等于 pin，返回 builtin 并带版本与哈希。
func TestInspectMatch(t *testing.T) {
	path := writeBin(t, "fake sing-box payload")
	pin := Pin{Version: "1.11.0", SHA256: sumHex("fake sing-box payload")}
	got, err := Inspect(path, pin)
	if err != nil {
		t.Fatalf("期望成功，得到错误: %v", err)
	}
	want := Identity{State: StateBuiltin, Version: "1.11.0", SHA256: pin.SHA256}
	if got != want {
		t.Fatalf("结果不符: got %+v, want %+v", got, want)
	}
}

// TestInspectUnknown 未知哈希路径：state=unknown，仅带实测 sha256，不带版本。
func TestInspectUnknown(t *testing.T) {
	path := writeBin(t, "another payload")
	pin := Pin{Version: "1.11.0", SHA256: sumHex("different payload")}
	got, err := Inspect(path, pin)
	if err != nil {
		t.Fatalf("期望成功，得到错误: %v", err)
	}
	want := Identity{State: StateUnknown, SHA256: sumHex("another payload")}
	if got != want {
		t.Fatalf("结果不符: got %+v, want %+v", got, want)
	}
}

// TestInspectMissing 缺失路径：文件不存在时返回 state=missing，无错误。
func TestInspectMissing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "not-exist")
	got, err := Inspect(path, Pin{Version: "1.11.0", SHA256: sumHex("x")})
	if err != nil {
		t.Fatalf("期望成功，得到错误: %v", err)
	}
	if got != (Identity{State: StateMissing}) {
		t.Fatalf("结果不符: got %+v, want state=missing", got)
	}
}

// TestInspectUnsafeTarget 非普通文件一律拒绝：目录、指向普通文件的链接、断链。
func TestInspectUnsafeTarget(t *testing.T) {
	dir := t.TempDir()
	target := writeBin(t, "target payload")
	broken := filepath.Join(dir, "broken-link")
	if err := os.Symlink(filepath.Join(dir, "no-such-file"), broken); err != nil {
		t.Fatalf("创建断链失败: %v", err)
	}
	link := filepath.Join(dir, "good-link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("创建链接失败: %v", err)
	}

	tests := []struct {
		name string
		path string
	}{
		{name: "目录", path: dir},
		{name: "指向普通文件的符号链接", path: link},
		{name: "断链", path: broken},
	}
	pin := Pin{Version: "1.11.0", SHA256: sumHex("target payload")}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Inspect(tt.path, pin)
			if !errors.Is(err, ErrUnsafeFile) {
				t.Fatalf("期望 ErrUnsafeFile，得到 err=%v got=%+v", err, got)
			}
			if got != (Identity{}) {
				t.Fatalf("失败时应返回零值 Identity，得到 %+v", got)
			}
		})
	}
}

// TestInspectBadPin 非法 pin：版本空白、版本含空白、哈希长度不符、
// 哈希含非十六进制字符、哈希含大写，一律返回 ErrInvalidPin。
func TestInspectBadPin(t *testing.T) {
	path := writeBin(t, "payload")
	goodSum := sumHex("payload")
	badSum := sumHex("other")
	tests := []struct {
		name string
		pin  Pin
	}{
		{name: "版本为空", pin: Pin{SHA256: goodSum}},
		{name: "版本仅空白", pin: Pin{Version: "  \t ", SHA256: goodSum}},
		{name: "版本含内部空白", pin: Pin{Version: "1.11 0", SHA256: goodSum}},
		{name: "版本含Unicode空白NBSP", pin: Pin{Version: "1.11\u00A00", SHA256: goodSum}},
		{name: "版本含全角空格", pin: Pin{Version: "1.11\u30000", SHA256: goodSum}},
		{name: "版本含Unicode行分隔符", pin: Pin{Version: "1.11\u20280", SHA256: goodSum}},
		{name: "哈希为空", pin: Pin{Version: "1.11.0"}},
		{name: "哈希过短", pin: Pin{Version: "1.11.0", SHA256: "abc123"}},
		{name: "哈希过长", pin: Pin{Version: "1.11.0", SHA256: goodSum + "aa"}},
		{name: "哈希含非十六进制字符", pin: Pin{Version: "1.11.0", SHA256: "zz" + goodSum[2:]}},
		{name: "哈希为大写", pin: Pin{Version: "1.11.0", SHA256: upperHex(badSum)}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Inspect(path, tt.pin)
			if !errors.Is(err, ErrInvalidPin) {
				t.Fatalf("期望 ErrInvalidPin，得到 err=%v got=%+v", err, got)
			}
			if got != (Identity{}) {
				t.Fatalf("失败时应返回零值 Identity，得到 %+v", got)
			}
		})
	}
}

// TestVerifySameRegularRenameSwap 复核函数必须拒绝原子 rename 换核：
// 同尺寸、同 mtime 的另一个文件 rename 覆盖后，旧 info 复核必失败；
// 无并发时序依赖，也不依赖大小或 mtime 差异，仅凭 SameFile 判别。
func TestVerifySameRegularRenameSwap(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "target")
	if err := os.WriteFile(path, []byte("payload-a"), 0o755); err != nil {
		t.Fatalf("写入目标失败: %v", err)
	}
	mtime := time.Date(2024, 1, 2, 3, 4, 5, 0, time.UTC)
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatalf("设置 mtime 失败: %v", err)
	}
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("Lstat 失败: %v", err)
	}

	// 复核前路径未被换过，应通过。
	if !verifySameRegular(path, info) {
		t.Fatal("未变化时复核应通过")
	}

	// 构造同尺寸、同 mtime 的替换文件并原子 rename 覆盖。
	other := filepath.Join(dir, "replacement")
	if err := os.WriteFile(other, []byte("payload-b"), 0o755); err != nil {
		t.Fatalf("写入替换文件失败: %v", err)
	}
	if err := os.Chtimes(other, mtime, mtime); err != nil {
		t.Fatalf("设置替换文件 mtime 失败: %v", err)
	}
	if err := os.Rename(other, path); err != nil {
		t.Fatalf("rename 覆盖失败: %v", err)
	}

	if verifySameRegular(path, info) {
		t.Fatal("rename 换核后复核应失败")
	}
}

// TestVerifySameRegularRejectsOtherChanges 复核函数对原地改写、
// 删除与替换为链接同样拒绝。
func TestVerifySameRegularRejectsOtherChanges(t *testing.T) {
	dir := t.TempDir()

	path := filepath.Join(dir, "target")
	if err := os.WriteFile(path, []byte("payload-a"), 0o755); err != nil {
		t.Fatalf("写入目标失败: %v", err)
	}
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("Lstat 失败: %v", err)
	}

	// 原地追加改写：同 inode、大小变化，mtime 刻意还原以证明靠大小也能识别。
	if err := os.WriteFile(path, []byte("payload-a-longer"), 0o755); err != nil {
		t.Fatalf("改写目标失败: %v", err)
	}
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatalf("还原 mtime 失败: %v", err)
	}
	if verifySameRegular(path, info) {
		t.Fatal("原地改写后复核应失败")
	}

	// 删除后路径缺失。
	if err := os.Remove(path); err != nil {
		t.Fatalf("删除目标失败: %v", err)
	}
	if verifySameRegular(path, info) {
		t.Fatal("删除后复核应失败")
	}

	// 替换为符号链接（内容、尺寸均同）。
	if err := os.Symlink("/definitely/not/the/same/file", path); err != nil {
		t.Fatalf("创建链接失败: %v", err)
	}
	if verifySameRegular(path, info) {
		t.Fatal("替换为链接后复核应失败")
	}
}

// upperHex 返回 s 的大写形式（用于验证大写哈希被拒绝）。
func upperHex(s string) string {
	b := []byte(s)
	for i := range b {
		if b[i] >= 'a' && b[i] <= 'f' {
			b[i] -= 'a' - 'A'
		}
	}
	return string(b)
}

// TestInspectDoesNotModify 校验 Inspect 只读：执行后内容、权限位与
// 修改时间均不变（即不执行、不改写目标文件）。
func TestInspectDoesNotModify(t *testing.T) {
	path := writeBin(t, "immutable payload")
	before, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("Lstat 失败: %v", err)
	}
	mtime := time.Date(2024, 1, 2, 3, 4, 5, 0, time.UTC)
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatalf("设置 mtime 失败: %v", err)
	}

	if _, err := Inspect(path, Pin{Version: "1.11.0", SHA256: sumHex("immutable payload")}); err != nil {
		t.Fatalf("期望成功，得到错误: %v", err)
	}

	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取文件失败: %v", err)
	}
	if string(content) != "immutable payload" {
		t.Fatalf("文件内容被修改: %q", string(content))
	}
	after, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("Lstat 失败: %v", err)
	}
	if !after.ModTime().Equal(mtime) {
		t.Fatalf("mtime 被修改: got %v, want %v", after.ModTime(), mtime)
	}
	if after.Mode() != before.Mode() {
		t.Fatalf("权限位被修改: got %v, want %v", after.Mode(), before.Mode())
	}
}

// TestIdentityJSON 校验导出的 JSON 字段名与 omitempty 行为。
func TestIdentityJSON(t *testing.T) {
	tests := []struct {
		name string
		id   Identity
		want string
	}{
		{name: "missing 仅 state", id: Identity{State: StateMissing}, want: `{"state":"missing"}`},
		{
			name: "unknown 带 sha256",
			id:   Identity{State: StateUnknown, SHA256: sumHex("x")},
			want: `{"state":"unknown","sha256":"` + sumHex("x") + `"}`,
		},
		{
			name: "builtin 全字段",
			id:   Identity{State: StateBuiltin, Version: "1.11.0", SHA256: sumHex("x")},
			want: `{"state":"builtin","version":"1.11.0","sha256":"` + sumHex("x") + `"}`,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			b, err := json.Marshal(tt.id)
			if err != nil {
				t.Fatalf("Marshal 失败: %v", err)
			}
			if string(b) != tt.want {
				t.Fatalf("JSON 不符:\n got %s\nwant %s", b, tt.want)
			}
		})
	}
}

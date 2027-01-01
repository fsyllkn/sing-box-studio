"""studio core status 的 Android arm64 真机穿通（临时副本，绝不触正式核心路径）。

src/backend 复制到临时目录，仅副本 main.go 把唯一带引号的正式核心路径
"/data/adb/sh_singbox_studio/bin/sing-box" 精确替换为临时路径（替换前后
强制检查）；经 importlib 加载 build/build-cli.py，仅测试内把模块 BACKEND
指向临时副本，调用 build 注入真实资产 Pin。只执行该临时 CLI，任何正式
路径版查询一律不执行，也不运行 service status（其脚本常量保持正式路径）。

验证：version 不变；core status 的 missing、unknown（可执行哨兵脚本
不得执行）、builtin（复制真实 assets/bin/sing-box）与链接拒绝，核对
返回 sha256 与版本、查询前后内容与 mtime 不变；另以 load_core_pin
返回无效载荷构建，验证 core status 判 build.invalid。

运行：python -B tests/test_studio_core_status.py
"""
import base64
import hashlib
import importlib.util
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND_SRC = ROOT / 'src' / 'backend'
MANIFEST = ROOT / 'studio-version.json'
BUILD_SCRIPT = ROOT / 'build' / 'build-cli.py'
SINGBOX = ROOT / 'assets' / 'bin' / 'sing-box'

# main.go 内 core status 的正式核心路径常量（唯一且带引号出现）。
OFFICIAL_CORE = '/data/adb/sh_singbox_studio/bin/sing-box'

IS_ANDROID = platform.system().lower() == 'android' or sys.platform == 'android'
ON_ANDROID_ARM64 = IS_ANDROID and platform.machine() in ('aarch64', 'arm64')


def load_build_module():
    """以独立模块名导入真实的 build/build-cli.py；BACKEND 由测试改指临时副本。"""
    spec = importlib.util.spec_from_file_location('studio_build_cli_core_status', BUILD_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def decode_b64url_json(payload):
    """独立解码无填充 URL-safe base64 的 JSON 负载。"""
    return json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))


def stream_sha256(path):
    """1MiB 分块流式摘要，与 build/build-cli.py 的口径一致。"""
    digest = hashlib.sha256()
    with path.open('rb') as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


@unittest.skipUnless(ON_ANDROID_ARM64, '仅在 Android arm64 设备上执行成品')
class StudioCoreStatusCli(unittest.TestCase):
    """临时 CLI 的 core status 穿通：全程只读哈希临时路径，不执行目标二进制。"""

    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.t = t = Path(temp.name)
        # src/backend 复制到临时目录，后续改动仅发生在副本上。
        backend = t / 'backend'
        shutil.copytree(BACKEND_SRC, backend)
        # 编译期固化进副本 CLI 的临时核心路径；必须能安全落入 Go 字符串字面量。
        cls.core = t / 'core' / 'sing-box'
        cls.core.parent.mkdir()
        core_str = os.fspath(cls.core)
        if not (core_str.isascii() and '"' not in core_str and '\\' not in core_str):
            raise AssertionError(f'临时核心路径不可用作 Go 字符串字面量: {core_str}')
        # 仅副本 main.go：精确替换唯一带引号的正式核心路径，替换前后强制检查。
        main_go = backend / 'cmd' / 'studio' / 'main.go'
        original = main_go.read_text(encoding='utf-8')
        quoted = f'"{OFFICIAL_CORE}"'
        if original.count(quoted) != 1 or original.count(OFFICIAL_CORE) != 1:
            raise AssertionError('main.go 正式核心路径必须唯一且恰好以带引号形式出现一次')
        patched = original.replace(quoted, f'"{core_str}"')
        if OFFICIAL_CORE in patched or patched.count(f'"{core_str}"') != 1:
            raise AssertionError('正式核心路径未替换干净或临时路径出现次数异常')
        main_go.write_text(patched, encoding='utf-8')
        # importlib 加载构建脚本，仅测试内把 BACKEND 指向临时副本；
        # buildInfo 与 corePin 均取仓库真实清单与真实 reF1nd 资产。
        cls.build_mod = load_build_module()
        cls.build_mod.BACKEND = backend
        cls.pin = decode_b64url_json(cls.build_mod.load_core_pin())
        cls.binary = t / 'studio'
        cls.build_mod.build(cls.binary)

    def clear_core(self):
        if os.path.lexists(self.core):
            os.remove(self.core)

    def run_cli(self, binary, *args):
        return subprocess.run([os.fspath(binary), *args],
                               capture_output=True, text=True, timeout=120)

    def core_status(self):
        return self.run_cli(self.binary, 'core', 'status')

    def file_state(self):
        """(size, mtime_ns, 流式 sha256)：临时核心文件内容与 mtime 的快照。"""
        st = self.core.stat()
        return st.st_size, st.st_mtime_ns, stream_sha256(self.core)

    def test_version_unchanged_by_core_path_patch(self):
        # 替换核心路径常量不得影响版本输出：与 studio-version.json 三字段一致。
        proc = self.run_cli(self.binary, 'version')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        envelope = json.loads(proc.stdout)
        self.assertIs(envelope['ok'], True)
        self.assertEqual(envelope['code'], 'studio.version')
        manifest = json.loads(MANIFEST.read_text(encoding='utf-8'))
        self.assertEqual(envelope['data'], {
            'version': manifest['version'],
            'versionCode': manifest['versionCode'],
            'codename': manifest['codename'],
        })

    def test_core_status_missing(self):
        self.clear_core()
        proc = self.core_status()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        envelope = json.loads(proc.stdout)
        self.assertIs(envelope['ok'], True)
        self.assertEqual(envelope['code'], 'core.status')
        self.assertEqual(envelope['data']['builtin'],
                         {'version': self.pin['version'], 'sha256': self.pin['sha256']})
        self.assertEqual(envelope['data']['current'], {'state': 'missing'})

    def test_core_status_unknown_sentinel_never_executed(self):
        self.clear_core()
        # 可执行哨兵脚本：一旦被任何方式执行即写标记文件。
        marker = self.t / 'sentinel-executed.marker'
        script = f'#!/system/bin/sh\nprintf executed > {marker}\n'
        self.core.write_text(script, encoding='utf-8')
        self.core.chmod(0o755)
        self.assertTrue(os.access(self.core, os.X_OK))
        before = self.file_state()
        proc = self.core_status()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        envelope = json.loads(proc.stdout)
        self.assertIs(envelope['ok'], True)
        self.assertEqual(envelope['code'], 'core.status')
        # 实测 sha256 与哨兵内容的独立摘要一致，且不带 version。
        self.assertEqual(envelope['data']['current'], {
            'state': 'unknown',
            'sha256': hashlib.sha256(script.encode('utf-8')).hexdigest(),
        })
        # 哨兵脚本不得被执行：无标记文件，内容与 mtime 均不变。
        self.assertFalse(marker.exists())
        self.assertEqual(self.file_state(), before)

    def test_core_status_builtin_real_asset(self):
        self.clear_core()
        # builtin：临时路径上放真实 reF1nd 核心资产副本（普通文件）。
        shutil.copyfile(SINGBOX, self.core)
        self.core.chmod(0o755)
        before = self.file_state()
        proc = self.core_status()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        envelope = json.loads(proc.stdout)
        self.assertIs(envelope['ok'], True)
        self.assertEqual(envelope['code'], 'core.status')
        self.assertEqual(envelope['data']['current'], {
            'state': 'builtin',
            'version': self.pin['version'],
            'sha256': self.pin['sha256'],
        })
        # 返回 sha256 与测试内独立流式重算一致；查询前后内容与 mtime 不变。
        self.assertEqual(self.pin['sha256'], before[2])
        self.assertEqual(self.file_state(), before)

    def test_core_status_rejects_symlink(self):
        self.clear_core()
        os.symlink(os.fspath(SINGBOX), self.core)
        proc = self.core_status()
        self.assertEqual(proc.returncode, 1)
        envelope = json.loads(proc.stdout)
        self.assertIs(envelope['ok'], False)
        self.assertEqual(envelope['code'], 'core.unavailable')
        self.assertIsNone(envelope['data'])

    def test_core_status_build_invalid_with_mocked_bad_pin(self):
        # mock load_core_pin 返回无效载荷（sha256 非 64 位小写十六进制）另行
        # 构建：core status 必须判 build.invalid，且不依赖核心文件状态。
        self.clear_core()
        raw = json.dumps({'version': self.pin['version'], 'sha256': 'A' * 64},
                         ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        payload = base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')
        mod = self.build_mod
        saved = mod.load_core_pin
        mod.load_core_pin = lambda: payload
        bad = self.t / 'studio-badpin'
        try:
            mod.build(bad)
        finally:
            mod.load_core_pin = saved
        proc = self.run_cli(bad, 'core', 'status')
        self.assertEqual(proc.returncode, 1)
        envelope = json.loads(proc.stdout)
        self.assertIs(envelope['ok'], False)
        self.assertEqual(envelope['code'], 'build.invalid')
        self.assertIsNone(envelope['data'])


if __name__ == '__main__':
    unittest.main(verbosity=2)

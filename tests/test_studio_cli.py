"""build/build-cli.py 的真实验证：任意 cwd 离线构建、独占落盘拒绝覆盖、目标平台成品行为、
reF1nd 核心 Pin（真实链路 + 错误 hash 先拒 + 伪造元数据拒绝）。

只依赖标准库与仓库自身；真实调用 go build（android/arm64 交叉编译），
仅在 Android arm64 设备上执行成品二进制。运行：python -B tests/test_studio_cli.py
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

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'build' / 'build-cli.py'
MANIFEST = ROOT / 'studio-version.json'
ASSETS_MANIFEST = ROOT / 'studio-assets.json'
SINGBOX = ROOT / 'assets' / 'bin' / 'sing-box'

# 本机为 Android arm64 时成品执行类用例必须真实运行，不得 skip。
IS_ANDROID = platform.system().lower() == 'android' or sys.platform == 'android'
ON_ANDROID_ARM64 = IS_ANDROID and platform.machine() in ('aarch64', 'arm64')


def run_build(out, cwd):
    """以指定 cwd 调用构建脚本（不经 shell，参数列表传递）。"""
    return subprocess.run(
        [sys.executable, '-B', os.fspath(SCRIPT), '--out', os.fspath(out)],
        cwd=os.fspath(cwd), capture_output=True, text=True)


def run_cli(binary, *args):
    return subprocess.run([os.fspath(binary), *args], capture_output=True, text=True)


def load_build_module():
    """以独立模块名导入 build/build-cli.py，直接测试其 Pin 校验函数。"""
    spec = importlib.util.spec_from_file_location('studio_build_cli', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def decode_b64url_json(payload):
    """独立解码无填充 URL-safe base64 的 JSON 负载。"""
    return json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))


def pin_text(mod_lines, goos='android', goarch='arm64'):
    """拼出形如 go version -m 的输出，便于注入伪造记录。

    依赖行刻意包含 golang.org/x/mod 与 sing-box cmd path，检验解析只认
    真正的 mod 记录；goos/goarch 传 None 表示整体省略对应 build 行。
    """
    head = 'assets/bin/sing-box: go1.26.8\n\tpath\tgithub.com/sagernet/sing-box/cmd/sing-box\n'
    mods = ''.join(f'\tmod\t{line}\t\n' for line in mod_lines)
    deps = (
        '\tdep\tfilippo.io/edwards25519\tv1.2.0\th1:crnVqOiS4jqYleHd9vaKZ+HKtHfllngJIiOpNpoJsjo=\n'
        '\tdep\tgolang.org/x/mod\tv0.37.0\th1:vF1DjpVEshcIqoEaauuHebaLk1O1forxjxBaVn884Jw=\n')
    builds = '' if goos is None else f'\tbuild\tGOOS={goos}\n'
    builds += '' if goarch is None else f'\tbuild\tGOARCH={goarch}\n'
    return head + mods + deps + '\tbuild\t-trimpath=true\n' + builds


class StudioCliBuild(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # 真实构建一次，供成品执行类用例共享；cwd 取临时目录，验证脚本与 cwd 无关。
        cls.tmp = tempfile.TemporaryDirectory()
        cls.outdir = Path(cls.tmp.name)
        cls.binary = cls.outdir / 'studio'
        proc = run_build(cls.binary, cls.outdir)
        if proc.returncode != 0:
            raise AssertionError(f'构建失败: {proc.returncode}\n{proc.stderr}')

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_build_from_foreign_cwd(self):
        self.assertTrue(self.binary.is_file())
        self.assertGreater(self.binary.stat().st_size, 0)
        self.assertTrue(os.access(self.binary, os.X_OK))

    @unittest.skipUnless(ON_ANDROID_ARM64, '仅在 Android arm64 设备上执行成品')
    def test_cli_version_single_line_json(self):
        proc = run_cli(self.binary, 'version')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        # stdout 必须是恰好一行（末尾换行）的 JSON。
        self.assertTrue(proc.stdout.endswith('\n'))
        self.assertEqual(proc.stdout.count('\n'), 1)
        envelope = json.loads(proc.stdout)
        self.assertEqual(envelope['schema'], 1)
        self.assertIs(envelope['ok'], True)
        self.assertEqual(envelope['code'], 'studio.version')
        # 注入的构建信息与清单三字段完全一致（规范化后仅此三键）。
        manifest = json.loads(MANIFEST.read_text(encoding='utf-8'))
        self.assertEqual(envelope['data'], {
            'version': manifest['version'],
            'versionCode': manifest['versionCode'],
            'codename': manifest['codename'],
        })

    @unittest.skipUnless(ON_ANDROID_ARM64, '仅在 Android arm64 设备上执行成品')
    def test_cli_extra_args_exit_2(self):
        proc = run_cli(self.binary, 'version', 'extra')
        self.assertEqual(proc.returncode, 2)
        envelope = json.loads(proc.stdout)
        self.assertEqual(envelope['code'], 'cli.usage')

    def test_refuses_existing_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            outdir = Path(tmp)
            target = outdir / 'studio'
            target.write_text('keep', encoding='utf-8')
            proc = run_build(target, outdir)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn('拒绝覆盖', proc.stderr)
            self.assertEqual(target.read_text(encoding='utf-8'), 'keep')

    def test_refuses_dangling_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            outdir = Path(tmp)
            target = outdir / 'studio'
            os.symlink(os.fspath(outdir / 'missing'), target)
            proc = run_build(target, outdir)
            self.assertNotEqual(proc.returncode, 0)
            # 断链保持原样：仍是符号链接且不指向任何文件。
            self.assertTrue(target.is_symlink())
            self.assertFalse(target.exists())

    def test_requires_existing_parent(self):
        with tempfile.TemporaryDirectory() as tmp:
            outdir = Path(tmp)
            target = outdir / 'no-such-dir' / 'studio'
            proc = run_build(target, outdir)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn('父目录', proc.stderr)
            self.assertFalse(target.exists())


class StudioCorePinReal(unittest.TestCase):
    """真实 reF1nd Pin：全链路（摘要核验 → 离线 go version -m → 解析）与仓库资产一致。"""

    @classmethod
    def setUpClass(cls):
        cls.pin = load_build_module().load_core_pin()

    def test_payload_is_unpadded_base64url_json(self):
        # 无填充且仅含 base64url 字符；解码后恰为 {version,sha256} 两键。
        self.assertNotIn('=', self.pin)
        self.assertRegex(self.pin, r'\A[A-Za-z0-9_-]+\Z')
        self.assertEqual(set(decode_b64url_json(self.pin)), {'version', 'sha256'})

    def test_version_is_ref1nd_without_leading_v(self):
        version = decode_b64url_json(self.pin)['version']
        self.assertRegex(version,
                         r'\A\d+\.\d+\.\d+(-alpha\.\d+|-beta\.\d+)?-reF1nd(\.\d+)?\Z')

    def test_sha256_matches_streaming_digest_and_manifest(self):
        # 测试内独立流式重算摘要，并与清单记录值逐字一致。
        digest = hashlib.sha256()
        with SINGBOX.open('rb') as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b''):
                digest.update(chunk)
        manifest = json.loads(ASSETS_MANIFEST.read_text(encoding='utf-8'))
        self.assertEqual(decode_b64url_json(self.pin)['sha256'], digest.hexdigest())
        self.assertEqual(decode_b64url_json(self.pin)['sha256'], manifest['bin/sing-box'])


class StudioCorePinParse(unittest.TestCase):
    """伪造 go version -m 输出的拒绝规则（依赖行、非定制版本、错误平台）。"""

    @classmethod
    def setUpClass(cls):
        cls.mod = load_build_module()

    def test_accepts_ref1nd_version_forms(self):
        for version in ('v1.15.0-reF1nd', 'v1.15.0-alpha.11-reF1nd',
                        'v1.15.0-beta.3-reF1nd', 'v1.15.0-reF1nd.7'):
            with self.subTest(version=version):
                # golang.org/x/mod 依赖行在场也不得干扰唯一 mod 记录的认定。
                self.assertEqual(
                    self.mod.parse_pin(pin_text(['github.com/sagernet/sing-box\t' + version])),
                    version[1:])

    def test_fake_dep_line_is_not_a_mod_line(self):
        # 伪造依赖行：reF1nd 版本出现在 dep 行而非 mod 行，必须拒绝。
        text = pin_text([]).replace(
            '\tdep\tfilippo.io',
            '\tdep\tgithub.com/sagernet/sing-box\tv1.15.0-alpha.11-reF1nd\th1:fake=\n'
            '\tdep\tfilippo.io')
        with self.assertRaisesRegex(ValueError, '一条 mod 记录'):
            self.mod.parse_pin(text)

    def test_duplicate_mod_lines_rejected(self):
        with self.assertRaisesRegex(ValueError, '一条 mod 记录'):
            self.mod.parse_pin(pin_text(['github.com/sagernet/sing-box\tv1.15.0-reF1nd',
                                         'github.com/sagernet/sing-box\tv1.16.0-reF1nd']))

    def test_non_ref1nd_versions_rejected(self):
        for version in ('v1.15.0', 'v1.15.0-alpha.11', 'v1.15.0-reF1ndX',
                        'v1.15.x-reF1nd', '1.15.0-reF1nd'):
            with self.subTest(version=version):
                with self.assertRaisesRegex(ValueError, 'reF1nd'):
                    self.mod.parse_pin(pin_text(['github.com/sagernet/sing-box\t' + version]))

    def test_wrong_module_path_rejected(self):
        with self.assertRaisesRegex(ValueError, '模块路径'):
            self.mod.parse_pin(pin_text(['github.com/evil/sing-box\tv1.15.0-reF1nd']))

    def test_wrong_platform_rejected(self):
        for goos, goarch in (('linux', 'arm64'), ('android', 'amd64'),
                             (None, 'arm64'), ('android', None)):
            with self.subTest(goos=goos, goarch=goarch):
                with self.assertRaisesRegex(ValueError, 'GOOS'):
                    self.mod.parse_pin(pin_text(
                        ['github.com/sagernet/sing-box\tv1.15.0-reF1nd'],
                        goos=goos, goarch=goarch))


class StudioCorePinAssetHash(unittest.TestCase):
    """清单 sha256 格式、资产文件类型与错误 hash 的先拒顺序。"""

    @classmethod
    def setUpClass(cls):
        cls.mod = load_build_module()

    def write_manifest(self, tmp, value):
        manifest = Path(tmp) / 'studio-assets.json'
        manifest.write_text(json.dumps({'bin/sing-box': value}), encoding='utf-8')
        return manifest

    def test_non_lowercase_or_malformed_hash_rejected(self):
        for value in ('A' * 64, 'z' * 64, '0' * 63, '', 'abc', 123, None):
            with self.subTest(value=value):
                with tempfile.TemporaryDirectory() as tmp:
                    manifest = self.write_manifest(tmp, value)
                    with self.assertRaisesRegex(ValueError, '严格小写 sha256'):
                        self.mod.verify_asset_sha256(manifest, SINGBOX)

    def test_symlink_asset_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifest = self.write_manifest(tmp, '0' * 64)
            linked = Path(tmp) / 'linked'
            os.symlink(os.fspath(SINGBOX), linked)
            with self.assertRaisesRegex(ValueError, '普通非链接'):
                self.mod.verify_asset_sha256(manifest, linked)

    def test_wrong_hash_rejected_before_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 占位资产根本不是 Go 二进制：若顺序错误（先跑 go version -m），
            # 会以 CalledProcessError 而非摘要错误暴露。
            asset = Path(tmp) / 'sing-box'
            asset.write_bytes(b'not-a-go-binary')
            manifest = self.write_manifest(tmp, hashlib.sha256(b'different').hexdigest())
            with self.assertRaisesRegex(ValueError, '摘要不符'):
                self.mod.load_core_pin(manifest, asset)


class StudioCorePinBuildGate(unittest.TestCase):
    """错误 hash 在编译前先拒：临时树内篡改清单，构建立即失败且不产出文件。"""

    def test_build_refuses_wrong_hash_without_producing_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'build').mkdir()
            (root / 'src' / 'backend').mkdir(parents=True)
            (root / 'assets' / 'bin').mkdir(parents=True)
            # 脚本必须复制而非符号链接：脚本按自身位置定位仓库根。
            shutil.copyfile(SCRIPT, root / 'build' / 'build-cli.py')
            shutil.copyfile(MANIFEST, root / 'studio-version.json')
            shutil.copyfile(ROOT / 'src' / 'backend' / 'go.mod',
                            root / 'src' / 'backend' / 'go.mod')
            (root / 'assets' / 'bin' / 'sing-box').write_bytes(b'not-a-go-binary')
            wrong = hashlib.sha256(b'different-content').hexdigest()
            (root / 'studio-assets.json').write_text(
                json.dumps({'bin/sing-box': wrong}), encoding='utf-8')
            target = root / 'studio'
            proc = subprocess.run(
                [sys.executable, '-B', os.fspath(root / 'build' / 'build-cli.py'),
                 '--out', os.fspath(target)], capture_output=True, text=True)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn('摘要不符', proc.stderr)
            self.assertFalse(target.exists())


if __name__ == '__main__':
    unittest.main(verbosity=2)

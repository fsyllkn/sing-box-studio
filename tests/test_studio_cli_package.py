"""R12b：离线核验本地构建包（仅当环境变量 TEST_STUDIO_ZIP 指向 ZIP 时运行）。

只读 ZIP 与仓库内版本/资产清单；唯一落盘动作是把 scripts/studio 临时写出，
用于离线 `go version -m` 构建信息检查与其唯一被允许的 version 子命令验证，
绝不执行其他子命令或任何安装脚本。路径一律来自 TEST_STUDIO_ZIP 与本文件位置。
"""
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ZIP = os.environ.get('TEST_STUDIO_ZIP') or None
ROOT = Path(__file__).resolve().parent.parent
HEX256 = r'^[0-9a-f]{64}$'
IS_ANDROID = platform.system().lower() == 'android' or sys.platform == 'android'
ON_ANDROID_ARM64 = IS_ANDROID and platform.machine() in ('aarch64', 'arm64')


def setUpModule():
    if not ZIP:
        raise unittest.SkipTest('未指定 TEST_STUDIO_ZIP：跳过构建包核验')
    if not Path(ZIP).is_file():
        raise FileNotFoundError(ZIP)


class StudioPackageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.zf = zipfile.ZipFile(ZIP)
        cls.addClassCleanup(cls.zf.close)
        cls.entries = {n: cls.zf.read(n) for n in cls.zf.namelist()}
        cls.release = json.loads((ROOT / 'studio-version.json').read_text())
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.studio = Path(tmp.name) / 'studio'
        cls.studio.write_bytes(cls.entries['scripts/studio'])
        cls.studio.chmod(0o755)

    def test_no_duplicate_entries(self):
        names = self.zf.namelist()
        self.assertEqual(len(names), len(set(names)))

    def test_files_sha256_manifest(self):
        keys = []
        for line in self.entries['FILES.sha256'].decode().splitlines():
            digest, key = line.split('  ', 1)
            self.assertRegex(digest, HEX256)
            self.assertIn(key, self.entries)
            self.assertEqual(digest, hashlib.sha256(self.entries[key]).hexdigest())
            keys.append(key)
        self.assertEqual(set(keys), set(self.entries) - {'FILES.sha256'})
        self.assertEqual(len(keys), len(set(keys)))

    def test_sidecar_sha256(self):
        digest, _, name = Path(str(ZIP) + '.sha256').read_text().strip().partition('  ')
        self.assertEqual(digest, hashlib.sha256(Path(ZIP).read_bytes()).hexdigest())
        self.assertEqual(name, Path(ZIP).name)

    def test_singbox_matches_assets_manifest(self):
        pin = json.loads((ROOT / 'studio-assets.json').read_text())['bin/sing-box']
        self.assertRegex(pin, HEX256)
        self.assertEqual(hashlib.sha256(self.entries['payload/bin/sing-box']).hexdigest(), pin)

    def test_studio_entry_mode_and_elf(self):
        info = next(i for i in self.zf.infolist() if i.filename == 'scripts/studio')
        mode = info.external_attr >> 16
        self.assertEqual(mode & 0o170000, 0o100000)  # Unix regular
        self.assertEqual(mode & 0o777, 0o755)
        blob = self.entries['scripts/studio']
        self.assertEqual(blob[:6], b'\x7fELF\x02\x01')  # ELF64 little endian
        self.assertEqual(blob[18:20], (183).to_bytes(2, 'little'))  # e_machine AArch64

    def test_studio_go_build_info(self):
        go = shutil.which('go')
        if not go:
            self.skipTest('go 工具链不可用')
        env = dict(os.environ, GOPROXY='off', GOTOOLCHAIN='local')
        out = subprocess.run([go, 'version', '-m', str(self.studio)],
                             capture_output=True, text=True, timeout=120, env=env).stdout
        build = {}
        for line in out.splitlines():
            parts = line.lstrip('\t').split('\t')
            if len(parts) == 2 and parts[0] == 'build' and '=' in parts[1]:
                key, value = parts[1].split('=', 1)
                build[key] = value
        self.assertEqual(build.get('GOOS'), 'android')
        self.assertEqual(build.get('GOARCH'), 'arm64')
        self.assertEqual(build.get('CGO_ENABLED'), '0')

    def test_customize_perm_order(self):
        text = self.entries['customize.sh'].decode()
        recursive = text.rfind('set_perm_recursive ')
        perm = text.find('set_perm "$MODPATH/scripts/studio" 0 0 0755')
        xabort = text.find('[ -x "$MODPATH/scripts/studio" ] || abort')
        token = text.find('TEST_TOKEN=')
        self.assertGreaterEqual(min(recursive, perm, xabort, token), 0)
        self.assertGreater(perm, recursive)  # 在递归权限之后
        self.assertGreater(xabort, perm)
        self.assertLess(xabort, token)  # 在激活 TOKEN 之前

    def test_module_prop_matches_manifest(self):
        prop = dict(line.split('=', 1) for line in
                    self.entries['module.prop'].decode().splitlines() if '=' in line)
        self.assertEqual(prop['version'], self.release['version'])
        self.assertEqual(prop['versionCode'], str(self.release['versionCode']))

    @unittest.skipUnless(ON_ANDROID_ARM64, '仅在 Android arm64 设备上执行成品')
    def test_cli_version(self):
        result = subprocess.run([str(self.studio), 'version'],
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0)
        envelope = json.loads(result.stdout)
        self.assertEqual(envelope['code'], 'studio.version')
        self.assertEqual(envelope['data'], {
            'version': self.release['version'],
            'versionCode': self.release['versionCode'],
            'codename': self.release['codename'],
        })

    # R13c：bun -e 携带的静态测试代码，不含任何动态数据；包内
    # root-bridge.js 源码与两次真实 CLI 输出一律经 stdin JSON 注入。
    BUN_BRIDGE_TEST = r'''
    const input = JSON.parse(await Bun.stdin.text());
    function check(cond, msg) { if (!cond) throw new Error('bridge-assert: ' + msg); }
    const expectedCmd = '/data/adb/modules/A_sh_singbox_studio/scripts/studio version';
    // 假 window.ksu.exec：仅记录并回放结果，绝不执行传入命令。
    const calls = [];
    globalThis.window = {
      ksu: {
        exec: function (command, args, callbackName) {
          check(command === expectedCmd, 'unexpected command: ' + command);
          check(args === '{}', 'unexpected args: ' + args);
          check(typeof callbackName === 'string' &&
                callbackName.startsWith('studioBridgeCb'), 'bad callback name');
          calls.push(command);
          const cb = globalThis.window[callbackName];
          check(typeof cb === 'function', 'callback missing');
          if (calls.length === 1) cb(0, input.ok);
          else cb(2, input.usage);
        }
      }
    };
    (0, eval)(input.bridge);
    check(calls.length === 0, 'load-time exec calls: ' + calls.length);
    const bridge = globalThis.window.StudioBridge;
    check(bridge && typeof bridge.read === 'function', 'StudioBridge missing');
    const data = await bridge.read('version');
    check(calls.length === 1, 'exec calls after first read: ' + calls.length);
    let err = null;
    try { await bridge.read('version'); } catch (e) { err = e; }
    check(err && err.code === 'cli.usage', 'second read code: ' + (err && err.code));
    check(calls.length === 2, 'total exec calls: ' + calls.length);
    for (const key of Object.keys(globalThis.window)) {
      check(!key.startsWith('studioBridgeCb'), 'callback leak: ' + key);
    }
    console.log(JSON.stringify(data));
    '''

    @unittest.skipUnless(ON_ANDROID_ARM64, '仅在 Android arm64 设备上回放桥接')
    def test_root_bridge_replay_version(self):
        # 唯一真实执行：version（exit 0）与 version extra（exit 2），仅收集输出。
        ok = subprocess.run([str(self.studio), 'version'],
                            capture_output=True, text=True, timeout=60)
        self.assertEqual(ok.returncode, 0)
        usage = subprocess.run([str(self.studio), 'version', 'extra'],
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(usage.returncode, 2)
        bun = shutil.which('bun')
        if not bun:
            self.skipTest('bun 不可用')
        payload = json.dumps({
            'bridge': self.entries['webroot/root-bridge.js'].decode(),
            'ok': ok.stdout,
            'usage': usage.stdout,
        })
        result = subprocess.run([bun, '-e', self.BUN_BRIDGE_TEST], input=payload,
                                 capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            'version': self.release['version'],
            'versionCode': self.release['versionCode'],
            'codename': self.release['codename'],
        })


if __name__ == '__main__':
    unittest.main()

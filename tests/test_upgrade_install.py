"""Full upgrade ZIP in root-private fake manager roots. No live module writes."""
import hashlib
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]


class UpgradeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        cls.addClassCleanup(tmp.cleanup)
        cls.archive = Path(tmp.name)/'upgrade.zip'
        subprocess.run([sys.executable, '-B', ROOT/'build-webui-upgrade.py', cls.archive], check=True, stdout=subprocess.DEVNULL)

    def setUp(self):
        self.work = Path(tempfile.mkdtemp(prefix='test-webui-installer.', dir='/data/data/com.termux/files/usr/tmp/opencode'))
        self.addCleanup(shutil.rmtree, self.work)
        self.module, self.base, self.stage = [self.work / name for name in ['module', 'data', 'staged-module']]
        self.module.mkdir(); self.stage.mkdir()
        with zipfile.ZipFile(self.archive) as archive:
            self.assertFalse(any(n.startswith(('bin/', 'templates/', 'payload/')) or n.endswith('.json') for n in archive.namelist()))
            archive.extractall(self.stage)
        (self.module / 'module.prop').write_text('id=A_sh_singbox_copy_test\nversion=0.2\n')
        (self.module / 'disable').touch()
        for folder in ['bin', 'config', 'defaults/config', 'providers', 'runtime', 'geo', 'board']:
            (self.base / folder).mkdir(parents=True)
        shutil.copyfile(ROOT / 'test-module-src/bin/yq', self.base / 'bin/yq')
        (self.base / 'bin/yq').chmod(0o700)
        (self.base / 'bin/sing-box').write_text('#!/system/bin/sh\necho CORE_MUST_NOT_START >&2\nexit 99\n')
        (self.base / 'bin/sing-box').chmod(0o700)
        (self.base / 'runtime/status').write_text('stopped')
        (self.base / 'runtime/restart').touch()
        (self.base / 'providers/private.json').write_text('synthetic-node-only')
        (self.base / 'geo/keep.srs').write_text('synthetic')
        (self.base / 'board/keep.html').write_text('synthetic')
        for prefix in ['', 'defaults/']:
            config = self.base / prefix / 'config'
            (config / 'include-packages.json').write_text('["com.example.preserved"]')
            (config / 'groups.json').write_text('[{"tag":"🏠home-lan"},{"tag":"🇨🇦cahome"},{"tag":"direct"}]')
            (config / 'route.json').write_text('{"rules":[{"type":"logical","mode":"and","rules":[{},{"ip_cidr":["192.168.68.0/24"]}],"action":"route","outbound":"direct"},{"ip_cidr":["192.168.68.0/24"],"action":"route","outbound":"🏠home-lan"},{"ip_cidr":["10.0.0.0/24"],"action":"route","outbound":"🇨🇦cahome"},{"ip_is_private":true,"outbound":"direct"}]}')
            (config / 'home-wifi.json').write_text('["Synthetic ' + ('Default' if prefix else 'User') + ' WiFi"]')
        self.before = self.digest_tree()

    def digest_tree(self):
        return {str(p.relative_to(self.base)): hashlib.sha256(p.read_bytes()).hexdigest() for p in self.base.rglob('*') if p.is_file()}

    def install(self, ok=True):
        source = (self.stage / 'customize.sh').read_text().replace('LIVE_MODULE=/data/adb/modules/A_sh_singbox_copy_test', 'LIVE_MODULE=' + str(self.module)).replace('DATA_HOME=/data/adb/sh_singbox_test', 'DATA_HOME=' + str(self.base))
        script = self.work / 'manager.sh'
        script.write_text('''#!/system/bin/sh
set -eu
abort() { echo "$*" >&2; exit 1; }
ui_print() { echo "$*"; }
set_perm() { chown "$2:$3" "$1"; chmod "$4" "$1"; }
set_perm_recursive() {
  chown -R "$2:$3" "$1"
  find "$1" -type d -exec chmod "$4" {} +
  find "$1" -type f -exec chmod "$5" {} +
}
''' + source)
        result = subprocess.run(['/system/bin/sh', str(script)], env=dict(os.environ, KSU='true', ARCH='arm64', BOOTMODE='true', MODPATH=str(self.stage)), capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode == 0, ok, result.stdout + result.stderr)
        self.assertNotIn('CORE_MUST_NOT_START', result.stdout + result.stderr)
        return result

    def test_upgrade_zip_preserves_inputs_and_migrates_both_templates(self):
        self.install()
        for name, digest in self.before.items():
            if name.endswith('/route.json') or name == 'runtime/restart':
                continue
            self.assertEqual(hashlib.sha256((self.base / name).read_bytes()).hexdigest(), digest, name)
        self.assertFalse((self.base / 'runtime/restart').exists())
        for prefix in ['', 'defaults/']:
            config = self.base / prefix / 'config'
            settings = json.loads((config / 'home-network.json').read_text())
            self.assertTrue(settings['enabled'])
            self.assertEqual(len(settings['routes']), 2)
            self.assertEqual(settings['routes'][0]['direct_wifi_ssid'], ['Synthetic ' + ('Default' if prefix else 'User') + ' WiFi'])
            self.assertEqual(json.loads((config / 'route.json').read_text())['rules'], [{'ip_is_private': True, 'outbound': 'direct'}])
        self.assertTrue((self.stage / 'disable').exists())
        self.assertTrue((self.stage / 'webroot/index.html').is_file())
        backups = list(self.work.glob('data.backup.webui.*'))
        self.assertEqual(len(backups), 1)
        self.assertTrue((backups[0] / 'runtime/restart').exists())
        self.assertEqual((self.module / 'module.prop').read_text(), 'id=A_sh_singbox_copy_test\nversion=0.2\n')

    def test_enabled_module_is_rejected_without_changes(self):
        (self.module / 'disable').unlink()
        self.install(ok=False)
        self.assertEqual(self.before, self.digest_tree())

    def test_policy_upgrade(self):
        paths = [self.base/folder/'policy.json' for folder in ('config', 'defaults/config')]
        for i, path in enumerate(paths):
            path.write_text(json.dumps(dict(version=1, enabled=bool(i), groups=[], rules=[], apps=[])))
        before = [path.read_bytes() for path in paths]
        self.install()
        self.assertEqual(before, [path.read_bytes() for path in paths])
        self.assertEqual((self.base/'scripts/validate-policy.sh').read_bytes(), (self.stage/'scripts/validate-policy.sh').read_bytes())

    def test_busy_and_interrupted_policy_upgrade_rejected(self):
        fd = os.open(self.base, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            self.install(ok=False)
        finally:
            os.close(fd)
        (self.base/'defaults/config/.policy-pending').mkdir()
        self.install(ok=False)
        self.assertEqual(self.before, self.digest_tree())
        self.assertFalse(Path(str(self.base) + '.install-lock').exists())

    def test_bad_defaults_roll_back_whole_data_tree(self):
        (self.base / 'defaults/config/route.json').write_text('{broken')
        before = self.digest_tree()
        self.install(ok=False)
        self.assertEqual(before, self.digest_tree())
        self.assertFalse(Path(str(self.base) + '.install-lock').exists())

    def test_checksum_tamper_is_rejected_before_data_change(self):
        (self.stage / 'webroot/home.js').write_text('tampered')
        self.install(ok=False)
        self.assertEqual(self.before, self.digest_tree())


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

"""Root-isolated real Android shell/yq tests. Never touches installed data."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import test_default_single_provider as provider_tests

ROOT = Path(__file__).resolve().parents[1]


class WhitelistTests(unittest.TestCase):
    def setUp(self):
        self.work = Path(tempfile.mkdtemp(prefix='tony-app-whitelist.', dir='/data/data/com.termux/files/usr/tmp/opencode'))
        self.addCleanup(shutil.rmtree, self.work)
        self.base = self.work / 'data'
        for name in ['config', 'defaults/config', 'bin', 'runtime']:
            (self.base / name).mkdir(parents=True)
        shutil.copyfile(ROOT / 'test-module-src/bin/yq', self.base / 'bin/yq')
        (self.base / 'bin/yq').chmod(0o700)
        for f in ('app-whitelist.sh', 'subscription-sources.sh'):
            shutil.copyfile(ROOT / 'test-module-src/scripts' / f, self.work / f)
        # The helper resolves its sibling library, not the module tree.
        self.helper = self.work / 'app-whitelist.sh'
        source = (ROOT / 'test-module-src/scripts/app-whitelist.sh').read_text()
        self.helper.write_text(source.replace('BASE=/data/adb/sh_singbox_test', 'BASE=' + str(self.base)))
        self.file = self.base / 'config/include-packages.json'
        self.other = self.base / 'defaults/config/include-packages.json'
        self.file.write_text('["com.example.old"]\n')
        self.other.write_text('["com.example.default"]\n')
        self.file.chmod(0o600)
        (self.base / 'runtime/status').write_text('synthetic-running\n')

    def rpc(self, op='read', target='custom', request=None, ok=True, raw=None):
        args = ['/system/bin/sh', str(self.helper), op, target]
        if request is not None or raw is not None:
            args.append(base64.b64encode((raw if raw is not None else json.dumps(request)).encode()).decode())
        result = subprocess.run(args, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        if ok:
            return json.loads(result.stdout)
        self.assertFalse((self.base / 'config/.app-whitelist-lock').exists())

    def state(self):
        return self.rpc()

    def test_read_revision_and_no_restart(self):
        result = self.state()
        self.assertEqual(result['packages'], ['com.example.old'])
        self.assertEqual(result['revision'], hashlib.sha256(self.file.read_bytes()).hexdigest())
        self.assertFalse((self.base / 'app-whitelist-backups').exists())
        self.assertEqual((self.base / 'runtime/status').read_text(), 'synthetic-running\n')

    def test_save_atomic_private_backup_and_target_separation(self):
        before = self.file.read_bytes()
        context = subprocess.check_output(['/system/bin/stat', '-c', '%C', str(self.file)], text=True).strip()
        state = self.state()
        state['packages'] = ['org.example.New_app', 'com.example.kept']
        saved = self.rpc('save', request=state)
        self.assertEqual(saved['packages'], state['packages'])
        self.assertNotEqual(state['revision'], saved['revision'])
        self.assertEqual(json.loads(self.other.read_text()), ['com.example.default'])
        backup = list((self.base / 'app-whitelist-backups').glob('custom.*.json'))
        self.assertEqual(len(backup), 1)
        self.assertEqual(backup[0].read_bytes(), before)
        for path in [self.file, backup[0]]:
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(path.stat().st_uid, 0)
        self.assertEqual(subprocess.check_output(['/system/bin/stat', '-c', '%C', str(self.file)], text=True).strip(), context)
        self.assertEqual((self.base / 'runtime/status').read_text(), 'synthetic-running\n')
        self.assertFalse((self.base / 'runtime/restart').exists())

    def test_empty_defaults_is_independent(self):
        state = self.rpc(target='defaults')
        state['packages'] = []
        self.assertEqual(self.rpc('save', 'defaults', state)['packages'], [])
        self.assertEqual(self.state()['packages'], ['com.example.old'])

    def test_stale_revision_rejected(self):
        state = self.state()
        self.file.write_text('["com.example.external"]')
        state['packages'] = ['com.example.new']
        self.rpc('save', request=state, ok=False)
        self.assertEqual(json.loads(self.file.read_text()), ['com.example.external'])

    def test_invalid_arrays_and_injection_rejected(self):
        state = self.state()
        before = self.file.read_bytes()
        for packages in [None, {}, 'com.example.app', [1], [True], ['com.example.a'] * 2,
                         ['android'], ['com..app'], ['1com.app'], ['com.a;id'], ['com.a\n'], ['com.a$(id)'], ['com.a/b']]:
            with self.subTest(packages=packages):
                self.rpc('save', request=dict(state, packages=packages), ok=False)
                self.assertEqual(self.file.read_bytes(), before)

    def test_malformed_requests_duplicate_keys_and_stream_rejected(self):
        state = self.state()
        rev = state['revision']
        for raw in ['{broken', '[]', '{}', json.dumps(state) + '\n' + json.dumps(state),
                    json.dumps(state) + ' trailing',
                    '{"revision":"' + rev + '","revision":"' + rev + '","packages":[]}',
                    json.dumps(dict(state, extra=True)), json.dumps(dict(state, revision='oops'))]:
            with self.subTest(raw=raw[:30]):
                self.rpc('save', raw=raw, ok=False)

    def test_bad_existing_json_is_not_overwritten(self):
        for text in ['{broken', '["com.example.a", "com.example.a"]', '[]\n[]', '[] trailing', '["android"]']:
            with self.subTest(text=text):
                self.file.write_text(text)
                self.rpc(ok=False)
                self.assertEqual(self.file.read_text(), text)

    def test_symlink_file_and_directory_rejected(self):
        self.file.unlink()
        self.file.symlink_to(self.other)
        self.rpc(ok=False)
        self.file.unlink()
        self.file.parent.rmdir()
        self.file.parent.symlink_to(self.other.parent)
        self.rpc(ok=False)
        self.assertEqual(json.loads(self.other.read_text()), ['com.example.default'])

    def test_install_and_whitelist_locks(self):
        lock = Path(str(self.base) + '.install-lock')
        lock.mkdir()
        self.rpc(ok=False)
        lock.rmdir()
        lock = self.file.parent / '.app-whitelist-lock'
        lock.mkdir()
        result = subprocess.run(['/system/bin/sh', str(self.helper), 'read', 'custom'], capture_output=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(lock.is_dir())

    def test_fixed_targets_only(self):
        self.rpc(target='../../outside', ok=False)


class WhitelistBuildTests(unittest.TestCase):
    # Only integration methods below are run; helper assertions use the same
    # synthetic builder layout as provider regressions, never device inputs.
    def test_saved_packages_reach_generated_ebpf_config(self):
        for target in ['custom', 'defaults']:
            with self.subTest(target=target):
                test = provider_tests.DefaultProviderTests()
                test.setUp()
                try:
                    test.local()
                    shutil.copytree(test.base / 'defaults/providers', test.base / 'providers', dirs_exist_ok=True)
                    shutil.copyfile(test.base / 'defaults/config/providers.json', test.base / 'config/providers.json')
                    test.put('config/groups.json', [{'type': 'selector', 'tag': 'proxy', 'sources': ['only-local']}, {'type': 'direct', 'tag': 'direct'}])
                    test.put('defaults/config/groups.json', [{'type': 'selector', 'tag': 'proxy', 'sources': 'all'}, {'type': 'direct', 'tag': 'direct'}])
                    for section in ['config', 'defaults/config']:
                        test.put(section + '/base.json', {'inbounds': [{'type': 'ebpf', 'local': {'enabled': True}, 'shared': {'enabled': False}}]})
                    (test.base / 'bin').mkdir()
                    shutil.copyfile(ROOT / 'test-module-src/bin/yq', test.base / 'bin/yq')
                    (test.base / 'bin/yq').chmod(0o700)
                    helper = test.base / 'helper.sh'
                    shutil.copyfile(ROOT / 'test-module-src/scripts/subscription-sources.sh', test.base / 'subscription-sources.sh')
                    helper.write_text((ROOT / 'test-module-src/scripts/app-whitelist.sh').read_text().replace('BASE=/data/adb/sh_singbox_test', 'BASE=' + str(test.base)))
                    def rpc(op, request=None):
                        args = ['/system/bin/sh', str(helper), op, target]
                        if request is not None:
                            args.append(base64.b64encode(json.dumps(request).encode()).decode())
                        p = subprocess.run(args, capture_output=True, text=True, timeout=10)
                        self.assertEqual(p.returncode, 0, p.stderr)
                        return json.loads(p.stdout)
                    state = rpc('read')
                    state['packages'] = ['com.example.selected']
                    state = rpc('save', state)
                    config = test.build(mode='' if target == 'custom' else '--default')
                    self.assertEqual(config['inbounds'][0]['local']['include_package'], ['com.example.selected'])
                    self.assertTrue(config['inbounds'][0]['local']['enabled'])
                    state['packages'] = []
                    rpc('save', state)
                    config = test.build(mode='' if target == 'custom' else '--default')
                    self.assertFalse(any(i['type'] == 'ebpf' for i in config['inbounds']))
                finally:
                    test.doCleanups()


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

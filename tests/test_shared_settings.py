"""Synthetic shared-network toggle RPC; never reads live device configuration."""
import base64
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
YQ = ROOT / 'test-module-src/bin/yq'
PRESET = {'enabled': True, 'interface': ['wlan1', 'wlan2', 'ap0', 'swlan0', 'rndis0', 'usb0'],
          'data_plane': 'packet_rewrite', 'dns_mode': 'hijack', 'ipv6': True, 'bypass_private_address': True}
BASE = {'log': {'level': 'info'}, 'experimental': {'cache_file': {'enabled': True}},
        'inbounds': [{'type': 'ebpf',
                      'local': {'enabled': True, 'data_plane': 'cgroup', 'dns_mode': 'respect_policy'},
                      'shared': {'enabled': False}, 'network': ['tcp', 'udp']}]}


class SharedTests(unittest.TestCase):
    def setUp(self):
        self.work = Path(tempfile.mkdtemp(prefix='tony-shared.', dir='/data/data/com.termux/files/usr/tmp/opencode'))
        self.addCleanup(shutil.rmtree, self.work)
        self.base = self.work / 'data'
        for name in ['config', 'bin', 'scripts']:
            (self.base / name).mkdir(parents=True)
        shutil.copyfile(YQ, self.base / 'bin/yq')
        (self.base / 'bin/yq').chmod(0o700)
        # Stub builder: shared-settings must inject the draft base.json under
        # the locked dry-run contract, never touch the live template on failure.
        (self.base / 'scripts/build-yq.sh').write_text(
            '#!/system/bin/sh\n'
            '[ "${SH_BUILD_DRY_RUN:-}" = 1 ] && [ "${SH_POLICY_LOCKED:-}" = 1 ] || exit 1\n'
            '[ "${SH_FRAGMENT_FILE:-}" = base.json ] && [ -n "${SH_FRAGMENT_PATH:-}" ] || exit 1\n'
            '[ "${SH_SINGBOX_BASE:-}" = "' + str(self.base) + '" ] || exit 1\n'
            '"' + str(self.base) + '/bin/yq" -p=json -o=json -e \'kind == "map" and '
            '([.inbounds[]] | length == 1) and .inbounds[0].type == "ebpf" and (.inbounds[0].shared | kind == "map")\' '
            '"$SH_FRAGMENT_PATH" >/dev/null\n')
        (self.base / 'scripts/build-yq.sh').chmod(0o700)
        self.file = self.base / 'config/base.json'
        self.file.write_text(json.dumps(BASE))
        self.helper = self.work / 'rpc.sh'
        source = (ROOT / 'test-module-src/scripts/shared-settings.sh').read_text()
        # The helper resolves its sibling library, not the module tree.
        shutil.copyfile(ROOT / 'test-module-src/scripts/subscription-sources.sh', self.work / 'subscription-sources.sh')
        self.helper.write_text(source.replace('BASE=/data/adb/sh_singbox_test', 'BASE=' + str(self.base)))

    def command(self, args, ok=True):
        result = subprocess.run(['/system/bin/sh'] + list(map(str, args)), capture_output=True, text=True, timeout=25)
        self.assertEqual(result.returncode == 0, ok, result.stderr + result.stdout)
        return result.stdout

    def rpc(self, op='read', request=None, ok=True, raw=None, target='custom'):
        args = [self.helper, op, target]
        if request is not None or raw is not None:
            args.append(base64.b64encode((raw if raw is not None else json.dumps(request)).encode()).decode())
        output = self.command(args, ok)
        return json.loads(output) if ok else None

    def shared(self):
        return json.loads(self.file.read_text())['inbounds'][0]['shared']

    def test_read_reports_disabled_with_revision(self):
        state = self.rpc()
        self.assertFalse(state['enabled'])
        self.assertRegex(state['revision'], '^[0-9a-f]{64}$')

    def test_save_enables_preset_block_and_backs_up(self):
        state = self.rpc()
        saved = self.rpc('save', {'revision': state['revision'], 'enabled': True})
        self.assertTrue(saved['enabled'])
        self.assertNotEqual(saved['revision'], state['revision'])
        self.assertEqual(self.shared(), PRESET)
        # The rest of the template is untouched.
        self.assertEqual({k: v for k, v in json.loads(self.file.read_text()).items() if k != 'inbounds'},
                         {k: v for k, v in BASE.items() if k != 'inbounds'})
        self.assertEqual(json.loads(self.file.read_text())['inbounds'][0]['local'], BASE['inbounds'][0]['local'])
        backups = list((self.base / 'shared-settings-backups').glob('custom.*.json'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(json.loads(backups[0].read_text())['inbounds'][0]['shared'], {'enabled': False})

    def test_disable_rewrites_and_roundtrip(self):
        state = self.rpc()
        on = self.rpc('save', {'revision': state['revision'], 'enabled': True})
        off = self.rpc('save', {'revision': on['revision'], 'enabled': False})
        self.assertFalse(off['enabled'])
        self.assertEqual(self.shared(), {**PRESET, 'enabled': False})

    def test_toggle_preserves_custom_scope(self):
        cfg = json.loads(self.file.read_text())
        custom = {'enabled': True, 'interface': ['ap0'], 'include_source_cidr': ['192.0.2.0/24']}
        cfg['inbounds'][0]['shared'] = custom
        self.file.write_text(json.dumps(cfg))
        for enabled in (False, True):
            self.rpc('save', {**self.rpc(), 'enabled': enabled})
            self.assertEqual(self.shared(), {**custom, 'enabled': enabled})

    def test_defaults_target_uses_default_builder(self):
        (self.base / 'defaults/config').mkdir(parents=True)
        shutil.copyfile(self.file, self.base / 'defaults/config/base.json')
        # --default mode: the stub requires the exact sandbox base; a defaults
        # save must pass the same dry-run contract.
        self.file = self.base / 'defaults/config/base.json'
        state = self.rpc(target='defaults')
        saved = self.rpc('save', {'revision': state['revision'], 'enabled': True}, target='defaults')
        self.assertTrue(saved['enabled'])
        self.assertEqual(self.shared(), PRESET)

    def test_stale_revision_rejected(self):
        state = self.rpc()
        edited = json.loads(json.dumps(BASE))
        edited['log']['level'] = 'debug'
        self.file.write_text(json.dumps(edited))
        self.rpc('save', {'revision': state['revision'], 'enabled': True}, ok=False)
        self.assertEqual(self.shared(), {'enabled': False})
        self.assertEqual(list((self.base / 'shared-settings-backups').glob('*.json')), [])

    def test_malformed_requests_rejected(self):
        state = self.rpc()
        for request in [{'revision': state['revision']}, {'revision': state['revision'], 'enabled': 'true'},
                        {'revision': 'x', 'enabled': True}, {'revision': state['revision'], 'enabled': True, 'extra': 1}]:
            self.rpc('save', request, ok=False)
        self.rpc('save', None, ok=False, raw='not base64!')
        self.rpc('save', None, ok=False, raw='{}{}')
        self.assertEqual(self.shared(), {'enabled': False})

    def test_builder_failure_leaves_template_untouched(self):
        state = self.rpc()
        (self.base / 'scripts/build-yq.sh').write_text('#!/system/bin/sh\nexit 1\n')
        self.rpc('save', {'revision': state['revision'], 'enabled': True}, ok=False)
        self.assertEqual(self.shared(), {'enabled': False})
        self.assertFalse((self.base / 'shared-settings-backups').exists())

    def test_unsupported_template_shapes_rejected(self):
        state = self.rpc()
        for shape in [
            {'inbounds': [{'type': 'ebpf', 'local': {}, 'shared': {'enabled': False}},
                          {'type': 'ebpf', 'local': {}, 'shared': {'enabled': False}}]},
            {'inbounds': [{'type': 'tun', 'shared': {'enabled': False}}]},
            {'inbounds': [{'type': 'ebpf', 'local': {}, 'shared': 'off'}]},
        ]:
            self.file.write_text(json.dumps(shape))
            self.rpc(ok=False)
            self.rpc('save', {'revision': state['revision'], 'enabled': True}, ok=False)

    def test_symlinks_and_missing_template_rejected(self):
        self.file.unlink()
        (self.work / 'outside.json').write_text(json.dumps(BASE))
        self.file.symlink_to(self.work / 'outside.json')
        self.rpc(ok=False)
        self.rpc('save', {'revision': 'a' * 64, 'enabled': True}, ok=False)

    def test_complete_config_selection_blocks_custom_toggle(self):
        state = self.rpc()
        (self.base / 'config/config.json').write_text('{}')
        self.rpc('save', {'revision': state['revision'], 'enabled': True}, ok=False)
        self.assertEqual(self.shared(), {'enabled': False})
        # The defaults template stays editable while a complete config is selected.
        (self.base / 'defaults/config').mkdir(parents=True)
        shutil.copyfile(self.base / 'config/base.json', self.base / 'defaults/config/base.json')
        self.file = self.base / 'defaults/config/base.json'
        defaults = self.rpc(target='defaults')
        self.assertTrue(self.rpc('save', {'revision': defaults['revision'], 'enabled': True}, target='defaults')['enabled'])

    def test_concurrent_lock_rejected(self):
        state = self.rpc()
        (self.base / 'config/.shared-settings-lock').mkdir()
        self.rpc('save', {'revision': state['revision'], 'enabled': True}, ok=False)
        self.assertEqual(self.shared(), {'enabled': False})


if __name__ == '__main__':
    unittest.main()

"""Isolated migration tool and migrated-layout tests. Synthetic nodes only."""
import json
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import test_default_single_provider as fixture

ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / 'tools/migrate-subscriptions.py'
CORE = Path(os.environ.get('TEST_SINGBOX_BIN', '/data/adb/sh_singbox_test/bin/sing-box'))
LINK = 'vless://44444444-4444-4444-8444-444444444444@192.0.2.1:443?security=none#Hello'
FILE = 'b'*32+'.txt'


def rpc(base, op='read', target='custom', *args, ok=True):
    args = [a if isinstance(a, str) else json.dumps(a) for a in args]
    p = subprocess.run(['/system/bin/sh', base/'scripts/subscriptions.sh', op, target, *args],
                        capture_output=True, text=True, timeout=25)
    assert (p.returncode == 0) == ok, op + ': ' + p.stderr + p.stdout
    return json.loads(p.stdout) if p.stdout.startswith('{') else p.stdout.strip()


class Migration(unittest.TestCase):
    def setUp(self):
        t = fixture.DefaultProviderTests()
        self.addCleanup(t.doCleanups)
        t.setUp()
        self.t = t
        self.b = t.base
        self.cfg = self.b/'config'
        # Local + remote primary sources with extra parameters that must survive.
        self.t.put('providers/own.json', {'outbounds': [fixture.NODE]})
        self.t.put('providers/sub.json', {'outbounds': [fixture.NODE]})
        remote = {'type': 'remote', 'tag': '远程订阅', 'path': fixture.PREFIX+'sub.json',
                  'url': f'http://127.0.0.1:{t.server.server_port}/subscription',
                  'update_interval': '24h',
                  'http_client': {'headers': {'User-Agent': 'private-agent'}, 'detour': 'direct'},
                  'health_check': {'interval': '5m'}}
        self.t.put('config/providers.json', [
            {'type': 'local', 'tag': '本地节点', 'path': fixture.PREFIX+'own.json',
             'health_check': {'interval': '3m'}},
            remote,
        ])
        self.t.put('config/groups.json', [
            {'type': 'selector', 'tag': 'proxy', 'sources': ['本地节点']},
            {'type': 'direct', 'tag': 'direct'},
        ])
        self.t.put('config/policy.json', {'version': 1, 'enabled': False, 'groups': [], 'rules': [], 'apps': []})
        self.web = self.cfg/'subscriptions'
        self.web.mkdir()
        (self.web/'index.json').write_text(json.dumps([{'file': FILE, 'tag': '已有导入'}]))
        (self.web/FILE).write_text(LINK)
        (self.b/'bin').mkdir(exist_ok=True)
        (self.b/'bin/sing-box').symlink_to(CORE)
        shutil.copy(fixture.YQ, self.b/'bin/yq')
        life = self.b/'scripts/lifecycle.sh'
        life.write_text(life.read_text()
                        .replace('/data/adb/sh_singbox_test', str(self.b))
                        .replace('/data/adb/modules/A_sh_singbox_copy_test', str(self.b))
                        .replace('/data/adb/modules/A_sh_singbox', str(self.b/'none')))
        # The three WebUI RPC scripts hardcode the shared test base; repoint the
        # copies at this run's private base so policy reads stay in-sandbox.
        for script in ('policy-settings.sh', 'home-settings.sh', 'app-whitelist.sh'):
            path = self.b/'scripts'/script
            text = path.read_text()
            anchor = 'BASE=/data/adb/sh_singbox_test'
            self.assertIn(anchor, text, script)
            path.write_text(text.replace(anchor, 'BASE='+shlex.quote(str(self.b)), 1))

    def tool(self, *args, ok=True):
        env = dict(os.environ, SH_SINGBOX_BIN=str(CORE), SH_SINGBOX_YQ=str(fixture.YQ))
        p = subprocess.run(['/data/data/com.termux/files/usr/bin/python', '-B', str(TOOL), *args, '--base', str(self.b)],
                           env=env, capture_output=True, text=True, timeout=120)
        self.assertEqual(p.returncode == 0, ok, p.stdout+p.stderr)
        return json.loads(p.stdout) if p.returncode == 0 else None

    def snapshot(self):
        return {str(p.relative_to(self.cfg)): p.read_bytes()
                for p in self.cfg.rglob('*') if p.is_file()}

    def build(self):
        p = subprocess.run(['/system/bin/sh', self.b/'scripts/build-yq.sh'],
                           env=dict(self.t.env, SH_SINGBOX_BIN=str(CORE)), capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stdout+p.stderr)
        return json.loads((self.b/'runtime/config.json').read_text())

    def test_plan_leaves_live_tree_unchanged(self):
        before = self.snapshot()
        result = self.tool('plan')
        self.assertEqual(result, {'local': 1, 'remote': 1, 'existing': 1, 'backups': 8,
                                  'result': 'isolated validation passed; live config unchanged'})
        self.assertEqual(before, self.snapshot())
        self.assertFalse(list(self.b.glob('migration-backups/*')))

    def test_apply_migrates_and_secondary_builds_identically(self):
        # The home-settings read RPC validates this profile against the v2 schema.
        self.t.put('config/home-network.json', {'version': 2, 'enabled': False, 'routes': []})
        loose = self.build()
        self.tool('apply')
        # Every loose file became .bak; fragments live in the page template.
        self.assertEqual(sorted(p.name for p in self.cfg.iterdir() if p.is_file()),
                         ['base.json.bak', 'dns.json.bak', 'groups.json.bak', 'home-network.json.bak',
                          'include-packages.json.bak', 'policy.json.bak', 'providers.json.bak', 'route.json.bak'])
        template = self.web/'template'
        self.assertTrue(template.is_dir())
        for name in ('base.json', 'dns.json', 'route.json', 'groups.json', 'home-network.json',
                     'include-packages.json', 'policy.json'):
            self.assertEqual((template/name).read_bytes(), (self.cfg/(name+'.bak')).read_bytes(), name)
        self.assertFalse((self.cfg/'providers.json').exists())
        self.assertTrue((self.cfg/'providers.json.bak').is_file())
        # Index merges the existing entry with migrated sources and keeps options.
        index = json.loads((self.web/'index.json').read_text())
        self.assertEqual([row['tag'] for row in index], ['已有导入', '本地节点', '远程订阅'])
        self.assertEqual(index[1]['options'], {'health_check': {'interval': '3m'}})
        self.assertEqual(index[2]['options']['http_client']['headers'], {'User-Agent': 'private-agent'})
        # The secondary inventory now drives the build; parameters survive.
        migrated = self.build()
        self.assertEqual([p['tag'] for p in migrated['providers']], ['已有导入', '本地节点', '远程订阅'])
        self.assertEqual(migrated['providers'][1]['health_check'], {'interval': '3m'})
        self.assertEqual(migrated['providers'][2]['http_client']['headers'], {'User-Agent': 'private-agent'})
        self.assertEqual(migrated['providers'][2]['url'], index[2]['url'])
        for key in ('dns', 'route', 'inbounds', 'log', 'experimental'):
            self.assertEqual(loose[key], migrated[key], key)
        self.assertEqual([o['tag'] for o in loose['outbounds']], [o['tag'] for o in migrated['outbounds']])
        # WebUI pages keep working on the migrated layout.
        state = rpc(self.b)
        self.assertEqual(state['mode'], 'web')
        self.assertEqual([item['tag'] for item in state['items']], ['已有导入', '本地节点', '远程订阅'])
        self.assertEqual([item['enabled'] for item in state['items']], [True, True, True])
        for op, script in (('read', 'policy-settings.sh'), ('read', 'home-settings.sh'), ('read', 'app-whitelist.sh')):
            p = subprocess.run(['/system/bin/sh', self.b/'scripts'/script, op, 'custom'],
                                capture_output=True, text=True, timeout=25)
            self.assertEqual(p.returncode, 0, op+p.stdout+p.stderr)
            self.assertTrue(p.stdout.startswith('{'), op)

    def test_rollback_restores_the_original_tree(self):
        before = self.snapshot()
        result = self.tool('apply')
        txn = result['transaction']
        self.assertFalse((self.b/'migration-backups'/txn/'validation').exists())
        next(self.web.glob('*.cache')).write_bytes(b'refreshed')
        self.tool('rollback', '--transaction', txn)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual((self.cfg/'providers.json').read_bytes(), before['providers.json'])
        # The transaction keeps the migrated copy for inspection, journal is closed.
        journal = json.loads((self.b/'migration-backups'/txn/'journal.json').read_text())
        self.assertEqual(journal['state'], 'rolled-back')
        self.tool('rollback', '--transaction', txn, ok=False)

    def test_restoring_a_loose_manifest_takes_priority_again(self):
        self.tool('apply')
        self.build()
        # Putting providers.json back reactivates the primary inventory.
        shutil.copyfile(self.cfg/'providers.json.bak', self.cfg/'providers.json')
        state = rpc(self.b)
        self.assertEqual(state['mode'], 'primary')
        self.assertEqual([item['tag'] for item in state['items']], ['已有导入', '本地节点', '远程订阅'])
        self.assertEqual([p['tag'] for p in self.build()['providers']], ['本地节点', '远程订阅'])


class ProfileResolution(unittest.TestCase):
    def setUp(self):
        self.work = Path(tempfile.mkdtemp(prefix='tony-profile.', dir='/data/data/com.termux/files/usr/tmp/opencode'))
        self.addCleanup(shutil.rmtree, self.work)
        self.root = self.work/'config'
        (self.root/'subscriptions').mkdir(parents=True)

    def resolve(self):
        p = subprocess.run(['/system/bin/sh', '-c',
                            '. "$1"; root=$(profile_config "$2") || exit 1; printf "%s\n" "$root"; source_config "$root"',
                            'check', ROOT/'test-module-src/scripts/subscription-sources.sh', self.root],
                           capture_output=True, text=True)
        return p.returncode, p.stdout.splitlines()

    def test_loose_files_win_and_template_is_secondary(self):
        (self.root/'dns.json').write_text('{}')
        (self.root/'subscriptions/template').mkdir()
        (self.root/'subscriptions/template/dns.json').write_text('{}')
        rc, out = self.resolve()
        self.assertEqual((rc, out), (0, [str(self.root), str(self.root)]))
        (self.root/'dns.json').unlink()
        rc, out = self.resolve()
        self.assertEqual((rc, out), (0, [str(self.root/'subscriptions/template'), str(self.root)]))

    def test_unsafe_layouts_fail_closed(self):
        (self.root/'dns.json').symlink_to('/etc/passwd')
        self.assertNotEqual(self.resolve()[0], 0)
        (self.root/'dns.json').unlink()
        (self.root/'subscriptions/template').symlink_to('/etc')
        self.assertNotEqual(self.resolve()[0], 0)


class InventoryOptions(unittest.TestCase):
    def setUp(self):
        self.work = Path(tempfile.mkdtemp(prefix='tony-options.', dir='/data/data/com.termux/files/usr/tmp/opencode'))
        self.addCleanup(shutil.rmtree, self.work)
        self.lib = ROOT/'test-module-src/scripts/subscription-sources.sh'
        # web_sources expects the template root that contains subscriptions/.
        self.root = self.work/'config'
        self.store = self.root/'subscriptions'
        self.store.mkdir(parents=True)
        self.index = self.store/'index.json'

    def check(self, entry):
        self.index.write_text(json.dumps([entry]))
        out = self.work/'out.json'
        p = subprocess.run(['/system/bin/sh', '-c',
                            '. "$1"; valid_index "$2" "$3" && web_sources "$4" "$5" "$3"',
                            'check', self.lib, self.index, fixture.YQ, self.root, out], capture_output=True, text=True)
        if p.returncode:
            return None
        return json.loads(out.read_text())

    def test_options_merge_and_default_client(self):
        cache = self.store/('c'*32+'.cache')
        row = self.check({'tag': 'a', 'file': 'c'*32+'.cache', 'url': 'https://example.invalid/sub',
                          'update_interval': '12h',
                          'options': {'health_check': {'interval': '1m'}, 'enabled': False}})
        self.assertEqual(row, [{'tag': 'a', 'type': 'remote', 'path': str(cache),
                                'url': 'https://example.invalid/sub', 'update_interval': '12h',
                                'http_client': {'headers': {'User-Agent': 'sing-box'}},
                                'health_check': {'interval': '1m'}, 'enabled': False}])
        local = self.check({'tag': 'b', 'file': 'd'*32+'.json',
                            'options': {'http_client': {'headers': {'User-Agent': 'x'}}}})
        self.assertEqual(local[0]['type'], 'local')
        self.assertEqual(local[0]['http_client'], {'headers': {'User-Agent': 'x'}})
        self.assertNotIn('options', local[0])

    def test_unknown_option_keys_rejected(self):
        for options in ({'bad': 1}, {'enabled': 'yes'}, {'health_check': []}, {'http_client': 'x'}):
            self.assertIsNone(self.check({'tag': 'a', 'file': 'e'*32+'.json', 'options': options}), options)


if __name__ == '__main__':
    unittest.main()

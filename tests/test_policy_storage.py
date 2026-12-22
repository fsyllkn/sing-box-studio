"""Storage RPC in private synthetic trees, including interruption between file renames."""
import base64
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

import test_default_single_provider as fixtures

MODULE = Path(__file__).resolve().parents[1] / 'test-module-src'
EMPTY = dict(version=1, enabled=True, groups=[], rules=[], apps=[])


def sample():
    group = dict(id='group_ab', name='示例 🌐', type='selector', enabled=True, sources=['self'],
                 interrupt_exist_connections=True,
                 filter=dict(mode='keyword', match='any', include=['东京'], exclude=[], ignore_case=True))
    rule = dict(id='rule_a', name='示例域名', type='domain_suffix', enabled=True, priority='normal',
                values=['example.org'], target=dict(kind='custom', id='group_ab'))
    apps = [dict(package='org.example.app', mode='override', target=dict(kind='builtin', tag='direct')),
            dict(package='org.example.more', mode='follow')]
    return dict(EMPTY, groups=[group], rules=[rule], apps=apps)


class PolicyStorage(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name) / 'data'
        for folder in ('config', 'defaults/config', 'runtime', 'bin', 'scripts'):
            (self.base / folder).mkdir(parents=True)
        shutil.copy(MODULE / 'bin/yq', self.base / 'bin/yq')
        for name in ('validate-policy.sh', 'policy-settings.sh', 'app-whitelist.sh', 'policy-groups.sh', 'policy-preview.sh','subscription-sources.sh'):
            source = (MODULE / 'scripts' / name).read_text()
            (self.base / 'scripts' / name).write_text(source.replace('BASE=/data/adb/sh_singbox_test', 'BASE=' + str(self.base)))
        self.helper = self.base / 'scripts/policy-settings.sh'
        self.policy = self.base / 'config/policy.json'
        self.packages = self.base / 'config/include-packages.json'
        self.pending = self.base / 'config/.policy-pending'
        self.packages.write_text('["org.example.old"]\n')
        shutil.copy(self.packages, self.base / 'defaults/config/include-packages.json')
        for folder in ('config', 'defaults/config'):
            (self.base/folder/'groups.json').write_text('[{"type":"direct","tag":"direct"}]')
            (self.base/folder/'providers.json').write_text('[{"type":"local","tag":"self","path":"/data/adb/sh_singbox_test/providers/local.json"}]')

    def rpc(self, op='read', request=None, target='custom', ok=True, raw=None):
        cmd = ['/system/bin/sh', self.helper, op, target]
        if raw is not None or request is not None:
            cmd.append(base64.b64encode((raw if raw is not None else json.dumps(request)).encode()).decode())
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
        self.assertEqual(res.returncode == 0, ok, res.stdout + res.stderr)
        if ok:
            return json.loads(res.stdout)
        return res

    def history(self, target='custom'):
        return self.rpc('history', target=target)['backups']

    def edit(self):
        return dict(self.rpc(), policy=sample(), packages=['org.example.app'])

    def check_policy(self, policy, ok):
        self.policy.write_text(json.dumps(policy) if isinstance(policy, dict) else policy)
        res = subprocess.run(['/system/bin/sh', self.base/'scripts/validate-policy.sh', self.policy,
                              self.base/'bin/yq'], capture_output=True, text=True, timeout=5)
        self.assertEqual(res.returncode == 0, ok, res.stderr)

    def test_old_template_reads_without_creating_policy(self):
        self.assertEqual(self.rpc()['policy'], EMPTY)
        self.assertFalse(self.policy.exists())
        self.assertEqual(self.history(), [])
        self.assertFalse((self.base / 'policy-backups').exists())

    def test_read_only_app_projection(self):
        helper = self.base/'scripts/app-routes.sh'
        source = (MODULE/'scripts/app-routes.sh').read_text().replace('BASE=/data/adb/sh_singbox_test','BASE='+str(self.base))
        # Isolate the PID identity check from the actual device's core.
        helper.write_text(source.replace('"$BASE/bin/sing-box"', '"'+os.readlink('/proc/self/exe')+'"'))
        def inspect(target='custom'):
            raw = subprocess.check_output(['/system/bin/sh',helper,target])
            self.assertNotIn(b'private-data',raw)
            return json.loads(raw)
        pkg='com.example.bank'
        rows=[dict(package_name=[pkg],protocol='quic',action='reject'),
              dict(package_name=pkg,domain=['private-data'],outbound='conditional'),
              dict(package_name_regex=['.*'],outbound='regex'),
              dict(package_name=[pkg,'com.example.other'],outbound='AI'),
              dict(package_name='org.test.block',action='reject')]
        (self.base/'config/route.json').write_text(json.dumps(dict(rules=rows)))
        (self.base/'defaults/config/route.json').write_text('{"rules":[]}')
        rt=self.base/'runtime'
        config=dict(route=dict(rules=[dict(package_name=pkg,action='route',outbound='home')]+rows),
                    providers=['private-data'],inbounds=[dict(type='ebpf',local=dict(enabled=True,include_package=[pkg]))])
        (rt/'config.json').write_text(json.dumps(config))
        self.assertEqual(inspect()['state'],'unavailable')
        for name,value in [('core.pid',str(os.getpid())),('status','running'),('active.mode','user')]:
            (rt/name).write_text(value)
        result=inspect()
        self.assertEqual(result['template']['rules'],[dict(packages=[pkg,'com.example.other'],outbound='AI'),dict(packages=['org.test.block'],outbound=None)])
        self.assertEqual(result['runtime']['rules'],[dict(packages=[pkg],outbound='home')]+result['template']['rules'])
        self.assertEqual(result['runtime']['included'],[pkg])
        self.assertEqual(inspect('defaults'),dict(template=dict(rules=[],included=[]),state='other',runtime=None))
        (rt/'status').write_text('fallback'); (rt/'active.mode').write_text('fallback')
        self.assertEqual(inspect('defaults')['state'],'running')
        self.assertIsNone(inspect()['runtime'])
        (rt/'status').write_text('stopped')
        self.assertIsNone(inspect('defaults')['runtime'])
        self.assertFalse(self.policy.exists())

    def test_direct_saves_without_node_preview_or_core(self):
        for script in ('policy-preview.sh','policy-groups.sh'):
            (self.base/'scripts'/script).unlink()
        before = self.rpc()
        result = self.rpc('save-apps',dict(revision=before['revision'],packages=['org.example.one']))
        self.assertFalse(self.policy.exists())
        self.assertEqual(result['packages'],['org.example.one'])
        self.assertEqual(result,self.rpc())
        inode = self.packages.stat().st_ino
        off = self.rpc('toggle',dict(revision=result['revision'],enabled=False))
        self.assertEqual(off['policy'],dict(EMPTY,enabled=False))
        self.assertEqual(self.packages.stat().st_ino,inode)
        self.rpc('toggle',dict(revision=result['revision'],enabled=True),ok=False)
        on = self.rpc('toggle',dict(revision=off['revision'],enabled=True))
        self.assertEqual(on['policy'],EMPTY)
        self.assertEqual(len(self.history()),3)
        self.assertFalse((self.base/'runtime/restart').exists())

    def test_app_fields_only_and_strict_payloads(self):
        state = self.rpc('save',self.edit())
        rev = state['revision']
        for op,extra in [('toggle',dict(enabled=1)),('toggle',dict(enabled=False,apps=[])),
                         ('save-apps',dict(groups=[])),('save-apps',{'apps,packages':[]}),
                         ('save-apps',dict(packages=['bad'])),('save-apps',dict(apps=[{}]))]:
            self.rpc(op,dict(revision=rev,**extra),ok=False)
        self.assertEqual(self.rpc(),state)
        inode=self.policy.stat().st_ino
        result=self.rpc('save-apps',dict(revision=rev,packages=['com.new.app']))
        self.assertEqual(self.policy.stat().st_ino,inode)
        self.assertEqual(result['policy'],sample())
        apps=[dict(package='com.new.app',mode='follow')]
        self.rpc('save-apps',dict(revision=result['revision'],apps=apps),ok=False)
        self.rpc('save-apps',dict(revision=result['revision'],apps=[],packages=[]),ok=False)
        inode=self.packages.stat().st_ino
        result=self.rpc('save',dict(revision=result['revision'],policy=dict(sample(),apps=apps)))
        self.assertEqual(self.packages.stat().st_ino,inode)
        self.assertEqual(result['policy'],dict(sample(),apps=apps))
        self.assertEqual(result['packages'],['com.new.app'])
        result=self.rpc('save',dict(revision=result['revision'],policy=dict(sample(),apps=[])))
        self.assertEqual(result['policy'],dict(sample(),apps=[]))
        self.assertEqual(result['packages'],['com.new.app'])
        self.assertEqual(result,self.rpc())

    def test_nonempty_roundtrip_and_template_isolation(self):
        other = self.rpc(target='defaults')
        change = self.edit()
        self.rpc('save', change, target='defaults', ok=False)
        saved = self.rpc('save', change)
        self.assertEqual(saved, self.rpc())
        self.assertEqual(saved['policy'], sample())
        self.assertEqual(saved['packages'], change['packages'])
        self.assertEqual(other, self.rpc(target='defaults'))
        for f in (self.policy, self.packages):
            self.assertEqual(f.stat().st_mode & 0o777, 0o600)
        self.assertFalse((self.base/'runtime/restart').exists())

    def test_restore_missing_then_undo(self):
        before = self.rpc()
        edited = self.rpc('save', self.edit())
        first, = self.history()
        restored = self.rpc('restore', dict(revision=edited['revision'], backup=first))
        self.assertEqual(restored, before)
        self.assertFalse(self.policy.exists())
        second, = set(self.history()) - {first}
        self.assertEqual(self.rpc('restore', dict(revision=before['revision'], backup=second)), edited)

    def test_defaults_save_and_noop(self):
        default = self.rpc(target='defaults')
        saved = self.rpc('save', dict(default, packages=[]), target='defaults')
        self.assertEqual(self.rpc('save', saved, target='defaults'), saved)
        self.assertEqual(len(self.history('defaults')), 1)
        self.assertEqual(self.history(), [])
        self.assertFalse(self.policy.exists())

    def test_backup_integrity(self):
        saved = self.rpc('save', self.edit())
        first, = self.history()
        (self.base/'policy-backups/custom'/first/self.packages.name).write_text('[]')
        for key in (first, '../custom/'+first):
            self.rpc('restore', dict(revision=saved['revision'], backup=key), ok=False)
        self.assertEqual(self.rpc(), saved)

    def test_revision_covers_both_inputs(self):
        change = self.edit()
        self.packages.write_text('[]')
        self.rpc('save', change, ok=False)
        change = self.edit()
        self.policy.write_text(json.dumps(EMPTY))
        self.rpc('save', change, ok=False)
        self.assertEqual(self.history(), [])

    def test_restore_can_repair_corrupt_policy(self):
        original = self.rpc()
        self.rpc('save', self.edit())
        backup, = self.history()
        self.policy.write_text('{broken')
        self.rpc(ok=False)
        revision = self.rpc('history')['revision']
        self.assertEqual(self.rpc('restore', dict(revision=revision, backup=backup)), original)
        self.assertTrue(any((self.base/'policy-backups/custom'/name/'policy.json').read_text() == '{broken'
                            for name in self.history() if (self.base/'policy-backups/custom'/name/'policy.json').exists()))

    def test_version_errors_are_distinct(self):
        for data, code, msg in [('{broken', 1, 'Invalid policy data'), ('{"version":12}', 3, 'Unsupported policy version: 12'),
                                ('{"version":"2"}', 1, 'Invalid policy data'), ('{"version":2,"version":1}', 1, 'Invalid policy data')]:
            self.policy.write_text(data)
            result = self.rpc(ok=False)
            self.assertEqual((result.returncode, result.stderr.strip()), (code, msg))
            self.assertEqual(self.policy.read_text(), data)

    def test_escaped_unicode_policy_read(self):
        self.policy.write_text(json.dumps(sample(), ensure_ascii=True))
        self.assertEqual(self.rpc()['policy'], sample())

    def test_include_must_not_be_empty(self):
        for match in ('any', 'all'):
            p = sample()
            p['groups'][0]['filter'].update(match=match, include=[])
            self.check_policy(p, False)

    def test_writer_and_snapshot_lock_exclusion(self):
        fd = os.open(self.base, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            self.rpc(ok=False)
        finally:
            os.close(fd)

    def test_reject_malformed_and_future_data(self):
        raw = json.dumps(sample())
        for data in ('{', raw+raw, raw.replace('"match":', '"match":"all","match":'),
                     dict(EMPTY, version=2), dict(EMPTY, version='1'), dict(EMPTY, enabled=1),
                     dict(EMPTY, extension=True), dict(EMPTY, groups={}), dict(EMPTY, rules=None)):
            with self.subTest(value=str(data)[:55]):
                self.check_policy(data, False)

    def test_reject_ambiguous_groups(self):
        for k, value in [('id','*'), ('type','unsupported'), ('sources',[]), ('sources',['a','a']),
                         ('sources',[1]), ('name',' '), ('enabled','true'), ('filter',{})]:
            with self.subTest(field=k, value=value):
                p = sample()
                p['groups'][0][k] = value
                self.check_policy(p, False)
        p = sample()
        p['groups'].append(dict(p['groups'][0], id='g2'))
        self.check_policy(p, False)

    def test_id_match_is_exact(self):
        for name in ('group_a', 'group_*', 'group_aB', 'missing', ''):
            p = sample()
            p['rules'][0]['target']['id'] = name
            self.check_policy(p, False)
        p = sample()
        p['rules'][0]['id'] = 'group_ab'
        self.check_policy(p, False)

    def test_app_and_rule_validation(self):
        p = sample()
        p['apps'][0]['target'] = {'kind':'reject'}
        self.check_policy(p, True)
        self.check_policy(dict(p, apps=p['apps']*2), False)
        for section, key, value in [('apps','package','invalid'), ('apps','mode','follow'),
                                    ('apps','target',{'kind':'custom','id':'group_a'}),
                                    ('rules','priority','other'), ('rules','values',[]),
                                    ('rules','type','unknown'), ('rules','values',['a','a'])]:
            bad = sample()
            bad[section][0][key] = value
            self.check_policy(bad, False)

    def test_bad_request_preserves_both_inputs(self):
        change = self.edit()
        raw = json.dumps(change)
        for data in [raw+raw, raw.replace('"mode":', '"mode":"follow","mode":'),
                     json.dumps(dict(change, packages=['org.example.app']*2)),
                     json.dumps(dict(change, policy=dict(EMPTY, version=9)))]:
            self.rpc('save', raw=data, ok=False)
        self.assertFalse(self.policy.exists())
        self.assertEqual(self.history(), [])
        self.assertEqual(self.packages.read_text(), '["org.example.old"]\n')

    def test_invalid_existing_policy_never_overwritten(self):
        change = self.edit()
        self.policy.write_text('{broken')
        self.rpc('save', change, ok=False)
        self.assertEqual(self.policy.read_text(), '{broken')

    def test_action_and_install_exclusion(self):
        change = self.edit()
        with (self.base/'runtime/action.lock').open('a') as action:
            fcntl.flock(action, fcntl.LOCK_EX)
            self.rpc('save', change, ok=False)
        Path(str(self.base)+'.install-lock').mkdir()
        self.rpc('save', change, ok=False)
        self.assertFalse(self.policy.exists())

    def test_fixed_paths_and_symlinks(self):
        self.rpc(target='../config', ok=False)
        self.policy.symlink_to(self.packages)
        self.rpc(ok=False)
        self.policy.unlink()
        (self.base/'policy-backups').symlink_to(self.base/'defaults')
        self.rpc(ok=False)

    def interrupt(self, statement):
        original = self.helper.read_text()
        needle = 'mv -f "$work/replace" "$cfg/$name"'
        self.assertIn(needle, original)
        change = self.edit()
        self.helper.write_text(original.replace(needle, needle+'\n        '+statement))
        try:
            self.rpc('save', change, ok=False)
        finally:
            self.helper.write_text(original)

    def test_mid_commit_error_rolls_back(self):
        before = self.rpc()
        self.interrupt('if [ "$1" = "$next" ]; then exit 1; fi')
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.rpc(), before)

    def test_kill_between_replacements(self):
        before = self.rpc('save', dict(self.rpc(), policy=EMPTY))
        self.interrupt('kill -9 $$')
        self.assertTrue(self.pending.is_dir())
        res = subprocess.run(['/system/bin/sh', self.helper.with_name('app-whitelist.sh'),'read','custom'],capture_output=True)
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(self.rpc(), before)
        self.assertFalse(self.pending.exists())

    def test_empty_build_semantics_and_uncommitted_pair(self):
        fx = fixtures.DefaultProviderTests()
        fx.setUp()
        self.addCleanup(fx.doCleanups)
        fx.local()
        original = fx.build()
        fx.put('defaults/config/policy.json', EMPTY)
        self.assertEqual(fx.build(), original)
        packages = fx.base/'defaults/config/include-packages.json'
        packages.rename(fx.base/'other.json')
        packages.symlink_to(fx.base/'other.json')
        fx.build(ok=False)
        packages.unlink()
        (fx.base/'other.json').rename(packages)
        (fx.base/'defaults/config/.policy-pending').mkdir()
        fx.build(ok=False)
        self.assertEqual(json.loads((fx.base/'runtime/config.json').read_text()), original)

    def test_staged_upgrade_keeps_policy_history(self):
        from test_full_activation import Activation, ROOT
        fx = Activation()
        fx.setUp()
        self.addCleanup(fx.doCleanups)
        # Exercise current source against the existing private package inputs.
        shutil.copytree(MODULE/'scripts', fx.mod/'scripts', dirs_exist_ok=True)
        shutil.copytree(ROOT/'full-module-src/scripts', fx.mod/'scripts', dirs_exist_ok=True)
        fx.previous('0.7.1-full-private')
        for folder in ('config','defaults/config'):
            (fx.b/folder/'policy.json').write_text(json.dumps(EMPTY))
        history = fx.b/'policy-backups/custom/retained'
        history.mkdir(parents=True)
        (history/'policy.json').write_text('history')
        fx.stage()
        fx.native()
        fx.check()
        self.assertEqual((fx.b/'policy-backups/custom/retained/policy.json').read_text(), 'history')
        self.assertEqual(json.loads((fx.b/'config/policy.json').read_text()), EMPTY)


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

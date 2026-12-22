"""Synthetic home migration/build/RPC; never reads live device configuration."""
import base64
import copy
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import test_default_single_provider as p

ROOT = Path(__file__).resolve().parents[1]
YQ = ROOT / 'test-module-src/bin/yq'
HOME = {'version': 2, 'enabled': True, 'routes': [
    {'name': '家中 LAN', 'enabled': True, 'outbound': 'home-lan', 'ip_cidr': ['192.168.68.0/24'], 'direct_wifi_ssid': ['Synthetic Home WiFi']},
    {'name': '节点内网', 'enabled': True, 'outbound': 'cahome', 'ip_cidr': ['10.0.0.0/24'], 'direct_wifi_ssid': []},
]}


class HomeTests(unittest.TestCase):
    def setUp(self):
        self.work = Path(tempfile.mkdtemp(prefix='tony-home-v2.', dir='/data/data/com.termux/files/usr/tmp/opencode'))
        self.addCleanup(shutil.rmtree, self.work)
        self.base = self.work / 'data'
        for name in ['config', 'bin', 'scripts']:
            (self.base / name).mkdir(parents=True)
        shutil.copyfile(YQ, self.base / 'bin/yq')
        (self.base / 'bin/yq').chmod(0o700)
        shutil.copyfile(ROOT / 'test-module-src/scripts/validate-home-settings.sh', self.base / 'scripts/validate-home-settings.sh')
        shutil.copyfile(ROOT / 'test-module-src/scripts/subscription-sources.sh', self.base / 'scripts/subscription-sources.sh')
        self.file = self.base / 'config/home-network.json'
        self.file.write_text(json.dumps(HOME, ensure_ascii=False))
        self.groups = [{'type': 'selector', 'tag': 'home-lan', 'outbounds': ['direct']}, {'type': 'selector', 'tag': 'cahome', 'outbounds': ['direct']}, {'type': 'direct', 'tag': 'direct'}]
        (self.base / 'config/groups.json').write_text(json.dumps(self.groups))
        self.helper = self.work / 'rpc.sh'
        source = (ROOT / 'test-module-src/scripts/home-settings.sh').read_text()
        # The helper resolves its sibling library, not the module tree.
        shutil.copyfile(ROOT / 'test-module-src/scripts/subscription-sources.sh', self.work / 'subscription-sources.sh')
        self.helper.write_text(source.replace('BASE=/data/adb/sh_singbox_test', 'BASE=' + str(self.base)))

    def command(self, args, ok=True):
        result = subprocess.run(['/system/bin/sh'] + list(map(str, args)), capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode == 0, ok, result.stderr + result.stdout)
        return result.stdout

    def rpc(self, op='read', state=None, ok=True, raw=None):
        args = [self.helper, op, 'custom']
        if state is not None or raw is not None:
            args.append(base64.b64encode((raw if raw is not None else json.dumps(state, ensure_ascii=False)).encode()).decode())
        output = self.command(args, ok)
        return json.loads(output) if ok else None

    def validate(self, home, ok=True):
        self.file.write_text(json.dumps(home, ensure_ascii=False))
        self.command([self.base / 'scripts/validate-home-settings.sh', self.file, YQ], ok)

    def test_validator_valid_empty_disabled_and_unicode(self):
        self.validate(HOME)
        self.validate({'version': 2, 'enabled': False, 'routes': []})
        home = copy.deepcopy(HOME); home['routes'][0]['direct_wifi_ssid'] = ['家中 WiFi', ' leading trailing ']
        self.validate(home)

    def test_equivalent_networks_and_disabled_draft(self):
        h = copy.deepcopy(HOME)
        h['routes'][0]['ip_cidr'] = ['10.0.0.1/24']
        self.validate(h, False)
        h['routes'][0].update(enabled=False, ip_cidr=[])
        self.validate(h)
        h['routes'][0]['enabled'] = True
        self.validate(h, False)

    def test_master_off_can_disable_missing_group(self):
        s = self.rpc()
        s['settings']['routes'][0]['outbound'] = 'removed'
        s['settings']['enabled'] = False
        request = {k:s[k] for k in ('revision','settings')}
        saved = self.rpc('save', request)
        saved['settings']['enabled'] = True
        self.rpc('save', saved, ok=False)

    def test_dns_prefix_retained_and_empty_home_noop(self):
        c = self.work / 'candidate.json'
        prefix = [{'action':'sniff'}, {'port':53, 'network':'udp','action':'hijack-dns'},
                  {'action':'hijack-dns','type':'logical','mode':'or','rules':[{'protocol':'dns'},{'port':53}]}]
        old = {'outbounds':self.groups, 'route':{'rules':prefix + [{'ip_is_private':True,'outbound':'direct'}]}}
        for routes in ([], [dict(r, enabled=False) for r in HOME['routes']], HOME['routes']):
            c.write_text(json.dumps(old))
            self.file.write_text(json.dumps(dict(HOME, routes=routes)))
            self.command([ROOT/'test-module-src/scripts/apply-home-network.sh', c, self.file, YQ])
            result = json.loads(c.read_text())
            if routes != HOME['routes']:
                self.assertEqual(result,old)
            else:
                rules = result['route']['rules']
                self.assertEqual(rules[:3]+rules[6:],old['route']['rules'])
                self.assertEqual([r['outbound'] for r in rules[3:6]],['direct','home-lan','cahome'])

    def test_validator_rejects_cidrs_duplicate_keys_ssids_and_schema(self):
        for cidr in ['10.0.0.0', '10.0.0.0/33', '999.1.1.1/24', '10.0.0.0/24;id', '::/0', '10.0.0.0/24\n']:
            home = copy.deepcopy(HOME); home['routes'][0]['ip_cidr'] = [cidr]; self.validate(home, False)
        for ssid in ['中' * 11, 'line\nbreak', '']:
            home = copy.deepcopy(HOME); home['routes'][0]['direct_wifi_ssid'] = [ssid]; self.validate(home, False)
        home = copy.deepcopy(HOME); home['routes'][1]['ip_cidr'] = home['routes'][0]['ip_cidr']; self.validate(home, False)
        home = copy.deepcopy(HOME); home['enabled'] = 'false'; self.validate(home, False)
        home = copy.deepcopy(HOME); home['unexpected'] = True; self.validate(home, False)

    def test_check_uses_only_draft_and_never_writes_settings(self):
        before = self.file.read_bytes()
        state = self.rpc(); del state['outbounds'], state['groupSources']
        state['settings']['routes'][0]['name'] = 'OnlyDraft'
        build = self.base / 'scripts/build-yq.sh'
        build.write_text('''set -eu
[ "$SH_BUILD_DRY_RUN" = 1 ] && [ "$#" = 0 ] || exit 1
grep -q OnlyDraft "$SH_HOME_DRAFT" || exit 1
echo 'WARNING: synthetic'
''')
        self.assertEqual(self.rpc('check',state),{'warning':True})
        self.rpc('check',dict(state,revision='0'*64),ok=False)
        state['settings']['routes'][0]['outbound'] = 'home'
        self.rpc('check',state,ok=False)
        state['settings']['routes'][0]['outbound'] = 'home-lan'
        build.write_text('exit 1\n')
        self.rpc('check',state,ok=False)
        self.assertEqual(self.file.read_bytes(),before)
        self.assertFalse((self.base/'home-settings-backups').exists())
        self.assertFalse((self.base/'config/.home-settings-lock').exists())

    def test_rpc_save_unicode_revision_backup_no_route_write(self):
        route = self.base / 'config/route.json'; route.write_text('{"rules":[]}')
        state = self.rpc()
        self.assertEqual(state['outbounds'], ['home-lan', 'cahome', 'direct'])
        state = {key: state[key] for key in ['revision', 'settings']}
        state['settings']['routes'][0]['direct_wifi_ssid'] = ['家里 WiFi']
        before = self.file.read_bytes()
        fd = os.open(self.base, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            self.rpc('save', state, ok=False)
            self.assertEqual(self.file.read_bytes(), before)
        finally:
            os.close(fd)
        saved = self.rpc('save', state)
        self.assertEqual(saved['settings']['routes'][0]['direct_wifi_ssid'], ['家里 WiFi'])
        self.assertNotEqual(saved['revision'], state['revision'])
        backups = list((self.base / 'home-settings-backups').glob('*.json'))
        self.assertEqual(len(backups), 1); self.assertEqual(backups[0].read_bytes(), before)
        self.assertEqual(self.file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(route.read_text(), '{"rules":[]}')
        self.assertFalse((self.base / 'runtime').exists())
        self.rpc('save', state, ok=False)

    def test_rpc_missing_outbound_and_symlink_rejected(self):
        state = self.rpc(); del state['outbounds'], state['groupSources']; state['settings']['routes'][0]['outbound'] = 'missing'
        self.rpc('save', state, ok=False)
        self.file.unlink(); self.file.symlink_to(self.base / 'config/groups.json'); self.rpc(ok=False)

    def test_rpc_custom_policy_groups_join_outbounds(self):
        policy = {'version': 1, 'enabled': True, 'groups': [
            {'id': 'g1', 'name': '回家组', 'enabled': True, 'sources': ['x'], 'interrupt_exist_connections': True,
             'filter': {'mode': 'keyword', 'match': 'any', 'include': ['东京'], 'exclude': [], 'ignore_case': True}}],
            'rules': [], 'apps': []}
        (self.base / 'config/policy.json').write_text(json.dumps(policy, ensure_ascii=False))
        state = self.rpc()
        self.assertEqual(state['outbounds'], ['home-lan', 'cahome', 'direct', '回家组'])
        self.assertEqual([g for g in state['groupSources'] if g['tag'] == '回家组'][0]['sources'], ['x'])
        # Enabled routes may select a custom policy group as their outbound.
        del state['outbounds'], state['groupSources']
        state['settings']['routes'][0]['outbound'] = '回家组'
        self.rpc('save', state)
        self.assertEqual(json.loads(self.file.read_text())['routes'][0]['outbound'], '回家组')
        policy['enabled'] = False
        (self.base / 'config/policy.json').write_text(json.dumps(policy))
        self.assertNotIn('回家组', self.rpc()['outbounds'])
        policy['enabled'] = True
        # Disabling the group removes it from the selectable catalog again.
        policy['groups'][0]['enabled'] = False
        (self.base / 'config/policy.json').write_text(json.dumps(policy, ensure_ascii=False))
        state = self.rpc()
        self.assertNotIn('回家组', state['outbounds'])
        del state['outbounds'], state['groupSources']
        self.rpc('save', state, ok=False)

    def test_rpc_malformed_and_duplicate_request_rejected(self):
        state = self.rpc(); del state['outbounds'], state['groupSources']
        for raw in ['{bad', json.dumps(state) + '\n' + json.dumps(state),
                    '{"revision":"' + state['revision'] + '","revision":"' + state['revision'] + '","settings":{}}']:
            self.rpc('save', raw=raw, ok=False)

    def test_apply_order_switch_off_and_no_source_mutation(self):
        candidate = self.work / 'candidate.json'
        original = {'outbounds': self.groups, 'providers': [], 'route': {'rules': [{'ip_is_private': True, 'action': 'route', 'outbound': 'direct'}, {'clash_mode': 'Global', 'outbound': 'direct'}]}}
        before = self.file.read_bytes()
        candidate.write_text(json.dumps(original))
        self.command([ROOT / 'test-module-src/scripts/apply-home-network.sh', candidate, self.file, YQ])
        result = json.loads(candidate.read_text())
        rules = result['route']['rules']
        self.assertEqual(len(rules), 5)
        self.assertEqual(rules[0]['rules'][0]['wifi_ssid'], ['Synthetic Home WiFi'])
        self.assertEqual(rules[1]['outbound'], 'home-lan')
        self.assertEqual(rules[2]['outbound'], 'cahome')
        self.assertEqual(rules[3:], original['route']['rules'])
        self.assertEqual(self.file.read_bytes(), before)
        home = copy.deepcopy(HOME); home['enabled'] = False; self.validate(home)
        candidate.write_text(json.dumps(original))
        self.command([ROOT / 'test-module-src/scripts/apply-home-network.sh', candidate, self.file, YQ])
        self.assertEqual(json.loads(candidate.read_text()), original)
        home['enabled'] = True; home['routes'][0]['enabled'] = False; self.validate(home)
        candidate.write_text(json.dumps(original))
        self.command([ROOT / 'test-module-src/scripts/apply-home-network.sh', candidate, self.file, YQ])
        self.assertFalse(any(r.get('outbound') == 'home-lan' for r in json.loads(candidate.read_text())['route']['rules']))

    def test_migration_exact_old_rules_only_and_idempotent(self):
        legacy = {'enabled': False, 'sources': [], 'node_include': '', 'ip_cidr': [], 'direct_wifi_ssid': []}
        self.file.write_text(json.dumps(legacy))
        exact = [
            {'type': 'logical', 'mode': 'and', 'rules': [{'wifi_ssid': ['Synthetic Home']}, {'ip_cidr': ['192.168.68.0/24']}], 'action': 'route', 'outbound': 'direct'},
            {'ip_cidr': ['192.168.68.0/24'], 'action': 'route', 'outbound': '🏠home-lan'},
            {'ip_cidr': ['10.0.0.0/24'], 'action': 'route', 'outbound': '🇨🇦cahome'},
        ]
        unrelated = [{'ip_is_private': True, 'action': 'route', 'outbound': 'direct'},
                     {'ip_cidr': ['10.1.0.0/16'], 'action': 'route', 'outbound': 'other'},
                     dict(exact[1], package_name=['com.example.private'])]
        route = self.base / 'config/route.json'; route.write_text(json.dumps({'rules': exact + unrelated}, ensure_ascii=False))
        self.command([ROOT / 'test-module-src/scripts/migrate-home.sh', self.base, YQ])
        settings = json.loads(self.file.read_text())
        self.assertTrue(settings['enabled']); self.assertEqual(len(settings['routes']), 2)
        self.assertEqual(settings['routes'][0]['direct_wifi_ssid'], ['Synthetic Home'])
        self.assertEqual(json.loads(route.read_text())['rules'], unrelated)
        before = self.file.read_bytes(), route.read_bytes()
        self.command([ROOT / 'test-module-src/scripts/migrate-home.sh', self.base, YQ])
        self.assertEqual(before, (self.file.read_bytes(), route.read_bytes()))

    def test_full_builder_custom_runtime_and_basic_fallback(self):
        builder = p.DefaultProviderTests(); builder.setUp()
        try:
            builder.local()
            shutil.copytree(builder.base / 'defaults/providers', builder.base / 'providers', dirs_exist_ok=True)
            shutil.copyfile(builder.base / 'defaults/config/providers.json', builder.base / 'config/providers.json')
            builder.put('config/groups.json', [{'type': 'selector', 'tag': 'proxy', 'sources': ['only-local']}] + self.groups)
            builder.put('defaults/config/groups.json', [{'type': 'selector', 'tag': 'proxy', 'sources': 'all'}, {'type': 'direct', 'tag': 'direct'}])
            builder.put('config/home-network.json', HOME)
            config = builder.build(mode='')
            self.assertEqual([r.get('outbound') for r in config['route']['rules']], ['direct', 'home-lan', 'cahome'])
            builder.run_core()
            home = copy.deepcopy(HOME); home['enabled'] = False; builder.put('config/home-network.json', home)
            self.assertEqual(builder.build(mode='')['route']['rules'], [])
            for mode in ['--default', '--default-with-providers']:
                # Fallbacks use their selected default profile, independently of user settings.
                builder.put('defaults/config/groups.json', [{'type': 'selector', 'tag': 'proxy', 'outbounds': ['direct']}] + self.groups)
                builder.put('defaults/config/home-network.json', HOME)
                builder.put('config/home-network.json', home)
                config = builder.build(mode=mode)
                self.assertEqual([r.get('outbound') for r in config['route']['rules']], ['direct', 'home-lan', 'cahome'])
                builder.run_core()
        finally:
            builder.doCleanups()

    def test_generated_legacy_selector_and_missing_target(self):
        candidate = self.work / 'candidate.json'
        original = {'outbounds': self.groups, 'providers': [{'tag': 'test-source'}], 'route': {'rules': []}}
        home = copy.deepcopy(HOME)
        home['routes'] = [{'name': '旧 selector', 'enabled': True, 'outbound': 'home-network', 'sources': ['test-source'], 'node_include': '^TEST', 'ip_cidr': ['10.2.0.0/16'], 'direct_wifi_ssid': []}]
        self.validate(home)
        candidate.write_text(json.dumps(original))
        self.command([ROOT / 'test-module-src/scripts/apply-home-network.sh', candidate, self.file, YQ])
        result = json.loads(candidate.read_text())
        self.assertEqual(result['outbounds'][-1]['tag'], 'home-network')
        self.assertEqual(result['outbounds'][-1]['providers'], ['test-source'])
        self.assertEqual(result['route']['rules'][0]['outbound'], 'home-network')
        self.file.write_text(json.dumps(HOME)); original['outbounds'] = []
        candidate.write_text(json.dumps(original))
        self.command([ROOT / 'test-module-src/scripts/apply-home-network.sh', candidate, self.file, YQ], False)

    def test_transactional_upgrade_migration_and_backup(self):
        payload, installed = self.work / 'payload', self.work / 'installed'
        for name in ['config', 'bin', 'scripts', 'defaults/config']:
            (payload / name).mkdir(parents=True)
        shutil.copyfile(YQ, payload / 'bin/yq')
        (payload / 'bin/sing-box').write_text('stub')
        (payload / 'bin/sing-box').chmod(0o700)
        (payload / 'bin/yq').chmod(0o700)
        (payload / 'scripts/stub.sh').write_text('exit 0')
        (payload / 'config/base.json').write_text('{}')
        (payload / 'defaults/config/base.json').write_text('{}')
        (payload / 'config/wifi-pause.json').write_text('{"enabled":false,"ssids":[]}')
        (payload / 'config/home-network.json').write_text('{"enabled":false,"sources":[],"node_include":"","ip_cidr":[],"direct_wifi_ssid":[]}')
        (payload / 'config/route.json').write_text('{"rules":[{"ip_cidr":["10.0.0.0/24"],"action":"route","outbound":"🇨🇦cahome"},{"ip_is_private":true,"outbound":"direct"}]}')
        shutil.copyfile(payload / 'config/route.json', payload / 'defaults/config/route.json')
        shutil.copyfile(payload / 'config/home-network.json', payload / 'defaults/config/home-network.json')
        shutil.copytree(payload, installed)
        deploy = [ROOT / 'test-module-src/scripts/upgrade-data.sh', ROOT / 'test-module-src/scripts', installed]
        before_route = (installed / 'config/route.json').read_bytes()
        (installed / 'config/wifi-pause.json').write_text('{"enabled":true,"ssids":["keep-me"]}')
        shutil.copyfile(ROOT / 'test-module-src/scripts/validate-home-settings.sh', payload / 'scripts/validate-home-settings.sh')
        self.command(deploy)
        migrated = json.loads((installed / 'config/home-network.json').read_text())
        self.assertTrue(migrated['enabled'])
        self.assertEqual(migrated['routes'][0]['outbound'], '🇨🇦cahome')
        self.assertEqual(json.loads((installed / 'config/route.json').read_text())['rules'], [{'ip_is_private': True, 'outbound': 'direct'}])
        backups = list(self.work.glob('installed.backup.webui.*'))
        self.assertTrue(any((b / 'config/route.json').read_bytes() == before_route for b in backups))
        self.assertEqual((installed / 'config/wifi-pause.json').read_text(), '{"enabled":true,"ssids":["keep-me"]}')
        migrated['enabled'] = False
        (installed / 'config/home-network.json').write_text(json.dumps(migrated))
        self.command(deploy)
        self.assertFalse(json.loads((installed / 'config/home-network.json').read_text())['enabled'])

    def test_migration_overlap_refuses_without_replacing_inputs(self):
        old = {'enabled': True, 'sources': ['test-source'], 'node_include': '^TEST', 'ip_cidr': ['10.0.0.0/24'], 'direct_wifi_ssid': []}
        self.file.write_text(json.dumps(old))
        route = self.base / 'config/route.json'
        route.write_text('{"rules":[{"ip_cidr":["10.0.0.0/24"],"action":"route","outbound":"🇨🇦cahome"}]}')
        before = self.file.read_bytes(), route.read_bytes()
        self.command([ROOT / 'test-module-src/scripts/migrate-home.sh', self.base, YQ], False)
        self.assertEqual(before, (self.file.read_bytes(), route.read_bytes()))
        self.assertFalse((self.base / 'config/.home-profiles-v2').exists())

    def test_defaults_rpc_is_independent_and_preserves_custom(self):
        default = self.base / 'defaults/config'; default.mkdir(parents=True)
        shutil.copyfile(self.file, default / 'home-network.json')
        groups = copy.deepcopy(self.groups)
        groups[0]['sources'] = ['default-local']
        groups[0]['ignore_me'] = 'private-field'
        (default / 'groups.json').write_text(json.dumps(groups))
        state = json.loads(self.command([self.helper, 'read', 'defaults']))
        self.assertEqual(state['groupSources'][0], {'tag': 'home-lan', 'sources': ['default-local']})
        self.assertNotIn('private-field', json.dumps(state))
        self.assertNotIn('default-local', json.dumps(self.rpc()))
        del state['outbounds'], state['groupSources']; state['settings']['enabled'] = False
        encoded = base64.b64encode(json.dumps(state).encode()).decode()
        self.command([self.helper, 'save', 'defaults', encoded])
        self.assertFalse(json.loads((default / 'home-network.json').read_text())['enabled'])
        self.assertTrue(json.loads(self.file.read_text())['enabled'])

    def test_generated_selector_requires_selected_test_provider(self):
        state = self.rpc()
        request = {key: state[key] for key in ['revision', 'settings']}
        request['settings']['routes'][0].update(outbound='home-network', sources=['test-local'], node_include='^TEST')
        manifest = self.base / 'config/providers.json'
        manifest.write_text('[{"tag":"other"}]')
        self.rpc('save', request, ok=False)
        manifest.write_text('[{"tag":"test-local"}]')
        self.assertEqual(self.rpc('save', request)['settings'], request['settings'])

    def test_test_wifi_placeholder_migrates_to_profile(self):
        self.file.unlink()
        route = self.base / 'config/route.json'
        route.write_text('{"rules":[{"type":"logical","mode":"and","rules":[{},{"ip_cidr":["192.168.68.0/24"]}],"action":"route","outbound":"direct"},{"ip_cidr":["192.168.68.0/24"],"action":"route","outbound":"🏠home-lan"}]}')
        (self.base / 'config/home-wifi.json').write_text('["Synthetic Home","中文 SSID"]')
        self.command([ROOT / 'test-module-src/scripts/migrate-home.sh', self.base, YQ])
        home = json.loads(self.file.read_text())
        self.assertEqual(set(home['routes'][0]['direct_wifi_ssid']), {'Synthetic Home', '中文 SSID'})
        self.assertEqual(json.loads(route.read_text())['rules'], [])


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

"""Network policy layer: selector-targeted apps are automatically forced onto
FakeIP plus group-detoured DoH, managed packages get LAN/v6 route rejects and
the global strategy applies. The scripts are assembled exactly like the
release (modes, trial and network layers before validation), driven with the
stock yq and a stub core: the bundled sing-box cannot run under Termux (see
environment.md), so core-level behaviour stays a device-side check."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
YQ = ROOT / 'assets/bin/yq'
MODULE = ROOT / 'test-module-src'
TEMPLATE = ROOT / 'templates/builtin'
TMP = '/data/data/com.termux/files/usr/tmp/opencode'
NODE = {'type': 'socks', 'tag': 'TEST-NODE', 'server': '192.0.2.1', 'server_port': 9}
GROUP = dict(id='g1', type='selector', name='组一', enabled=True, sources=['only-local'],
             interrupt_exist_connections=True,
             filter=dict(mode='keyword', match='any', include=['T'], exclude=[], ignore_case=True))
EMPTY = dict(version=1, enabled=True, groups=[], rules=[], apps=[])
# include-packages.json content: the eBPF inbound's include_package, i.e. the
# packages whose traffic the core actually takes over.
MANAGED = ['org.example.app', 'org.example.more', 'org.example.direct',
           'org.example.follow', 'org.example.lan']
# ULA (fc00::/7) minus the FakeIP pool (fc00::/18), expressed as CIDRs.
ULA = ['fc00:4000::/18', 'fc00:8000::/17', 'fc01::/16', 'fc02::/15', 'fc04::/14',
       'fc08::/13', 'fc10::/12', 'fc20::/11', 'fc40::/10', 'fc80::/9', 'fd00::/8']


def assemble(with_network):
    """Release-like build-yq.sh: selectors, modes, trial, then optionally the
    network layer, with hashes pinned to the stock templates."""
    text = (MODULE / 'scripts/build-yq.sh').read_text()
    check = '"$SCRIPT_DIR/validate-yq.sh" "$candidate" "$YQ" || exit 1'
    assert text.count(check) == 1
    layers = ''
    for name in ('studio-modes.sh', 'studio-dns-trial.sh', 'studio-network.sh'):
        if name == 'studio-network.sh' and not with_network:
            continue
        body = (ROOT / name).read_text()
        for key in ('dns', 'route'):
            digest = hashlib.sha256((TEMPLATE / f'{key}.json').read_bytes()).hexdigest()
            body = body.replace(f'@{key.upper()}_HASH@', digest)
        layers += '\n' + body
    return text.replace(check, layers + '\n' + check)


class NetworkPolicy(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix='tony-network-policy.', dir=TMP))
        self.addCleanup(shutil.rmtree, self.base)
        for name in ('config', 'providers', 'defaults/config', 'defaults/providers', 'runtime', 'bin'):
            (self.base / name).mkdir(parents=True)
        self.scripts = {}
        for label, with_network in (('plain', False), ('full', True)):
            directory = self.base / f'scripts-{label}'
            shutil.copytree(MODULE / 'scripts', directory)
            (directory / 'subscription-sources.sh').write_text(
                (MODULE / 'scripts/subscription-sources.sh').read_text() + '\n' + (ROOT / 'studio-selectors.sh').read_text())
            (directory / 'build-yq.sh').write_text(assemble(with_network))
            self.scripts[label] = directory / 'build-yq.sh'
        stub = self.base / 'bin/sing-box'
        stub.write_text('#!/system/bin/sh\nexit 0\n')
        stub.chmod(0o700)
        shutil.copyfile(YQ, self.base / 'bin/yq')
        (self.base / 'bin/yq').chmod(0o700)
        groups = [
            {'type': 'selector', 'tag': '🚀proxy', 'outbounds': [], 'interrupt_exist_connections': True, 'sources': ['only-local']},
            {'type': 'selector', 'tag': '🤖AI', 'outbounds': ['🚀proxy'], 'interrupt_exist_connections': True, 'sources': 'all'},
            {'type': 'direct', 'tag': 'direct'},
            {'type': 'selector', 'tag': '🐟漏网之鱼', 'outbounds': ['🚀proxy', 'direct', '🤖AI'], 'default': '🚀proxy', 'interrupt_exist_connections': True},
        ]
        for section in ('config', 'defaults/config'):
            for name in ('base', 'dns', 'route', 'groups'):
                shutil.copyfile(TEMPLATE / f'{name}.json', self.base / section / f'{name}.json')
            (self.base / section / 'home-network.json').write_text('{"version": 2, "enabled": false, "routes": []}')
            (self.base / section / 'include-packages.json').write_text(
                json.dumps(MANAGED) if section == 'config' else '[]')
            (self.base / section / 'providers.json').write_text(json.dumps(
                [{'type': 'local', 'tag': 'only-local', 'path': '/data/adb/sh_singbox_test/providers/only.json'}]
                if section == 'config' else []))
        (self.base / 'defaults/config/policy.json').write_text(json.dumps(EMPTY, ensure_ascii=False))
        (self.base / 'providers/only.json').write_text(json.dumps({'outbounds': [NODE]}))
        self.env = dict(os.environ, SH_SINGBOX_BASE=str(self.base), SH_SINGBOX_YQ=str(YQ), SH_SINGBOX_BIN=str(stub))

    def build(self, policy, label='full', mode='', ok=True):
        before = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in self.base.rglob('*') if p.is_file() and 'runtime' not in p.parts and p.name not in ('policy.json', 'compiled.json') and not p.name.startswith('check')}
        (self.base / 'config/policy.json').write_text(json.dumps(policy, ensure_ascii=False))
        p = subprocess.run(['/system/bin/sh', str(self.scripts[label])] + ([mode] if mode else []),
                            env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode == 0, ok, p.stdout + p.stderr)
        after = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in self.base.rglob('*') if p.is_file() and 'runtime' not in p.parts and p.name not in ('policy.json', 'compiled.json') and not p.name.startswith('check')}
        self.assertEqual(before, after, 'Build must not edit original inputs or caches')
        if not ok:
            return None
        return json.loads((self.base / 'runtime/config.json').read_text())

    def validate(self, policy, ok=True):
        f = self.base / 'policy-check.json'
        f.write_text(json.dumps(policy, ensure_ascii=False))
        p = subprocess.run(['/system/bin/sh', str(MODULE / 'scripts/validate-policy.sh'), str(f), str(YQ)],
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode == 0, ok, p.stdout + p.stderr)

    @staticmethod
    def own(rules):
        """Route rules from the network layer only."""
        return [r for r in rules if r.get('package_name') and not r.get('rule_set')]

    @classmethod
    def own_dns(cls, rules):
        """DNS rules from the network layer only: the dns-trial layer
        (release behaviour) also tags every whitelisted app onto dns-fakeip,
        either with a rule_set or with the whole include-packages list.
        Scoped ads rejects are not FakeIP/HTTPS/DoH forcing rules."""
        return [r for r in cls.own(rules)
                if r.get('action') != 'reject' and sorted(r['package_name']) != sorted(MANAGED)]

    def test_policy_origin_marker(self):
        marker = self.base / 'runtime/.policy-origin'
        runtime = self.base / 'runtime/config.json'
        rule = {'id': 'r1', 'name': '指定应用', 'enabled': True, 'priority': 'high',
                'type': 'package_name', 'values': ['org.example.app'],
                'target': {'kind': 'builtin', 'tag': 'direct'}}
        apps = [{'package': 'org.example.app', 'mode': 'override',
                 'target': {'kind': 'builtin', 'tag': 'direct'}}]
        for name, policy, expected in (
            ('empty', EMPTY, 'builtin'),
            ('disabled-policy', dict(EMPTY, enabled=False, groups=[GROUP], rules=[rule]), 'builtin'),
            ('disabled-entries', dict(EMPTY, groups=[dict(GROUP, enabled=False)],
                                      rules=[dict(rule, enabled=False)]), 'builtin'),
            ('apps-only', dict(EMPTY, apps=apps), 'builtin'),
            ('enabled-group', dict(EMPTY, groups=[GROUP]), 'user'),
            ('enabled-rule', dict(EMPTY, rules=[rule]), 'user'),
        ):
            with self.subTest(case=name):
                self.build(policy)
                digest = hashlib.sha256(runtime.read_bytes()).hexdigest()
                self.assertEqual(marker.read_bytes(), f'{expected} {digest}\n'.encode())
        before_marker, before_config = marker.read_bytes(), runtime.read_bytes()
        self.env['SH_BUILD_DRY_RUN'] = '1'
        self.build(EMPTY)
        self.assertEqual(marker.read_bytes(), before_marker)
        self.assertEqual(runtime.read_bytes(), before_config)

    def test_validator_matrix(self):
        app_custom = {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}}
        self.validate(dict(EMPTY, groups=[GROUP]))
        for strategy in ('ipv4_only', 'prefer_ipv4', 'prefer_ipv6'):
            self.validate(dict(EMPTY, groups=[GROUP], network={'ip_strategy': strategy}))
        self.validate(dict(EMPTY, groups=[GROUP], apps=[app_custom]))
        self.validate(dict(EMPTY, groups=[GROUP], apps=[dict(app_custom, lan=True)]))
        self.validate(dict(EMPTY, groups=[GROUP], apps=[dict(app_custom, lan=False)]))
        self.validate(dict(EMPTY, apps=[{'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'builtin', 'tag': 'direct'}}]))
        self.validate(dict(EMPTY, apps=[{'package': 'org.example.app', 'mode': 'follow'}]))
        # follow whitelisting carries an independent lan flag, no selector needed.
        self.validate(dict(EMPTY, groups=[GROUP], network={'lan_packages': ['org.example.app']}))
        self.validate(dict(EMPTY, groups=[GROUP], network={
            'ip_strategy': 'ipv4_only', 'lan_packages': ['org.example.app', 'org.example.more']}))
        self.validate(dict(EMPTY, apps=[{'package': 'org.example.app', 'mode': 'follow', 'lan': True}]))
        for policy in (
            dict(EMPTY, groups=[GROUP], network={'ip_strategy': 'ipv6'}),
            dict(EMPTY, groups=[GROUP], network={'ip_strategy': 'ipv4_only', 'extra': 1}),
            dict(EMPTY, groups=[GROUP], network={'ip_strategy': 'ipv4_only', 'lan_packages': ['org.example.app'], 'extra': 1}),
            dict(EMPTY, groups=[GROUP], network={'lan_packages': 'org.example.app'}),
            dict(EMPTY, groups=[GROUP], network={'lan_packages': ['android']}),
            dict(EMPTY, groups=[GROUP], network={'lan_packages': ['org.example.app', 'org.example.app']}),
            dict(EMPTY, groups=[GROUP], network={'lan_packages': [123]}),
            dict(EMPTY, groups=[GROUP], apps=[dict(app_custom, fakeip=True)]),
            dict(EMPTY, groups=[GROUP], apps=[dict(app_custom, lan='yes')]),
            dict(EMPTY, apps=[{'package': 'org.example.app', 'mode': 'follow', 'lan': 'yes'}]),
            dict(EMPTY, apps=[dict(package='org.example.app', mode='override', target={'kind': 'builtin', 'tag': 'direct'}, lan=True)]),
            dict(EMPTY, apps=[dict(package='org.example.app', mode='override', target={'kind': 'reject'}, lan=True)]),
        ):
            self.validate(policy, False)

    def test_default_policy_is_byte_identical(self):
        legacy = dict(EMPTY, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'builtin', 'tag': 'direct'}},
            {'package': 'org.example.more', 'mode': 'follow'}])
        plain = (self.base / 'runtime/config.json')
        self.build(legacy, label='plain')
        reference = plain.read_bytes()
        self.build(legacy, label='full')
        self.assertEqual(plain.read_bytes(), reference)
        # A disabled policy never triggers this layer, even when it still
        # lists selector-override apps; the pre-existing pipeline ignores them
        # too (no policy routes, no selectors).
        disabled = dict(EMPTY, enabled=False, network={'ip_strategy': 'ipv4_only'}, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}}])
        self.build(disabled, label='plain')
        reference = plain.read_bytes()
        config = self.build(disabled, label='full')
        self.assertEqual(plain.read_bytes(), reference)
        self.assertEqual(config['dns'].get('strategy'), 'prefer_ipv4')
        self.assertEqual(self.own(config['route']['rules']), [])
        self.assertEqual(self.own_dns(config['dns']['rules']), [])

    def test_selector_targets_are_forced_onto_fakeip_and_group_doh(self):
        policy = dict(EMPTY, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}},
            {'package': 'org.example.more', 'mode': 'override', 'target': {'kind': 'builtin', 'tag': '🚀proxy'}},
            {'package': 'org.example.direct', 'mode': 'override', 'target': {'kind': 'builtin', 'tag': 'direct'}},
            {'package': 'org.example.follow', 'mode': 'follow'}])
        config = self.build(policy)
        rules = config['dns']['rules']
        managed = self.own_dns(rules)
        # Managed apps keep the stock HTTPS/SVCB empty answer, ranked ahead of
        # their group DoH rule so it never swallows those query types.
        self.assertEqual([
            (r.get('server'), tuple(r.get('query_type') or ()), r.get('action'), tuple(r['package_name']))
            for r in managed], [
            ('dns-fakeip', ('A', 'AAAA'), None, ('org.example.app',)),
            ('dns-fakeip', ('A', 'AAAA'), None, ('org.example.more',)),
            (None, ('HTTPS', 'SVCB'), 'predefined', ('org.example.app',)),
            (None, ('HTTPS', 'SVCB'), 'predefined', ('org.example.more',)),
            ('dns-app-组一', (), None, ('org.example.app',)),
            ('dns-app-🚀proxy', (), None, ('org.example.more',)),
        ])
        self.assertTrue(all(r['rewrite_ttl'] == 0 for r in managed if r.get('server') == 'dns-fakeip'))
        for r in managed:
            if r.get('server', '').startswith('dns-app-'):
                self.assertTrue(any(p.get('query_type') == ['HTTPS', 'SVCB'] and p.get('action') == 'predefined'
                                    and p.get('package_name') == r['package_name']
                                    for p in managed[:managed.index(r)]))
        self.assertEqual([s['tag'] for s in config['dns']['servers'] if s['tag'].startswith('dns-app-')],
                         ['dns-app-组一', 'dns-app-🚀proxy'])
        servers = {s['tag']: s for s in config['dns']['servers']}
        self.assertEqual(servers['dns-app-组一'], {'type': 'https', 'tag': 'dns-app-组一', 'server': '1.1.1.1', 'detour': '组一'})
        self.assertEqual(servers['dns-app-🚀proxy']['detour'], '🚀proxy')
        self.assertNotIn('org.example.direct', json.dumps(managed))
        self.assertNotIn('org.example.follow', json.dumps(managed))
        # The stock rules keep their shape and order around the insertion.
        self.assertEqual(rules[0], {'rule_set': ['ads'], 'action': 'reject',
                                    'package_name': ['org.example.app', 'org.example.more']})
        self.assertEqual([r.get('clash_mode') for r in rules[7:9]], ['direct', 'global'])
        self.assertEqual(rules[9], {'rule_set': ['ads'], 'action': 'reject'})
        self.assertEqual(rules[-2], {'query_type': ['HTTPS', 'SVCB'], 'action': 'predefined', 'rcode': 'NOERROR'})
        # The stock final fakeip rule survives, with the trial layer's
        # whitelisted-app tags on top (release behaviour).
        self.assertEqual({k: rules[-1][k] for k in ('query_type', 'action', 'server')},
                         {'query_type': ['A', 'AAAA'], 'action': 'route', 'server': 'dns-fakeip'})
        # Plain whitelist targets stay untouched, and no new outbound exists.
        self.assertEqual(config['route']['rules'][0]['action'], 'sniff')

    def test_group_filter_zero_match_preserves_native_compatible_configuration(self):
        # Configuration-only regression with the existing stub core: this
        # does not exercise the core's runtime Compatible resolution.
        for keyword, expected_match in (('T', True), ('NO-SUCH-NODE-987654', False)):
            with self.subTest(matches=expected_match):
                group = dict(GROUP, filter=dict(GROUP['filter'], include=[keyword]))
                policy = dict(EMPTY, groups=[group], apps=[
                    {'package': 'org.example.app', 'mode': 'override',
                     'target': {'kind': 'custom', 'id': 'g1'}}])
                plain = self.build(policy, label='plain')
                config = self.build(policy)
                selectors = [o for o in config['outbounds'] if o.get('tag') == GROUP['name']]
                self.assertEqual(len(selectors), 1)
                selector = selectors[0]
                self.assertEqual(selector['type'], 'selector')
                self.assertEqual(selector['providers'], ['only-local'])
                self.assertIsInstance(selector['include'], str)
                self.assertEqual(re.search(selector['include'], 'only-local/TEST-NODE') is not None,
                                 expected_match)
                self.assertNotIn('outbounds', selector)
                self.assertNotIn('default', selector)
                self.assertEqual(config['outbounds'], plain['outbounds'])
                self.assertFalse(any(o.get('type') == 'block' for o in config['outbounds']))
                self.assertFalse(any('compatible' in str(o.get('tag', '')).lower()
                                     or str(o.get('type', '')).lower() == 'compatible'
                                     for o in config['outbounds']))
                dns = self.own_dns(config['dns']['rules'])
                self.assertTrue(any(r.get('package_name') == ['org.example.app']
                                    and r.get('server') == 'dns-fakeip'
                                    and r.get('query_type') == ['A', 'AAAA'] for r in dns))
                self.assertTrue(any(r.get('package_name') == ['org.example.app']
                                    and r.get('server') == 'dns-app-组一' for r in dns))
                self.assertTrue(any(s.get('tag') == 'dns-app-组一' and s.get('detour') == '组一'
                                    for s in config['dns']['servers']))
                routes = config['route']['rules']
                forced_at = next(i for i, r in enumerate(routes)
                                 if r.get('package_name') == ['org.example.app']
                                 and r.get('action') == 'route' and r.get('outbound') == '组一')
                self.assertLess(forced_at, next(i for i, r in enumerate(routes) if 'clash_mode' in r))

    def test_package_name_rules_force_groups_and_merge_multi_package(self):
        # Real policy.rules "指定 App" entries with empty apps: the group
        # now derives from the final route order, so a high-priority
        # package rule onto a live selector forces FakeIP like an override,
        # and several packages on one group merge into single rules.
        policy = dict(EMPTY, rules=[
            {'id': 'r1', 'name': '指定走代理', 'enabled': True, 'priority': 'high',
             'type': 'package_name', 'values': ['org.example.app', 'org.example.more'],
             'target': {'kind': 'builtin', 'tag': '🚀proxy'}}])
        config = self.build(policy)
        managed = self.own_dns(config['dns']['rules'])
        self.assertEqual([
            (r.get('server'), tuple(r.get('query_type') or ()), r.get('action'), tuple(r['package_name']))
            for r in managed], [
            ('dns-fakeip', ('A', 'AAAA'), None, ('org.example.app', 'org.example.more')),
            (None, ('HTTPS', 'SVCB'), 'predefined', ('org.example.app', 'org.example.more')),
            ('dns-app-🚀proxy', (), None, ('org.example.app', 'org.example.more'))])
        self.assertEqual([s['tag'] for s in config['dns']['servers'] if s['tag'].startswith('dns-app-')],
                         ['dns-app-🚀proxy'])
        # A priority copy precedes modes; the original package rule survives.
        self.assertEqual(self.own(config['route']['rules']), [
            {'package_name': ['org.example.app', 'org.example.more'],
             'action': 'route', 'outbound': '🚀proxy'}] * 2)

    def test_forced_apps_precede_all_modes_without_changing_other_apps(self):
        # A mixed original rule must survive intact: the earlier direct hit
        # excludes just that package from forcing, not the whole mixed rule.
        policy = dict(EMPTY, groups=[GROUP], rules=[
            {'id': 'direct-first', 'name': '直连优先', 'enabled': True, 'priority': 'high',
             'type': 'package_name', 'values': ['org.example.direct'],
             'target': {'kind': 'builtin', 'tag': 'direct'}},
            {'id': 'mixed', 'name': '混合应用', 'enabled': True, 'priority': 'high',
             'type': 'package_name', 'values': ['org.example.app', 'org.example.direct'],
             'target': {'kind': 'custom', 'id': 'g1'}}], apps=[
            {'package': 'org.example.follow', 'mode': 'follow'}])
        plain = self.build(policy, label='plain')
        config = self.build(policy)
        # Exact outbound equality covers selector members, defaults and the
        # absence of any newly invented block/group outbound.
        self.assertEqual(config['outbounds'], plain['outbounds'])
        self.assertFalse(any(o.get('type') == 'block' for o in config['outbounds']))
        dns = config['dns']['rules']
        forced_dns = self.own_dns(dns)
        self.assertEqual(dns[0], {'rule_set': ['ads'], 'action': 'reject',
                                  'package_name': ['org.example.app']})
        self.assertEqual(dns[1:4], forced_dns)
        self.assertEqual(dns[4:], plain['dns']['rules'])
        routes = config['route']['rules']
        at = next(i for i, r in enumerate(plain['route']['rules'])
                  if 'clash_mode' in r or (r.get('ip_is_private') and r.get('outbound') == 'direct'))
        self.assertEqual(routes[:at], plain['route']['rules'][:at])
        self.assertEqual(routes[at], {'package_name': ['org.example.app'],
                                      'action': 'route', 'outbound': '组一'})
        self.assertEqual(routes[at + 1:], plain['route']['rules'][at:])
        self.assertTrue(any(r.get('package_name') == ['org.example.app', 'org.example.direct']
                            for r in routes[at + 1:]))
        for mode in ('rule', 'direct', 'global'):
            with self.subTest(mode=mode):
                # Structural first-hit checks: mode-independent scoped rules
                # are before any mode branch, and none match ordinary apps.
                for r in forced_dns:
                    self.assertNotIn('clash_mode', r)
                    self.assertEqual(r['package_name'], ['org.example.app'])
                    self.assertLess(dns.index(r), next(i for i, x in enumerate(dns) if 'clash_mode' in x))
                self.assertNotIn('clash_mode', routes[at])
                self.assertLess(at, next(i for i, r in enumerate(routes) if 'clash_mode' in r))
                for package in ('org.example.direct', 'org.example.follow', 'org.example.lan'):
                    self.assertTrue(all(package not in r['package_name'] for r in dns[:4]))
                    self.assertNotIn(package, routes[at]['package_name'])
                # All original mode branches remain available to ordinary
                # apps, with their exact predicates, actions and order.
                for section in ('dns', 'route'):
                    self.assertEqual([r for r in config[section]['rules'] if r.get('clash_mode') == mode],
                                     [r for r in plain[section]['rules'] if r.get('clash_mode') == mode])

    def test_direct_and_reject_rules_preempt_selector_overrides(self):
        # First unconditional hit wins: a high-priority direct/reject rule
        # shadows a later override onto a selector group, so the package
        # never falls through to that group and gets no FakeIP forcing.
        policy = dict(EMPTY, groups=[GROUP], rules=[
            {'id': 'r1', 'name': '直连', 'enabled': True, 'priority': 'high',
             'type': 'package_name', 'values': ['org.example.app'],
             'target': {'kind': 'builtin', 'tag': 'direct'}},
            {'id': 'r2', 'name': '拒绝', 'enabled': True, 'priority': 'high',
             'type': 'package_name', 'values': ['org.example.more'],
             'target': {'kind': 'reject'}}],
            apps=[
                {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}},
                {'package': 'org.example.more', 'mode': 'override', 'target': {'kind': 'builtin', 'tag': '🚀proxy'}}])
        config = self.build(policy)
        self.assertEqual(self.own_dns(config['dns']['rules']), [])
        self.assertEqual([s for s in config['dns']['servers'] if s['tag'].startswith('dns-app-')], [])
        # The pre-existing pipeline still emits every rule, the high-priority
        # pair ranked ahead of the overrides it shadows.
        route = [r for r in config['route']['rules'] if r.get('package_name')]
        self.assertEqual([tuple(r['package_name']) for r in route],
                         [('org.example.app',), ('org.example.more',),
                          ('org.example.app',), ('org.example.more',)])
        self.assertEqual([r.get('outbound') for r in route], ['direct', None, '组一', '🚀proxy'])
        self.assertEqual([r.get('action') for r in route], ['route', 'reject', 'route', 'route'])

    def test_network_lan_packages_store_independent_of_apps(self):
        # The independent LAN store: network.lan_packages intersects the
        # managed list only, never creates policy app records and changes
        # no outbound or route order; it merges with apps[].lan flags.
        policy = dict(EMPTY, network={'lan_packages': ['org.example.app', 'org.example.lan', 'org.example.zzz']})
        config = self.build(policy)
        lan = [{'package_name': ['org.example.app', 'org.example.lan'],
                'ip_cidr': ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] + ULA,
                'action': 'reject'}]
        self.assertEqual([r for r in self.own(config['route']['rules']) if r.get('action') == 'reject'], lan)
        # No outbound rule appeared and no app was forced onto FakeIP.
        self.assertEqual([r for r in self.own(config['route']['rules']) if r.get('outbound')], [])
        self.assertEqual(self.own_dns(config['dns']['rules']), [])
        # The store itself is never rewritten into app records.
        self.assertEqual(json.loads((self.base / 'config/policy.json').read_text()), policy)
        # A rules-declared outbound keeps its shape and order; the LAN
        # reject simply rides ahead of it, and the package stays forced.
        policy = dict(EMPTY, network={'lan_packages': ['org.example.app']}, rules=[
            {'id': 'r1', 'name': '指定', 'enabled': True, 'priority': 'high',
             'type': 'package_name', 'values': ['org.example.app'], 'target': {'kind': 'builtin', 'tag': '🚀proxy'}}])
        config = self.build(policy)
        route = self.own(config['route']['rules'])
        self.assertEqual([r for r in route if r.get('action') == 'reject'],
                         [{'package_name': ['org.example.app'],
                           'ip_cidr': ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] + ULA,
                           'action': 'reject'}])
        self.assertEqual([r for r in route if r.get('outbound')],
                         [{'package_name': ['org.example.app'], 'action': 'route', 'outbound': '🚀proxy'}] * 2)
        self.assertTrue(any(r.get('package_name') == ['org.example.app'] and r.get('server') == 'dns-fakeip'
                            for r in self.own_dns(config['dns']['rules'])))
        # Merged with follow and override lan flags: unique keeps one entry.
        policy = dict(EMPTY, groups=[GROUP], network={'lan_packages': ['org.example.app']}, apps=[
            {'package': 'org.example.lan', 'mode': 'follow', 'lan': True},
            {'package': 'org.example.more', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}, 'lan': True}])
        config = self.build(policy)
        # unique keeps first occurrence: override (more), follow (lan),
        # then the lan_packages store (app) -- the stored order.
        self.assertEqual([r for r in self.own(config['route']['rules']) if r.get('action') == 'reject'],
                         [{'package_name': ['org.example.more', 'org.example.lan', 'org.example.app'],
                           'ip_cidr': ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] + ULA,
                           'action': 'reject'}])

    def test_ipv4_only_and_lan_restriction(self):
        policy = dict(EMPTY, network={'ip_strategy': 'ipv4_only'}, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}},
            {'package': 'org.example.more', 'mode': 'override', 'target': {'kind': 'builtin', 'tag': '🚀proxy'}, 'lan': True}])
        config = self.build(policy)
        self.assertEqual(config['dns']['strategy'], 'ipv4_only')
        rules = config['dns']['rules']
        # A global AAAA empty answer outranks every mode, FakeIP and DoH rule,
        # never relying on dns.strategy.
        self.assertEqual(rules[0], {'query_type': ['AAAA'], 'action': 'predefined', 'rcode': 'NOERROR'})
        self.assertEqual(rules[1]['action'], 'reject')
        self.assertEqual(rules[1]['package_name'], ['org.example.app', 'org.example.more'])
        self.assertEqual([r.get('clash_mode') for r in rules[8:10]], ['direct', 'global'])
        forced = [r for r in self.own_dns(rules) if r.get('server') == 'dns-fakeip']
        self.assertTrue(all(r['query_type'] == ['A'] for r in forced))
        route = config['route']['rules']
        # The LAN reject sits after the sniff/DNS-hijack guards but ahead of
        # every clash-mode rule and the private-direct guard; the global v6
        # reject is a single ip_version:6 rule covering every managed IPv6
        # literal (NAT64, link-local, stale v6 FakeIP included), not just
        # selector overrides, with no CIDR enumeration to miss a range.
        self.assertEqual([r.get('action') for r in route[:6]],
                         ['sniff', 'hijack-dns', 'reject', 'reject', 'route', 'route'])
        self.assertEqual(route[2], {'package_name': ['org.example.more'],
                                    'ip_cidr': ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] + ULA,
                                    'action': 'reject'})
        self.assertEqual(route[3], {'ip_version': 6, 'action': 'reject'})
        self.assertEqual([r.get('package_name') for r in route[4:6]],
                         [['org.example.app'], ['org.example.more']])
        self.assertEqual([r.get('clash_mode') for r in route[6:9]], ['direct', 'global', 'global'])
        self.assertTrue(route[9]['ip_is_private'])
        # No package-scoped v6 rule and no enumerated v6 CIDR anywhere: the
        # address-family reject is the only v6 guard and it is global.
        self.assertEqual([r for r in route if r.get('package_name') and r.get('ip_version')], [])
        self.assertEqual([r for r in route if r.get('ip_cidr') and '2000::/3' in r['ip_cidr']], [])

    def test_strategy_only_and_prefer_ipv6(self):
        for strategy in ('prefer_ipv4', 'prefer_ipv6'):
            config = self.build(dict(EMPTY, network={'ip_strategy': strategy}))
            self.assertEqual(config['dns']['strategy'], strategy)
            self.assertEqual(self.own(config['route']['rules']), [])
            # Only ipv4_only adds the global AAAA answer and v6 rejects.
            self.assertEqual([r for r in config['dns']['rules'] if r.get('query_type') == ['AAAA']], [])
            self.assertEqual([r for r in config['route']['rules'] if r.get('action') == 'reject' and r.get('ip_cidr')], [])
            self.assertEqual([r for r in config['route']['rules'] if r.get('ip_version')], [])
        config = self.build(dict(EMPTY, groups=[GROUP], network={'ip_strategy': 'prefer_ipv6'}, apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}, 'lan': True}]))
        forced = [r for r in self.own_dns(config['dns']['rules']) if r.get('server') == 'dns-fakeip']
        self.assertTrue(all(r['query_type'] == ['A', 'AAAA'] for r in forced))
        self.assertEqual([r['ip_cidr'] for r in config['route']['rules']
                          if r.get('package_name') and r.get('action') == 'reject'],
                         [['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] + ULA])

    def test_ipv4_only_without_overrides(self):
        # A plain whitelist policy with no override must be covered too: the
        # global AAAA empty answer and v6 reject apply to all managed traffic.
        config = self.build(dict(EMPTY, network={'ip_strategy': 'ipv4_only'}, apps=[
            {'package': 'org.example.follow', 'mode': 'follow'}]))
        self.assertEqual(config['dns']['rules'][0],
                         {'query_type': ['AAAA'], 'action': 'predefined', 'rcode': 'NOERROR'})
        self.assertEqual(self.own_dns(config['dns']['rules']), [])
        route = config['route']['rules']
        # A single ip_version:6 guard with no CIDR enumeration: NAT64
        # (64:ff9b::/96), link-local and stale v6 FakeIP literals are all
        # inside the address family, so partial lists cannot miss a range.
        # It sits right after the DNS-hijack guard, ahead of every mode rule.
        self.assertEqual(route[0]['action'], 'sniff')
        self.assertEqual(route[1]['action'], 'hijack-dns')
        self.assertEqual(route[2], {'ip_version': 6, 'action': 'reject'})
        self.assertEqual([r for r in route if r.get('ip_version')], [{'ip_version': 6, 'action': 'reject'}])
        # No enumerated v6 CIDR reject exists that could miss a range.
        self.assertEqual([r for r in route if r.get('action') == 'reject'
                          and any(':' in c for c in (r.get('ip_cidr') or []))], [])

    def test_follow_lan_and_unmanaged_apps(self):
        # follow whitelisting carries lan:true on its own, without a selector;
        # apps missing from include-packages.json are skipped with a warning
        # instead of generating rules that can never match.
        policy = dict(EMPTY, groups=[GROUP], apps=[
            {'package': 'org.example.follow', 'mode': 'follow', 'lan': True},
            {'package': 'org.example.lan', 'mode': 'follow', 'lan': True},
            {'package': 'org.example.zzz', 'mode': 'follow', 'lan': True},
            {'package': 'org.example.zzz2', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}}])
        (self.base / 'config/policy.json').write_text(json.dumps(policy, ensure_ascii=False))
        p = subprocess.run(['/system/bin/sh', str(self.scripts['full'])], env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn('network policy skipped for org.example.zzz; the package is not in the managed application list', p.stderr)
        self.assertIn('network policy skipped for org.example.zzz2; the package is not in the managed application list', p.stderr)
        config = json.loads((self.base / 'runtime/config.json').read_text())
        lan = [r for r in self.own(config['route']['rules']) if r.get('action') == 'reject']
        self.assertEqual(lan, [{'package_name': ['org.example.follow', 'org.example.lan'],
                                'ip_cidr': ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] + ULA,
                                'action': 'reject'}])
        # Unmanaged apps get neither this layer's rejects nor DNS rules; the
        # pre-existing policy pipeline still emits its own whitelist routes.
        self.assertFalse(any('org.example.zzz' in (r.get('package_name') or [])
                             for r in config['route']['rules']))
        self.assertEqual(self.own_dns(config['dns']['rules']), [])
        self.assertEqual([s for s in config['dns']['servers'] if s['tag'].startswith('dns-app-')], [])

    def run_network_layer(self, policy, stale_group):
        """Drive the assembled network layer alone, the way build-yq.sh does,
        against a hand-built candidate (selectors + stock templates)."""
        body = (ROOT / 'studio-network.sh').read_text()
        for key in ('dns', 'route'):
            body = body.replace(f'@{key.upper()}_HASH@',
                                hashlib.sha256((TEMPLATE / f'{key}.json').read_bytes()).hexdigest())
        d = self.base / 'layer'
        d.mkdir()
        (d / 'policy.json').write_text(json.dumps(policy, ensure_ascii=False))
        (d / 'include-packages.json').write_text(json.dumps(MANAGED))
        candidate = {'outbounds': [{'type': 'selector', 'tag': '🚀proxy', 'outbounds': ['direct']},
                                   {'type': 'selector', 'tag': stale_group, 'outbounds': ['direct']},
                                   {'type': 'direct', 'tag': 'direct'}],
                     'dns': json.loads((TEMPLATE / 'dns.json').read_text()),
                     'route': json.loads((TEMPLATE / 'route.json').read_text()),
                     'inbounds': [{'type': 'tun', 'tag': 'tun-in'}]}
        (d / 'candidate.json').write_text(json.dumps(candidate, ensure_ascii=False))
        (d / 'body.sh').write_text(body)
        (d / 'run.sh').write_text(
            f'setup=0\nbuild_mode=user\nCONFIG="{d}"\nBASE="{self.base}"\n'
            f'candidate="{d}/candidate.json"\nYQ="{YQ}"\n. "{d}/body.sh"\n')
        p = subprocess.run(['/system/bin/sh', str(d / 'run.sh')], capture_output=True, text=True, timeout=60)
        return p, json.loads((d / 'candidate.json').read_text())

    def test_stale_selector_target_warns_and_skips(self):
        disabled = dict(GROUP, enabled=False)
        policy = dict(EMPTY, groups=[disabled], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}, 'lan': True}])
        # In the assembled pipeline the pre-existing policy compiler already
        # refuses an override onto a disabled group before this layer runs.
        (self.base / 'config/policy.json').write_text(json.dumps(policy, ensure_ascii=False))
        before = (self.base / 'runtime/config.json').read_bytes() if (self.base / 'runtime/config.json').exists() else None
        p = subprocess.run(['/system/bin/sh', str(self.scripts['full'])], env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 1, p.stderr)
        self.assertIn('Inactive policy group', p.stderr)
        now = (self.base / 'runtime/config.json').read_bytes() if (self.base / 'runtime/config.json').exists() else None
        self.assertEqual(now, before, 'A rejected build must not touch runtime/config.json')
        # At the layer itself a stale target is warned about and skipped: no
        # forced FakeIP, no DoH server and no LAN/v6 reject from that app.
        p, config = self.run_network_layer(policy, stale_group='组一')
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn('network policy skipped for org.example.app', p.stderr)
        self.assertEqual([r for r in config['route']['rules'] if r.get('package_name')], [])
        self.assertEqual([r for r in config['dns']['rules'] if r.get('package_name')], [])
        self.assertEqual([s for s in config['dns']['servers'] if s['tag'].startswith('dns-app-')], [])

    def test_customized_templates_refuse_explicit_settings(self):
        # A healthy reference first: a refused build must leave the previously
        # shipped configuration untouched, never a half-applied one.
        self.build(dict(EMPTY, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}, 'lan': True}]))
        shipped = (self.base / 'runtime/config.json').read_bytes()
        dns_stock = (TEMPLATE / 'dns.json').read_text()
        route_stock = (TEMPLATE / 'route.json').read_text()

        def run(policy):
            (self.base / 'config/policy.json').write_text(json.dumps(policy, ensure_ascii=False))
            return subprocess.run(['/system/bin/sh', str(self.scripts['full'])],
                                   env=self.env, capture_output=True, text=True, timeout=60)

        # ipv4_only on a customized dns template: the global AAAA empty answer
        # cannot be inserted, and riding on dns.strategy alone would quietly
        # half-apply the explicit setting, so the build is refused instead.
        (self.base / 'config/dns.json').write_text(dns_stock.replace('223.5.5.5', '223.5.5.6'))
        p = run(dict(EMPTY, network={'ip_strategy': 'ipv4_only'}, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}}]))
        self.assertEqual(p.returncode, 78, p.stderr)
        self.assertIn('network policy ipv4_only refused; the dns template is customized', p.stderr)
        self.assertIn('restore the stock dns template or clear network.ip_strategy', p.stderr)
        self.assertEqual((self.base / 'runtime/config.json').read_bytes(), shipped)
        self.assertEqual(list((self.base / 'runtime').glob('.nx-plan.*')), [])
        # ipv4_only on a customized route template: no single ip_version:6
        # reject can be placed after the DNS hijack guard, so refused too.
        (self.base / 'config/dns.json').write_text(dns_stock)
        (self.base / 'config/route.json').write_text(route_stock.replace('"outbound": "direct"', '"outbound": "🚀proxy"'))
        p = run(dict(EMPTY, network={'ip_strategy': 'ipv4_only'}, apps=[
            {'package': 'org.example.follow', 'mode': 'follow'}]))
        self.assertNotEqual(p.returncode, 0)
        self.assertIn('network policy ipv4_only refused; the route template is customized', p.stderr)
        self.assertEqual((self.base / 'runtime/config.json').read_bytes(), shipped)
        # lan:true on a customized route template: same refusal, no silent skip.
        p = run(dict(EMPTY, apps=[{'package': 'org.example.lan', 'mode': 'follow', 'lan': True}]))
        self.assertNotEqual(p.returncode, 0)
        self.assertIn('network policy lan:true refused; the route template is customized', p.stderr)
        self.assertEqual((self.base / 'runtime/config.json').read_bytes(), shipped)
        # Selector forcing without explicit ipv4_only/lan must also refuse
        # customized DNS, not silently ship a route without its protection.
        (self.base / 'config/route.json').write_text(route_stock)
        (self.base / 'config/dns.json').write_text(dns_stock.replace('223.5.5.5', '223.5.5.6'))
        p = run(dict(EMPTY, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}}]))
        self.assertEqual(p.returncode, 78, p.stderr)
        self.assertIn('ERROR: network policy DNS forcing refused; the dns template is customized', p.stderr)
        self.assertEqual((self.base / 'runtime/config.json').read_bytes(), shipped)
        self.assertEqual(list((self.base / 'runtime').glob('.nx-plan.*')), [])
        # No forced selector app: custom DNS still works for direct/follow
        # and ordinary strategy preferences, without adding protected rules.
        p = run(dict(EMPTY, network={'ip_strategy': 'prefer_ipv6'}, apps=[
            {'package': 'org.example.direct', 'mode': 'override', 'target': {'kind': 'builtin', 'tag': 'direct'}},
            {'package': 'org.example.follow', 'mode': 'follow'}]))
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertNotIn('network policy DNS forcing refused', p.stderr)
        config = json.loads((self.base / 'runtime/config.json').read_text())
        self.assertEqual(config['dns']['strategy'], 'prefer_ipv6')
        self.assertEqual(self.own_dns(config['dns']['rules']), [])
        self.assertEqual([s for s in config['dns']['servers'] if s['tag'].startswith('dns-app-')], [])
        self.assertTrue(any(r.get('package_name') == ['org.example.direct'] and r.get('outbound') == 'direct'
                             for r in config['route']['rules']))

    def test_stock_dns_candidate_faults_refuse_forcing(self):
        policy = dict(EMPTY, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}}])
        self.build(policy)
        shipped = (self.base / 'runtime/config.json').read_bytes()
        stock_hash = hashlib.sha256((self.base / 'config/dns.json').read_bytes()).hexdigest()
        self.assertEqual(stock_hash, hashlib.sha256((TEMPLATE / 'dns.json').read_bytes()).hexdigest())
        script = self.scripts['full']
        original = script.read_text()
        anchor = '\nnx_plan=\n'
        self.assertEqual(original.count(anchor), 1)
        faults = {
            'missing_upstream': '.dns.servers = [.dns.servers[] | select(.tag != "dns-proxy")]',
            'tag_conflict_with_detour': '.dns.servers += [{"type": "https", "tag": "dns-app-组一", "server": "192.0.2.2", "detour": "组一"}]',
            'missing_fakeip': '.dns.servers = [.dns.servers[] | select(.tag != "dns-fakeip")]',
        }
        for name, expression in faults.items():
            with self.subTest(fault=name):
                # Mutate only the temporary candidate immediately before
                # network planning. Stock input/hash and the stub core stay
                # unchanged; an unrelated detoured tag cannot mask failure.
                expression += ' | .dns.servers += [{"type": "https", "tag": "dns-app-unrelated", "server": "192.0.2.3", "detour": "组一"}]'
                injection = f'\n"$YQ" -p=json -o=json -i \'{expression}\' "$candidate" || exit 1\n'
                script.write_text(original.replace(anchor, injection + anchor))
                p = subprocess.run(['/system/bin/sh', str(script)], env=self.env,
                                   capture_output=True, text=True, timeout=60)
                self.assertEqual(p.returncode, 78, p.stdout + p.stderr)
                self.assertIn('ERROR: network policy DNS forcing refused; invalid dns-proxy upstream, dns-fakeip server or dns-app tag conflict', p.stderr)
                self.assertEqual((self.base / 'runtime/config.json').read_bytes(), shipped)
                self.assertEqual(list((self.base / 'runtime').glob('.nx-plan.*')), [])
                self.assertEqual(hashlib.sha256((self.base / 'config/dns.json').read_bytes()).hexdigest(), stock_hash)

    def test_fallback_and_recovery_modes_never_stack(self):
        policy = dict(EMPTY, network={'ip_strategy': 'ipv4_only'}, groups=[GROUP], apps=[
            {'package': 'org.example.app', 'mode': 'override', 'target': {'kind': 'custom', 'id': 'g1'}, 'lan': True}])
        for mode in ('--default', '--default-with-providers'):
            (self.base / 'config/policy.json').write_text(json.dumps(policy, ensure_ascii=False))
            subprocess.run(['/system/bin/sh', str(self.scripts['plain']), mode], env=self.env, capture_output=True, text=True, timeout=60)
            reference = (self.base / 'runtime/config.json').read_bytes()
            p = subprocess.run(['/system/bin/sh', str(self.scripts['full']), mode], env=self.env, capture_output=True, text=True, timeout=60)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertEqual((self.base / 'runtime/config.json').read_bytes(), reference)
            config = json.loads(reference)
            self.assertEqual([r for r in config['route']['rules'] if r.get('package_name')], [])
            self.assertEqual([r for r in config['dns']['rules'] if r.get('package_name')], [])


if __name__ == '__main__':
    unittest.main()

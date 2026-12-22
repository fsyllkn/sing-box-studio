"""Selector preview and native core checks using synthetic provider files only."""
import json
import os
import socket
import subprocess
import time
import unittest
import urllib.request

import test_policy_storage as storage
from test_default_single_provider import CORE, NODE, PREFIX


def policy():
    return dict(storage.sample(), rules=[], apps=[])


class Preview(unittest.TestCase):
    def setUp(self):
        self.fx = storage.PolicyStorage()
        self.fx.setUp()
        self.addCleanup(self.fx.doCleanups)
        self.base = self.fx.base
        (self.base/'providers').mkdir()
        self.edit = dict(self.fx.edit(), policy=policy())
        self.group = self.edit['policy']['groups'][0]

    def preview(self):
        return self.fx.rpc('preview', self.edit)[0]['sources']

    def manifest(self, rows):
        (self.base/'config/providers.json').write_text(json.dumps(rows))

    def test_unicode_literal_exclusion_and_catalog_redaction(self):
        self.manifest([dict(type='remote', tag='self', path=PREFIX+'local.json', url='https://secret.invalid/token')])
        names = ['东京-01', '东京-测试', 'JP.+', 'jpX2', 'abc', '🗼', 'x\\y']
        data = dict(outbounds=[dict(tag=name, password='private') for name in names])
        (self.base/'providers/local.json').write_text('# metadata\n'+json.dumps(data))
        self.group['filter'].update(include=['东京', 'jp.+', '🗼', 'x\\y'], exclude=['测试'])
        self.assertEqual(self.preview(), [dict(source='self', state='ready', count=4, names=['东京-01','JP.+','🗼','x\\y'])])
        self.group['filter'].update(include=['jp.+','self'], ignore_case=False)
        self.assertEqual(self.preview()[0]['count'], 0)
        self.assertEqual(self.fx.rpc('catalog'), dict(providers=[dict(tag='self', enabled=True)], ruleSets=[],
                                                     groups=[dict(tag='direct', type='direct', sources=[], members=[], default='', include='', exclude='')]))
        self.assertFalse(self.fx.policy.exists())
        self.assertEqual(self.fx.history(), [])

    def test_sources_and_formats(self):
        self.manifest([dict(type='local', tag='self', path=PREFIX+'a.yaml'), dict(type='local',tag='b',path=PREFIX+'b.txt')])
        (self.base/'providers/a.yaml').write_text('proxies:\n  - name: 东京 🌐\n    password: private\n')
        (self.base/'providers/b.txt').write_text('ss://secret#%E4%B8%9C%E4%BA%AC+02\n')
        self.group['sources'] = ['self','b']
        self.assertEqual(self.preview(), [dict(source='self', state='ready', count=1, names=['东京 🌐']),
                                          dict(source='b', state='ready', count=1, names=['东京+02'])])
        self.group['filter'].update(mode='regex', include=['^b/东京[+]02$'])
        self.assertEqual([v['count'] for v in self.preview()], [0,1])

    def test_distinguish_empty_missing_and_unreadable(self):
        self.assertEqual(self.preview()[0]['state'], 'missing')
        self.manifest([dict(type='remote',tag='self',path=PREFIX+'local.json')])
        self.assertEqual(self.preview()[0]['state'], 'pending')
        node = self.base/'providers/local.json'
        node.write_text('{broken')
        self.assertEqual(self.preview()[0]['state'], 'unreadable')
        node.write_text('{"outbounds":[]}')
        self.assertEqual(self.preview()[0], dict(source='self', state='ready', count=0, names=[]))
        node.unlink()
        node.symlink_to(self.fx.packages)
        self.fx.rpc('preview', self.edit, ok=False)

    def test_reject_invalid_filter_and_reserved_names(self):
        for values in [dict(mode='regex',include=['(?=foo)']), dict(mode='regex',exclude=['[']),
                       dict(mode='keyword',include=['a','b'],match='all')]:
            self.group['filter'] = dict(policy()['groups'][0]['filter'], **values)
            self.fx.rpc('save', self.edit, ok=False)
        self.group['filter'] = policy()['groups'][0]['filter']
        for name in ('direct', 'Compatible', 'Policy Studio · 阻断', 'a|b'):
            self.group['name'] = name
            self.fx.rpc('save', self.edit, ok=False)
        self.assertEqual(self.fx.history(), [])

    def test_exact_provider_and_ambiguity(self):
        src = dict(type='local', tag='self', path=PREFIX+'local.json')
        for manifest in [[dict(src,tag='self2')], [dict(src,tag='*')], [dict(src,enabled=False)], [src,src]]:
            self.manifest(manifest)
            self.fx.rpc('save', self.edit, ok=False)
        self.assertFalse(self.fx.policy.exists())


class SelectorBuild(unittest.TestCase):
    def setUp(self):
        self.fx = storage.fixtures.DefaultProviderTests()
        self.fx.setUp()
        self.addCleanup(self.fx.doCleanups)
        self.fx.local()
        self.policy = policy()
        self.group = self.policy['groups'][0]
        self.group.update(name='Studio', sources=['only-local'])
        self.group['filter'].update(include=['东京', 'us.+'], exclude=['test'])

    def build(self, **opts):
        self.fx.put('defaults/config/policy.json', self.policy)
        return self.fx.build(**opts)

    def test_mode_isolation_and_no_accumulation(self):
        self.fx.put('config/providers.json', [dict(type='local',tag='only-local',path=PREFIX+'user.json')])
        self.fx.put('providers/user.json', dict(outbounds=[NODE]))
        user = self.build(mode='')
        self.assertNotIn('Studio', [v['tag'] for v in user['outbounds']])
        mixed = self.build(mode='--default-with-providers')
        self.assertTrue(mixed['providers'][0]['path'].endswith('/providers/user.json'))
        second = self.build()
        self.assertEqual(second['outbounds'], mixed['outbounds'])
        self.assertEqual(second, self.build())
        self.policy['enabled'] = False
        self.assertEqual(self.build()['outbounds'], user['outbounds'])

    def test_invalid_group_preserves_runtime(self):
        original = self.build()
        self.group['sources'] = ['only']
        self.build(ok=False)
        self.group.update(sources=['only-local'], name='proxy')
        self.build(ok=False)
        self.assertEqual(json.loads((self.fx.base/'runtime/config.json').read_text()), original)

    def test_multiple_sources_must_all_be_active(self):
        src = dict(type='local', tag='only-local', path=PREFIX+'only.json')
        self.group['sources'].append('second')
        for enabled in [True, False]:
            self.fx.put('defaults/config/providers.json', [src, dict(src, tag='second', enabled=enabled)])
            self.build(ok=enabled)

    def test_native_selector_falls_back_to_compatible(self):
        self.fx.put('defaults/providers/only.json', dict(outbounds=[dict(NODE,tag=n) for n in ['东京 🌐','东京 test','US.+','uszzz']]))
        empty = dict(self.group, name='NoMatch', id='empty', filter=dict(self.group['filter'],include=['missing']))
        self.policy['groups'].append(empty)
        cfg = self.build()
        tags = [v['tag'] for v in cfg['outbounds']]
        # v0.11.14: no guard outbound is injected for policy selectors.
        self.assertNotIn('Policy Studio · 阻断', tags)
        for tag in ('Studio', 'NoMatch'):
            selector = next(v for v in cfg['outbounds'] if v['tag']==tag)
            self.assertNotIn('outbounds', selector)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            host = '127.0.0.1:'+str(sock.getsockname()[1])
        cfg['experimental'] = dict(clash_api=dict(external_controller=host,secret='synthetic'))
        self.fx.put('runtime/test.json', cfg)
        proc = subprocess.Popen([CORE, 'run', '-c','runtime/test.json'], cwd=self.fx.base, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            req = urllib.request.Request('http://'+host+'/proxies', headers={'Authorization':'Bearer synthetic'})
            for _ in range(50):
                try:
                    with client.open(req, timeout=1) as res:
                        selectors = json.load(res)['proxies']
                    break
                except urllib.error.URLError:
                    if proc.poll() is not None:
                        self.fail(proc.communicate()[0])
                    time.sleep(.04)
            else:
                self.fail('No local test controller')
            # With matches the core lists only the provider-filtered nodes.
            self.assertEqual(selectors['Studio']['all'], ['only-local/东京 🌐','only-local/US.+'])
            self.assertEqual(selectors['Studio']['now'], 'only-local/东京 🌐')
            # Without matches the empty selector falls back to Compatible (direct).
            self.assertEqual(selectors['NoMatch']['all'], ['Compatible'])
            self.assertEqual(selectors['NoMatch']['now'], 'Compatible')
        finally:
            if proc.poll() is None:
                proc.terminate()
            proc.communicate(timeout=5)


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

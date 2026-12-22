"""End-to-end policy ordering and reversible drafts in isolated test trees."""
import json
import os
import shutil
import unittest

import test_policy_storage as storage


class Routing(unittest.TestCase):
    def setUp(self):
        self.fx = fx = storage.fixtures.DefaultProviderTests()
        fx.setUp()
        self.addCleanup(fx.doCleanups)
        fx.local()
        self.p = storage.sample()
        self.p['groups'][0]['sources'] = ['only-local']
        self.p['groups'][0]['name'] = '东京 🌐'
        self.p['rules'].append(dict(self.p['rules'][0], id='r2', priority='high', type='domain',
                                   target=dict(kind='reject'), values=['blocked.example.org']))
        self.guards = [dict(action='sniff'), dict(action='hijack-dns',protocol='dns'),
                       dict(ip_is_private=True,outbound='direct'),
                       dict(action='reject',protocol='quic',package_name=['org.example.app','org.example.more'])]
        self.domain = dict(domain_suffix=['example.org'],outbound='proxy')
        self.route = dict(final='proxy',default_domain_resolver='dns-local',rule_set=[],rules=self.guards+[
            self.domain, dict(package_name=['org.example.app','org.example.more','org.example.keep'], outbound='proxy'),
            dict(package_name=['org.example.more'],outbound='direct')])

    def build(self, ok=True):
        self.fx.put('defaults/config/policy.json',self.p)
        self.fx.put('defaults/config/route.json',self.route)
        return self.fx.build(ok=ok)

    def test_order_and_pure_removal(self):
        self.assertEqual(self.build()['route']['rules'], self.guards+[
            dict(action='reject',domain=['blocked.example.org']),
            dict(action='route',package_name=['org.example.app'],outbound='direct'),
            dict(package_name=['org.example.keep'],outbound='proxy'),
            dict(action='route',domain_suffix=['example.org'],outbound='东京 🌐'),self.domain])
        self.p['groups'][0]['name']='renamed'
        self.assertEqual(self.build()['route']['rules'][-2]['outbound'],'renamed')

    def test_package_rule_before_app_and_template_but_after_guards(self):
        baseline=self.build()['route']['rules']
        packages=['org.example.app','org.example.keep']
        rule=dict(self.p['rules'][0],id='app_rule',type='package_name',priority='high',values=packages)
        self.p['rules'].insert(0,rule)
        rules=self.build()['route']['rules']
        self.assertEqual(rules[:len(self.guards)],self.guards)
        self.assertEqual(rules[len(self.guards)],dict(action='route',package_name=packages,outbound='东京 🌐'))
        self.assertEqual(rules[len(self.guards)+1:],baseline[len(self.guards):])
        rule['target']=dict(kind='builtin',tag='proxy')
        self.assertEqual(self.build()['route']['rules'][len(self.guards)]['outbound'],'proxy')
        rule['enabled']=False
        self.assertEqual(self.build()['route']['rules'],baseline)
        rule['enabled']=True
        for invalid in (['org.example.*'],['invalid'],['org.test.a','org.test.a']):
            rule['values']=invalid
            self.build(False)
        rule.update(values=packages,priority='normal')
        self.build(False)

    def test_follow_only_and_disabled(self):
        self.p = dict(storage.EMPTY,apps=[dict(mode='follow',package='org.example.more')])
        self.assertEqual(self.build()['route']['rules'],self.guards+[
            dict(package_name=['org.example.app','org.example.keep'],outbound='proxy'),self.domain])
        self.p['enabled']=False
        self.assertEqual(len(self.build()['route']['rules']),len(self.route['rules']))

    def test_rule_kinds_and_app_targets(self):
        self.route['rule_set']=[dict(type='inline',tag='demo',rules=[dict(domain=['foo.example'])])]
        items=dict(domain_keyword=['foo'], domain_regex=['^foo[.]example$'],ip_cidr=['192.0.2.0/24','2001:db8::/32'],rule_set=['demo'])
        self.p['rules']=[dict(self.p['rules'][0],id='id'+str(i),type=t,values=v) for i,(t,v) in enumerate(items.items())]
        self.p['apps']=[dict(package='org.example.app',mode='override',target=dict(kind='custom',id='group_ab')),
                        dict(package='org.example.more',mode='override',target=dict(kind='reject'))]
        rules=self.build()['route']['rules'][len(self.guards):]
        self.assertEqual(rules[0]['outbound'],'东京 🌐')
        self.assertEqual(rules[1],dict(package_name=['org.example.more'],action='reject'))
        self.assertEqual(rules[3:-1],[dict(action='route',outbound='东京 🌐',**{t:v}) for t,v in items.items()])

    def test_invalid_targets_values_and_conditional_barrier(self):
        original=self.build()
        r=self.p['rules'][0]
        for fields in [dict(target=dict(kind='builtin',tag='prox')),dict(type='rule_set',values=['no-such']),
                       dict(type='domain',values=['https://invalid']),dict(type='domain_regex',values=['[']),
                       dict(type='ip_cidr',values=['300.4.4.4/55'])]:
            self.p['rules'][0]=dict(r,**fields)
            self.build(False)
        self.p['rules'][0]=r
        self.p['groups'][0]['enabled']=False
        self.build(False)
        self.p['groups'][0]['enabled']=True
        self.route['rules'].append(dict(package_name=['org.example.app'],port=8443,outbound='proxy'))
        self.build(False)
        self.route['rules'][-1]=dict(type='logical',mode='and',rules=[dict(package_name=['org.example.app']),dict(port=8443)],outbound='proxy')
        self.build(False)
        self.assertEqual(json.loads((self.fx.base/'runtime/config.json').read_text()),original)

    def test_draft_check_never_installs(self):
        fx=self.fx
        rpc=storage.PolicyStorage()
        rpc.setUp()
        self.addCleanup(rpc.doCleanups)
        shutil.copytree(fx.base/'defaults',rpc.base/'defaults',dirs_exist_ok=True)
        shutil.copytree(fx.base/'scripts',rpc.base/'scripts',dirs_exist_ok=True)
        for script in (rpc.base/'scripts').glob('*.sh'):
            script.write_text(script.read_text().replace('/data/adb/sh_singbox_test}',str(rpc.base)+'}').replace('BASE=/data/adb/sh_singbox_test','BASE='+str(rpc.base)))
        shutil.copy(storage.fixtures.CORE,rpc.base/'bin/sing-box')
        state=rpc.rpc(target='defaults')
        state['policy']=self.p
        del state['packages']  # Rules UI leaves the committed whitelist to the RPC.
        self.assertEqual(rpc.rpc('check',state,target='defaults'),{'warning':False})
        state['policy']['rules'][0]['target']=dict(kind='builtin',tag='unknown')
        rpc.rpc('check',state,target='defaults',ok=False)
        self.assertFalse((rpc.base/'runtime/config.json').exists())
        self.assertFalse((rpc.base/'defaults/config/policy.json').exists())

    def test_three_modes_private_fixture(self):
        from test_full_activation import Activation, ROOT
        fx=Activation()
        fx.setUp()
        self.addCleanup(fx.doCleanups)
        shutil.copytree(storage.MODULE/'scripts',fx.mod/'scripts',dirs_exist_ok=True)
        shutil.copytree(ROOT/'full-module-src/scripts',fx.mod/'scripts',dirs_exist_ok=True)
        fx.stage(); fx.native(); fx.check()
        for mode in ('','--default-with-providers','--default'):
            root=fx.b/('defaults/config' if mode else 'config')
            # Creating a loose policy.json would switch the entire profile.
            if not (root/'base.json').exists() and (root/'subscriptions/template/base.json').exists():
                root=root/'subscriptions/template'
            profile=root/'policy.json'
            profile.unlink(missing_ok=True)
            before=fx.build(mode)
            profile.write_text(json.dumps(storage.EMPTY))
            self.assertTrue(fx.build(mode)==before)
            self.p['groups'][0].update(sources=['self'],name='Test Studio')
            self.p['apps'][0]['package']='com.anthropic.claude'
            profile.write_text(json.dumps(self.p,ensure_ascii=False))
            after=fx.build(mode)
            self.assertTrue(after['dns']==before['dns'])
            self.assertTrue(after['route']['rules'][:11]==before['route']['rules'][:11])
            self.assertEqual(after['route']['rules'][11]['action'],'reject')
            self.assertEqual(after['route']['rules'][12]['outbound'],'direct')
            self.assertEqual(sum('com.anthropic.claude' in r.get('package_name',[]) for r in after['route']['rules']),2)


if __name__=='__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

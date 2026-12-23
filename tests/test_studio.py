import base64, json, os, shutil, subprocess, tempfile, unittest, zipfile
from pathlib import Path
from unittest.mock import patch
import http.server, threading
import test_full_activation as install
from test_subscriptions import LINK

from studio_archive import ARCHIVE, RELEASE, ROOT


class Studio(unittest.TestCase):
    def test_literal_selector_and_source_tags(self):
        # Exercise the working scripts with the release engine, even before packaging.
        with tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode') as tmp:
            root = Path(tmp)
            scripts = ROOT/'test-module-src/scripts'
            with zipfile.ZipFile(ARCHIVE) as z:
                yq = root/'yq'
                yq.write_bytes(z.read('payload/bin/yq'))
                yq.chmod(0o700)
            (root/'subscription-sources.sh').write_text((scripts/'subscription-sources.sh').read_text() + '\n' + (ROOT/'studio-selectors.sh').read_text())
            shutil.copy(scripts/'policy-preview.sh',root)
            cfg = root/'config'
            cfg.mkdir()
            (root/'new').mkdir()
            other = dict(tag='*',type='direct')
            proxy = dict(tag='🚀proxy',type='selector',sources='all')
            (cfg/'groups.json').write_text(json.dumps([proxy,other],ensure_ascii=False))
            (cfg/'providers.json').write_text(json.dumps([
                dict(tag=tag,type='local',path=f'/data/adb/sh_singbox_test/providers/{i}.json')
                for i,tag in enumerate(['A','*'])]))
            for tag in ['A','*']:
                with self.subTest(source=tag):
                    edit = dict(tag=proxy['tag'],sources=[tag],mode='keyword',include=[],exclude=[],
                                ignore_case=True,interrupt_exist_connections=False)
                    (root/'new/policy.json').write_text(json.dumps(dict(builtins=[edit]),ensure_ascii=False))
                    (root/'selectors.json').write_text('[]')
                    result = subprocess.check_output(['/system/bin/sh',root/'policy-preview.sh',cfg,root,yq,root/'selectors.json'])
                    self.assertEqual([s['source'] for s in json.loads(result)[0]['sources']],[tag])
                    compiled = json.loads((root/'edited.json').read_text())
                    self.assertEqual(compiled[1],other)
                    self.assertEqual(compiled[0]['sources'],[tag])

    def test_builtin_schema(self):
        with tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode') as tmp, zipfile.ZipFile(ARCHIVE) as z:
            props=z.read('module.prop').decode().splitlines()
            expected = dict(version=RELEASE['version'],versionCode=RELEASE['versionCode'])
            for key,value in expected.items():
                self.assertIn(f'{key}={value}',props)
            footer=z.read('webroot/index.html').decode().split('<footer>')[1].split('</footer>')[0]
            self.assertEqual(footer, f"Sing Box &nbsp; / &nbsp; POLICY STUDIO {RELEASE['codename']} &nbsp; · &nbsp; v{expected['version']}")
            root=Path(tmp)
            validator=root/'validate-policy.sh'
            validator.write_bytes(z.read('scripts/validate-policy.sh'))
            yq=root/'yq'; yq.write_bytes(z.read('payload/bin/yq')); yq.chmod(0o700)
            policy=json.loads(z.read('initial/policy.json'))
            ai=dict(tag='🤖AI',mode='keyword',include=[],exclude=['HK'],sources='all',ignore_case=True,interrupt_exist_connections=False)
            def valid(edits):
                path=root/'policy.json'
                path.write_text(json.dumps(dict(policy,builtins=edits)))
                return subprocess.run(['/system/bin/sh',validator,path,yq],capture_output=True).returncode==0
            self.assertTrue(valid([]))
            self.assertTrue(valid([ai,dict(ai,tag='🚀proxy',sources=['Local'],mode='regex',include=['^Local/'])]))
            self.assertFalse(valid([ai,ai]))
            for invalid in [dict(tag='direct'),dict(sources=[]),dict(sources=['A','A']),dict(mode='regex',exclude=['[']),
                            dict(outbounds=['direct']),dict(ignore_case='true'),dict(include=[' ']),dict(exclude=['a'*513])]:
                with self.subTest(invalid=invalid): self.assertFalse(valid([dict(ai,**invalid)]))

    def test_release(self):
        a = install.Activation()
        self.addCleanup(a.doCleanups)
        with patch.dict(os.environ, TEST_FULL_ZIP=str(ARCHIVE)):
            a.setUp()
        subprocess.run(['sha256sum','-c','FILES.sha256'],cwd=a.mod,stdout=subprocess.DEVNULL,check=True)
        prop=(a.mod/'module.prop').read_text(); self.assertIn('updateJson=https://raw.githubusercontent.com/fsyllkn/sing-box-studio/main/update.json\n',prop); self.assertNotIn('example.com',prop)
        self.assertEqual({p.name for p in (a.mod/'payload').iterdir()}, {'bin','board','geo','defaults'})
        a.stage()
        a.native()
        b = a.b
        self.assertEqual((b/'runtime/status').read_text().strip(),'stopped')
        for log in (b/'runtime').glob('install-*.log'):
            self.assertIn('provider source: setup',log.read_text(),log.read_text())
        for p in (a.live/'scripts').glob('*.sh'):
            s = p.read_text()
            self.assertNotIn('sh_singbox_test',s)
            self.assertNotIn('sh_singbox_copy_test',s)
            p.write_text(s.replace('/data/adb/sh_singbox_studio',str(b)).replace('/data/adb/modules/A_sh_singbox_studio',str(a.live)))
        def rpc(op,*args,script='subscriptions'):
            args = [base64.b64encode(json.dumps(v).encode()).decode() if isinstance(v,dict) else str(v) for v in args]
            out = a.call(a.live/'scripts'/(script+'.sh'),op,'custom',*args).stdout.strip()
            return json.loads(out) if out.startswith('{') else out
        def build(*args):
            r = subprocess.run(['/system/bin/sh',b/'scripts/build-yq.sh',*args],env=dict(os.environ,SH_SINGBOX_BASE=str(b)),capture_output=True,text=True)
            self.assertEqual(r.returncode,0,r.stderr)
            return json.loads((b/'runtime/config.json').read_bytes())
        self.assertFalse(build()['providers'])
        drafts = rpc('read',script='policy-settings')['policy']['groups']
        home = rpc('read',script='home-settings')['settings']
        self.assertEqual([g['name'] for g in drafts], ['🏠 Home LAN','🇨🇦 CA Home'])
        self.assertTrue(all(not g['enabled'] and not g['sources'] for g in drafts))
        self.assertFalse(home['enabled'])
        self.assertEqual([r['outbound'] for r in home['routes']], [g['name'] for g in drafts])
        self.assertTrue(all(not r['enabled'] and not r['ip_cidr'] and not r['direct_wifi_ssid'] for r in home['routes']))
        self.assertFalse(json.loads((b/'defaults/config/subscriptions/template/policy.json').read_text())['groups'])
        state = rpc('read')
        self.assertEqual(state['items'],[])
        self.assertEqual(state['templateType'],'builtin')
        app = rpc('read',script='app-whitelist')
        self.assertFalse(app['packages'])
        app['packages'] = ['me.weishu.kernelsu']
        rpc('save',app,script='app-whitelist')
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(LINK.encode())
                fetched.set()
            def log_message(self,*args): pass
        fetched = threading.Event()
        server = http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
        threading.Thread(target=server.serve_forever,daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        rpc('add',dict(tag='Remote',format='cache',url=f'http://127.0.0.1:{server.server_port}/sub',interval='24h',revision=state['revision']))
        def check(tags):
            c = build()
            self.assertEqual(c['inbounds'][0]['local']['include_package'],app['packages'])
            for g in c['outbounds'][:2]: self.assertEqual(g['providers'],tags)
            final = next(g for g in c['outbounds'] if g['tag']=='🐟漏网之鱼')
            self.assertFalse(final.get('providers'))
            self.assertEqual(final['outbounds'],['🚀proxy','direct','🤖AI'])
            # Only run the provider/routing engine; never attach eBPF or bind the real API.
            c['inbounds'] = []
            c.pop('experimental')
            (b/'probe.json').write_text(json.dumps(c))
            proc = subprocess.Popen([b/'bin/sing-box','--disable-color','run','-c','probe.json'],cwd=b,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
            try:
                log,_ = proc.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                proc.terminate()
                log,_ = proc.communicate(timeout=5)
            self.assertIn('sing-box started (',log,log)
        check(['Remote'])
        self.assertTrue(fetched.is_set())
        token = rpc('begin')
        rpc('chunk',token,0,base64.b64encode(LINK.encode()).decode())
        rpc('add',dict(token=token,revision=rpc('read')['revision'],size=len(LINK),tag='Local',format='txt'))
        check(['Remote','Local'])
        self.assertEqual(len(build('--default-with-providers')['providers']),2)
        state = rpc('read')
        rpc('delete',dict(file=state['items'][0]['file'],revision=state['revision']))
        check(['Local'])
        def policy_rpc(op,*args): return rpc(op,*args,script='policy-settings')
        proxy,ai = policy_rpc('catalog')['builtins']
        self.assertEqual(proxy['exclude'],[])
        self.assertIn('HK',ai['exclude'])
        state = policy_rpc('read')
        request = dict(revision=state['revision'],policy=dict(state['policy'],builtins=[dict(ai,sources=['Local'],exclude=['Hello'],interrupt_exist_connections=False)]))
        preview = json.loads(policy_rpc('preview',request))
        self.assertEqual([g['sources'][0]['count'] for g in preview],[1,0])
        saved = policy_rpc('save',request)
        self.assertEqual(next(g['sources'] for g in rpc('read',script='home-settings')['groupSources'] if g['tag']=='🤖AI'),['Local'])
        edited = build()['outbounds'][1]
        self.assertFalse(edited['interrupt_exist_connections'])
        self.assertIn('Hello',edited['exclude'])
        self.assertNotIn('outbounds',edited)
        policy_rpc('restore',dict(revision=saved['revision'],backup=policy_rpc('history')['backups'][0]))
        self.assertIn('HK',build()['outbounds'][1]['exclude'])
        # Built-in home groups are gone from the Studio template.
        tags = [o['tag'] for o in build()['outbounds']]
        self.assertNotIn('🇨🇦cahome',tags)
        self.assertNotIn('🏠home-lan',tags)
        self.assertTrue(all(g['name'] not in tags for g in drafts))
        self.assertEqual(next(o['outbounds'] for o in build()['outbounds'] if o['tag']=='🐟漏网之鱼'),
                         ['🚀proxy','direct','🤖AI'])
        # Custom policy groups become selectable home outbounds.
        group = dict(drafts[0], name='🏠自定义回家', enabled=True, sources=['Local'],
                     filter=dict(drafts[0]['filter'], include=['东京']))
        policy = dict(version=1, enabled=True, groups=[group,drafts[1]], rules=[], apps=[])
        pol = rpc('read',script='policy-settings')
        rpc('save',dict(revision=pol['revision'],policy=policy),script='policy-settings')
        state = rpc('read',script='home-settings')
        self.assertIn('🏠自定义回家',state['outbounds'])
        self.assertEqual(next(g['sources'] for g in state['groupSources'] if g['tag']=='🏠自定义回家'),['Local'])
        route = dict(name='回家', enabled=True, outbound='🏠自定义回家',
                     ip_cidr=['192.168.68.0/24'], direct_wifi_ssid=['HomeSSID'])
        settings = dict(version=2, enabled=True, routes=[route])
        rpc('save',dict(revision=state['revision'],settings=settings),script='home-settings')
        cfg = build()
        selector = next(o for o in cfg['outbounds'] if o['tag']=='🏠自定义回家')
        self.assertEqual([r.get('clash_mode') for r in cfg['route']['rules'][:5]],
                         [None,None,'direct','global','global'])
        self.assertEqual([r['outbound'] for r in cfg['route']['rules'][2:5]],['direct','direct','🚀proxy'])
        self.assertTrue(cfg['route']['rules'][3]['ip_is_private'])
        self.assertEqual([(r['clash_mode'],r['server']) for r in cfg['dns']['rules'][:2]],
                         [('direct','dns-direct'),('global','dns-proxy')])
        self.assertEqual(cfg['dns']['rules'][-1]['server'],'dns-fakeip')
        self.assertEqual(cfg['dns']['final'],'dns-proxy')
        self.assertEqual(cfg['inbounds'][0]['local']['include_package'],app['packages'])
        rules = cfg['route']['rules']
        self.assertEqual(rules[-3],dict(protocol='stun',action='route',outbound='🚀proxy'))
        self.assertEqual([r['rule_set'] for r in rules[-2:]],[['cn'],['cnip']])
        self.assertTrue(any(r.get('outbound')=='🤖AI' for r in rules[:-3]))
        self.assertEqual(cfg['inbounds'][0]['local']['dns_mode'],'hijack')
        self.assertEqual(cfg['dns']['servers'][-1]['detour'],'🤖AI')
        for r in cfg['dns']['rules']:
            if r.get('server')=='dns-fakeip':
                self.assertEqual(r['package_name'],app['packages'])
                self.assertEqual(r['rewrite_ttl'],0)
        self.assertEqual(selector['providers'],['Local'])
        self.assertNotIn('outbounds',selector)
        # v0.11.14: home-routed groups get no guard, not even the block outbound.
        self.assertFalse(any(o.get('tag')=='Policy Studio · 阻断' for o in cfg['outbounds']))
        rule = next(r for r in cfg['route']['rules'] if r.get('outbound')=='🏠自定义回家')
        self.assertEqual(rule['ip_cidr'],['192.168.68.0/24'])
        wifi = next(r for r in cfg['route']['rules'] if any(rr.get('wifi_ssid')==['HomeSSID']
                     for rr in r.get('rules',[]) if isinstance(rr,dict)))
        self.assertEqual(wifi.get('outbound'),'direct')
        # Retired built-in groups are rejected as home outbounds.
        state = rpc('read',script='home-settings')
        res = a.call(a.live/'scripts/home-settings.sh','save','custom',
                     base64.b64encode(json.dumps(dict(revision=state['revision'],
                        settings=dict(version=2,enabled=True,routes=[dict(route,outbound='🇨🇦cahome')]))).encode()).decode(),
                     ok=False)
        self.assertIn('Selected outbound is missing',res.stderr)
        # Removing a home-referenced custom group is refused.
        pol = rpc('read',script='policy-settings')
        a.call(a.live/'scripts/policy-settings.sh','save','custom',
               base64.b64encode(json.dumps(dict(revision=pol['revision'],
                  policy=dict(version=1,enabled=True,groups=[],rules=[],apps=[]))).encode()).decode(),
               ok=False)
        # Renaming the referenced group is refused too; disabling works after the route is disabled.
        ren = dict(version=1, enabled=True, groups=[dict(group,name='🏠改名回家')], rules=[], apps=[])
        res = a.call(a.live/'scripts/policy-settings.sh','save','custom',
               base64.b64encode(json.dumps(dict(revision=pol['revision'],policy=ren)).encode()).decode(),ok=False)
        self.assertIn('回家路由',res.stderr)
        rpc('save',dict(revision=state['revision'],settings=dict(settings,enabled=False)),script='home-settings')
        rpc('save',dict(revision=pol['revision'],policy=ren),script='policy-settings')
        self.assertIn('🏠改名回家',rpc('read',script='home-settings')['outbounds'])
        self.assertFalse(build('--default')['providers'])
        # Hotspot / USB tethering toggle rewrites the template base inbound;
        # save itself dry-runs the real builder and the real core check.
        shared = rpc('read',script='shared-settings')
        self.assertFalse(shared['enabled'])
        rpc('save',dict(revision=shared['revision'],enabled=True),script='shared-settings')
        cfg = build()
        shared_block = cfg['inbounds'][0]['shared']
        self.assertEqual(cfg['inbounds'][0]['local']['dns_mode'],'hijack')
        self.assertTrue(shared_block['enabled'])
        self.assertEqual(shared_block['data_plane'],'packet_rewrite')
        self.assertEqual(shared_block['dns_mode'],'hijack')
        self.assertIn('wlan2',shared_block['interface'])
        self.assertIn('rndis0',shared_block['interface'])
        rpc('save',dict(revision=rpc('read',script='shared-settings')['revision'],enabled=False),script='shared-settings')
        self.assertFalse(build()['inbounds'][0]['shared']['enabled'])
        self.assertFalse((b/'runtime/core.pid').exists())


class StudioUpgrade(unittest.TestCase):
    def test_upgrade_does_not_reseed_deleted_presets(self):
        a = install.Activation()
        self.addCleanup(a.doCleanups)
        with patch.dict(os.environ, TEST_FULL_ZIP=str(ARCHIVE)):
            a.setUp()
        a.stage(); a.native()
        self.assertEqual((a.b/'runtime/backup-report.log').read_text(), '')
        prop = a.live/'module.prop'
        prop.write_text('\n'.join('version=0.11.9' if line.startswith('version=') else line
                                  for line in prop.read_text().splitlines()) + '\n')
        cfg = a.b/'config/subscriptions/template'
        # Simulate the exact pre-0.11.6 seeded DNS after the Home migration.
        dns = json.loads((cfg/'dns.json').read_text())
        dns['servers'].pop()
        dns['rules'] = dns['rules'][:2]
        (cfg/'dns.json').write_text(json.dumps(dns,ensure_ascii=False,indent=2)+'\n')
        (cfg/'.studio-home-retired').touch()
        expected = {}
        for name, field in [('policy','groups'), ('home-network','routes')]:
            path = cfg/(name+'.json')
            data = json.loads(path.read_text())
            data[field].pop()
            data[field][0]['name'] = 'custom'
            expected[path] = json.dumps(data).encode()
            path.write_bytes(expected[path])
        with zipfile.ZipFile(ARCHIVE) as z:
            z.extractall(a.mod)
        a.token = 'dead-08'
        (a.mod/'.hot-install-ready').write_text(a.token)
        a.call(a.mod/'scripts/install-full-data.sh',a.mod,a.b,a.live,a.token,'native')
        shutil.rmtree(a.mod/'payload')
        a.native()
        report = (a.b/'runtime/backup-report.log').read_text()
        self.assertIn('0.11.9', report)
        for folder in (f'{a.b}.module-backups/module.{a.token}', f'{a.b}.backup.full.{a.token}'):
            self.assertTrue(Path(folder).is_dir())
            self.assertIn(folder, report)
        for path, content in expected.items():
            self.assertEqual(path.read_bytes(),content)
        self.assertEqual((cfg/'dns.json').read_bytes(),(a.b/'builtin/dns.json').read_bytes())
        dns['strategy']='prefer_ipv6'
        custom=json.dumps(dns).encode()
        (cfg/'dns.json').write_bytes(custom)
        subprocess.run(['/system/bin/sh',a.live/'scripts/studio-upgrade.sh',a.b],check=True)
        self.assertEqual((cfg/'dns.json').read_bytes(),custom)

    def test_retires_builtin_home_groups_idempotently(self):
        work = Path(tempfile.mkdtemp(prefix='studio-upg.', dir='/data/data/com.termux/files/usr/tmp/opencode'))
        self.addCleanup(shutil.rmtree, work)
        root = work / 'data'
        (root / 'bin').mkdir(parents=True)
        shutil.copyfile(ROOT / 'test-module-src/bin/yq', root / 'bin/yq')
        (root / 'bin/yq').chmod(0o700)
        (root / 'scripts').mkdir(parents=True)
        for name in ('subscription-sources.sh', 'validate-home-settings.sh'):
            shutil.copyfile(ROOT / ('test-module-src/scripts/' + name), root / ('scripts/' + name))
        groups = [{'type': 'selector', 'tag': '🚀proxy', 'outbounds': ['direct']},
                  {'type': 'selector', 'tag': '🐟漏网之鱼', 'outbounds': ['🚀proxy', 'direct', '🤖AI', '🇨🇦cahome']},
                  {'type': 'selector', 'tag': '🇨🇦cahome', 'sources': [], 'outbounds': [], 'interrupt_exist_connections': True},
                  {'type': 'selector', 'tag': '🏠home-lan', 'sources': [], 'outbounds': [], 'interrupt_exist_connections': True},
                  {'type': 'direct', 'tag': 'direct'}]
        home = {'version': 2, 'enabled': True, 'routes': [
            {'name': 'lan', 'enabled': True, 'outbound': '🏠home-lan', 'ip_cidr': ['192.168.68.0/24'], 'direct_wifi_ssid': ['W']},
            {'name': 'ai', 'enabled': True, 'outbound': '🤖AI', 'ip_cidr': ['10.0.0.0/24'], 'direct_wifi_ssid': []}]}
        cfg = root / 'config/subscriptions/template'
        cfg.mkdir(parents=True)
        (cfg / 'groups.json').write_text(json.dumps(groups, ensure_ascii=False))
        (cfg / 'web-groups.json').write_text(json.dumps({'🏠home-lan': [], '🇨🇦cahome': [], '🤖AI': ['a']}, ensure_ascii=False))
        (cfg / 'home-network.json').write_text(json.dumps(home, ensure_ascii=False))
        dcfg = root / 'defaults/config'
        dcfg.mkdir(parents=True)
        groups[2]['sources'] = ['custom']
        (dcfg / 'groups.json').write_text(json.dumps(groups, ensure_ascii=False))
        (dcfg / 'route.json').write_text(json.dumps({'rules':[{'outbound':'🏠home-lan'}]}))
        (dcfg / 'home-network.json').write_text(json.dumps(home, ensure_ascii=False))
        def run():
            subprocess.run(['/system/bin/sh', ROOT / 'studio-upgrade.sh', root], check=True, timeout=20)
        run()
        migrated = json.loads((cfg / 'groups.json').read_text())
        self.assertEqual([g['tag'] for g in migrated], ['🚀proxy', '🐟漏网之鱼', 'direct'])
        self.assertEqual(migrated[1]['outbounds'], ['🚀proxy', 'direct', '🤖AI'])
        self.assertEqual(json.loads((cfg / 'web-groups.json').read_text()), {'🤖AI': ['a']})
        home2 = json.loads((cfg / 'home-network.json').read_text())
        self.assertFalse(home2['routes'][0]['enabled'])
        self.assertTrue(home2['routes'][1]['enabled'])
        self.assertEqual(home2['routes'][0]['outbound'], '🏠home-lan')
        self.assertTrue((cfg / '.studio-home-retired').exists())
        self.assertEqual(json.loads((dcfg / 'groups.json').read_text()), groups)
        self.assertEqual(json.loads((dcfg / 'home-network.json').read_text()), home)
        # Idempotent: after the stamp a user-created group keeps the retired name.
        (cfg / 'groups.json').write_text(json.dumps(migrated + [{'type': 'selector', 'tag': '🏠home-lan', 'providers': ['b'], 'outbounds': []}], ensure_ascii=False))
        run()
        self.assertEqual(len(json.loads((cfg / 'groups.json').read_text())), 4)


if __name__ == '__main__': unittest.main()

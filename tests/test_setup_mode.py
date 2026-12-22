"""Real temporary Action + watcher + builder + core, loopback API, no inbounds."""
import base64, json, os, shutil, socket, subprocess, unittest, urllib.request, zipfile
from pathlib import Path
from unittest.mock import patch
import test_lifecycle as life
import test_default_single_provider as fx

REMINDER = '请配置兜底配置'
GROUPS = ['🚀proxy','🤖AI','🇨🇦cahome','🏠home-lan','🐟漏网之鱼']

class SetupMode(unittest.TestCase):
    def setUp(self):
        d = fx.DefaultProviderTests(); d.setUp(); self.addCleanup(d.doCleanups)
        t = life.Lifecycle(); t.setUp(); self.addCleanup(t.doCleanups)
        self.t, self.d, self.b = t, d, t.base
        b = t.base
        self.assertTrue(b.resolve().is_relative_to(Path(life.TMP).resolve()))
        env = patch.dict(os.environ, SH_SINGBOX_BASE=str(b), SH_SINGBOX_BIN=str(b/'bin/sing-box'), SH_SINGBOX_YQ=str(b/'bin/yq'))
        env.start(); self.addCleanup(env.stop)
        with socket.socket() as s:
            s.bind(('127.0.0.1',0)); self.port=s.getsockname()[1]
        self.api=f'http://127.0.0.1:{self.port}'
        for prefix in ('config','defaults/config'):
            base=json.loads((d.base/prefix/'base.json').read_bytes())
            base['experimental']={'clash_api':{'external_controller':self.api[7:],'external_ui':'board'}}
            base['http_clients']=[dict(tag='assets',detour=GROUPS[0])]
            (d.base/prefix/'base.json').write_text(json.dumps(base,ensure_ascii=False))
            groups=[dict(type='selector',tag=name,sources=['old'],outbounds=['direct'],default='direct') for name in GROUPS[:-1]]
            groups.append(dict(type='selector',tag=GROUPS[-1],outbounds=[GROUPS[0],'direct']))
            (d.base/prefix/'groups.json').write_text(json.dumps(groups+[dict(type='direct',tag='direct')],ensure_ascii=False))
            route=dict(final=GROUPS[-1],rules=[],rule_set=[],default_domain_resolver='dns-local',default_http_client='assets')
            (d.base/prefix/'route.json').write_text(json.dumps(route,ensure_ascii=False))
        for name in ('config','defaults','providers'):
            shutil.copytree(d.base/name,b/name)
        (b/'board').mkdir(); (b/'board/index.html').write_text('setup test')
        for name in ('sing-box','yq'):
            f=b/'bin'/name; f.unlink()
            shutil.copy(fx.CORE if name=='sing-box' else fx.YQ,f); f.chmod(0o700)
        for name in ('build-yq','subscription-sources','validate-yq','validate-policy','policy-routes','policy-groups','apply-home-network','validate-home-settings'):
            f=b/'scripts'/f'{name}.sh'
            shutil.copy(life.SRC/'scripts'/f.name,f); f.chmod(0o700)
        for name in ('subscriptions','import-nodes'):
            shutil.copy(life.SRC/'scripts'/f'{name}.sh',t.mod/'scripts')
        if os.environ.get('TEST_FULL_ZIP'):
            with zipfile.ZipFile(os.environ['TEST_FULL_ZIP']) as z:
                for f in (life.SRC/'scripts').glob('*'):
                    if f.name!='upgrade-data.sh': self.assertTrue(z.read('scripts/'+f.name)==f.read_bytes(),f.name)
                for name in ('sing-box','yq'):
                    self.assertTrue(z.read('payload/bin/'+name)==(b/'bin'/name).read_bytes())
                (b/'board/index.html').write_bytes(z.read('payload/board/index.html'))
        # Guard the independent data-tree builder as well as module entrypoints.
        f=b/'scripts/build-yq.sh'
        f.write_text(f.read_text().replace('BASE=${SH_SINGBOX_BASE:-/data/adb/sh_singbox_test}',f'BASE={b}'))
        self.assertIn(f'BASE={b}',f.read_text())
        for root in (t.mod/'scripts',b/'scripts'):
            for script in root.glob('*.sh'):
                self.assertNotIn('/data/adb/sh_singbox_test',script.read_text(),script.name)
                self.assertNotIn('/sys/fs/cgroup',script.read_text(),script.name)

    def manifests(self,text):
        for prefix in ('config','defaults/config'):
            f=self.b/prefix/'providers.json'
            if text is None: f.unlink()
            else: f.write_text(text)

    def read_api(self,path):
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(self.api+path,timeout=3) as r:
            return r.read()

    def setup_running(self):
        output=self.t.control('start')
        self.assertIn('请先配置兜底节点',output)
        state=self.t.control('state');self.assertTrue(state.startswith('on setup '),state)
        self.assertIn(f'panel={self.port}',state)
        c=json.loads((self.t.r/'config.json').read_bytes())
        self.assertEqual(c['providers'],[]);self.assertFalse(c['inbounds'])
        self.assertIn(dict(tag=REMINDER,type='block'),c['outbounds'])
        self.assertTrue(self.read_api('/ui/'))
        groups=json.loads(self.read_api('/proxies'))['proxies']
        for name in GROUPS:
            self.assertEqual(groups[name]['now'],REMINDER)
            self.assertEqual(groups[name]['all'],[REMINDER])
        self.assertFalse((self.b/'unexpected').exists());self.assertFalse(self.d.requests)

    def test_empty_variants(self):
        for text in (None,'',' \t\n','[]','{}'):
            with self.subTest(text=text):
                self.manifests(text); self.setup_running(); self.t.control('stop')

    def test_local_placeholders(self):
        self.manifests(json.dumps([dict(type='local',tag='old',path=fx.PREFIX+'old.json')]))
        for p in ('providers','defaults/providers'):
            (self.b/p/'old.json').write_text('{"outbounds":[]}')
        self.setup_running()

    def test_broken_user_or_default_is_not_setup(self):
        for prefix in ('config','defaults/config'):
            self.manifests('[]'); (self.b/prefix/'providers.json').write_text('{broken')
            self.t.check(self.t.start(),False)
            self.assertFalse((self.t.r/'core.pid').exists());self.assertFalse((self.t.r/'config.json').exists())

    def test_failed_subscription_is_not_setup(self):
        url=f'http://127.0.0.1:{self.d.server.server_port}/unavailable'
        (self.b/'config/providers.json').write_text(json.dumps([dict(type='remote',tag='old',path=fx.PREFIX+'old.json',url=url)]))
        self.t.check(self.t.start(),False); self.assertTrue(self.d.requests)
        self.assertNotIn(REMINDER,(self.t.r/'config.json').read_text())

    def test_webui_recovery(self):
        self.manifests(None); self.setup_running()
        def rpc(op,*args):
            return subprocess.check_output(['/system/bin/sh',self.t.mod/'scripts/subscriptions.sh',op,'defaults',*args],cwd=self.b)
        state=json.loads(rpc('read'))
        data=json.dumps(fx.NODE).encode(); token=rpc('begin').strip().decode()
        rpc('chunk',token,'0',base64.b64encode(data))
        req=dict(revision=state['revision'],token=token,size=len(data),format='json',tag='Imported')
        self.assertEqual(json.loads(rpc('add',base64.b64encode(json.dumps(req).encode())))['mode'],'web')
        out=self.t.check(self.t.start(),True);self.assertNotIn('初始化模式',out)
        self.assertTrue(self.t.control('state').startswith('on running_default_providers '))
        proxy=json.loads(self.read_api('/proxies'))['proxies'][GROUPS[0]]
        self.assertEqual(proxy['now'],'Imported/TEST-NODE')
        self.assertNotIn(REMINDER,proxy['all'])
        self.t.control('stop')

    def test_user_only_warns(self):
        (self.b/'config/providers.json').write_text(json.dumps([dict(type='local',tag='old',path=fx.PREFIX+'old.json')]))
        (self.b/'providers/old.json').write_text(json.dumps({'outbounds':[fx.NODE]}))
        out=self.t.check(self.t.start(),True);self.assertIn('尚未配置兜底节点',out)
        self.assertIn('fallback=empty',self.t.control('state'))

if __name__=='__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

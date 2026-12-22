"""Full ZIP layout, private temporary roots, no calls to the manager."""
import base64, fcntl, json, os, shutil, subprocess, tempfile, time, unittest, zipfile
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
TMP='/data/data/com.termux/files/usr/tmp/opencode'
OLD=ROOT.parent/'SH-Singbox-Copy-Test-0.7-Stability-Full-Private-arm64-KSU.zip'
PRIOR=ROOT.parent/'SH-Singbox-Copy-Test-0.7.1-App-Priority-Full-Private-arm64-KSU.zip'
BETA1=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1-Full-Private-arm64-KSU.zip'
BETA11=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.1-Full-Private-arm64-KSU.zip'
BETA12=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.2-Full-Private-arm64-KSU.zip'
BETA13=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.3-Full-Private-arm64-KSU.zip'
BETA14=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.4-Full-Private-arm64-KSU.zip'
BETA15=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.5-Full-Private-arm64-KSU.zip'
BETA16=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.6-Full-Private-arm64-KSU.zip'
BETA161=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.6.1-Full-Private-arm64-KSU.zip'
BETA163=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.6.3-Full-Private-arm64-KSU.zip'
BETA164=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.6.4-Full-Private-arm64-KSU.zip'
BETA165=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.6.5-Full-Private-arm64-KSU.zip'
BETA166=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.6.6-Full-Private-arm64-KSU.zip'
BETA167=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.6.7-Full-Private-arm64-KSU.zip'
CURRENT=ROOT.parent/'SH-Singbox-Copy-Test-0.8-Policy-Studio-Beta1.6.10-Hotfix-Builtin-Full-Private-arm64-KSU.zip'
FINAL=dict(tag='🐟漏网之鱼',type='selector',outbounds=['🚀proxy','direct','🤖AI','🇨🇦cahome'],default='🚀proxy',interrupt_exist_connections=True)
WHISK='com.google.android.apps.labs.whisk'
CLAUDE='com.anthropic.claude'

class Activation(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=TMP)
        self.addCleanup(self.temp.cleanup)
        self.t=Path(self.temp.name)
        self.b=self.t/'data'; self.live=self.t/'live'; self.mod=self.t/'stage'
        self.j=self.t/'data.install-lock'
        self.token='dead-07'
        archive=os.environ.get('TEST_FULL_ZIP') or CURRENT
        with zipfile.ZipFile(archive) as z:
            z.extractall(self.mod)
        (self.mod/'.hot-install-ready').write_text(self.token)

    def call(self,script,*args,ok=True):
        res=subprocess.run(['/system/bin/sh',script,*args],capture_output=True,text=True,timeout=110)
        self.assertEqual(res.returncode==0,ok,res.stdout+res.stderr)
        return res

    def previous(self,version='0.5'):
        self.live.mkdir()
        (self.live/'module.prop').write_text(f'id=A_sh_singbox_copy_test\nversion={version}\n')
        (self.live/'disable').touch()
        shutil.copytree(self.mod/'payload',self.b)
        # Older modules predate the subscription-page template; flatten a
        # migrated snapshot back into the loose layout such a device has.
        template=self.b/'config/subscriptions/template'
        if template.is_dir():
            for fragment in template.iterdir():
                shutil.move(str(fragment),str(self.b/'config'/fragment.name))
            template.rmdir()
        for f in ['cache.db','app-whitelist-backups/test.json','home-settings-backups/test.json','runtime/restart']:
            (self.b/f).parent.mkdir(exist_ok=True)
            (self.b/f).write_text('preserve')

    def stage(self,mode='native'):
        self.call(self.mod/'scripts/install-full-data.sh',self.mod,self.b,self.live,self.token,mode)
        self.assertEqual((self.j/'state').read_text().strip(),'staged')
        self.assertFalse((self.b/'runtime/install.id').exists())
        shutil.rmtree(self.mod/'payload')

    def native(self,ok=True):
        if self.live.exists(): shutil.rmtree(self.live)
        self.mod.rename(self.live)
        self.call(self.j/'recover.sh','commit',self.live,self.b,self.token,ok=ok)

    def check(self):
        self.assertFalse(self.j.exists())
        self.assertTrue((self.b/'runtime/hot-install.status').read_text().startswith('ready:'))
        self.assertFalse((self.b/'runtime/restart').exists())
        self.assertFalse((self.live/'.hot-install-ready').exists())
        self.assertIn('version=0.8-beta1.6.10-full-private\nversionCode=25\n',(self.live/'module.prop').read_text())
        self.assertIn('description=🛑Stopped\n',(self.live/'module.prop').read_text())
        self.assertEqual((self.b/'runtime/status').read_text().strip(),'stopped')
        for file in ('watcher.lock/pid','core.pid','active.mode'):
            self.assertFalse((self.b/'runtime'/file).exists())
        for name in ('policy-settings','policy-preview','policy-groups','policy-routes','validate-policy','app-routes','service-control'):
            self.assertTrue((self.live/'scripts'/f'{name}.sh').is_file())
        self.assertFalse((self.live/'action.sh').exists())
        self.assertNotIn('action=',(self.live/'module.prop').read_text())
        self.assertTrue((self.live/'scripts/action.sh').is_file())
        self.assertTrue((self.live/'webroot/studio.js').is_file())
        for name in ('user','default-with-providers','default'):
            self.assertIn('Candidate checked',(self.b/f'runtime/install-{name}.log').read_text())

    def test_builtin_without_user_config(self):
        shutil.rmtree(self.mod/'payload/config')
        self.stage(); self.native()
        template=self.b/'config/subscriptions/template'
        self.assertEqual((template/'route.json').read_bytes(),(self.b/'builtin/route.json').read_bytes())
        self.assertEqual(len(json.loads((template/'route.json').read_bytes())['rules']),30)
        self.assertEqual(self.subscription_rpc('read','custom')['templateType'],'builtin')
        self.assertEqual(self.subscription_rpc('read','custom')['items'],[])
        self.assertFalse((self.b/'runtime/core.pid').exists())

    def test_standalone_only(self):
        root=self.mod/'payload/config'
        shutil.rmtree(root); root.mkdir()
        raw=json.dumps({'inbounds':[{'type':'mixed','listen':'127.0.0.1','listen_port':1081}],
                        'outbounds':[{'type':'block','tag':'reject'}]})
        (root/'config.json').write_text(raw)
        self.stage(); self.native()
        self.assertEqual((self.b/'config/config.json').read_text(),raw)
        self.assertIn('Candidate checked',(self.b/'runtime/install-user.log').read_text())
        self.assertEqual(self.subscription_rpc('read','custom')['complete']['status'],'active')
        self.assertEqual((self.b/'runtime/status').read_text().strip(),'stopped')

    def test_fresh_native(self):
        self.stage(); self.assertFalse(self.b.exists()); self.native(); self.check()
        for profile in ('config','defaults/config'):
            root=self.b/profile
            # A migrated snapshot keeps its fragments in subscriptions/template.
            if (root/'subscriptions/template/route.json').is_file(): root=root/'subscriptions/template'
            self.assertEqual(json.loads((root/'route.json').read_bytes())['final'],FINAL['tag'])
            self.assertEqual([g for g in json.loads((root/'groups.json').read_bytes()) if g['tag']==FINAL['tag']],[FINAL])

    def subscription_rpc(self,*args):
        # The module scripts hard-code the data tree; rebind for the isolated root.
        for name in ('lifecycle.sh','subscription-sources.sh','subscriptions.sh','import-nodes.sh'):
            source=(self.live/'scripts'/name).read_text().replace('/data/adb/sh_singbox_test',str(self.b))
            helper=self.t/name; helper.write_text(source); helper.chmod(0o700)
        result=subprocess.run(['/system/bin/sh',self.t/'subscriptions.sh',*args],capture_output=True,timeout=60)
        self.assertEqual(result.returncode,0,result.stderr.decode())
        return json.loads(result.stdout)

    def test_fresh_install_manages_config_in_subscription_page(self):
        self.stage(); self.assertFalse(self.b.exists()); self.native(); self.check()
        # The whole custom profile lives in the subscription page: no loose
        # fragments remain in config/, the template holds the policy pieces and
        # the inventory drives the secondary build.
        self.assertEqual(sorted(p.name for p in (self.b/'config').iterdir()),['subscriptions'])
        template=self.b/'config/subscriptions/template'
        self.assertTrue(template.is_dir())
        for fragment in ('base.json','dns.json','route.json','groups.json','home-network.json','include-packages.json','policy.json'):
            self.assertTrue((template/fragment).is_file(),fragment)
        state=self.subscription_rpc('read','custom')
        self.assertEqual(state['mode'],'web')
        self.assertTrue(len(state['items'])>=1)
        self.assertEqual(len(state['primary']),0)
        result=subprocess.run(['/system/bin/sh',str(self.b/'scripts/build-yq.sh')],env=dict(os.environ,
            SH_SINGBOX_BASE=str(self.b),SH_BUILD_DRY_RUN='1'),capture_output=True,text=True,timeout=120)
        self.assertIn('provider source: user',result.stdout)
        # Restoring a loose manifest takes over as the first-priority profile
        # again; the page shows it as the active primary inventory.
        name=next((self.b/'defaults/providers').iterdir()).name
        (self.b/'config/providers.json').write_text(json.dumps(
            [{'type':'local','tag':'loose-primary','path':'/data/adb/sh_singbox_test/providers/'+name}]))
        state=self.subscription_rpc('read','custom')
        self.assertEqual(state['mode'],'primary')
        self.assertEqual([row['tag'] for row in state['primary']],['loose-primary'])
        (self.b/'config/providers.json').unlink()
        self.assertEqual(self.subscription_rpc('read','custom')['mode'],'web')

    def test_retry_busy_manager_after_commit(self):
        self.stage()
        fake=self.t/'fake-ksud'; attempts=self.t/'attempts'
        fake.write_text(f'''#!/system/bin/sh
[ "$KSU_MODULE" = A_sh_singbox_copy_test ] || exit 1
case "$*" in
    'module config delete override.description') exit 0 ;;
    'module config get override.description') echo '🚀Running user_configuration' ;;
    'module config set --temp override.description 🛑Stopped')
        if [ ! -e {attempts} ]; then echo busy > {attempts}; exit 1; fi
        echo stopped >> {attempts} ;;
    *) exit 1 ;;
esac
''')
        fake.chmod(0o700)
        for script in (self.j/'recover.sh', self.mod/'scripts/lifecycle.sh'):
            s=script.read_text()
            for old,new in [('/data/adb/modules/A_sh_singbox_copy_test',self.live),('/data/adb/modules/A_sh_singbox',self.t/'original'),('/data/adb/sh_singbox_test',self.b),('/sys/fs/cgroup/sing-box',self.t/'cg'),('/data/adb/ksu/bin/ksud',fake)]:
                s=s.replace(old,str(new))
            self.assertNotIn('/data/adb/',s)
            script.write_text(s)
        self.native(); self.check()
        end=time.monotonic()+8
        while time.monotonic()<end and attempts.read_text().strip()=='busy': time.sleep(.1)
        self.assertEqual(attempts.read_text().splitlines(),['busy','stopped'])
        self.assertFalse((self.b/'runtime/core.pid').exists())

    def test_old_log_fifo_only_in_backup(self):
        self.previous('0.8-beta1.6-full-private')
        stream=Path('runtime/.launch.A1b2C3d4/stream')
        (self.b/stream.parent).mkdir()
        for other in ('config/stream','runtime/stream','runtime/.launch.invalid/stream',stream):
            file=self.b/other
            file.parent.mkdir(exist_ok=True)
            if other==stream: file.symlink_to(self.b/'config/base.json')
            else: os.mkfifo(file)
            res=self.call(self.mod/'scripts/install-full-data.sh',self.mod,self.b,self.live,self.token,'native',ok=False)
            self.assertIn('Copy Test error: Unexpected link or special file',res.stderr)
            self.assertFalse(self.j.exists())
            file.unlink()
        os.mkfifo(self.b/stream)
        self.stage(); self.native(); self.check()
        self.assertFalse((self.b/stream.parent).exists())
        self.assertTrue((self.t/('data.backup.full.'+self.token)/stream).is_fifo())
        self.assertTrue((self.live/'disable').exists())

    def test_reinstall_native(self):
        self.previous('0.8-beta1.6.3-full-private')
        policies = {}
        for i, profile in enumerate(['config','defaults/config']):
            data=dict(version=1,enabled=not i,groups=[],rules=[],apps=[dict(package=CLAUDE,mode='follow')])
            f=self.b/profile/'policy.json'
            policies[f]=json.dumps(data).encode(); f.write_bytes(policies[f])
        backup=self.b/'policy-backups/custom/retained'
        backup.parent.mkdir(parents=True); backup.write_text('preserve')
        self.stage(); self.native(); self.check()
        for f,expected in policies.items(): self.assertTrue(f.read_bytes()==expected)
        self.assertEqual(backup.read_text(),'preserve')
        for profile in ['config','defaults/config']:
            route=json.loads((self.b/profile/'route.json').read_bytes())
            self.assertEqual(sum(r.get('package_name',[]).count(WHISK) for r in route['rules']),2)
            self.assertEqual(json.loads((self.b/profile/'include-packages.json').read_bytes()).count(WHISK),1)
        self.assertTrue((self.live/'disable').is_file())
        self.assertTrue((self.t/'data.module-backups'/('module.'+self.token)/'module.prop').exists())

    @unittest.skipUnless(BETA1.is_file(), 'private fixture Beta1 zip absent')
    def test_upgrade_beta1_and_home_dry_runs(self):
        self.upgrade_and_check_home(BETA1)

    @unittest.skipUnless(BETA11.is_file(), 'private fixture Beta1.1 zip absent')
    def test_upgrade_beta11_and_home_dry_runs(self):
        self.upgrade_and_check_home(BETA11)

    @unittest.skipUnless(BETA13.is_file(), 'private fixture Beta1.3 zip absent')
    def test_upgrade_beta13_and_home_dry_runs(self):
        self.upgrade_and_check_home(BETA13)

    @unittest.skipUnless(BETA14.is_file(), 'private fixture Beta1.4 zip absent')
    def test_upgrade_beta14_and_home_dry_runs(self):
        self.upgrade_and_check_home(BETA14)

    def test_upgrade_beta15_final(self):
        self.upgrade_and_check_home(BETA15)
        self.check_final_modes()

    def test_upgrade_beta16_service(self):
        self.upgrade_and_check_home(BETA16)
        self.assertFalse((self.b/'runtime/watcher.lock/pid').exists())
        self.assertFalse((self.b/'runtime/core.pid').exists())
        self.check_final_modes()

    def running_upgrade(self,archive,mode):
        # Use the old supervisor with a real isolated core, no inbounds, device
        # cgroup, manager API, private config or real module paths at runtime.
        with zipfile.ZipFile(archive) as z: z.extractall(self.live)
        (self.live/'payload').rename(self.b)
        rt=self.b/'runtime'; rt.mkdir()
        (self.b/'scripts').mkdir()
        (self.b/'scripts/build-yq.sh').write_text('''echo '{"outbounds":[{"type":"direct","tag":"direct"}]}' > runtime/config.json
echo 'Configuration validated and installed; provider source: user'
''')
        for name in ('yq','sing-box'): (self.b/'bin'/name).chmod(0o700)
        for name in ('service.sh','scripts/action.sh','scripts/service.sh','scripts/lifecycle.sh','scripts/watcher.sh'):
            file=self.live/name
            s=file.read_text()
            for old,new in [('/data/adb/modules/A_sh_singbox_copy_test',self.live),('/data/adb/modules/A_sh_singbox',self.t/'original'),('/data/adb/sh_singbox_test',self.b),('/sys/fs/cgroup/sing-box',self.t/'cg'),('/data/adb/ksu/bin/ksud',self.t/'no-ksud'),('pidof sing-box','pidof synthetic-no-conflict')]:
                s=s.replace(old,str(new))
            self.assertNotIn('/data/adb/',s)
            file.write_text(s)
        def cleanup():
            if self.live.exists() and (rt/'watcher.lock/pid').exists():
                (self.live/'disable').touch()
                for _ in range(80):
                    if not (rt/'watcher.lock/pid').exists(): break
                    time.sleep(.1)
        self.addCleanup(cleanup)
        self.call(self.live/'scripts/action.sh')
        self.assertEqual((rt/'status').read_text().strip(),'running')
        pid=(rt/'core.pid').read_bytes()
        def blocked():
            self.call(self.mod/'scripts/install-full-data.sh',self.mod,self.b,self.live,self.token,mode,ok=False)
            self.assertFalse(self.j.exists())
            self.assertEqual((rt/'status').read_text().strip(),'running')
        with (rt/'action.lock').open() as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            blocked()
        try:
            (rt/'core.pid').write_text(f'{os.getpid()}\n')
            blocked()
        finally: (rt/'core.pid').write_bytes(pid)
        self.stage(mode)
        self.assertFalse((rt/'core.pid').exists())
        self.assertFalse((rt/'watcher.lock/pid').exists())
        self.assertEqual((rt/'status').read_text().strip(),'stopped')
        self.call(self.live/'scripts/action.sh',ok=False)
        if mode=='native': self.native()
        else:
            (self.live/'update').touch()
            self.call(self.mod/'scripts/finalize-full-install.sh',self.mod,self.live,self.b,'99999999','2',self.token)
        self.check()
        self.assertFalse((self.live/'disable').exists())

    def test_running_beta16_native(self):
        self.running_upgrade(BETA16,'native')

    def test_running_beta161_legacy(self):
        self.running_upgrade(BETA161,'legacy')

    def test_running_beta163_native(self):
        self.running_upgrade(BETA163,'native')

    def test_running_beta164_native(self):
        self.running_upgrade(BETA164,'native')

    def test_running_beta165_native(self):
        self.running_upgrade(BETA165,'native')

    def test_running_beta167_native(self):
        self.running_upgrade(BETA167,'native')

    def test_running_beta166_native(self):
        self.running_upgrade(BETA166,'native')

    def test_empty_snapshot(self):
        for root in (self.mod/'payload',self.mod/'payload/defaults'):
            (root/'config/providers.json').unlink(missing_ok=True)
            if (root/'providers').exists(): shutil.rmtree(root/'providers')
            # The private snapshot can now include secondary inventories too.
            # Empty both inventories, only inside this test's extracted ZIP.
            if (root/'config/subscriptions').exists(): shutil.rmtree(root/'config/subscriptions')
        self.stage(); self.native(); self.check()
        self.assertFalse((self.b/'runtime/config.json').exists())
        for mode in ('','--default'):
            c=self.build(mode)
            self.assertEqual(c['providers'],[])
            self.assertIn(dict(tag='请配置兜底配置',type='block'),c['outbounds'])
            selectors=[g for g in c['outbounds'] if g['type']=='selector']
            self.assertGreaterEqual(len(selectors),5)
            for g in selectors: self.assertEqual(g['outbounds'],['请配置兜底配置'])

    def test_web_sources_upgrade(self):
        self.previous('0.8-beta1.6.3-full-private')
        store=self.b/'config/subscriptions'; store.mkdir(exist_ok=True)
        file=store/('a'*32+'.txt')
        file.write_text('vless://44444444-4444-4444-8444-444444444444@192.0.2.1:443?security=none#Hello')
        (store/'index.json').write_text(json.dumps([dict(tag='Local',file=file.name)]))
        (self.b/'config/providers.json').write_text('[]')
        self.stage(); self.native(); self.check()
        self.assertTrue((self.b/'scripts/subscription-sources.sh').exists())
        for mode in ('','--default-with-providers'):
            c=self.build(mode)
            self.assertEqual(c['providers'],[dict(type='local',tag='Local',path=str(file))])
            proxy=next(g for g in c['outbounds'] if g['tag']=='🚀proxy')
            self.assertEqual(proxy['providers'],['Local']);self.assertFalse(proxy.get('outbounds'))
            self.assertNotIn('include',proxy)
            for g in c['outbounds']:
                if g['tag'] in ('🏠home-lan','🇨🇦cahome'): self.assertEqual(g['outbounds'],['请配置兜底配置'])
        self.assertNotIn('Local',[p['tag'] for p in self.build('--default')['providers']])

    def check_final_modes(self):
        for mode in ('','--default-with-providers','--default'):
            cfg=self.build(mode)
            self.assertEqual(cfg['route']['final'],FINAL['tag'])
            self.assertEqual([g for g in cfg['outbounds'] if g['tag']==FINAL['tag']],[FINAL])
            self.assertEqual(cfg['dns']['final'],'dns-proxy')

    def check_migration(self,old,profile,names):
        for name in names:
            expected=json.loads((old/profile/name).read_bytes())
            if name=='groups.json' and FINAL not in expected: expected.append(FINAL)
            if name=='route.json': expected['final']=FINAL['tag']
            self.assertTrue(json.loads((self.b/profile/name).read_bytes())==expected,profile+'/'+name)

    @unittest.skipUnless(BETA12.is_file(), 'private fixture Beta1.2 zip absent')
    def test_upgrade_beta12_and_app_groups(self):
        self.upgrade_and_check_home(BETA12)
        for profile in ('config','defaults/config'):
            path=self.b/profile/'policy.json'
            data=json.loads(path.read_bytes())
            data.update(enabled=True,rules=[dict(id='select_app',name='App group',enabled=True,priority='high',
                type='package_name',values=[CLAUDE,WHISK],target=dict(kind='builtin',tag='🤖AI'))])
            path.write_text(json.dumps(data,ensure_ascii=False))
        for mode in ('','--default-with-providers','--default'):
            rules=self.build(mode)['route']['rules']
            self.assertEqual(rules[11],dict(action='route',package_name=[CLAUDE,WHISK],outbound='🤖AI'))
            self.assertEqual(rules[7]['action'],'reject')

    def upgrade_and_check_home(self,source):
        with zipfile.ZipFile(source) as archive:
            archive.extractall(self.live)
        (self.live/'disable').touch()  # Manager disables the installed module before upgrade.
        (self.live/'payload').rename(self.b)
        for i,profile in enumerate(('config','defaults/config')):
            data=dict(version=1,enabled=not i,groups=[],rules=[],apps=[dict(package=CLAUDE,mode='follow')])
            (self.b/profile/'policy.json').write_text(json.dumps(data))
        self.stage(); self.native(); self.check()
        old=self.t/('data.backup.full.'+self.token)
        for folder in ('providers','defaults/providers'):
            for src in (old/folder).iterdir(): self.assertTrue(src.read_bytes()==(self.b/folder/src.name).read_bytes())
        rpc=self.t/'home.sh'
        rpc.write_text((self.live/'scripts/home-settings.sh').read_text().replace('BASE=/data/adb/sh_singbox_test','BASE='+str(self.b)))
        # The helper resolves its sibling library, not the module tree.
        shutil.copyfile(self.live/'scripts/subscription-sources.sh',self.t/'subscription-sources.sh')
        runtime=self.b/'runtime/config.json'
        runtime.write_bytes(b'unchanged')
        for profile,target in [('config','custom'),('defaults/config','defaults')]:
            self.check_migration(old,profile,('policy.json','include-packages.json','route.json','home-network.json','groups.json','dns.json','providers.json'))
            def invoke(op,*args):
                result=subprocess.run(['/system/bin/sh',rpc,op,target,*args],capture_output=True,timeout=32)
                self.assertEqual(result.returncode,0,'isolated Home RPC failed: '+op+' '+target)
                return json.loads(result.stdout)
            state=invoke('read'); before=(self.b/profile/'home-network.json').read_bytes()
            state['settings']['routes'][0]['ip_cidr']=['192.0.2.0/24']
            req={k:state[k] for k in ('revision','settings')}
            encoded=base64.b64encode(json.dumps(req,ensure_ascii=False).encode()).decode()
            self.assertIsInstance(invoke('check',encoded)['warning'],bool)
            self.assertTrue(before==(self.b/profile/'home-network.json').read_bytes())
            self.assertEqual(runtime.read_bytes(),b'unchanged')
            self.assertFalse((self.b/profile/'.home-settings-lock').exists())
        self.assertFalse(list((self.b/'home-settings-backups').glob('*.json')))

    @unittest.skipUnless(PRIOR.is_file(), 'private fixture 0.7.1 zip absent')
    def test_upgrade_071_private_inputs(self):
        self.previous('0.7.1-full-private')
        with zipfile.ZipFile(PRIOR) as archive:
            archive.extractall(self.live)
        shutil.rmtree(self.b)
        (self.live/'payload').rename(self.b)
        self.stage(); self.native(); self.check()
        old=self.t/('data.backup.full.'+self.token)
        for profile in ('config','defaults/config'):
            self.assertFalse((self.b/profile/'policy.json').exists())
            self.check_migration(old,profile,('include-packages.json','route.json','home-network.json','groups.json','dns.json','providers.json'))
        for folder in ('providers','defaults/providers'):
            for src in (old/folder).iterdir(): self.assertTrue(src.read_bytes()==(self.b/folder/src.name).read_bytes())

    def test_interrupted_policy_save_blocks_upgrade(self):
        self.previous('0.8-beta1-full-private')
        pending=self.b/'config/.policy-pending'; pending.mkdir()
        self.call(self.mod/'scripts/install-full-data.sh',self.mod,self.b,self.live,self.token,'native',ok=False)
        self.assertTrue(pending.is_dir()); self.assertFalse(self.j.exists())

    def build(self,mode=''):
        proc=subprocess.run(['/system/bin/sh',self.b/'scripts/build-yq.sh']+([mode] if mode else []),
                            env=dict(os.environ,SH_SINGBOX_BASE=str(self.b)),capture_output=True,timeout=40)
        self.assertEqual(proc.returncode,0,'isolated build/core check failed')
        return json.loads((self.b/'runtime/config.json').read_bytes())

    @unittest.skipUnless(OLD.is_file(), 'private fixture 0.7 zip absent')
    def test_upgrade_07_app_priority(self):
        self.previous('0.7-full-private')
        with zipfile.ZipFile(OLD) as z:
            for name in z.namelist():
                if name.startswith('payload/'):
                    (self.b/name[8:]).write_bytes(z.read(name))
            (self.live/'module.prop').write_bytes(z.read('module.prop'))
        self.stage(); self.native(); self.check()
        old=self.t/('data.backup.full.'+self.token)
        for mode in ('','--default-with-providers','--default',''):
            profile='defaults/config' if mode else 'config'
            raw=(self.b/profile/'route.json').read_bytes()
            oldrules=json.loads((old/profile/'route.json').read_bytes())['rules']
            for r in oldrules:
                if CLAUDE in r.get('package_name',[]): r['package_name'].append(WHISK)
            self.assertTrue(json.loads(raw)['rules']==oldrules)
            cfg=self.build(mode)
            self.assertTrue((self.b/profile/'route.json').read_bytes()==raw)
            self.assertTrue(cfg['dns']==json.loads((old/profile/'dns.json').read_bytes()))
            folder=self.b/('defaults/providers' if mode=='--default' else 'providers')
            self.assertTrue(cfg['providers'] and all(Path(p['path']).parent==folder for p in cfg['providers']))
            rules=cfg['route']['rules']
            self.assertEqual([r['outbound'] for r in rules[2:5]],['direct','🏠home-lan','🇨🇦cahome'])
            self.assertTrue(rules[:2]+rules[5:11]==oldrules[:8])
            apps=[r for r in oldrules[8:] if 'package_name' in r]
            self.assertTrue(rules[11:]==apps+[r for r in oldrules[8:] if 'package_name' not in r])
            ai=next(r for r in apps if CLAUDE in r['package_name'])
            self.assertEqual(ai['outbound'],'🤖AI')
            self.assertEqual(ai['package_name'],rules[7]['package_name'])
            self.assertEqual(len(set(ai['package_name'])),14)
            self.assertNotIn('com.deepseek.chat',ai['package_name'])
            self.assertTrue(set(ai['package_name']) <= set(cfg['inbounds'][0]['local']['include_package']))

    @unittest.skipUnless(OLD.is_file(), 'private fixture 0.7 zip absent')
    def test_custom_migration(self):
        cfg=self.mod/'payload/defaults/config'
        def migrate():
            self.call(self.mod/'scripts/migrate-whisk.sh',cfg,ROOT/'test-module-src/bin/yq','default')
        with zipfile.ZipFile(OLD) as z:
            original=z.read('payload/defaults/config/route.json')
        custom=original.replace(b'com.anthropic.claude',b'app.example.custom')
        (cfg/'route.json').write_bytes(custom)
        (cfg/'include-packages.json').write_text('[]')
        migrate()
        self.assertTrue((cfg/'route.json').read_bytes()==custom)
        (cfg/'route.json').write_bytes(original)
        migrate()
        self.assertEqual((cfg/'route.json').read_text().count(WHISK),2)
        self.assertEqual((cfg/'include-packages.json').read_text(),'[]')

    def test_retention_only_prunes_confirmed_older_pairs(self):
        self.previous()
        def pair(token, state):
            record=self.t/f'data.transaction.{token}'
            data=self.t/f'data.backup.full.{token}'
            module=self.t/f'data.module-backups/module.{token}'
            record.mkdir(); (data/'config').mkdir(parents=True); module.mkdir(parents=True)
            (record/'state').write_text(state); (record/'token').write_text(token)
            (data/'config/base.json').write_text('{}')
            for f in [record/'old.prop',module/'module.prop']: f.write_text('previous')
            return data,module
        prior=pair('aa','committed'); current=pair('bb','committed'); failed=pair('cc','restoring')
        mismatch=pair('dd','committed')
        (mismatch[1]/'module.prop').write_text('different')
        (self.b/'runtime/install.id').write_text('bb\n')
        script=self.mod/'scripts/retain-backups.sh'
        self.call(script,self.b,'bb')
        self.assertTrue(all(p.exists() for p in prior))
        for invalid in ('0', '100', '1 2'):
            (self.b/'config/backup-keep').write_text(invalid)
            self.call(script,self.b,'bb')
            self.assertTrue(all(p.exists() for p in prior))
        (self.b/'config/backup-keep').write_text('1\n')
        self.call(script,self.b,'aa')
        self.assertTrue(all(p.exists() for p in current+prior))
        self.call(script,self.b,'bb')
        self.assertFalse(any(p.exists() for p in prior))
        self.assertTrue(all(p.exists() for p in current+failed+mismatch))

    def test_legacy_timeout_before_promotion(self):
        self.previous(); self.stage('legacy')
        script=self.mod/'scripts/finalize-full-install.sh'
        script.write_text(script.read_text().replace(' -lt 600 ', ' -lt 0 '))
        stamp=Path('/proc/self/stat').read_text().rsplit(') ',1)[1].split()[19]
        self.call(script,self.mod,self.live,self.b,str(os.getpid()),stamp,self.token,ok=False)
        self.assertFalse(self.j.exists())
        self.assertIn('version=0.5',(self.live/'module.prop').read_text())
        self.assertEqual((self.b/'runtime/restart').read_text(),'preserve')

    def test_legacy_move_failure(self):
        self.previous(); self.stage('legacy'); (self.live/'update').touch()
        script=self.mod/'scripts/finalize-full-install.sh'
        script.write_text(script.read_text().replace('mv "$stage" "$live" ||', 'false ||'))
        self.call(script,self.mod,self.live,self.b,'99999999','2',self.token,ok=False)
        self.assertFalse(self.j.exists())
        self.assertIn('version=0.5',(self.live/'module.prop').read_text())
        self.assertFalse((self.b/'runtime/install.id').exists())

    def test_upgrade_legacy(self):
        self.previous('0.6'); self.stage('legacy'); (self.live/'update').touch()
        self.call(self.mod/'scripts/finalize-full-install.sh',self.mod,self.live,self.b,'99999999','2',self.token)
        self.check()
        self.assertTrue((self.live/'disable').exists())
        for f in ['cache.db','app-whitelist-backups/test.json','home-settings-backups/test.json']:
            self.assertEqual((self.b/f).read_text(),'preserve')
        self.assertTrue((self.t/('data.backup.full.'+self.token)/'runtime/restart').exists())

    def test_failure_after_data_switch(self):
        self.previous(); self.stage()
        marker=self.j/'data/runtime/hot-install.status'; marker.unlink(); marker.mkdir()
        self.native(ok=False)
        self.assertFalse(self.j.exists())
        self.assertIn('version=0.5',(self.live/'module.prop').read_text())
        self.assertEqual((self.b/'runtime/restart').read_text(),'preserve')
        self.assertFalse((self.b/'runtime/install.id').exists())

    def test_legacy_unregistered(self):
        self.previous(); self.stage('legacy')
        self.call(self.mod/'scripts/finalize-full-install.sh',self.mod,self.live,self.b,'99999999','2',self.token,ok=False)
        self.assertFalse(self.j.exists())
        self.assertIn('version=0.5',(self.live/'module.prop').read_text())
        self.assertFalse((self.b/'runtime/install.id').exists())

if __name__=='__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

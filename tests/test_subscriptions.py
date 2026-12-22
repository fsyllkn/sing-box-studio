"""Private temporary fixtures, synthetic nodes, loopback only."""
import base64, json, os, shutil, socket, subprocess, time, unittest
from pathlib import Path
import test_default_single_provider as fixture

LINK = 'vless://44444444-4444-4444-8444-444444444444@192.0.2.1:443?security=none#Hello'
FILE = 'a'*32+'.txt'

class Subscriptions(unittest.TestCase):
    def setUp(self):
        t = fixture.DefaultProviderTests()
        self.addCleanup(t.doCleanups)
        t.setUp()
        self.t = t
        self.b = t.base
        self.cfg = self.b/'config'
        self.web = self.cfg/'subscriptions'
        self.web.mkdir()
        self.index = self.web/'index.json'
        self.main = self.cfg/'providers.json'
        t.local()
        self.entries = [{'file':FILE,'tag':'导入 1'}]
        self.index.write_text(json.dumps(self.entries))
        (self.web/FILE).write_text(LINK)
        self.url = f'http://127.0.0.1:{t.server.server_port}/subscription'
        (self.b/'bin').mkdir()
        shutil.copy(fixture.YQ,self.b/'bin/yq')
        life=self.b/'scripts/lifecycle.sh'
        life.write_text(life.read_text().replace('/data/adb/sh_singbox_test',str(self.b)).replace('/data/adb/modules/A_sh_singbox_copy_test',str(self.b)).replace('/data/adb/modules/A_sh_singbox',str(self.b/'none')))

    def rpc(self,op='read',*args,ok=True,target='custom'):
        args=[base64.b64encode(json.dumps(a).encode()).decode() if type(a)==dict else str(a) for a in args]
        p=subprocess.run(['/system/bin/sh',self.b/'scripts/subscriptions.sh',op,target,*args],capture_output=True,text=True,timeout=25)
        self.assertEqual(p.returncode==0,ok,op+': '+p.stderr)
        if ok: return json.loads(p.stdout) if p.stdout.startswith('{') else p.stdout.strip()

    def test_builtin(self):
        shutil.copytree(fixture.ROOT.parent/'.sh-test-builtin-v1',self.b/'builtin')
        shutil.rmtree(self.cfg)
        state=self.rpc();self.assertEqual(state['items'],[])
        t=self.cfg/'subscriptions/template'
        self.assertEqual(json.loads((t/'policy.json').read_bytes())['rules'],[])
        self.assertEqual(json.loads((t/'include-packages.json').read_bytes()),[])
        self.assertEqual(json.loads((t/'home-network.json').read_bytes())['enabled'],False)
        state=self.rpc('add',dict(tag='New',format='cache',url=self.url,interval='24h',revision=state['revision']))
        self.assertEqual(len(state['items']),1)
        c=self.t.build('');self.assertEqual(len(c['route']['rules']),30)
        self.assertEqual(c['outbounds'][0]['providers'],['New'])
        self.assertEqual(c['outbounds'][1]['providers'],['New'])
        self.assertFalse(c['outbounds'][2].get('providers'))
        self.assertFalse(c['outbounds'][3].get('providers'))
        shutil.rmtree(t);self.assertEqual(self.t.build(''),c)
        state=self.rpc();self.assertEqual(state['templateType'],'builtin')
        route=json.loads((t/'route.json').read_bytes());route['rules'].pop()
        (t/'route.json').write_text(json.dumps(route))
        (t/'include-packages.json').write_text('["me.weishu.kernelsu"]')
        state=self.rpc();self.assertEqual(state['templateType'],'modified')
        (self.b/'bin/sing-box').symlink_to(fixture.CORE)
        self.rpc('restore-builtin',dict(revision=state['revision'],fragmentRevision=state['fragmentRevision']))
        self.assertEqual(self.rpc()['templateType'],'builtin')
        self.assertEqual(json.loads((t/'include-packages.json').read_bytes()),['me.weishu.kernelsu'])
        self.assertEqual(len(self.rpc()['items']),1)
        self.assertEqual(len(self.t.build('')['route']['rules']),30)
        shutil.rmtree(self.cfg);state=self.rpc();token=self.rpc('begin');raw=LINK.encode()
        self.rpc('chunk',token,0,base64.b64encode(raw).decode())
        self.rpc('add',dict(token=token,revision=state['revision'],size=len(raw),tag='Local',format='txt'))
        self.assertEqual(self.t.build('')['outbounds'][0]['providers'],['Local'])

    def test_complete(self):
        (self.b/'bin/sing-box').symlink_to(fixture.CORE)
        state=self.rpc()['complete']; self.assertEqual(state['status'],'none')
        config={'inbounds':[{'type':'mixed','listen':'127.0.0.1','listen_port':1081}], 'outbounds':[fixture.NODE]}
        def send(data,ok):
            token=self.rpc('begin'); raw=json.dumps(data).encode()
            self.rpc('chunk',token,0,base64.b64encode(raw).decode())
            return self.rpc('install-full',state['revision'],token,len(raw),ok=ok)
        send({},False); send(dict(config,unknown=True),False)
        active=send(config,True); self.assertEqual(active['status'],'active')
        self.assertEqual(self.rpc(),{'complete':active})
        send(config,False); state=active; send({},False)
        self.rpc('complete',target='defaults',ok=False)
        self.assertEqual(self.t.build(''),config)
        self.assertEqual(self.rpc('toggle-full',active['revision'])['status'],'paused')
        self.assertEqual(self.rpc()['mode'],'web')
        self.assertEqual(self.rpc()['complete']['status'],'paused')
        self.rpc('toggle-full',self.rpc()['complete']['revision'])
        for f in self.cfg.iterdir():
            if f.name!='config.json': shutil.rmtree(f) if f.is_dir() else f.unlink()
        self.assertEqual(self.t.build(''),config)
        self.t.build('--default-with-providers',ok=False)
        (self.cfg/'config.json').write_text('{}')
        self.t.build('',ok=False)
        self.t.build('--default')
        self.assertFalse((self.b/'runtime/.complete-mode').exists())
        self.t.build('--default',dry=True)

    def test_bad_complete_uses_web_and_fragments(self):
        full=self.cfg/'config.json'
        expected=self.t.build('')
        for bad in ['{', '{}', '{"outbounds":[]}', '{"inbounds":[{"type":"invalid"}],"outbounds":[{"type":"direct"}]}']:
            full.write_text(bad)
            self.assertEqual(self.t.build(''),expected)
            self.assertEqual(full.read_text(),bad)
        self.t.build('--default-with-providers',dry=True)

    def test_import_fragment(self):
        (self.b/'bin/sing-box').symlink_to(fixture.CORE)
        def send(name,body,ok):
            state=self.rpc(); token=self.rpc('begin'); raw=json.dumps(body).encode()
            self.rpc('chunk',token,0,base64.b64encode(raw).decode())
            return self.rpc('fragment',dict(revision=state['revision'],fragmentRevision=state['fragmentRevision'],token=token,name=name,size=len(raw)),ok=ok)
        path=self.cfg/'route.json'; old=path.read_bytes()
        send('../route.json',{},False);send('route.json',{'unknown':True},False)
        self.assertEqual(path.read_bytes(),old)
        data=json.loads(old);data['auto_detect_interface']=True
        send('route.json',data,True)
        self.assertEqual(json.loads(path.read_bytes()),data)
        self.assertFalse((self.b/'runtime/config.json').exists())
        send('providers.json',[{'type':'local','path':'../bad'}],False)
        send('providers.json',[],True)
        self.assertEqual(self.rpc()['mode'],'web')
        template=self.web/'template';template.mkdir()
        for f in self.cfg.glob('*.json'):
            if f!=self.main: f.rename(template/f.name)
        send('route.json',json.loads(old),True)
        self.assertFalse(path.exists())
        self.assertEqual(json.loads((template/'route.json').read_bytes()),json.loads(old))

    def test_rule_mirror(self):
        state=self.rpc('mirror'); self.assertEqual(state['prefix'],'')
        prefix='https://mirror.example.org/'
        req=dict(revision=state['revision'],prefix=prefix)
        self.rpc('set-mirror',dict(req,prefix='https://secret@mirror.example.org/'),ok=False)
        state=self.rpc('set-mirror',req); self.assertEqual(state['prefix'],prefix)
        self.rpc('set-mirror',req,ok=False)
        self.assertEqual(self.rpc('mirror',target='defaults')['prefix'],'')
        route=self.cfg/'route.json'; data=json.loads(route.read_bytes())
        urls=['https://github.com/org/repo/releases/download/latest/{tag}.srs','https://raw.githubusercontent.com/org/repo/main/b.srs','https://other.example.org/c.srs']
        data['rule_set']=[dict(type='remote',format='binary',tag='test'+str(i),url=url,path='geo/'+str(i)+'.srs') for i,url in enumerate(urls)]
        route.write_text(json.dumps(data))
        result=self.t.build('')['route']['rule_set']
        self.assertEqual([r['url'] for r in result],[prefix+urls[0],prefix+urls[1],urls[2]])
        self.assertEqual(self.rpc('set-mirror',dict(revision=state['revision'],prefix=''))['prefix'],'')
        self.assertEqual([r['url'] for r in self.t.build('')['route']['rule_set']],urls)

    def test_manage(self):
        t=self.web/'template'; t.mkdir()
        for f in self.cfg.glob('*.json'): f.rename(t/f.name)
        (t/'groups.json').write_text(json.dumps([dict(type='selector',tag='🚀proxy',sources=['old']),dict(type='direct',tag='direct')]))
        route = t/'route.json'
        route.write_text(json.dumps(dict(json.loads(route.read_bytes()), final='🚀proxy'), ensure_ascii=False))
        state=self.rpc()
        self.assertEqual(state['groups'][0]['sources'],'all')
        state=self.rpc('add',dict(tag='extra',format='cache',url=self.url,interval='24h',revision=state['revision']))
        def change(op,**kwargs): return self.rpc(op,dict(revision=state['revision'],**kwargs))
        state=change('bind',tag='🚀proxy',sources=['extra'])
        self.assertEqual(state['groups'][0]['sources'],['extra'])
        def selected():
            return next(g['providers'] for g in self.t.build('')['outbounds'] if g['tag']=='🚀proxy')
        self.assertEqual(selected(),['extra'])
        self.rpc('bind',dict(revision=state['revision'],tag='🚀proxy',sources=['ext']),ok=False)
        state=change('bind',tag='🚀proxy',sources='all')
        self.assertEqual(state['groups'][0]['sources'],'all')
        self.assertEqual(selected(),['导入 1','extra'])
        old=state['items'][1]['file']
        state=change('edit',file=old,enabled=False,url='',interval='6h')
        self.assertFalse(state['items'][1]['enabled'])
        self.assertEqual(state['items'][1]['update_interval'],'6h')
        self.assertEqual(len(self.t.build('')['providers']),1)
        state=change('edit',file=old,enabled=True,url=self.url+'/new',interval='12h')
        self.assertNotEqual(state['items'][1]['file'],old)
        self.assertNotIn(self.url,json.dumps(state))
        self.assertEqual(len(self.t.build('')['providers']),2)

    def test_literal_url_edit(self):
        old=self.url+'/*'
        state=self.rpc('add',dict(tag='remote',format='cache',interval='24h',url=old,revision=self.rpc()['revision']))
        file=state['items'][-1]['file']
        for url in [old,'',self.url+'/new']:
            state=self.rpc('edit',dict(file=file,enabled=True,url=url,interval='12h',revision=state['revision']))
            item=json.loads(self.index.read_text())[-1]
            self.assertEqual(item['url'],url or old)
            self.assertEqual(item['file']==file,url in [old,''])

    def test_import(self):
        self.index.unlink()
        state=self.rpc()
        vm='vmess://'+base64.b64encode(json.dumps(dict(v='2',ps='vm',add='192.0.2.1',port='443',id='44444444-4444-4444-8444-444444444444',aid='0',net='tcp',type='none',tls='')).encode()).decode()
        nodes=[('txt',LINK),('txt',vm),('yaml','# note\nproxies:\n  - {type: socks5, name: US, server: 192.0.2.1, port: 9}\n'),('yml','# note\n- '+LINK+'\n'),('json',json.dumps(fixture.NODE)),('json',json.dumps([fixture.NODE])),('json',json.dumps({'outbounds':[fixture.NODE]}))]
        for i,(ext,text) in enumerate(nodes+[('txt','bad://bad'),('json','{}'),('yaml','proxies: []')]):
            token=self.rpc('begin'); data=text.encode()
            for offset in range(0,len(data),64): self.rpc('chunk',token,offset,base64.b64encode(data[offset:offset+64]).decode())
            request=dict(token=token,revision=state['revision'],size=len(data),tag=f'本地{i}',format=ext)
            if i>=len(nodes):
                self.rpc('add',request,ok=False);self.rpc('cancel',token);continue
            state=self.rpc('add',request)
            self.assertEqual(len(state['items']),i+1)
            if ext=='yaml': self.assertEqual((self.web/state['items'][-1]['file']).read_text(),text)
        self.assertEqual(self.rpc(target='defaults')['items'],[])
        c=self.t.build(''); self.assertEqual(len(c['providers']),len(nodes)); self.t.run_core()
        req=dict(revision=state['revision'],file=state['items'][0]['file'])
        self.assertEqual(len(self.rpc('delete',req)['items']),len(nodes)-1)
        self.rpc('delete',req,ok=False)

    def test_view_is_explicit_bounded_and_template_scoped(self):
        state=self.rpc()
        self.assertNotIn(LINK,json.dumps(state))
        req=dict(file=FILE,revision=state['revision'])
        result=self.rpc('view',req)
        self.assertEqual(base64.b64decode(result['content']).decode(),LINK)
        self.rpc('view',req,target='defaults',ok=False)
        for change in (dict(file='../providers.json'),dict(file='/proc/self/environ'),dict(revision='0'*64)):
            self.rpc('view',dict(req,**change),ok=False)
        p=self.web/FILE
        p.unlink(); p.symlink_to(self.main)
        self.rpc('view',req,ok=False)
        p.unlink();p.write_bytes(b'x'*(4194304+1))
        self.rpc('view',req,ok=False)
        p.write_text(LINK)
        self.t.put('providers/own.json',dict(outbounds=[fixture.NODE]))
        self.t.put('config/providers.json',[dict(type='local',tag='own',path=fixture.PREFIX+'own.json')])
        req=dict(primary=True,tag='own',revision=self.rpc()['revision'])
        result=self.rpc('view',req)
        self.assertEqual(json.loads(base64.b64decode(result['content'])),dict(outbounds=[fixture.NODE]))
        self.rpc('view',dict(req,tag='missing'),ok=False)
        self.assertFalse(self.t.requests)

    def test_local_loaded(self):
        entries=[]
        for i in range(3):
            file=str(i)*32+'.txt'
            (self.web/file).write_text(LINK)
            entries.append(dict(tag=f'local-{i}',file=file))
        self.index.write_text(json.dumps(entries))
        config=self.t.build('')
        def loaded():
            return [item['loaded'] for item in self.rpc()['items']]
        self.assertEqual(loaded(),[False]*3)
        with (self.b/'scripts/lifecycle.sh').open('a') as f:
            f.write('\nservice_state() { service=on; }\n')
        self.assertEqual(loaded(),[True]*3)
        config['providers'][0]['path']+='.old'
        config['providers'][1]['type']='remote'
        config['providers'].pop()
        self.t.put('runtime/config.json',config)
        self.assertEqual(loaded(),[False]*3)

    def test_update(self):
        self.index.unlink()
        tag='远程 1'
        state=self.rpc('add',dict(tag=tag,format='cache',interval='24h',url=self.url,revision=self.rpc()['revision']))
        self.assertNotIn(self.url,json.dumps(state))
        req=dict(tag=tag,revision=state['revision'])
        self.rpc('view',dict(file=state['items'][0]['file'],revision=state['revision']),ok=False)
        self.rpc('update',req,ok=False)
        with socket.socket() as s:
            s.bind(('127.0.0.1',0)); port=s.getsockname()[1]
        base=json.loads((self.cfg/'base.json').read_text());base['experimental']=dict(clash_api=dict(external_controller=f'127.0.0.1:{port}',secret='synthetic'))
        self.t.put('config/base.json',base)
        c=self.t.build('');self.assertFalse(self.t.requests)
        self.assertEqual(c['providers'][0]['update_interval'],'24h')
        # Stub only process identity; use the real core, authentication and PUT endpoint.
        with (self.b/'scripts/lifecycle.sh').open('a') as f:f.write('\nservice_state() { service=on; }\n')
        p=subprocess.Popen([fixture.CORE,'run','-c',self.b/'runtime/config.json'],cwd=self.b,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        try:
            time.sleep(.75)
            self.assertEqual(len(self.t.requests),1)
            self.assertTrue((self.web/state['items'][0]['file']).is_file())
            self.rpc('update',req)
            self.assertEqual(len(self.t.requests),2)
            # Same tag and cache path, different URL: never update the stale runtime.
            self.assertTrue(self.rpc()['items'][0]['loaded'])
            entries=json.loads(self.index.read_text())
            entries[0]['url']=self.url.rsplit('/',1)[0]+'/*'
            self.index.write_text(json.dumps(entries))
            state=self.rpc()
            self.assertFalse(state['items'][0]['loaded'])
            self.rpc('update',dict(tag=tag,revision=state['revision']),ok=False)
            self.assertEqual(len(self.t.requests),2)
            self.main.write_text(json.dumps([dict(type='remote',url=self.url,tag=tag,path=fixture.PREFIX+'main.json')]))
            state=self.rpc();self.assertEqual(state['mode'],'primary');self.assertNotIn(self.url,json.dumps(state))
            self.rpc('update',dict(tag=tag,revision=state['revision']),ok=False)
            self.assertEqual(len(self.t.requests),2)
        finally:
            p.terminate();p.communicate(timeout=3)

    def test_authoritative(self):
        self.t.put('providers/own.json',{'outbounds':[fixture.NODE]})
        primary = [{'type':'local','tag':'own','path':fixture.PREFIX+'own.json'},
                   {'type':'remote','tag':'sub','url':self.url,'path':fixture.PREFIX+'own.cache.json','update_interval':'24h'}]
        self.t.put('config/providers.json',primary)
        self.index.write_text(json.dumps(self.entries+[{'file':'b'*32+'.cache','tag':'spare','url':self.url+'/spare','update_interval':'6h'}]))
        groups = [{'type':'selector','tag':'private','sources':['own']}, {'type':'selector','tag':'proxy','sources':['sub']}, {'type':'direct','tag':'direct'}]
        self.t.put('config/groups.json',groups)
        rules = [{'domain_suffix':['example.org'],'outbound':'private'}]
        self.t.put('config/route.json',dict(rules=rules,rule_set=[],final='proxy',default_domain_resolver='dns-local'))
        c = self.t.build('')
        self.assertEqual([p['path'] for p in c['providers']],[str(self.b/'providers'/Path(p['path']).name) for p in primary])
        self.assertEqual(c['outbounds'],[{k if k!='sources' else 'providers':v for k,v in g.items()} for g in groups])
        self.assertEqual(c['route']['rules'],rules)
        self.assertFalse(self.t.requests)
        self.t.run_core()
        self.assertEqual([r['path'] for r in self.t.requests],['/subscription'])
        self.assertTrue((self.b/'providers/own.cache.json').is_file())
        self.index.write_text('broken')
        self.assertEqual(c,self.t.build(''))

    def test_empty(self):
        for value in (None,'',' \n\t','[\n ]','{}'):
            with self.subTest(value=value):
                if value is None: self.main.unlink()
                else: self.main.write_text(value)
                c = self.t.build('')
                self.assertEqual(c['providers'],[dict(tag='导入 1',type='local',path=str(self.web/FILE))])
                self.assertEqual(c['outbounds'][0]['providers'],['导入 1'])
                self.assertNotIn('include',c['outbounds'][0])
        self.t.run_core()
        self.assertEqual(self.t.build('--default-with-providers')['providers'],c['providers'])
        self.assertEqual(self.t.build()['providers'][0]['tag'],'only-local')
        for f in self.cfg.glob('*.json'): f.write_text('')
        self.assertEqual(self.t.build('')['providers'],c['providers'])
        for f in self.cfg.glob('*.json'): f.unlink()
        self.assertEqual(self.t.build('')['providers'],c['providers'])

    def test_not_empty(self):
        for text in ('broken','null','[{}]',json.dumps([dict(tag='only-local',type='local',path=fixture.PREFIX+'missing.json')])):
            self.main.write_text(text)
            self.assertEqual(self.t.build('')['providers'][0]['tag'],'only-local')
        self.main.write_text('[]')
        self.index.write_text('[]')
        self.assertEqual(self.t.build('')['providers'][0]['tag'],'only-local')

    def test_no_config_directory(self):
        shutil.rmtree(self.cfg)
        state=self.rpc()
        self.assertFalse(self.cfg.exists())
        state=self.rpc('add',dict(tag='First',format='cache',url=self.url,interval='12h',revision=state['revision']))
        self.assertEqual(state['mode'],'web')
        self.assertFalse(self.main.exists())
        self.assertEqual(self.t.build('')['providers'][0]['tag'],'First')
        self.t.run_core()
        self.assertEqual(len(self.t.requests),1)

    def test_literal_source_reference(self):
        self.index.write_text(json.dumps([dict(file=FILE,tag='*')]))
        for source in ['*','A']:
            self.t.put('config/policy.json',dict(builtins=[dict(sources=[source])]))
            self.rpc('delete',dict(file=FILE,revision=self.rpc()['revision']),ok=source!='*')
            self.assertEqual((self.web/FILE).exists(),source=='*')

    def test_preview_and_references(self):
        selectors=[dict(tag='custom',providers=['导入 1'],include='Hello')]
        self.t.put('runtime/selectors.json',selectors)
        cmd=['/system/bin/sh',self.b/'scripts/policy-preview.sh',self.cfg,self.b/'runtime',fixture.YQ]
        catalog=json.loads(subprocess.check_output(cmd))
        self.assertEqual(catalog['providers'],[dict(tag='导入 1',enabled=True)])
        self.assertEqual(catalog['groups'][0]['sources'],['导入 1'])
        self.assertEqual(json.loads(subprocess.check_output(cmd+[self.b/'runtime/selectors.json']))[0]['sources'][0]['names'],['Hello'])
        self.t.put('config/policy.json',dict(groups=[dict(sources=['导入 1'])]))
        self.rpc('delete',dict(file=FILE,revision=self.rpc()['revision']),ok=False)
        self.assertTrue((self.web/FILE).exists())
        self.index.write_text(json.dumps([dict(file='../providers.json',tag='bad')]))
        self.rpc(ok=False);self.t.build('',ok=False)
        self.index.write_text(json.dumps(self.entries));(self.web/FILE).unlink();(self.web/FILE).symlink_to(self.main)
        self.t.build('',ok=False)

    def test_spare_and_invalid(self):
        self.main.write_text(json.dumps([dict(type='local',tag='only-local',path=fixture.PREFIX+'own.json')]))
        self.t.put('providers/own.json',dict(outbounds=[fixture.NODE]))
        state=self.rpc(); self.assertEqual(state['mode'],'primary')
        req=dict(tag='Remote',format='cache',interval='24h',url=self.url,revision=state['revision'])
        for change in (dict(tag='导入 1'),dict(tag='a/b'),dict(url='file:///tmp/bad'),dict(interval='0h')):
            self.rpc('add',dict(req,**change),ok=False)
        state=self.rpc('add',req)
        self.assertEqual(len(state['items']),2)
        self.assertNotIn(self.url,json.dumps(state));self.assertEqual(self.rpc(),state)
        self.assertEqual(len(self.t.build('')['providers']),1);self.t.run_core();self.assertFalse(self.t.requests)
        self.main.unlink();self.assertEqual(self.rpc()['mode'],'web');c=self.t.build('')
        self.assertEqual([p['type'] for p in c['providers']],['local','remote'])
        self.assertEqual(c['outbounds'][0]['providers'],['导入 1','Remote']);self.t.run_core();self.assertEqual(len(self.t.requests),1)

if __name__ == '__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

import json, os, socket, subprocess, tempfile, time, unittest, urllib.parse, urllib.request, zipfile
from pathlib import Path
from studio_archive import ARCHIVE


class Link(unittest.TestCase):
    def test_switch(self):
        temp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root/'runtime').mkdir()
        with zipfile.ZipFile(ARCHIVE) as z:
            for k in ['payload/bin/sing-box','payload/bin/yq','scripts/studio-link.sh']:
                f = root/k.removeprefix('payload/')
                f.parent.mkdir(exist_ok=True)
                f.write_bytes(z.read(k)); f.chmod(0o700)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0)); addr='127.0.0.1:'+str(sock.getsockname()[1])
        a,b,c,d = 'old*','AI "x" / 新','other','AI only'
        cfg=dict(experimental=dict(clash_api=dict(external_controller=addr,secret='local-test')),
                 outbounds=[dict(type='selector',tag='🚀proxy',outbounds=[a,b,c]),
                            dict(type='selector',tag='🤖AI',outbounds=[b,c,d])]+
                           [dict(type='http',tag=t,server='127.0.0.1',server_port=9) for t in [a,b,c,d]])
        (root/'runtime/config.json').write_text(json.dumps(cfg))
        proc=subprocess.Popen(['bin/sing-box','run','-c','runtime/config.json'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        self.addCleanup(proc.communicate); self.addCleanup(proc.terminate)
        def call(op='read',state=None,ok=True):
            r=subprocess.run(['/system/bin/sh','scripts/studio-link.sh',op,(state or {}).get('revision','')],cwd=root,
                             env=dict(os.environ,SH_SINGBOX_BASE=str(root)),capture_output=True,text=True)
            self.assertEqual(r.returncode==0,ok,r.stderr)
            if ok:return json.loads(r.stdout)
        def pick(tag,node):
            req=urllib.request.Request('http://'+addr+'/proxies/'+urllib.parse.quote(tag),method='PUT',
                                       data=json.dumps(dict(name=node)).encode(),headers={'Authorization':'Bearer local-test','Content-Type':'application/json'})
            with urllib.request.urlopen(req,timeout=2):pass
        for _ in range(30):
            try:
                with socket.create_connection(('127.0.0.1',int(addr.split(':')[1])),timeout=.1):break
            except OSError:time.sleep(.1)
        initial=call(); self.assertTrue(initial['canSync'])
        first=call('sync',initial); self.assertEqual(first['main'],b); self.assertTrue(first['canRestore'])
        pick('🤖AI',c); call('restore',first,False)
        second=call('sync',call()); self.assertEqual(second['previous'],a)
        restored=call('restore',second); self.assertEqual((restored['main'],restored['ai']),(a,c))
        call('sync',restored); pick('🚀proxy',b); changed=call(); self.assertFalse(changed['canRestore'])
        call('restore',changed,False); pick('🤖AI',d); missing=call(); self.assertFalse(missing['canSync'])
        call('sync',missing,False); self.assertEqual(call()['main'],b)

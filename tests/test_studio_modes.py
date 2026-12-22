"""Exercise the bundled core with isolated loopback listeners, no device config."""
import http.server
import ipaddress
import struct
import json
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

from studio_archive import ARCHIVE, ROOT


class Modes(unittest.TestCase):
    def test_builtin_fakeip(self):
        # Query a real core over loopback without using device DNS or attaching eBPF.
        temp=tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(temp.cleanup)
        root=Path(temp.name)
        with zipfile.ZipFile(ARCHIVE) as z:
            dns=json.loads(z.read('builtin/dns.json'))
            core=root/'sing-box';core.write_bytes(z.read('payload/bin/sing-box'));core.chmod(0o700)
        for server in dns['servers']:
            if server['type']!='fakeip':
                tag=server['tag'];server.clear()
                server.update(type='hosts',tag=tag,predefined={'local.test':'192.0.2.1','cn.test':'192.0.2.2'})
        sets=[dict(type='inline',tag=t,rules=[dict(domain=[name+'.test'])]) for t,name in
              [('private','local'),('cn','cn'),('ads','ads')]]
        with socket.socket(type=socket.SOCK_DGRAM) as sock:
            sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
        cfg=dict(dns=dns,inbounds=[dict(type='direct',network='udp',listen='127.0.0.1',listen_port=port)],
                 route=dict(default_domain_resolver='dns-direct',rule_set=sets,rules=[dict(action='hijack-dns')]))
        (root/'config.json').write_text(json.dumps(cfg))
        proc=subprocess.Popen([core,'run','-c','config.json'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        self.addCleanup(proc.communicate);self.addCleanup(proc.terminate)
        def query(label,qtype):
            name=bytes([len(label)])+label.encode()+b'\x04test\x00'
            packet=struct.pack('!6H',42,256,1,0,0,0)+name+struct.pack('!HH',qtype,1)
            with socket.socket(type=socket.SOCK_DGRAM) as sock:
                sock.settimeout(.2)
                for _ in range(15):
                    if proc.poll() is not None: self.fail(proc.stdout.read().decode()[:500])
                    sock.sendto(packet,('127.0.0.1',port))
                    try: data=sock.recv(2048);break
                    except socket.timeout: continue
                else: self.fail('DNS timeout')
            self.assertEqual(data[3]&15,0)
            if not int.from_bytes(data[6:8],'big'):return None
            return ipaddress.ip_address(data[-(4 if qtype==1 else 16):])
        self.assertIn(query('remote',1),ipaddress.ip_network('198.18.0.0/15'))
        self.assertIn(query('remote',28),ipaddress.ip_network('fc00::/18'))
        for qtype in (64,65):self.assertIsNone(query('remote',qtype))
        self.assertEqual(str(query('local',1)),'192.0.2.1')
        self.assertEqual(str(query('cn',1)),'192.0.2.2')

    def test_ai(self):
        with tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode') as tmp:
            root = Path(tmp)
            (root/'runtime').mkdir()
            with zipfile.ZipFile(ARCHIVE) as z:
                for key in ['payload/bin/yq','payload/bin/sing-box','scripts/subscription-sources.sh','scripts/select-matched.sh','builtin/groups.json']:
                    path = root/key.removeprefix('payload/')
                    path.parent.mkdir(exist_ok=True)
                    path.write_bytes(z.read(key)); path.chmod(0o700)
            with socket.socket() as s:
                s.bind(('127.0.0.1',0)); port=s.getsockname()[1]
            api=f'127.0.0.1:{port}'
            nodes=['香港','hk','Hong Kong','HongKong','🇭🇰','US']
            for allowed in [True,False]:
                (root/'local.json').write_text(json.dumps(dict(outbounds=[dict(type='http',server='127.0.0.1',server_port=9,tag=t) for t in (nodes if allowed else nodes[:-1])])))
                groups=json.loads(subprocess.check_output(['/system/bin/sh','-ec','. ./scripts/subscription-sources.sh; studio_selectors builtin/groups.json /dev/null ./bin/yq .'],cwd=root))
                for g in groups[:2]:
                    del g['sources']; g['providers']=['HKSource']
                # v0.11.14: the built-in selectors compile without the guard and
                # AI drops its legacy static 🚀proxy member; only providers filter.
                ai = next(v for v in groups if v['tag']=='🤖AI')
                self.assertNotIn('outbounds',ai)
                self.assertEqual(next(v for v in groups if v['tag']=='🚀proxy').get('outbounds',[]),[])
                cfg=dict(experimental=dict(clash_api=dict(external_controller=api),cache_file=dict(enabled=True)),
                         providers=[dict(tag='HKSource',type='local',path=str(root/'local.json'))],outbounds=groups)
                (root/'runtime/config.json').write_text(json.dumps(cfg,ensure_ascii=False))
                proc=subprocess.Popen(['bin/sing-box','run','-c','runtime/config.json'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
                try:
                    subprocess.run(['/system/bin/sh','scripts/select-matched.sh',root],cwd=root,check=True,stderr=subprocess.PIPE)
                    # select-matched no longer waits when no guard is present: poll the API here.
                    for _ in range(60):
                        try:
                            with urllib.request.urlopen('http://'+api+'/proxies',timeout=1) as resp:
                                state=json.load(resp)['proxies']
                            break
                        except OSError:
                            if proc.poll() is not None: self.fail(proc.stdout.read().decode()[:600])
                            time.sleep(.05)
                    else:
                        self.fail('controller unavailable')
                    if allowed:
                        self.assertEqual(state['🤖AI']['all'],['HKSource/US'])
                        self.assertEqual(state['🤖AI']['now'],'HKSource/US')
                    else:
                        # No match: the core falls back to Compatible (direct), never a stale node.
                        self.assertEqual(state['🤖AI']['all'],['Compatible'])
                        self.assertEqual(state['🤖AI']['now'],'Compatible')
                    self.assertIn('HKSource/hk',state['🚀proxy']['all'])
                finally:
                    proc.terminate(); log,_=proc.communicate(timeout=4)
                    if proc.returncode>0: self.fail(log.decode()[:600])

    def test_home_groups_from_apply_script_compatible_fallback(self):
        # v0.11.14: home groups come from the real apply-home-network.sh — the
        # generated source group and a directly referenced group both compile
        # without the block guard, so a zero match falls back to Compatible.
        with tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode') as tmp:
            root = Path(tmp)
            (root/'runtime').mkdir()
            with zipfile.ZipFile(ARCHIVE) as z:
                for key in ['payload/bin/yq','payload/bin/sing-box','scripts/apply-home-network.sh','scripts/validate-home-settings.sh']:
                    path = root/key.removeprefix('payload/')
                    path.parent.mkdir(exist_ok=True)
                    path.write_bytes(z.read(key)); path.chmod(0o700)
            with socket.socket() as s:
                s.bind(('127.0.0.1',0)); port=s.getsockname()[1]
            api=f'127.0.0.1:{port}'
            guard='Policy Studio · 阻断'
            settings={'version':2,'enabled':True,'routes':[
                {'enabled':True,'name':'生成','outbound':'home-network','sources':['HomeSource'],'node_include':'home',
                 'ip_cidr':['192.168.1.0/24'],'direct_wifi_ssid':[]},
                {'enabled':True,'name':'引用','outbound':'🏠自定义回家','ip_cidr':['10.0.0.0/24'],'direct_wifi_ssid':[]}]}
            (root/'home-network.json').write_text(json.dumps(settings,ensure_ascii=False))
            for matched in [True,False]:
                names = ['home-lan-node'] if matched else ['elsewhere']
                (root/'home.json').write_text(json.dumps(dict(outbounds=[dict(type='http',server='127.0.0.1',server_port=9,tag=t) for t in names])))
                (root/'candidate.json').write_text(json.dumps(dict(
                    experimental=dict(clash_api=dict(external_controller=api),cache_file=dict(enabled=True)),
                    providers=[dict(tag='HomeSource',type='local',path=str(root/'home.json'))],
                    outbounds=[{'type':'selector','tag':'🏠自定义回家','providers':['HomeSource'],'include':'home'}],
                    route=dict(rules=[])),ensure_ascii=False))
                subprocess.run(['/system/bin/sh','scripts/apply-home-network.sh','candidate.json','home-network.json','bin/yq'],
                               cwd=root,check=True,stderr=subprocess.PIPE)
                cfg=json.loads((root/'candidate.json').read_text())
                home_group = next(o for o in cfg['outbounds'] if o['tag']=='home-network')
                direct = next(o for o in cfg['outbounds'] if o['tag']=='🏠自定义回家')
                # No guard on the generated source group or the directly referenced group.
                self.assertNotIn('outbounds',home_group)
                self.assertNotIn('outbounds',direct)
                self.assertFalse(any(o.get('tag')==guard for o in cfg['outbounds']))
                self.assertEqual([r['outbound'] for r in cfg['route']['rules']],['home-network','🏠自定义回家'])
                (root/'runtime/config.json').write_text(json.dumps(cfg,ensure_ascii=False))
                proc=subprocess.Popen(['bin/sing-box','run','-c','runtime/config.json'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
                try:
                    for _ in range(60):
                        try:
                            with urllib.request.urlopen('http://'+api+'/proxies',timeout=1) as resp:
                                state=json.load(resp)['proxies']
                            break
                        except OSError:
                            if proc.poll() is not None: self.fail(proc.stdout.read().decode()[:600])
                            time.sleep(.05)
                    else:
                        self.fail('controller unavailable')
                    if matched:
                        # With a match both groups expose exactly the real node, never a guard.
                        self.assertEqual(state['home-network']['all'],['HomeSource/home-lan-node'])
                        self.assertEqual(state['home-network']['now'],'HomeSource/home-lan-node')
                        self.assertEqual(state['🏠自定义回家']['all'],['HomeSource/home-lan-node'])
                        self.assertEqual(state['🏠自定义回家']['now'],'HomeSource/home-lan-node')
                    else:
                        # Zero match: the core starts and both fall back to Compatible (direct).
                        self.assertEqual(state['home-network']['all'],['Compatible'])
                        self.assertEqual(state['home-network']['now'],'Compatible')
                        self.assertEqual(state['🏠自定义回家']['now'],'Compatible')
                finally:
                    proc.terminate(); log,_=proc.communicate(timeout=4)
                    if proc.returncode>0: self.fail(log.decode()[:600])

    def test_switch(self):
        temp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        with zipfile.ZipFile(ARCHIVE) as z:
            for name in ['sing-box','yq']:
                (root/name).write_bytes(z.read('payload/bin/'+name))
                (root/name).chmod(0o700)
            rules = json.loads(z.read('builtin/route.json'))['rules'][:2]
        hits = []
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_CONNECT(self):
                hits.append(self.server.label)
                self.send_response(200); self.end_headers()
            def do_GET(self):
                hits.append('direct')
                self.send_response(200); self.end_headers()
            def log_message(self,*args): pass
        def listener(label):
            server = http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
            server.label = label
            threading.Thread(target=server.serve_forever,daemon=True).start()
            self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
            return server.server_port
        def port():
            with socket.socket() as sock:
                sock.bind(('127.0.0.1',0)); return sock.getsockname()[1]
        api, inbound, target = port(), port(), listener('direct')
        tags = ['nodeA','nodeB']
        cfg = dict(experimental=dict(clash_api=dict(external_controller=f'127.0.0.1:{api}',default_mode='rule')),
                   inbounds=[dict(type='mixed',listen='127.0.0.1',listen_port=inbound)],
                   outbounds=[dict(type='selector',tag='🚀proxy',outbounds=tags),dict(type='direct',tag='direct')] +
                   [dict(type='http',tag=t,server='127.0.0.1',server_port=listener(t)) for t in tags],
                   dns=dict(servers=[dict(type='local',tag=t) for t in ['dns-direct','dns-proxy']],rules=[]),
                   route=dict(rules=rules+[dict(action='reject')],final='direct',default_domain_resolver='dns-direct'))
        candidate = root/'config.json'
        candidate.write_text(json.dumps(cfg))
        def inject():
            subprocess.run(['/system/bin/sh','-ec','YQ=./yq candidate=config.json setup=0; . "$1"','sh',ROOT/'studio-modes.sh'],cwd=root,check=True)
        inject(); generated = json.loads(candidate.read_text()); inject()
        self.assertEqual(json.loads(candidate.read_text()),generated)
        core = subprocess.Popen(['./sing-box','run','-c','config.json'],cwd=root,stderr=subprocess.PIPE,stdout=subprocess.DEVNULL)
        self.addCleanup(core.communicate); self.addCleanup(core.terminate)
        def request(path,method='GET',data=None):
            body = json.dumps(data).encode() if data else None
            req = urllib.request.Request(f'http://127.0.0.1:{api}/'+path,body,{'Content-Type':'application/json'},method=method)
            with urllib.request.urlopen(req,timeout=2) as res: return res.read()
        for _ in range(60):
            if core.poll() is not None: self.fail(core.stderr.read().decode())
            try: state=json.loads(request('configs')); break
            except OSError: time.sleep(.05)
        else: self.fail('controller unavailable')
        self.assertEqual(set(state['mode-list']),{'global','direct','rule'})
        def fetch(host):
            with socket.create_connection(('127.0.0.1',inbound),timeout=3) as s:
                s.sendall(f'GET http://{host}:{target}/ HTTP/1.1\r\nHost: {host}:{target}\r\nConnection: close\r\n\r\n'.encode())
                try: s.recv(1024)
                except ConnectionResetError: pass
        request('configs','PATCH',{'mode':'direct'}); fetch('127.0.0.1')
        self.assertEqual(hits,['direct'])
        request('configs','PATCH',{'mode':'global'})
        for tag in tags:
            request('proxies/'+urllib.parse.quote('🚀proxy'),'PUT',{'name':tag})
            fetch('203.0.113.9')
            self.assertEqual(hits[-1],tag)
        request('configs','PATCH',{'mode':'rule'}); fetch('127.0.0.1')
        self.assertEqual(hits,['direct',*tags])

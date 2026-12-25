"""Studio runtime proxy API layer: the root bridge studio-proxies.sh against
an isolated loopback Clash API (secret mode) with an isolated real core, plus
its strict argument and URL contract against a mock controller. The sources
are the repo files, not the release archive: build wiring is a later phase.
inspect(kind)/disconnect(id) extend the same contract: six allowlisted
diagnostics GETs slimmed to display fields, and one strict-UUID DELETE that
only a confirmed 204 counts."""
import base64, http.server, json, os, re, socket, subprocess, tempfile, threading, time, unittest, zipfile
from pathlib import Path
from studio_archive import ARCHIVE

CLEAN = {k: v for k, v in os.environ.items() if k not in ('LD_LIBRARY_PATH', 'LD_PRELOAD')}
ROOT = Path(__file__).resolve().parents[1]
A, B, C, D = 'old*', 'AI "x" / 新', 'other', 'AI only'
SLASH = '🈯斜杠/名称 🎉'
SECRET = 'proxies-bridge-secret'
ENC = lambda tag: ''.join('%%%02x' % b for b in tag.encode())  # the script percent-encodes every byte
UUID1 = '6a0527b0-e439-4e8a-bba2-8b47f052599c'
UUID2 = 'ceba8eae-a977-42f0-8db1-6d42b58ed58b'
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')


class Sandbox:
    """An isolated base dir: core + yq + the repo script, a 204/fake-proxy
    server (keep-alive so tunnels stay open) and (optionally) a live core
    with the Clash API on a random port. inbound=True additionally adds a
    mixed inbound plus a private-IP route, so real tracked connections can
    be created and closed through the API."""

    def __init__(self, secret=SECRET, core=True, inbound=False):
        self.temp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.root = Path(self.temp.name)
        (self.root/'runtime').mkdir()
        (self.root/'scripts').mkdir()
        (self.root/'bin').mkdir()
        with zipfile.ZipFile(ARCHIVE) as z:
            for key in ['payload/bin/sing-box', 'payload/bin/yq']:
                target = self.root/key.removeprefix('payload/')
                target.write_bytes(z.read(key)); target.chmod(0o700)
        (self.root/'scripts/studio-proxies.sh').write_bytes((ROOT/'studio-proxies.sh').read_bytes())
        (self.root/'scripts/studio-proxies.sh').chmod(0o700)
        self.server = self._server()
        api = controller = None
        if core:
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0)); api = sock.getsockname()[1]
            cfg = dict(experimental=dict(clash_api=dict(external_controller=f'127.0.0.1:{api}', secret=secret)),
                       outbounds=[dict(type='selector', tag='🚀proxy', outbounds=[A, B, C, SLASH]),
                                  dict(type='selector', tag='🤖AI', outbounds=[B, C, D])] +
                                 [dict(type='http', tag=t, server='127.0.0.1', server_port=self.server.server_port)
                                  for t in [A, B, C, D, SLASH]])
            if inbound:
                with socket.socket() as sock:
                    sock.bind(('127.0.0.1', 0)); self.mix_port = sock.getsockname()[1]
                cfg['inbounds'] = [dict(type='mixed', tag='mixed-in', listen='127.0.0.1', listen_port=self.mix_port)]
                cfg['outbounds'].append(dict(type='direct', tag='direct'))
                # no sniff rule: a CONNECT tunnel would deadlock on it (the
                # client sends no payload before the 200 answer)
                cfg['route'] = dict(rules=[dict(ip_is_private=True, action='route', outbound='direct')],
                                    final='direct')
            else:
                self.mix_port = None
            (self.root/'runtime/config.json').write_text(json.dumps(cfg))
            log = (self.root/'core.log').open('wb')
            self.log = log
            self.core = subprocess.Popen(['bin/sing-box', 'run', '-c', 'runtime/config.json'], cwd=self.root,
                                         env=CLEAN, stdout=log, stderr=subprocess.STDOUT)
            for _ in range(60):
                try:
                    with socket.create_connection(('127.0.0.1', api), timeout=.2): break
                except OSError: time.sleep(.1)
            else: self.fail_now('controller unavailable')
        else:
            (self.root/'runtime/config.json').write_text('{"outbounds":[]}')
            self.core = None
            self.log = None
            self.mix_port = None

    def _server(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'  # keep-alive: tunnels stay open for /connections
            def _reply(self, code, payload=None):
                body = json.dumps(payload).encode() if payload is not None else b''
                self.send_response(code)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                if body: self.wfile.write(body)
            def do_GET(self): self._reply(204)
            def do_PUT(self): self._reply(204)
            do_POST = do_HEAD = do_GET
            def do_CONNECT(self): self._reply(403)  # local-only: the gstatic tunnel never exists
            def log_message(self, *args): pass
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server

    def fail_now(self, message):
        if self.core is not None:
            self.core.terminate()
            try: self.core.wait(timeout=5)
            except subprocess.TimeoutExpired: self.core.kill()
        raise AssertionError(message + '\n' + (self.root/'core.log').read_text()[-500:].decode(errors='replace'))

    def bridge(self, *argv):
        cmd = ['/system/bin/sh', 'scripts/studio-proxies.sh']
        for item in argv:  # dicts are encoded exactly like the WebUI does; strings pass through raw
            cmd.append(item if isinstance(item, str) else base64.b64encode(json.dumps(item).encode()).decode())
        return subprocess.run(cmd, cwd=self.root, env=dict(CLEAN, SH_SINGBOX_BASE=str(self.root)),
                              capture_output=True, text=True, timeout=90)

    def stop(self):
        if self.core is not None:
            self.core.terminate()
            try: self.core.wait(timeout=5)
            except subprocess.TimeoutExpired: self.core.kill()
        self.server.shutdown(); self.server.server_close()
        if self.log: self.log.close()
        self.temp.cleanup()


class RealCore(unittest.TestCase):
    """The bridge against the isolated real core: secret mode, read + select."""

    def setUp(self):
        self.box = Sandbox(); self.addCleanup(self.box.stop)

    def test_read_returns_proxies_and_keeps_the_secret(self):
        result = self.box.bridge('read')
        self.assertEqual(result.returncode, 0, result.stderr)
        px = json.loads(result.stdout)['proxies']
        for tag in ['🚀proxy', '🤖AI', A, B, C, D, SLASH]: self.assertIn(tag, px)
        self.assertEqual(px['🚀proxy']['now'], A)
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_select_confirms_switch_via_readback(self):
        for group, name in [('🚀proxy', B), ('🚀proxy', SLASH), ('🚀proxy', A)]:
            result = self.box.bridge('select', {'group': group, 'name': name})
            self.assertEqual(result.returncode, 0, result.stderr)
            px = json.loads(result.stdout)['proxies']
            self.assertEqual(px[group]['now'], name)  # the readback the API layer checks again
            self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_select_unknown_member_fails_closed(self):
        result = self.box.bridge('select', {'group': '🚀proxy', 'name': 'no-such-node'})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_delay_never_succeeds_locally_and_batch_reports_nothing(self):
        # The core drops http:// delay URLs and forces the fixed https
        # gstatic URL through the local fake proxy, which rejects the tunnel:
        # both must fail closed with no partial output.
        result = self.box.bridge('delay', {'name': B})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        result = self.box.bridge('batch', {'group': '🚀proxy'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {})


class Args(unittest.TestCase):
    """Strict argument contract: allowlisted action + one base64 UTF-8 JSON."""

    def setUp(self):
        self.box = Sandbox(core=False); self.addCleanup(self.box.stop)

    def test_bad_usage_fails_closed(self):
        bad = [
            [], ['frobnicate'], [''], ['read', 'e30='],
            ['select'], ['select', 'not-base64!'], ['select', base64.b64encode(b'not json').decode()],
            ['select', base64.b64encode(json.dumps({'group': 'x'}).encode()).decode()],
            ['select', base64.b64encode(json.dumps({'group': 'x', 'name': 'y', 'extra': 1}).encode()).decode()],
            ['select', base64.b64encode(json.dumps({'group': 1, 'name': 'y'}).encode()).decode()],
            ['select', base64.b64encode(json.dumps({'group': 'x', 'name': 'a\x01b'}).encode()).decode()],
            ['select', base64.b64encode(json.dumps({'group': 'x', 'name': 'a' * 2049}).encode()).decode()],
            ['delay', base64.b64encode(json.dumps({'group': 'x'}).encode()).decode()],
            ['batch', base64.b64encode(b'{}').decode()],
            ['inspect'], ['inspect', 'not-base64!'], ['inspect', base64.b64encode(b'not json').decode()],
            ['inspect', base64.b64encode(json.dumps({}).encode()).decode()],
            ['inspect', base64.b64encode(json.dumps({'kind': 'nope'}).encode()).decode()],
            ['inspect', base64.b64encode(json.dumps({'kind': 'Connections'}).encode()).decode()],
            ['inspect', base64.b64encode(json.dumps({'kind': ''}).encode()).decode()],
            ['inspect', base64.b64encode(json.dumps({'kind': '/connections?x=1'}).encode()).decode()],
            ['inspect', base64.b64encode(json.dumps({'kind': 'version', 'extra': 1}).encode()).decode()],
            ['disconnect'], ['disconnect', 'not-base64!'],
            ['disconnect', base64.b64encode(b'not json').decode()],
            ['disconnect', base64.b64encode(json.dumps({}).encode()).decode()],
            ['disconnect', base64.b64encode(json.dumps({'id': 'not-a-uuid'}).encode()).decode()],
            ['disconnect', base64.b64encode(json.dumps({'id': UUID1.upper()}).encode()).decode()],
            ['disconnect', base64.b64encode(json.dumps({'id': UUID1.replace('-', '')}).encode()).decode()],
            ['disconnect', base64.b64encode(json.dumps({'id': '../../etc/passwd'}).encode()).decode()],
            ['disconnect', base64.b64encode(json.dumps({'id': UUID1 + '/x'}).encode()).decode()],
            ['disconnect', base64.b64encode(json.dumps({'id': UUID1 + '?all=1'}).encode()).decode()],
            ['disconnect', base64.b64encode(json.dumps({'id': UUID1, 'extra': 1}).encode()).decode()],
        ]
        for argv in bad:
            with self.subTest(argv=argv):
                result = self.box.bridge(*argv)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertEqual(result.stdout, '')


INSPECT_PATHS = {'connections': '/connections', 'rules': '/rules',
                 'proxyProviders': '/providers/proxies', 'ruleProviders': '/providers/rules',
                 'version': '/version', 'configs': '/configs'}
# kind -> (raw controller answer, slimmed answer the bridge may return): the
# raw docs deliberately carry sensitive values (a subscription URL, a local
# process path, full config ports) that must never appear in the output.
INSPECT_FIXTURES = {
    'connections': (
        {'downloadTotal': 423, 'uploadTotal': 165, 'memory': 5038080, 'connections': [
            {'id': UUID1, 'chains': ['direct', 'grp-sel'], 'rule': 'rule_set=rs-probe => route(grp-sel)',
             'rulePayload': '', 'start': '2026-12-23T20:18:53.344650634+08:00', 'upload': 55, 'download': 141,
             'metadata': {'destinationIP': '127.0.0.1', 'destinationPort': '40899', 'dnsMode': 'normal',
                          'host': '', 'network': 'tcp', 'processPath': '/data/local/tmp/secret.bin',
                          'sniffHost': '', 'sourceIP': '127.0.0.1', 'sourcePort': '37642',
                          'type': 'mixed/mixed-in'}}]},
        {'downloadTotal': 423, 'uploadTotal': 165, 'memory': 5038080, 'connections': [
            {'id': UUID1, 'chains': ['direct', 'grp-sel'], 'rule': 'rule_set=rs-probe => route(grp-sel)',
             'rulePayload': '', 'start': '2026-12-23T20:18:53.344650634+08:00', 'upload': 55, 'download': 141,
             'metadata': {'network': 'tcp', 'type': 'mixed/mixed-in', 'host': '', 'sniffHost': '',
                          'destinationIP': '127.0.0.1', 'destinationPort': '40899',
                          'sourceIP': '127.0.0.1', 'sourcePort': '37642'}}]}),
    'rules': (
        {'rules': [{'type': 'default', 'payload': 'rule_set=rs-probe', 'proxy': 'route(grp-sel)',
                    'uuid': '8a51f8cc-6201-4c2a-b78a-905ed840c67e'},
                   {'type': 'default', 'payload': 'domain_suffix=probe.invalid', 'proxy': 'route(grp-sel)',
                    'uuid': 'f9cd8a44-fb9f-475d-a563-7a5748cec8f2'}]},
        {'rules': [{'type': 'default', 'payload': 'rule_set=rs-probe', 'proxy': 'route(grp-sel)',
                    'uuid': '8a51f8cc-6201-4c2a-b78a-905ed840c67e'},
                   {'type': 'default', 'payload': 'domain_suffix=probe.invalid', 'proxy': 'route(grp-sel)',
                    'uuid': 'f9cd8a44-fb9f-475d-a563-7a5748cec8f2'}]}),
    'proxyProviders': (
        {'providers': {'prov-local': {'type': 'Proxy', 'vehicleType': 'Local', 'name': 'prov-local',
                                      'url': 'https://sub.example/feeds?token=SECRET-FEED',
                                      'updatedAt': '2026-12-23T20:18:52.547859801+08:00',
                                      'proxies': [{'type': 'SOCKS', 'name': 'prov-local/prov-node-1',
                                                   'udp': True, 'history': []},
                                                  {'type': 'SOCKS', 'name': 'prov-local/prov-node-2',
                                                   'udp': True, 'history': []}]}}},
        {'providers': {'prov-local': {'name': 'prov-local', 'type': 'Proxy', 'vehicleType': 'Local',
                                       'updatedAt': '2026-12-23T20:18:52.547859801+08:00',
                                       'nodeCount': 2}}}),
    'ruleProviders': (
        {'providers': {'rs-probe': {'name': 'rs-probe', 'type': 'Rule', 'vehicleType': 'LOCAL',
                                    'behavior': 'SOURCE', 'ruleCount': 1,
                                    'url': 'https://sub.example/ruleset?token=SECRET-FEED',
                                    'updatedAt': '2026-12-23T20:18:52.547859801+08:00'}}},
        {'providers': {'rs-probe': {'name': 'rs-probe', 'type': 'Rule', 'behavior': 'SOURCE',
                                    'vehicleType': 'LOCAL',
                                    'updatedAt': '2026-12-23T20:18:52.547859801+08:00', 'ruleCount': 1}}}),
    'version': (
        {'meta': True, 'premium': True, 'version': 'sing-box 1.15.0-alpha.11-reF1nd'},
        {'meta': True, 'premium': True, 'version': 'sing-box 1.15.0-alpha.11-reF1nd'}),
    'configs': (
        {'port': 7890, 'socks-port': 7891, 'redir-port': 0, 'tproxy-port': 0, 'mixed-port': 39845,
         'allow-lan': True, 'bind-address': '*', 'mode': 'rule', 'mode-list': ['rule'], 'modes': ['rule'],
         'log-level': 'info', 'ipv6': False, 'tun': None},
        {'mode': 'rule'}),
}
SECRET_FEED = 'SECRET-FEED'


class Contract(unittest.TestCase):
    """Fixed paths, fixed delay URL and the private auth header, via a mock
    controller: pins exactly what the script may ever ask for."""

    def setUp(self):
        self.box = Sandbox(core=False)
        self.addCleanup(self.box.stop)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
        (self.box.root/'runtime/config.json').write_text(json.dumps(
            {'experimental': {'clash_api': {'external_controller': f'127.0.0.1:{port}', 'secret': SECRET}}}))
        self.records = []
        self.mode = {'delay': {'delay': 87}, 'batch': {A: 12, B: 34, SLASH: 56},
                     'delete': 204, 'inspect': {}}
        records, mode = self.records, self.mode
        raw_docs = {INSPECT_PATHS[kind]: INSPECT_FIXTURES[kind][0] for kind in INSPECT_PATHS}

        class Handler(http.server.BaseHTTPRequestHandler):
            def _reply(self, code, payload=None):
                body = json.dumps(payload).encode() if payload is not None else b''
                self.send_response(code)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                if body: self.wfile.write(body)
            def do_GET(self):
                records.append(('GET', self.path, self.headers.get('Authorization')))
                if self.path == '/proxies':
                    self._reply(200, {'proxies': {'🚀proxy': {'now': B, 'all': [A, B, C, SLASH]}, A: {}, B: {}, C: {}, SLASH: {}}})
                elif self.path.startswith('/group/'):
                    self._reply(200, mode['batch'])
                elif self.path in raw_docs:
                    self._reply(200, mode['inspect'].get(self.path, raw_docs[self.path]))
                else:
                    self._reply(200, mode['delay'])
            def do_PUT(self):
                length = int(self.headers.get('Content-Length') or 0)
                records.append(('PUT', self.path, self.headers.get('Authorization'),
                                json.loads(self.rfile.read(length))))
                self._reply(204)
            def do_DELETE(self):
                records.append(('DELETE', self.path, self.headers.get('Authorization')))
                self._reply(mode['delete'])
            def log_message(self, *args): pass
        self.httpd = http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler)
        self.httpd.daemon_threads = True
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.shutdown); self.addCleanup(self.httpd.server_close)

    def test_every_request_is_fixed_path_private_header_and_known_shape(self):
        query = 'url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204&timeout=5000'
        result = self.box.bridge('read')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records, [('GET', '/proxies', 'Bearer ' + SECRET)])
        self.assertEqual(json.loads(result.stdout)['proxies']['🚀proxy']['now'], B)

        self.records.clear()
        result = self.box.bridge('select', {'group': '🚀proxy', 'name': SLASH})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records, [
            ('PUT', '/proxies/' + ENC('🚀proxy'), 'Bearer ' + SECRET, {'name': SLASH}),
            ('GET', '/proxies', 'Bearer ' + SECRET)])
        self.assertNotIn(SECRET, result.stdout + result.stderr)

        self.records.clear()
        result = self.box.bridge('delay', {'name': 'AI "x" / 新'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '{"delay":87}\n')
        self.assertEqual(self.records, [
            ('GET', '/proxies/' + ENC('AI "x" / 新') + '/delay?' + query, 'Bearer ' + SECRET)])

        self.records.clear()
        result = self.box.bridge('batch', {'group': '🈯斜杠/名称 🎉'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), self.mode['batch'])
        self.assertEqual(self.records, [
            ('GET', '/group/' + ENC('🈯斜杠/名称 🎉') + '/delay?' + query, 'Bearer ' + SECRET)])

    def test_bad_api_output_fails_closed(self):
        for name, broken in [('delay', {'delay': 0}), ('delay', {'delay': 12.5}), ('delay', {'delay': '87'}),
                             ('delay', {}), ('batch', {A: 0}), ('batch', [1, 2])]:
            with self.subTest(name=name, broken=broken):
                self.mode[name] = broken
                arg = {'group': '🚀proxy'} if name == 'batch' else {'name': B}
                result = self.box.bridge(name, arg)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(result.stdout, '')

    def test_inspect_uses_only_the_allowlisted_paths_and_slims_every_answer(self):
        for kind in sorted(INSPECT_PATHS):
            with self.subTest(kind=kind):
                self.records.clear()
                result = self.box.bridge('inspect', {'kind': kind})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), INSPECT_FIXTURES[kind][1])
                self.assertEqual(self.records, [('GET', INSPECT_PATHS[kind], 'Bearer ' + SECRET)])
                # the sensitive values of the raw answer never leave the bridge
                for leak in [SECRET, SECRET_FEED, '/data/local/tmp/secret.bin', 'processPath', 'socks-port']:
                    self.assertNotIn(leak, result.stdout + result.stderr)

    def test_inspect_rejects_unknown_kinds_without_any_request(self):
        for bad in [{}, {'kind': 'nope'}, {'kind': 'connections rules'}, {'kind': 'VERSION'},
                    {'kind': '/rules'}, {'kind': ''}, {'kind': 'connections', 'extra': 1}]:
            with self.subTest(arg=bad):
                self.records.clear()
                result = self.box.bridge('inspect', bad)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertEqual(self.records, [])  # nothing was ever asked for

    def test_inspect_bad_api_output_fails_closed(self):
        broken = [('connections', {'connections': {}}), ('connections', {'connections': [{'no-id': 1}]}),
                  ('connections', {'downloadTotal': 'x', 'connections': []}),
                  ('connections', {'connections': [], 'memory': 'lots'}),
                  ('rules', {'rules': 'nope'}), ('rules', {}),
                  ('proxyProviders', {'providers': []}), ('proxyProviders', {'providers': {'p': {'name': 1}}}),
                  ('ruleProviders', {'providers': {'r': {'name': 'r', 'ruleCount': 'many'}}}),
                  ('version', {'meta': True}), ('version', {}),
                  ('configs', {}), ('configs', {'mode': 'rule\u0001'})]
        for kind, doc in broken:
            with self.subTest(kind=kind, doc=doc):
                self.mode['inspect'][INSPECT_PATHS[kind]] = doc
                result = self.box.bridge('inspect', {'kind': kind})
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(result.stdout, '')

    def test_disconnect_deletes_exactly_one_uuid_and_never_anything_else(self):
        result = self.box.bridge('disconnect', {'id': UUID1})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '{"closed":true}\n')  # one UUID, one request, no readback
        self.assertEqual(self.records, [('DELETE', '/connections/' + UUID1, 'Bearer ' + SECRET)])
        self.assertNotIn(SECRET, result.stdout + result.stderr)
        self.records.clear()
        result = self.box.bridge('disconnect', {'id': UUID2})  # a second call is again exactly one DELETE
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records, [('DELETE', '/connections/' + UUID2, 'Bearer ' + SECRET)])

    def test_disconnect_only_a_confirmed_204_counts(self):
        for status in [200, 404, 500]:  # even a 2xx body is not a confirmed close
            with self.subTest(status=status):
                self.mode['delete'] = status
                result = self.box.bridge('disconnect', {'id': UUID1})
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(result.stdout, '')


class InspectLive(unittest.TestCase):
    """The bridge inspect/disconnect endpoints against the isolated real
    core, with live tracked connections through the mixed inbound."""

    def setUp(self):
        self.box = Sandbox(inbound=True)
        self.addCleanup(self.box.stop)

    def connections(self):
        result = self.box.bridge('inspect', {'kind': 'connections'})
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)['connections']

    def tunnel(self):
        """A real HTTP-CONNECT tunnel through the mixed inbound (the phase1
        probe's shape): one tracked connection each, kept alive."""
        dest = self.box.server.server_port
        sock = socket.create_connection(('127.0.0.1', self.box.mix_port), timeout=5)
        sock.settimeout(5)
        self.addCleanup(sock.close)
        sock.sendall(f'CONNECT 127.0.0.1:{dest} HTTP/1.1\r\nHost: 127.0.0.1:{dest}\r\n\r\n'.encode())
        blob = b''
        while b'\r\n\r\n' not in blob:
            chunk = sock.recv(4096)
            self.assertTrue(chunk, 'CONNECT tunnel failed')
            blob += chunk
        self.assertIn(' 200 ', blob.split(b'\r\n', 1)[0].decode())
        self.request(sock)  # one keep-alive request: the connection is now tracked and idle
        return sock

    @staticmethod
    def request(sock):
        """One request through an established tunnel, answered by the 204
        fake origin; a closed tunnel raises instead of ever answering."""
        sock.sendall(b'GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n')
        blob = b''
        while b'\r\n\r\n' not in blob:  # the whole answer, not just the first chunk
            chunk = sock.recv(4096)
            if not chunk:
                raise ConnectionError('the tunnel closed while reading the answer')
            blob += chunk
        return blob

    def test_inspect_answers_every_kind_in_the_slimmed_shape(self):
        shapes = {
            'connections': ({'downloadTotal', 'uploadTotal', 'memory', 'connections'},
                            {'id', 'chains', 'rule', 'rulePayload', 'start', 'upload', 'download', 'metadata'},
                            {'network', 'type', 'host', 'sniffHost', 'destinationIP',
                             'destinationPort', 'sourceIP', 'sourcePort'}),
            'rules': (set(), {'type', 'payload', 'proxy', 'uuid'}, set()),
            'proxyProviders': (set(), {'name', 'type', 'vehicleType', 'updatedAt', 'nodeCount'}, set()),
            'ruleProviders': (set(), {'name', 'type', 'behavior', 'vehicleType', 'updatedAt', 'ruleCount'}, set()),
            'version': ({'meta', 'premium', 'version'}, set(), set()),
            'configs': ({'mode'}, set(), set()),
        }
        for kind in sorted(INSPECT_PATHS):
            with self.subTest(kind=kind):
                result = self.box.bridge('inspect', {'kind': kind})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn(SECRET, result.stdout + result.stderr)
                doc = json.loads(result.stdout)
                top_keys, entry_keys, meta_keys = shapes[kind]
                if kind in ('proxyProviders', 'ruleProviders'):
                    for name, entry in doc['providers'].items():
                        self.assertEqual(set(entry), entry_keys)
                elif kind in ('rules', 'connections'):
                    entries = doc.get('rules', doc.get('connections', []))
                    for entry in entries:
                        self.assertEqual(set(entry), entry_keys)
                        if meta_keys: self.assertEqual(set(entry['metadata']), meta_keys)
                else:
                    self.assertEqual(set(doc), top_keys)
                if kind == 'connections':
                    for entry in doc['connections']:
                        self.assertTrue(UUID_RE.match(entry['id']))

    def test_disconnect_closes_exactly_one_live_connection(self):
        victim, survivor = self.tunnel(), self.tunnel()
        ids = {}
        for _ in range(50):  # both tunnels must show up in the snapshot
            ids = {c['metadata']['sourcePort']: c['id'] for c in self.connections()}
            if len(ids) == 2: break
            time.sleep(.1)
        self.assertEqual(len(ids), 2)
        vid = ids[str(victim.getsockname()[1])]
        sid = ids[str(survivor.getsockname()[1])]
        self.assertNotEqual(vid, sid)
        result = self.box.bridge('disconnect', {'id': vid})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '{"closed":true}\n')
        self.assertNotIn(SECRET, result.stdout + result.stderr)
        for _ in range(50):  # the closed tunnel disappears from the snapshot
            if vid not in [c['id'] for c in self.connections()]: break
            time.sleep(.1)
        remaining = [c['id'] for c in self.connections()]
        self.assertNotIn(vid, remaining)
        self.assertEqual(remaining, [sid])  # exactly the untouched tunnel survives
        # the severed tunnel is really dead: a direct read ends in EOF or an
        # abrupt reset - a mere timeout would mean it is still alive
        deadline = time.time() + 10
        severed = False
        while not severed and time.time() < deadline:
            victim.settimeout(1)
            try:
                severed = victim.recv(4096) == b''  # EOF
            except ConnectionError:  # or an abrupt reset
                severed = True
            except socket.timeout:
                time.sleep(.1)
        self.assertTrue(severed, 'the severed tunnel did not close')
        survivor.settimeout(5)
        self.assertTrue(self.request(survivor))  # the survivor still answers validly


if __name__ == '__main__':
    unittest.main()

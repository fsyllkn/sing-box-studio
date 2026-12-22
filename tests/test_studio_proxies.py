"""Studio runtime proxy API layer: the root bridge studio-proxies.sh against
an isolated loopback Clash API (secret mode) with an isolated real core, plus
its strict argument and URL contract against a mock controller. The sources
are the repo files, not the release archive: build wiring is a later phase."""
import base64, http.server, json, os, socket, subprocess, tempfile, threading, time, unittest, zipfile
from pathlib import Path
from studio_archive import ARCHIVE

CLEAN = {k: v for k, v in os.environ.items() if k not in ('LD_LIBRARY_PATH', 'LD_PRELOAD')}
ROOT = Path(__file__).resolve().parents[1]
A, B, C, D = 'old*', 'AI "x" / 新', 'other', 'AI only'
SLASH = '🈯斜杠/名称 🎉'
SECRET = 'proxies-bridge-secret'
ENC = lambda tag: ''.join('%%%02x' % b for b in tag.encode())  # the script percent-encodes every byte


class Sandbox:
    """An isolated base dir: core + yq + the repo script, a 204/fake-proxy
    server and (optionally) a live core with the Clash API on a random port."""

    def __init__(self, secret=SECRET, core=True):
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

    def _server(self):
        class Handler(http.server.BaseHTTPRequestHandler):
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
        ]
        for argv in bad:
            with self.subTest(argv=argv):
                result = self.box.bridge(*argv)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertEqual(result.stdout, '')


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
        self.mode = {'delay': {'delay': 87}, 'batch': {A: 12, B: 34, SLASH: 56}}
        records, mode = self.records, self.mode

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
                else:
                    self._reply(200, mode['delay'])
            def do_PUT(self):
                length = int(self.headers.get('Content-Length') or 0)
                records.append(('PUT', self.path, self.headers.get('Authorization'),
                                json.loads(self.rfile.read(length))))
                self._reply(204)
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


if __name__ == '__main__':
    unittest.main()

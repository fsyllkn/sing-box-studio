"""Studio traffic probe: aggregate-only totals against a loopback Clash API,
with real transfer through a local mixed proxy, plus release packaging checks."""
import base64, http.server, json, os, re, socket, struct, subprocess, tempfile, threading, time, unittest, zipfile
from pathlib import Path
from studio_archive import ARCHIVE, RELEASE

CLEAN = {k: v for k, v in os.environ.items() if k not in ('LD_LIBRARY_PATH', 'LD_PRELOAD')}
ROOT = Path(__file__).resolve().parents[1]


def _recv_more(sock, buffer):
    """recv, but an early EOF is a hard error: never busy-loop on b''."""
    chunk = sock.recv(4096)
    if not chunk:
        raise AssertionError('traffic socket closed before enough frames arrived')
    return buffer + chunk


def ws_frames(port, path, seconds, max_frames=64):
    """A minimal RFC6455 client: handshake, then collect server text frames."""
    with socket.create_connection(('127.0.0.1', port), timeout=5) as sock:
        sock.settimeout(seconds + 5)
        key = base64.b64encode(os.urandom(16)).decode()
        sock.sendall((f'GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\n'
                      f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
        reply = b''
        while b'\r\n\r\n' not in reply:
            reply = _recv_more(sock, reply)
        if b' 101 ' not in reply.split(b'\r\n', 1)[0]:
            raise AssertionError('handshake rejected: ' + reply[:120].decode(errors='replace'))
        frames, deadline = [], time.monotonic() + seconds
        buffer = reply.split(b'\r\n\r\n', 1)[1]
        while time.monotonic() < deadline and len(frames) < max_frames:
            while len(buffer) < 2:
                buffer = _recv_more(sock, buffer)
            opcode = buffer[0] & 0x0f
            length = buffer[1] & 0x7f
            header = 2
            if length == 126:
                while len(buffer) < 4:
                    buffer = _recv_more(sock, buffer)
                length = struct.unpack('>H', buffer[2:4])[0]
                header = 4
            elif length == 127:
                while len(buffer) < 10:
                    buffer = _recv_more(sock, buffer)
                length = struct.unpack('>Q', buffer[2:10])[0]
                header = 10
            while len(buffer) < header + length:
                if time.monotonic() > deadline:
                    return frames
                buffer = _recv_more(sock, buffer)
            payload = buffer[header:header + length]
            buffer = buffer[header + length:]
            if opcode == 0x01:  # text frames only
                frames.append(json.loads(payload.decode()))
        return frames


class QuietServer(http.server.ThreadingHTTPServer):
    """Clients are torn down together with the core mid-response: a broken
    pipe here is expected shutdown noise, never a traceback on stderr."""
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass


def _stop_worker(stop, worker):
    stop.set()
    worker.join(timeout=5)


def _stop_core(core):
    core.terminate()
    try:
        core.wait(timeout=5)
    except subprocess.TimeoutExpired:
        core.kill()
    core.wait()  # always reap: a live Popen is what raises ResourceWarning


class Probe(unittest.TestCase):
    def test_totals_track_real_transfer(self):
        temp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root/'runtime').mkdir()
        with zipfile.ZipFile(ARCHIVE) as z:
            for key in ['payload/bin/sing-box', 'payload/bin/yq', 'scripts/studio-traffic.sh']:
                target = root/key.removeprefix('payload/')
                target.parent.mkdir(exist_ok=True)
                target.write_bytes(z.read(key)); target.chmod(0o700)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); api = sock.getsockname()[1]
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); inbound = sock.getsockname()[1]
        payload = b'x' * 262144

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            def log_message(self, *args): pass
        server = QuietServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        secret = 'traffic-probe-secret'
        cfg = dict(experimental=dict(clash_api=dict(external_controller=f'127.0.0.1:{api}', secret=secret)),
                   inbounds=[dict(type='mixed', listen='127.0.0.1', listen_port=inbound)],
                   outbounds=[dict(type='direct', tag='direct')])
        (root/'runtime/config.json').write_text(json.dumps(cfg))
        log = (root/'core.log').open('wb')  # a file, never a pipe: request logs must not block the core
        self.addCleanup(log.close)
        core = subprocess.Popen(['bin/sing-box', 'run', '-c', 'runtime/config.json'], cwd=root, env=CLEAN,
                                 stdout=log, stderr=subprocess.STDOUT)
        self.addCleanup(_stop_core, core)
        for _ in range(60):
            if core.poll() is not None: self.fail((root/'core.log').read_bytes()[-500:].decode(errors='replace'))
            try:
                with socket.create_connection(('127.0.0.1', api), timeout=.2): break
            except OSError: time.sleep(.1)
        else: self.fail('controller unavailable')
        stop = threading.Event()
        target = f'http://127.0.0.1:{server.server_port}/'

        def pull():  # sustained transfer through the local mixed proxy
            while not stop.is_set():
                try:
                    with socket.create_connection(('127.0.0.1', inbound), timeout=3) as s:
                        s.sendall(f'GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{server.server_port}\r\nConnection: close\r\n\r\n'.encode())
                        while s.recv(65536): pass
                except OSError:
                    time.sleep(.05)
        worker = threading.Thread(target=pull, daemon=True); worker.start()
        self.addCleanup(_stop_worker, stop, worker)

        def probe():
            result = subprocess.run(['/system/bin/sh', 'scripts/studio-traffic.sh'], cwd=root,
                                    env=dict(CLEAN, SH_SINGBOX_BASE=str(root)),
                                    capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            # Only the two cumulative totals: no secret, no connection details.
            self.assertEqual(set(data), {'uploadTotal', 'downloadTotal'})
            self.assertTrue(all(isinstance(v, int) and v >= 0 for v in data.values()), data)
            self.assertNotIn(secret, result.stdout + result.stderr)
            return data
        first = probe()
        time.sleep(1)
        second = probe()
        self.assertGreater(first['downloadTotal'], 0)  # real bytes moved through the proxy
        self.assertGreater(second['downloadTotal'], first['downloadTotal'])
        self.assertGreaterEqual(second['uploadTotal'], first['uploadTotal'])

    def test_missing_api_fails_closed(self):
        temp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)/'base'
        (root/'runtime').mkdir(parents=True)
        with zipfile.ZipFile(ARCHIVE) as z:
            (root/'scripts').mkdir(parents=True)
            (root/'scripts/studio-traffic.sh').write_bytes(z.read('scripts/studio-traffic.sh'))
            (root/'bin').mkdir()
            (root/'bin/yq').write_bytes(z.read('payload/bin/yq')); (root/'bin/yq').chmod(0o700)
        (root/'runtime/config.json').write_text('{"outbounds":[]}')
        probe = subprocess.run(['/system/bin/sh', 'scripts/studio-traffic.sh'], cwd=root,
                               env=dict(CLEAN, SH_SINGBOX_BASE=str(root)),
                               capture_output=True, text=True, timeout=30)
        self.assertNotEqual(probe.returncode, 0)
        self.assertEqual(probe.stdout, '')


class LiveSocket(unittest.TestCase):
    """Real page wiring against an isolated live core over a real WebSocket."""

    def test_page_code_reads_live_traffic_without_the_bridge(self):
        temp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root/'runtime').mkdir()
        with zipfile.ZipFile(ARCHIVE) as z:
            for key in ['payload/bin/sing-box', 'payload/bin/yq']:
                target = root/key.removeprefix('payload/')
                target.parent.mkdir(exist_ok=True)
                target.write_bytes(z.read(key)); target.chmod(0o700)
        payload = b'x' * 262144

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            def log_message(self, *args): pass
        server = QuietServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); api = sock.getsockname()[1]
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); inbound = sock.getsockname()[1]
        # No secret: the default Studio wiring must connect without any token.
        cfg = dict(experimental=dict(clash_api=dict(external_controller=f'127.0.0.1:{api}')),
                   inbounds=[dict(type='mixed', listen='127.0.0.1', listen_port=inbound)],
                   outbounds=[dict(type='direct', tag='direct')])
        (root/'runtime/config.json').write_text(json.dumps(cfg))
        log = (root/'core.log').open('wb')  # a file, never a pipe: logs must not block the core
        self.addCleanup(log.close)
        core = subprocess.Popen(['bin/sing-box', 'run', '-c', 'runtime/config.json'], cwd=root, env=CLEAN,
                                 stdout=log, stderr=subprocess.STDOUT)
        self.addCleanup(_stop_core, core)
        for _ in range(60):
            if core.poll() is not None: self.fail((root/'core.log').read_bytes()[-500:].decode(errors='replace'))
            try:
                with socket.create_connection(('127.0.0.1', api), timeout=.2): break
            except OSError: time.sleep(.1)
        else: self.fail('controller unavailable')
        stop = threading.Event()
        target = f'http://127.0.0.1:{server.server_port}/'

        def pull():  # sustained transfer through the local mixed proxy
            while not stop.is_set():
                try:
                    with socket.create_connection(('127.0.0.1', inbound), timeout=3) as s:
                        s.sendall(f'GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{server.server_port}\r\nConnection: close\r\n\r\n'.encode())
                        while s.recv(65536): pass
                except OSError:
                    time.sleep(.05)
        worker = threading.Thread(target=pull, daemon=True); worker.start()
        self.addCleanup(_stop_worker, stop, worker)
        # The bare endpoint pushes live aggregate rates with no authentication.
        frames = ws_frames(api, '/traffic', 5)
        self.assertGreaterEqual(len(frames), 3, 'expected about one frame per second')
        for frame in frames:
            self.assertEqual(set(frame), {'up', 'down'}, frame)
            self.assertTrue(all(isinstance(v, (int, float)) and v >= 0 and float(v) != float('inf') for v in frame.values()), frame)
        self.assertTrue(any(v > 0 for frame in frames for v in frame.values()), frames)
        # The real page code (exact build injection) renders those frames in a WebView-like window.
        result = subprocess.run(['bun', str(ROOT/'tests/studio_ws_page.js'), str(api)],
                                cwd=ROOT, capture_output=True, text=True, timeout=40)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class StateFlags(unittest.TestCase):
    """The build-time secret marker appended to service-control.sh state output."""

    def test_secret_flag_is_boolean_only(self):
        with zipfile.ZipFile(ARCHIVE) as z:
            script = z.read('scripts/service-control.sh').decode()
        start = script.index('# Studio traffic mode:')
        block = script[start:script.index('esac', start) + 4]  # exactly the injected shell block
        temp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root/'runtime').mkdir(parents=True)
        (root/'bin').mkdir()
        with zipfile.ZipFile(ARCHIVE) as z:
            (root/'bin/yq').write_bytes(z.read('payload/bin/yq')); (root/'bin/yq').chmod(0o700)
        for config, expected in [
            ('{"experimental":{"clash_api":{"external_controller":"127.0.0.1:9999"}}}', ''),
            ('{"experimental":{"clash_api":{"external_controller":"127.0.0.1:9999","secret":"top-secret-value"}}}', ' secret=1'),
            ('{"experimental":{"clash_api":{"external_controller":"127.0.0.1:9999","secret":""}}}', ''),
            ('{"outbounds":[]}', ''),
        ]:
            with self.subTest(config=config):
                (root/'runtime/config.json').write_text(config)
                # BASE and R go through the environment as plain strings:
                # {root!r} would splice a PosixPath(...) repr into shell syntax.
                result = subprocess.run(['/system/bin/sh', '-c', block],
                                        env=dict(CLEAN, BASE=str(root), R=str(root/'runtime')),
                                        capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, expected)
                self.assertNotIn('top-secret-value', result.stdout + result.stderr)


class Packaging(unittest.TestCase):
    def test_default_build_has_link_and_traffic(self):
        with zipfile.ZipFile(ARCHIVE) as z:
            names = set(z.namelist())
            self.assertIn('scripts/studio-link.sh', names)
            self.assertIn('scripts/studio-traffic.sh', names)
            whitelist = z.read('webroot/whitelist.js').decode()
            for needle in ['updateLink()', 'studio-link.sh', 'createStudioTraffic', 'studio-traffic.sh',
                           'trafficTick();', 'page = id;\n      trafficTick();',
                           'panel:() => trafficPanel', 'trafficPanel = {port: 0, secret: false}',
                           "fields.includes('secret=1')", 'WebSocket']:
                self.assertIn(needle, whitelist)
            html = z.read('webroot/index.html').decode()
            for needle in ['id="link-sync"', 'id="traffic-chart"', 'id="traffic-scale"', 'id="traffic-grid"',
                           'id="traffic-up-line"', 'id="fallback-hint"']:
                self.assertIn(needle, html)
            self.assertNotIn('id="memory-chart"', html)
            # Built overview DOM order: core service -> runtime status (the
            # fallback hint right under #runtime) -> live rate -> AI egress
            # link -> shared networking. Real element order, not CSS ordering.
            keys = ['service-enabled', 'service-restart', 'runtime', 'fallback-hint',
                    'traffic-chart', 'link-sync', 'shared-enabled']
            order = [html.index(f'id="{k}"') for k in keys]
            self.assertEqual(order, sorted(order), f'overview widgets out of order: {keys}')
            # Every control id is unique and the sections carry their dividers.
            ids = [i for i in re.findall(r'\bid="([^"]+)"', html)]
            self.assertEqual(len(ids), len(set(ids)), 'duplicate ids in webroot index')
            self.assertIn('class="ovs"', html)
            css = z.read('webroot/style.css').decode()
            for needle in ['.ovs + .ovs', '.ovs .toolbar { flex-wrap: wrap', '#traffic-down-line { stroke: var(--chart-down); }']:
                self.assertIn(needle, css)
            control = z.read('scripts/service-control.sh').decode()
            self.assertIn("printf ' secret=1'", control)
            self.assertIn('secret // ""', control)
            self.assertNotIn('secret //', control.replace('secret // ""', ''))  # no other secret read
            footer = html.split('<footer>')[1].split('</footer>')[0]
            self.assertIn(f"v{RELEASE['version']}", footer)
            self.assertIn(RELEASE['codename'], footer)

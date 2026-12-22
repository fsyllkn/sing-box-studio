"""Rule-set download detour regression: old templates get the shared http
client's empty-direct detour stripped at build time (never written back to
template fragments), custom detours/headers survive, and the packaged core
pulls a rule-set from a random loopback HTTP server including the expiry
update. No external network; the negative control reproduces the 0.11.11
batch failure with the real core."""
import hashlib
import http.server
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TMP = '/data/data/com.termux/files/usr/tmp/opencode'
# The same binary the release archive pins; never the device install.
CORE = Path(os.environ.get('TEST_SINGBOX_BIN') or ROOT.parent / 'singbox-template-ksu-20261212' / 'data' / 'bin' / 'sing-box')
YQ = ROOT / 'test-module-src/bin/yq'
# Android system binaries must not see Termux loader libraries.
CLEAN = {k: v for k, v in os.environ.items() if k not in ('LD_LIBRARY_PATH', 'LD_PRELOAD')}
ASSETS = json.loads((ROOT / 'studio-assets.json').read_text())
PREFIX = '/data/adb/sh_singbox_test/providers/'
NODE = {'type': 'socks', 'tag': 'TEST-NODE', 'server': '192.0.2.1', 'server_port': 9}
OLD = [{'tag': 'http_cli', 'detour': 'direct'}]


class RuleSetHTTPClientTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if 'TEST_SINGBOX_BIN' not in os.environ:
            if hashlib.sha256(CORE.read_bytes()).hexdigest() != ASSETS['bin/sing-box']:
                raise unittest.SkipTest('packaged sing-box digest mismatch')
        cls.work = Path(tempfile.mkdtemp(prefix='studio-httpcli-srs.', dir=TMP))
        source = cls.work / 'loop.json'
        source.write_text(json.dumps({'version': 1, 'rules': [{'domain_suffix': ['.example.test']}]}))
        cls.srs = cls.work / 'loop.srs'
        subprocess.run([str(CORE), 'rule-set', 'compile', str(source), '-o', str(cls.srs)],
                        env=CLEAN, check=True, capture_output=True, timeout=20)
        cls.srs_bytes = cls.srs.read_bytes()
        if not cls.srs_bytes:
            raise RuntimeError('empty compiled rule-set')

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.work, ignore_errors=True)

    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix='studio-httpcli-test.', dir=TMP))
        self.addCleanup(shutil.rmtree, self.base)
        shutil.copytree(ROOT / 'test-module-src/scripts', self.base / 'scripts')
        for name in ('config', 'providers', 'defaults/config', 'defaults/providers', 'runtime', 'geo'):
            (self.base / name).mkdir(parents=True)
        self.requests = []
        outer = self
        srs = self.srs_bytes

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                outer.requests.append(self.path)
                if self.path == '/ruleset.srs':
                    self.send_response(200)
                    self.send_header('Content-Length', str(len(srs)))
                    self.end_headers()
                    self.wfile.write(srs)
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.env = dict(CLEAN, SH_SINGBOX_BASE=str(self.base), SH_SINGBOX_BIN=str(CORE), SH_SINGBOX_YQ=str(YQ))

    def put(self, name, value):
        (self.base / name).write_text(json.dumps(value))

    def template(self, http_clients=OLD, default_client='http_cli', extra_direct=False):
        base = {'log': {'level': 'info'}, 'inbounds': [{'type': 'ebpf', 'local': {'enabled': False}, 'shared': {'enabled': False}}]}
        if http_clients is not None:
            base['http_clients'] = http_clients
        groups = [{'type': 'selector', 'tag': 'proxy', 'sources': ['only-local'], 'include': '^TEST-'},
                  {'type': 'direct', 'tag': 'direct'}]
        if extra_direct:
            groups.append({'type': 'direct', 'tag': 'direct-opts', 'domain_resolver': 'dns-local'})
        route = {'rules': [{'rule_set': ['loop'], 'outbound': 'direct'}],
                 'rule_set': [{'type': 'remote', 'tag': 'loop', 'format': 'binary',
                               'url': f'http://127.0.0.1:{self.server.server_port}/ruleset.srs',
                               'path': 'geo/loop.srs', 'update_interval': '1s'}],
                 'final': 'proxy', 'default_domain_resolver': 'dns-local'}
        if default_client:
            route['default_http_client'] = default_client
        for section in ('config', 'defaults/config'):
            self.put(section + '/base.json', base)
            self.put(section + '/dns.json', {'servers': [{'type': 'local', 'tag': 'dns-local'}], 'final': 'dns-local'})
            self.put(section + '/groups.json', groups)
            self.put(section + '/include-packages.json', [])
            self.put(section + '/home-network.json', {'enabled': False})
            self.put(section + '/route.json', route)
            self.put(section + '/providers.json', [{'type': 'local', 'tag': 'only-local', 'path': PREFIX + 'only.json'}])
        self.put('defaults/providers/only.json', {'outbounds': [NODE]})

    def build(self):
        before = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for n in ('config', 'providers', 'defaults') for p in (self.base / n).rglob('*') if p.is_file()}
        p = subprocess.run(['/system/bin/sh', str(self.base / 'scripts/build-yq.sh'), '--default'], env=self.env,
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        # Normalization must only touch the runtime candidate, never the templates.
        self.assertEqual(before, {str(f): hashlib.sha256(f.read_bytes()).hexdigest() for n in ('config', 'providers', 'defaults') for f in (self.base / n).rglob('*') if f.is_file()})
        return json.loads((self.base / 'runtime/config.json').read_text())

    def core_log(self):
        return (self.base / 'core.log').read_text(errors='replace')

    def launch_core(self):
        self.log = (self.base / 'core.log').open('wb')
        return subprocess.Popen([str(CORE), '--disable-color', 'run', '-c', 'runtime/config.json'],
                                cwd=self.base, env=CLEAN, stdout=self.log, stderr=subprocess.STDOUT)

    def stop_core(self, core):
        core.terminate()
        try:
            core.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            core.kill()
            core.communicate()
        self.log.close()

    def test_old_template_detour_stripped(self):
        self.template()
        config = self.build()
        self.assertEqual(config['http_clients'], [{'tag': 'http_cli'}])
        self.assertEqual(config['route']['default_http_client'], 'http_cli')
        # The template fragment itself keeps the legacy shape for the upgrade path.
        for section in ('config', 'defaults/config'):
            old = json.loads((self.base / section / 'base.json').read_text())
            self.assertEqual(old['http_clients'], [{'tag': 'http_cli', 'detour': 'direct'}])

    def test_custom_detours_and_headers_survive(self):
        clients = [{'tag': 'cli-proxy', 'detour': 'proxy', 'headers': {'User-Agent': 'keep'}},
                   {'tag': 'cli-opts', 'detour': 'direct-opts'},
                   {'tag': 'cli-h', 'detour': 'direct', 'headers': {'User-Agent': 'x'}}]
        self.template(http_clients=clients, default_client='cli-proxy', extra_direct=True)
        config = self.build()
        self.assertEqual(config['http_clients'][:2], clients[:2])
        self.assertEqual(config['http_clients'][2], {'tag': 'cli-h', 'headers': {'User-Agent': 'x'}})
        self.assertEqual(config['route']['default_http_client'], 'cli-proxy')

    def test_without_http_clients_field_nothing_added(self):
        self.template(http_clients=None, default_client=None)
        config = self.build()
        self.assertNotIn('http_clients', config)
        self.assertNotIn('default_http_client', config['route'])

    def test_core_fetches_rule_set_and_updates_after_expiry(self):
        self.template()
        config = self.build()
        self.assertEqual(config['http_clients'], [{'tag': 'http_cli'}])
        core = self.launch_core()
        try:
            deadline = time.monotonic() + 8
            started = False
            while time.monotonic() < deadline:
                if core.poll() is not None:
                    break
                started = 'sing-box started (' in self.core_log()
                if started and len(self.requests) >= 2:
                    break
                time.sleep(0.1)
            self.assertTrue(started, self.core_log())
            self.assertGreaterEqual(len(self.requests), 2, self.core_log())
            self.assertTrue(all(path == '/ruleset.srs' for path in self.requests))
            self.assertNotIn('empty direct outbound', self.core_log())
            self.assertTrue((self.base / 'geo/loop.srs').exists())
        finally:
            self.stop_core(core)

    def test_stale_empty_direct_detour_fails_core(self):
        # Negative control: the exact 0.11.11 runtime shape must still fail fast.
        self.template()
        config = self.build()
        config['http_clients'][0]['detour'] = 'direct'
        (self.base / 'runtime/config.json').write_text(json.dumps(config))
        p = subprocess.run([str(CORE), '--disable-color', 'run', '-c', 'runtime/config.json'],
                           cwd=self.base, env=CLEAN, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=20)
        output = p.stdout
        self.assertNotEqual(p.returncode, 0)
        self.assertNotIn('sing-box started', output)
        self.assertIn('detour to an empty direct outbound makes no sense', output)


if __name__ == '__main__':
    unittest.main()

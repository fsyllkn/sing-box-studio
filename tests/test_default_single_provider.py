"""Synthetic providers, real core startup, loopback HTTP only; no device config."""
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
CORE = Path(os.environ.get('TEST_SINGBOX_BIN', '/data/adb/sh_singbox_test/bin/sing-box'))
YQ = ROOT / 'test-module-src/bin/yq'
PREFIX = '/data/adb/sh_singbox_test/providers/'
NODE = {'type': 'socks', 'tag': 'TEST-NODE', 'server': '192.0.2.1', 'server_port': 9}


class DefaultProviderTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix='tony-single-provider-test.', dir='/data/data/com.termux/files/usr/tmp/opencode'))
        self.addCleanup(shutil.rmtree, self.base)
        shutil.copytree(ROOT / 'test-module-src/scripts', self.base / 'scripts')
        for name in ('config', 'providers', 'defaults/config', 'defaults/providers', 'runtime'):
            (self.base / name).mkdir(parents=True)
        self.requests = []
        outer = self
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                outer.requests.append({'path': self.path, 'authorization': self.headers.get('Authorization'), 'agent': self.headers.get('User-Agent')})
                self.send_response(404 if self.path == '/unavailable' else 200)
                self.end_headers()
                self.wfile.write(json.dumps({'outbounds': [NODE]}).encode())
            def log_message(self, *args):
                pass
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        for section in ('config', 'defaults/config'):
            self.put(section + '/base.json', {'log': {'level': 'info'}, 'inbounds': [{'type': 'ebpf', 'local': {'enabled': False}, 'shared': {'enabled': False}}]})
            self.put(section + '/dns.json', {'servers': [{'type': 'local', 'tag': 'dns-local'}], 'final': 'dns-local'})
            self.put(section + '/route.json', {'rules': [], 'rule_set': [], 'final': 'proxy', 'default_domain_resolver': 'dns-local'})
            self.put(section + '/groups.json', [{'type': 'selector', 'tag': 'proxy', 'sources': ['old-self'], 'include': '^TEST-'}, {'type': 'direct', 'tag': 'direct'}])
            self.put(section + '/include-packages.json', [])
            self.put(section + '/home-network.json', {'enabled': False})
            self.put(section + '/providers.json', [])
        self.env = dict(os.environ, SH_SINGBOX_BASE=str(self.base), SH_SINGBOX_BIN=str(CORE), SH_SINGBOX_YQ=str(YQ))

    def put(self, name, value):
        (self.base / name).write_text(json.dumps(value))

    def remote(self, cache=None, client=None):
        self.match_group('only-subscription')
        item = {'type': 'remote', 'tag': 'only-subscription', 'path': PREFIX + 'only.json', 'url': f'http://127.0.0.1:{self.server.server_port}/subscription', 'update_interval': '24h'}
        if client is not None:
            item['http_client'] = client
        self.put('defaults/config/providers.json', [item])
        if cache is not None:
            (self.base / 'defaults/providers/only.json').write_bytes(cache)

    def local(self, suffix='json'):
        self.match_group('only-local')
        filename = 'only.' + suffix
        if suffix == 'txt':
            (self.base / 'defaults/providers' / filename).write_text('vless://00000000-0000-4000-8000-000000000001@192.0.2.1:9?encryption=none#TEST-NODE\n')
        elif suffix in ('yaml', 'yml'):
            (self.base / 'defaults/providers' / filename).write_text('proxies:\n  - type: socks5\n    name: TEST-NODE\n    server: 192.0.2.1\n    port: 9\n')
        else:
            self.put('defaults/providers/' + filename, {'outbounds': [NODE]})
        self.put('defaults/config/providers.json', [{'type': 'local', 'tag': 'only-local', 'path': PREFIX + filename}])

    def match_group(self, tag):
        for prefix in ('', 'defaults/'):
            path = prefix+'config/groups.json'
            groups = json.loads((self.base/path).read_text())
            groups[0]['sources'] = [tag]
            self.put(path, groups)

    def build(self, mode='--default', ok=True, dry=False):
        before = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for n in ('config', 'providers', 'defaults') for p in (self.base/n).rglob('*') if p.is_file()}
        p = subprocess.run(['/system/bin/sh', str(self.base/'scripts/build-yq.sh')] + ([mode] if mode else []), env=dict(self.env, SH_BUILD_DRY_RUN='1' if dry else '0'), capture_output=True, text=True, timeout=40)
        self.assertEqual(p.returncode == 0, ok, p.stdout+p.stderr)
        self.assertEqual(before, {name: hashlib.sha256(Path(name).read_bytes()).hexdigest() for name in before}, 'Build must not edit original inputs or caches')
        if not ok or dry:
            return None
        return json.loads((self.base/'runtime/config.json').read_text())

    def test_original_file_diagnostics(self):
        self.local()
        for mode,name,body,expected in [('', 'config/route.json','{\n  "中文": [1,2,]\n}', '2:14 trailing'),
                ('--default','defaults/config/dns.json','{\n  "key" 42\n}', '2:9 colon'),
                ('--default','defaults/config/route.json','{\n  "wrong_test": 1, "rules":[], "final":"proxy"}', '2:3 unknown'),
                ('--default','defaults/config/providers.json','[\n {"tag":1,"tag":2}]','2:11 duplicate')]:
            f=self.base/name; old=f.read_bytes(); f.write_text(body)
            p=subprocess.run(['/system/bin/sh',self.base/'scripts/build-yq.sh']+([mode] if mode else []),env=self.env,capture_output=True,text=True)
            self.assertNotEqual(p.returncode,0)
            self.assertIn('CONFIG_DIAG '+name+' '+expected,p.stderr)
            f.write_bytes(old)

    def test_app_routes_respect_guards_and_conditional_exceptions(self):
        self.local()
        name='defaults/config/route.json'
        route=json.loads((self.base/name).read_bytes())
        domain={'domain':['example.org'],'outbound':'proxy'}
        cidr={'ip_cidr':['192.0.2.0/24'],'outbound':'proxy'}
        app={'package_name':['app.example.test'],'outbound':'direct'}
        exception={**app,'port':443,'outbound':'proxy'}
        deny={'action':'reject','protocol':'quic'}
        second={'action':'route','package_name':['app.example.other'],'outbound':'proxy'}
        route['rules']=[domain,deny,domain,exception,cidr,app,domain,second]
        self.put(name,route)
        expected=[domain,deny,domain,exception,app,second,cidr,domain]
        self.assertEqual(self.build()['route']['rules'],expected)
        route['rules']=expected
        self.put(name,route)
        self.assertEqual(self.build()['route']['rules'],expected)

    def run_core(self, ok=True):
        p = subprocess.Popen([str(CORE), '--disable-color', 'run', '-c', str(self.base/'runtime/config.json')], cwd=self.base, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            try:
                output, _ = p.communicate(timeout=1.5)
            except subprocess.TimeoutExpired:
                p.terminate()
                output, _ = p.communicate(timeout=5)
            self.assertEqual('sing-box started (' in output, ok, output)
        finally:
            if p.poll() is None:
                p.kill()
                p.communicate()

    def assert_usable(self, config):
        self.assertEqual(len(config['providers']), 1)
        self.assertFalse(any(o['tag'] == '请配置兜底配置' for o in config['outbounds']))
        self.assertEqual(config['outbounds'][0]['providers'], [config['providers'][0]['tag']])
        self.assertEqual(config['outbounds'][0]['include'], '^TEST-')

    def test_remote_only_without_cache_or_client(self):
        self.remote()
        c = self.build()
        self.assert_usable(c)
        self.run_core()
        self.assertTrue(self.requests)
        self.assertEqual(self.requests[0]['agent'], 'sing-box')

    def test_remote_only_empty_cache(self):
        self.remote(cache=b'')
        self.assert_usable(self.build())
        self.run_core()
        self.assertTrue(self.requests)

    def test_remote_only_malformed_cache(self):
        self.remote(cache=b'{broken-cache')
        self.assert_usable(self.build())
        self.run_core()
        self.assertTrue(self.requests)

    def test_remote_only_empty_node_cache(self):
        self.remote(cache=b'{"outbounds":[]}')
        self.assert_usable(self.build())
        self.run_core()

    def test_remote_bootstrap_drops_circular_detour_preserves_headers(self):
        self.remote(client={'detour': 'proxy', 'headers': {'Authorization': 'synthetic-test-token', 'User-Agent': 'MyTestClient'}})
        c = self.build()
        self.assertNotIn('detour', c['providers'][0]['http_client'])
        self.run_core()
        self.assertEqual(self.requests[0]['authorization'], 'synthetic-test-token')
        self.assertEqual(self.requests[0]['agent'], 'MyTestClient')

    def test_remote_empty_direct_detour(self):
        self.remote(client={'detour': 'direct'})
        c = self.build()
        self.assertNotIn('detour', c['providers'][0]['http_client'])
        self.run_core()

    def test_local_json_only(self):
        self.local()
        self.assert_usable(self.build())
        self.run_core()
        self.assertFalse(self.requests)

    def test_local_yaml_only(self):
        self.local('yaml')
        self.assert_usable(self.build())
        self.run_core()

    def test_local_txt_only(self):
        self.local('txt')
        self.assert_usable(self.build())
        self.run_core()

    def test_intentionally_empty_group_remains_blocked(self):
        self.local()
        self.put('defaults/config/groups.json', [{'type': 'selector', 'tag': 'proxy', 'sources': []}, {'type': 'direct', 'tag': 'direct'}])
        c = self.build()
        self.assertEqual(c['outbounds'][0]['outbounds'], ['请配置兜底配置'])
        self.run_core()

    def test_zero_local_nodes_blocks_without_direct_escape(self):
        self.local()
        self.put('defaults/providers/only.json', {'outbounds': []})
        c = self.build()
        self.assertEqual(c['providers'], [])
        self.assertEqual(c['outbounds'][0]['outbounds'], ['请配置兜底配置'])
        self.run_core()

    def test_remote_symlink_is_not_refetched(self):
        self.remote()
        (self.base/'defaults/providers/only.json').symlink_to('/dev/null')
        self.build(ok=False)
        self.assertFalse(self.requests)

    def test_missing_local_can_be_skipped_when_user_providers_invalid(self):
        self.local()
        self.put('config/providers.json', {'invalid': True})
        manifest = json.loads((self.base/'defaults/config/providers.json').read_text())
        manifest.append({'type': 'local', 'tag': 'missing-local', 'path': PREFIX+'missing.json'})
        self.put('defaults/config/providers.json', manifest)
        self.assert_usable(self.build(mode=''))

    def test_user_group_references_remain_strict(self):
        self.put('providers/only.json', {'outbounds': [NODE]})
        self.put('config/providers.json', [{'type': 'local', 'tag': 'only-local', 'path': PREFIX+'only.json'}])
        self.build(mode='', ok=False)

    def test_home_constraint_strict_only_for_custom_build(self):
        self.local()
        self.put('config/home-network.json', {'enabled': True, 'sources': ['missing-home'], 'node_include': '^HOME-', 'ip_cidr': ['192.0.2.0/24'], 'direct_wifi_ssid': []})
        self.put('providers/only.json', {'outbounds': [NODE]})
        self.put('config/providers.json', [{'type': 'local', 'tag': 'only-local', 'path': PREFIX+'only.json'}])
        self.build(mode='', ok=False)
        self.build()
        self.build(mode='--default-with-providers')

    def test_dry_run_does_not_replace_runtime(self):
        self.remote()
        (self.base/'runtime/config.json').write_text('original-runtime')
        self.build(dry=True)
        self.assertEqual((self.base/'runtime/config.json').read_text(), 'original-runtime')

    def test_failed_subscription_is_not_reported_as_success(self):
        self.remote()
        manifest = json.loads((self.base/'defaults/config/providers.json').read_text())
        manifest[0]['url'] = f'http://127.0.0.1:{self.server.server_port}/unavailable'
        self.put('defaults/config/providers.json', manifest)
        self.build()
        self.run_core(ok=False)

    def add_empty_local_placeholders(self):
        manifest = json.loads((self.base/'defaults/config/providers.json').read_text())
        for tag, filename, body in [('unused-json', 'empty.json', b'{"outbounds":[]}'), ('unused-yaml', 'empty.yaml', b'proxies: []\n'), ('unused-txt', 'empty.txt', b'# inactive source\n'), ('unused-zero', 'zero.json', b'')]:
            manifest.append({'type': 'local', 'tag': tag, 'path': PREFIX+filename})
            (self.base/'defaults/providers'/filename).write_bytes(body)
        self.put('defaults/config/providers.json', manifest)
        self.put('defaults/config/groups.json', [{'type': 'selector', 'tag': 'proxy', 'sources': [p['tag'] for p in manifest], 'include': '^TEST-'}, {'type': 'direct', 'tag': 'direct'}])

    def test_remote_only_with_empty_named_local_placeholders(self):
        self.remote()
        self.add_empty_local_placeholders()
        self.assert_usable(self.build())
        self.run_core()

    def test_local_only_with_empty_named_local_placeholders(self):
        self.local()
        self.add_empty_local_placeholders()
        self.assert_usable(self.build())
        self.run_core()
        self.assertFalse(self.requests)

    def test_disabled_remote_keeps_manifest_name_without_fetching(self):
        self.local()
        manifest = json.loads((self.base/'defaults/config/providers.json').read_text())
        # An inactive source must not remove a shorter active tag by substring.
        manifest.append({'type': 'remote', 'tag': 'only-local-backup', 'enabled': False, 'path': PREFIX+'unused.json', 'url': f'http://127.0.0.1:{self.server.server_port}/unavailable'})
        self.put('defaults/config/providers.json', manifest)
        self.assert_usable(self.build())
        self.run_core()
        self.assertFalse(self.requests)

    def test_enabled_builder_flag_is_not_sent_to_core(self):
        self.remote()
        manifest = json.loads((self.base/'defaults/config/providers.json').read_text())
        manifest[0]['enabled'] = True
        self.put('defaults/config/providers.json', manifest)
        c = self.build()
        self.assertNotIn('enabled', c['providers'][0])
        self.run_core()

    def test_disabled_flag_rejects_string_boolean(self):
        self.remote()
        manifest = json.loads((self.base/'defaults/config/providers.json').read_text())
        manifest[0]['enabled'] = 'false'
        self.put('defaults/config/providers.json', manifest)
        self.build(ok=False)


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)

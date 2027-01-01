"""Groups-page runtime picker integration: the real build output (archive
webroot) runs in happy-dom with mocked ksu state and fetch - see
tests/studio_group_page.js for the checks. Bounded: no live core, no device."""
import hashlib, re, subprocess, tempfile, unittest, zipfile
from pathlib import Path
from studio_archive import ARCHIVE

ROOT = Path(__file__).resolve().parents[1]


class GroupPage(unittest.TestCase):

    def test_archive_webroot_drives_the_runtime_picker(self):
        temp = tempfile.TemporaryDirectory(dir='/data/data/com.termux/files/usr/tmp/opencode')
        self.addCleanup(temp.cleanup)
        webroot = Path(temp.name) / 'webroot'
        webroot.mkdir()
        with zipfile.ZipFile(ARCHIVE) as z:
            names = [n for n in z.namelist() if n.startswith('webroot/')]
            self.assertTrue(names, 'archive carries no webroot')
            for n in names:
                # extract() itself sanitizes ../ and absolute-path members.
                z.extract(n, temp.name)
            studio = z.read('webroot/studio.js').decode()
            whitelist = z.read('webroot/whitelist.js').decode()
            index = z.read('webroot/index.html').decode()
        # The wiring must come from the build, not a source re-concat.
        self.assertIn('window.createStudioProxies = function', studio)
        self.assertIn('window.createStudioGroupPicker = function', studio)
        self.assertIn('window.createStudioDiagnostics = function', studio)
        self.assertIn('groupTick', whitelist)
        self.assertIn('createStudioDiagnostics', whitelist)
        self.assertIn('proxy-refresh', index)
        self.assertIn('proxy-status', index)
        # The collapsed runtime diagnostics panel sits next to the proxy bar.
        self.assertIn('studio-diag', index)
        self.assertIn('diag-refresh', index)
        self.assertIn('diag-search', index)
        self.assertIn('diag-group', index)
        self.assertIn('diag-connections', index)
        self.assertLess(index.index('proxy-bar'), index.index('studio-diag') if 'studio-diag' in index else -1)
        result = subprocess.run(['bun', str(ROOT / 'tests/studio_group_page.js'), str(webroot)],
                                cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_archive_carries_version_meta_and_local_references(self):
        # The build injects the release version into the WebUI head; this
        # check reads the real ZIP independently and verifies the meta tags
        # against module.prop plus the head's local reference closure and
        # cache keys.
        sha = lambda b: hashlib.sha256(b).hexdigest()
        with zipfile.ZipFile(ARCHIVE) as z:
            names = set(z.namelist())
            index = z.read('webroot/index.html').decode()
            whitelist = z.read('webroot/whitelist.js').decode()
            prop = dict(line.split('=', 1) for line in
                        z.read('module.prop').decode().splitlines() if '=' in line)
            # The head keeps exactly one stylesheet plus six deferred
            # scripts (the read-only root bridge first), in the expected
            # order, each stamped with a cache key derived from the release
            # code and the referenced file's own content - recomputed here
            # from the packed bytes.
            styles = re.findall(r'<link rel="stylesheet" href="([^"]+)"', index)
            scripts = re.findall(r'<script defer src="([^"]+)"></script>', index)
            self.assertEqual([r.partition('?')[0] for r in styles], ['style.css'])
            self.assertEqual([r.partition('?')[0] for r in scripts],
                             ['root-bridge.js', 'whitelist-core.js', 'home.js',
                              'studio.js', 'subscriptions.js', 'whitelist.js'])
            # The root bridge ships byte-exact: the packed copy must equal the
            # refactored source file, untouched by any build-time rewrite.
            self.assertEqual(z.read('webroot/root-bridge.js'),
                             (ROOT / 'src' / 'webui' / 'root-bridge.js').read_bytes())
            for ref in styles + scripts:
                name, _, query = ref.partition('?')
                self.assertIn(f'webroot/{name}', names, ref)
                self.assertRegex(query, r'^v=\d+-[0-9a-f]{12}$', ref)
                code, _, hash12 = query[len('v='):].partition('-')
                self.assertEqual(code, prop['versionCode'], ref)
                self.assertEqual(hash12, sha(z.read(f'webroot/{name}'))[:12], ref)
            # The dynamic icon fallback stays packed, fully stamped with the
            # same key (including the endsWith guard), so a failing
            # placeholder never reassigns itself - no reload loop.
            self.assertIn('webroot/app-placeholder.svg', names)
            svg_key = f"{prop['versionCode']}-{sha(z.read('webroot/app-placeholder.svg'))[:12]}"
            quoted = f'app-placeholder.svg?v={svg_key}'
            self.assertEqual(whitelist.count('app-placeholder.svg'), 3)
            self.assertEqual(whitelist.count(quoted), 3)
            self.assertIn(f"endsWith('{quoted}')", whitelist)
            # Reconstruct the pre-identity archive independently: the build
            # ID hashes a sorted manifest before either identity line exists.
            self.assertEqual(index.count('name="studio-build-id"'), 1)
            build_meta = re.findall(r'^  <meta name="studio-build-id" content="([0-9a-f]{64})">\n',
                                    index, re.M)
            self.assertEqual(len(build_meta), 1)
            module_text = z.read('module.prop').decode()
            self.assertEqual(len(re.findall(r'^studioBuildId=', module_text, re.M)), 1)
            build_prop = re.findall(r'^studioBuildId=([0-9a-f]{64})\n', module_text, re.M)
            self.assertEqual(len(build_prop), 1)
            self.assertEqual(build_meta, build_prop)
            build_id = build_meta[0]
            meta_line = f'  <meta name="studio-build-id" content="{build_id}">\n'
            prop_line = f'studioBuildId={build_id}\n'
            self.assertIn(f'  <meta name="studio-version-code" content="{prop["versionCode"]}">\n' + meta_line,
                          index)
            self.assertTrue(module_text.endswith(prop_line))
            pre_identity = {name: z.read(name) for name in names if name != 'FILES.sha256'}
            pre_identity['webroot/index.html'] = index.replace(meta_line, '', 1).encode()
            pre_identity['module.prop'] = module_text[:-len(prop_line)].encode()
            self.assertTrue(pre_identity['module.prop'].endswith(b'\n'))
            manifest = ''.join(f'{sha(data)}  {name}\n'
                               for name, data in sorted(pre_identity.items())).encode()
            self.assertEqual(sha(manifest), build_id)
            final_manifest = ''.join(f'{sha(z.read(name))}  {name}\n'
                                     for name in sorted(names) if name != 'FILES.sha256').encode()
            self.assertEqual(z.read('FILES.sha256'), final_manifest)
        for meta in ('studio-version', 'studio-version-code'):
            self.assertEqual(index.count(f'<meta name="{meta}"'), 1,
                             f'{meta} must be injected exactly once')
        version = re.search(r'<meta name="studio-version" content="([^"]*)"', index).group(1)
        code = re.search(r'<meta name="studio-version-code" content="([^"]*)"', index).group(1)
        self.assertEqual(version, prop['version'])
        self.assertEqual(code, prop['versionCode'])


if __name__ == '__main__':
    unittest.main()

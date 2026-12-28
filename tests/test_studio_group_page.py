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
            # The head keeps exactly one stylesheet plus five deferred
            # scripts, in the expected order, each stamped with a cache key
            # derived from the release code and the referenced file's own
            # content - recomputed here from the packed bytes.
            styles = re.findall(r'<link rel="stylesheet" href="([^"]+)"', index)
            scripts = re.findall(r'<script defer src="([^"]+)"></script>', index)
            self.assertEqual([r.partition('?')[0] for r in styles], ['style.css'])
            self.assertEqual([r.partition('?')[0] for r in scripts],
                             ['whitelist-core.js', 'home.js', 'studio.js',
                              'subscriptions.js', 'whitelist.js'])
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
        for meta in ('studio-version', 'studio-version-code'):
            self.assertEqual(index.count(f'<meta name="{meta}"'), 1,
                             f'{meta} must be injected exactly once')
        version = re.search(r'<meta name="studio-version" content="([^"]*)"', index).group(1)
        code = re.search(r'<meta name="studio-version-code" content="([^"]*)"', index).group(1)
        self.assertEqual(version, prop['version'])
        self.assertEqual(code, prop['versionCode'])


if __name__ == '__main__':
    unittest.main()

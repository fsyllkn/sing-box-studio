"""Groups-page runtime picker integration: the real build output (archive
webroot) runs in happy-dom with mocked ksu state and fetch - see
tests/studio_group_page.js for the checks. Bounded: no live core, no device."""
import subprocess, tempfile, unittest, zipfile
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


if __name__ == '__main__':
    unittest.main()

"""Exercise only the packaged preference fragment, never the installer."""
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import unittest
import zipfile


BEGIN = '    # Studio autostart preference migration: begin'
END = '    # Studio autostart preference migration: end'
FAILURE = 'Cannot migrate Studio autostart preference.'


class StudioAutostartUpgrade(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        archive = os.environ.get('TEST_STUDIO_ZIP')
        if not archive:
            raise RuntimeError('TEST_STUDIO_ZIP must identify the built package')
        with zipfile.ZipFile(archive) as package:
            cls.names = package.namelist()
            cls.installer = package.read('scripts/install-full-data.sh').decode()
        if cls.installer.count(BEGIN) != 1 or cls.installer.count(END) != 1:
            raise AssertionError('Preference migration fragment must be unique')
        cls.fragment = cls.installer.split(BEGIN, 1)[1].split(END, 1)[0]

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='studio-autostart-upgrade.')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.base = self.root / 'base'
        self.stage = self.root / 'stage'
        self.base.mkdir(mode=0o700)
        self.stage.mkdir(mode=0o700)
        self.source = self.base / 'studio-autostart'
        self.target = self.stage / 'studio-autostart'

    def run_fragment(self):
        return subprocess.run([
            '/system/bin/sh', '-c',
            "set -eu\numask 077\nbase=$1\nstage=$2\n"
            "fail() { printf '%s\\n' \"$*\" >&2; exit 1; }\n" + self.fragment,
            'autostart-migration-test', str(self.base), str(self.stage)],
            capture_output=True, text=True, timeout=10)

    def assert_refused(self):
        result = self.run_fragment()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertEqual(result.stderr.strip(), FAILURE)

    def test_packaged_fragment_is_in_upgrade_branch_before_unlock(self):
        self.assertNotIn('payload/studio-autostart', self.names)
        prefix, suffix = self.installer.split(BEGIN, 1)
        self.assertTrue(suffix.split(END, 1)[1].startswith('\n    exec 7<&-'))
        self.assertEqual(self.installer.count('    exec 7<&-'), 1)
        # Track enclosing multiline if branches, without executing any of
        # the surrounding installer (which could stop services or install).
        branches = []
        for line in prefix.splitlines():
            stripped = line.strip()
            if re.match(r'^if\s+.*;\s*then\s*$', stripped):
                branches.append(stripped)
            elif stripped == 'fi':
                if branches:
                    branches.pop()
            elif stripped == 'else' or stripped.startswith('elif '):
                if branches:
                    branches[-1] = stripped
        self.assertTrue(any(re.search(r'\[ -(?:d|e) "\$base" \]', branch)
                            and '!' not in branch for branch in branches), branches)

    def test_valid_preference_is_rebuilt_private_and_source_unchanged(self):
        self.source.write_bytes(b'1\n')
        self.source.chmod(0o640)
        before = self.source.lstat()
        result = self.run_fragment()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.target.read_bytes(), b'1\n')
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o600)
        self.assertEqual(self.source.read_bytes(), b'1\n')
        after = self.source.lstat()
        self.assertEqual((before.st_ino, before.st_mode, before.st_mtime_ns),
                         (after.st_ino, after.st_mode, after.st_mtime_ns))

    def test_missing_preference_stays_disabled(self):
        result = self.run_fragment()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(self.source.exists())
        self.assertFalse(self.target.exists())
        self.assertFalse(self.target.is_symlink())

    def test_corrupt_bytes_refuse_without_changing_source(self):
        for data in (b'', b'1', b'1\n\n', b'1\r\n', b'1\x00\n', b'1\n\x00',
                     b'\x00', b'0\n', b'11\n', b' 1\n', b'1\nsecret'):
            with self.subTest(data=data):
                self.source.write_bytes(data)
                before = self.source.lstat()
                self.assert_refused()
                self.assertEqual(self.source.read_bytes(), data)
                self.assertEqual(self.source.lstat().st_ino, before.st_ino)
                self.assertFalse(self.target.exists())

    def test_unsafe_source_types_refuse_and_remain_untouched(self):
        for kind in ('directory', 'fifo', 'dangling_link', 'file_link', 'directory_link'):
            with self.subTest(kind=kind):
                if kind == 'directory':
                    self.source.mkdir()
                    (self.source / 'sentinel').write_bytes(b'keep')
                elif kind == 'fifo':
                    os.mkfifo(self.source, 0o600)
                else:
                    destination = self.root / kind
                    if kind == 'file_link':
                        destination.write_bytes(b'1\n')
                    elif kind == 'directory_link':
                        destination.mkdir()
                    self.source.symlink_to(destination)
                before = self.source.lstat()
                self.assert_refused()
                after = self.source.lstat()
                self.assertEqual((before.st_ino, before.st_mode), (after.st_ino, after.st_mode))
                self.assertFalse(self.target.exists())
                if kind == 'directory':
                    self.assertEqual((self.source / 'sentinel').read_bytes(), b'keep')
                    (self.source / 'sentinel').unlink()
                    self.source.rmdir()
                else:
                    if kind == 'file_link':
                        self.assertEqual(destination.read_bytes(), b'1\n')
                    if kind.endswith('link'):
                        self.assertEqual(self.source.readlink(), destination)
                    self.source.unlink()

    def test_stage_conflicts_refuse_even_when_source_is_absent(self):
        for source_present in (False, True):
            for kind in ('file', 'directory', 'fifo', 'dangling_link', 'file_link'):
                with self.subTest(source_present=source_present, kind=kind):
                    if source_present:
                        self.source.write_bytes(b'1\n')
                    if kind == 'file':
                        self.target.write_bytes(b'keep')
                    elif kind == 'directory':
                        self.target.mkdir()
                        (self.target / 'sentinel').write_bytes(b'keep')
                    elif kind == 'fifo':
                        os.mkfifo(self.target, 0o600)
                    else:
                        destination = self.root / ('target-' + kind)
                        if kind == 'file_link':
                            destination.write_bytes(b'keep')
                        self.target.symlink_to(destination)
                    before = self.target.lstat()
                    self.assert_refused()
                    after = self.target.lstat()
                    self.assertEqual((before.st_ino, before.st_mode), (after.st_ino, after.st_mode))
                    if source_present:
                        self.assertEqual(self.source.read_bytes(), b'1\n')
                    else:
                        self.assertFalse(self.source.exists())
                    if kind == 'directory':
                        self.assertEqual((self.target / 'sentinel').read_bytes(), b'keep')
                        (self.target / 'sentinel').unlink()
                        self.target.rmdir()
                    else:
                        if kind == 'file':
                            self.assertEqual(self.target.read_bytes(), b'keep')
                        elif kind.endswith('link'):
                            self.assertEqual(self.target.readlink(), destination)
                            if kind == 'file_link':
                                self.assertEqual(destination.read_bytes(), b'keep')
                        self.target.unlink()


if __name__ == '__main__':
    unittest.main()

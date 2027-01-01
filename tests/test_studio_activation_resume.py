"""Isolated activation trees only: no executable payload, service or install."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / 'full-module-src/scripts/activate-data.sh'
TOKEN = 'abc-123'
READY = 'ready: no reboot required; core not started\n'


class StudioActivationResume(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='studio-activation-resume.')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.base = self.root / 'base'
        self.live = self.root / 'live'
        self.j = self.root / 'base.install-lock'
        self.archive = self.root / ('base.transaction.' + TOKEN)
        self.old = self.root / 'base.module-backups' / ('module.' + TOKEN)
        for directory in (self.base / 'runtime', self.live, self.j):
            directory.mkdir(parents=True)
        self.put(self.base / 'sentinel', 'active data')
        self.put(self.live / 'module.prop', 'id=synthetic\nversion=new\n')
        self.put(self.j / 'new.prop', 'id=synthetic\nversion=new\n')
        self.put(self.j / 'token', TOKEN + '\n')
        self.put(self.j / 'state', 'committed\n')
        self.put(self.base / 'runtime/install.id', TOKEN + '\n')
        self.put(self.base / 'runtime/hot-install.status', READY)

    @staticmethod
    def put(path, text):
        path.write_text(text)

    def run_activation(self, op='commit', token=TOKEN):
        return subprocess.run(['/system/bin/sh', str(SCRIPT), op, str(self.live),
                               str(self.base), token], capture_output=True, text=True, timeout=10)

    def snapshot(self):
        records = {}
        for p in self.root.rglob('*'):
            if p.name == 'guard':
                continue  # the existing guard open may create this file
            name = str(p.relative_to(self.root))
            records[name] = ('link', str(p.readlink())) if p.is_symlink() else (
                ('directory',) if p.is_dir() else (
                    ('file', p.read_bytes()) if p.is_file() else ('special', p.lstat().st_mode)))
        return records

    def assert_refuses_unchanged(self, op='commit', token=TOKEN):
        before = self.snapshot()
        result = self.run_activation(op, token)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual((self.base / 'sentinel').read_text(), 'active data')

    def test_committed_resume_with_or_without_ready_marker(self):
        # Each subcase gets an independent tree; no second activation is run
        # after the journal has already been archived.
        for marker in (False, True):
            with self.subTest(marker=marker):
                if marker:
                    self.put(self.live / '.hot-install-ready', TOKEN + '\n')
                result = self.run_activation()
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertFalse(self.j.exists())
                self.assertEqual((self.archive / 'state').read_text(), 'committed\n')
                self.assertEqual((self.base / 'sentinel').read_text(), 'active data')
                self.assertFalse((self.live / '.hot-install-ready').exists())
                if not marker:
                    self.archive.rename(self.j)

    def test_committed_wrong_token_and_rollback_refuse(self):
        self.assert_refuses_unchanged(token='abc-124')
        self.assert_refuses_unchanged(op='rollback')

    def test_invalid_state_or_token_refuses_commit_and_rollback_unchanged(self):
        for name, valid in (('state', 'committed\n'), ('token', TOKEN + '\n')):
            path = self.j / name
            for kind in ('missing', 'unknown', 'multiple_lf', 'dangling_link', 'linked_file', 'fifo'):
                with self.subTest(record=name, kind=kind):
                    path.unlink()
                    target = self.root / ('valid-' + name)
                    self.put(target, valid)
                    if kind == 'unknown':
                        self.put(path, 'invalid\n')
                    elif kind == 'multiple_lf':
                        self.put(path, valid + '\n')
                    elif kind == 'dangling_link':
                        path.symlink_to(self.root / 'missing')
                    elif kind == 'linked_file':
                        path.symlink_to(target)
                    elif kind == 'fifo':
                        os.mkfifo(path, 0o600)
                    for op in ('commit', 'rollback'):
                        self.assert_refuses_unchanged(op=op)
                    if path.exists() or path.is_symlink():
                        path.unlink()
                    self.put(path, valid)
                    target.unlink()

    def test_unsafe_guard_refuses_before_open(self):
        guard = self.j / 'guard'
        for kind in ('directory', 'dangling_link', 'linked_file', 'fifo'):
            with self.subTest(kind=kind):
                target = self.root / 'guard-target'
                self.put(target, 'keep\n')
                if kind == 'directory':
                    guard.mkdir()
                elif kind == 'fifo':
                    os.mkfifo(guard, 0o600)
                else:
                    guard.symlink_to(target if kind == 'linked_file' else self.root / 'missing')
                before = guard.lstat()
                for op in ('commit', 'rollback'):
                    self.assert_refuses_unchanged(op=op)
                    self.assertEqual(guard.lstat(), before)
                self.assertEqual(target.read_text(), 'keep\n')
                if kind == 'directory':
                    guard.rmdir()
                else:
                    guard.unlink()
                target.unlink()

    def test_committed_backup_links_and_non_directory_saved_refuse(self):
        saved = self.root / ('base.backup.full.' + TOKEN)
        target = self.root / 'backup-target'
        target.mkdir()
        self.put(target / 'sentinel', 'keep')
        self.old.parent.mkdir()
        for path in (saved, self.old):
            for destination in (target, self.root / 'missing'):
                with self.subTest(path=path.name, target=destination.name):
                    path.symlink_to(destination, target_is_directory=True)
                    self.assert_refuses_unchanged()
                    path.unlink()
        self.put(saved, 'not a directory')
        self.assert_refuses_unchanged()

    def test_switching_state_still_recovers_previous_data(self):
        self.put(self.j / 'state', 'switching\n')
        saved = self.root / ('base.backup.full.' + TOKEN)
        (saved / 'runtime').mkdir(parents=True)
        self.put(saved / 'sentinel', 'previous data')
        result = self.run_activation('rollback')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        failed = self.root / ('base.failed.' + TOKEN)
        self.assertEqual((failed / 'state').read_text(), 'rolled-back\n')
        self.assertEqual((failed / 'data/sentinel').read_text(), 'active data')
        self.assertEqual((self.base / 'sentinel').read_text(), 'previous data')
        self.assertFalse(saved.exists())

    def test_committed_invalid_evidence_refuses(self):
        faults = [
            ('token', self.j / 'token', TOKEN + '\n\n'),
            ('state', self.j / 'state', 'committed\n\n'),
            ('prop', self.live / 'module.prop', 'different\n'),
            ('install', self.base / 'runtime/install.id', 'wrong\n'),
            ('status', self.base / 'runtime/hot-install.status', READY + '\n'),
            ('marker', self.live / '.hot-install-ready', 'wrong\n'),
        ]
        for name, path, content in faults:
            with self.subTest(fault=name):
                existed = path.exists()
                previous = path.read_bytes() if existed else None
                self.put(path, content)
                self.assert_refuses_unchanged()
                if existed:
                    path.write_bytes(previous)
                else:
                    path.unlink()

    def test_committed_links_and_conflicts_refuse(self):
        for path in (self.j / 'token', self.j / 'state', self.j / 'new.prop',
                     self.live / 'module.prop', self.base / 'runtime/install.id',
                     self.base / 'runtime/hot-install.status', self.live / '.hot-install-ready',
                     self.j / 'data', self.j / 'module', self.live / 'remove', self.archive):
            with self.subTest(path=path.name):
                previous = path.read_bytes() if path.exists() else None
                if path.exists():
                    path.unlink()
                # An existing linked file and dangling links are both unsafe.
                path.symlink_to(self.base / 'sentinel' if previous is not None else self.root / 'missing')
                self.assert_refuses_unchanged()
                path.unlink()
                if previous is not None:
                    path.write_bytes(previous)
        for path in (self.j / 'data', self.j / 'module', self.live / 'remove', self.archive):
            path.mkdir()
            self.assert_refuses_unchanged()
            path.rmdir()

    def test_old_module_evidence_must_match_real_directory(self):
        self.put(self.j / 'old.prop', 'old\n')
        self.assert_refuses_unchanged()
        self.old.mkdir(parents=True)
        self.put(self.old / 'module.prop', 'wrong\n')
        self.assert_refuses_unchanged()
        self.put(self.old / 'module.prop', 'old\n')
        result = self.run_activation()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.old / 'module.prop').read_text(), 'old\n')

    def test_linked_runtime_directory_refuses(self):
        runtime = self.base / 'runtime'
        moved = self.root / 'linked-runtime'
        runtime.rename(moved)
        runtime.symlink_to(moved, target_is_directory=True)
        self.assert_refuses_unchanged()

    def test_staged_archive_collision_refuses_before_switch(self):
        self.prepare_staged()
        self.archive.symlink_to(self.root / 'missing')
        before = self.snapshot()
        result = self.run_activation()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual((self.j / 'state').read_text(), 'staged\n')

    def prepare_staged(self):
        self.put(self.j / 'state', 'staged\n')
        self.put(self.live / '.hot-install-ready', TOKEN + '\n')
        # No original base means the shared housekeeping never invokes the
        # backup-retention script. The fixture contains no executable script.
        for path in self.base.rglob('*'):
            if path.is_file():
                path.unlink()
        (self.base / 'runtime').rmdir()
        self.base.rmdir()
        (self.j / 'data/runtime').mkdir(parents=True)
        self.put(self.j / 'data/runtime/install.id', TOKEN + '\n')
        self.put(self.j / 'data/sentinel', 'new data')

    def test_normal_staged_commit_still_succeeds(self):
        self.prepare_staged()
        result = self.run_activation()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.base / 'sentinel').read_text(), 'new data')
        self.assertEqual((self.base / 'runtime/hot-install.status').read_text(), READY)
        self.assertTrue(self.archive.is_dir())

    def test_normal_staged_failure_still_rolls_back(self):
        self.prepare_staged()
        self.put(self.j / 'data/runtime/install.id', 'wrong\n')
        result = self.run_activation()
        self.assertNotEqual(result.returncode, 0)
        failed = self.root / ('base.failed.' + TOKEN)
        self.assertEqual((failed / 'state').read_text(), 'rolled-back\n')
        self.assertEqual((failed / 'data/sentinel').read_text(), 'new data')
        self.assertFalse(self.base.exists())
        self.assertFalse(self.archive.exists())


if __name__ == '__main__':
    unittest.main()

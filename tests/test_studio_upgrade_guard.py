"""Isolated upgrade preflight checks; never install or stop a service."""
import fcntl
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / 'full-module-src/scripts/upgrade-service.sh'
REFUSAL = 'Unfinished core switch; recover it before upgrading.'


class StudioUpgradeGuard(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='studio-upgrade-guard.')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def preflight(self, base):
        journal = base.parent / (base.name + '-install-journal')
        result = subprocess.run([
            '/system/bin/sh', '-c', '''set -eu
base=$1
journal=$2
. "$3"
fail() { printf '%s\n' "$*" >&2; exit 1; }
# Do not inspect real processes, even if the host has a running core.
verify_cores() { :; }
upgrade_preflight
''', 'upgrade-guard-test', str(base), str(journal), str(SCRIPT)],
            capture_output=True, text=True, timeout=10)
        self.assertFalse(journal.exists())
        self.assertFalse(journal.is_symlink())
        return result

    def test_unfinished_core_switch_paths_refuse_and_preserve_evidence(self):
        for name in ('.core-txn', '.core-txn-staging', '.core-txn-cleanup'):
            for kind in ('directory', 'file', 'dangling_symlink'):
                with self.subTest(path=name, kind=kind):
                    base = self.root / (name + '-' + kind)
                    runtime = base / 'runtime'
                    runtime.mkdir(parents=True)
                    evidence = runtime / name
                    payload = b'core switch recovery evidence\n'
                    if kind == 'directory':
                        evidence.mkdir()
                        (evidence / 'sentinel').write_bytes(payload)
                    elif kind == 'file':
                        evidence.write_bytes(payload)
                    else:
                        evidence.symlink_to('missing-recovery-target')
                    result = self.preflight(base)
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertEqual(result.stderr.strip(), REFUSAL)
                    if kind == 'directory':
                        self.assertTrue(evidence.is_dir())
                        self.assertEqual((evidence / 'sentinel').read_bytes(), payload)
                        self.assertEqual(sorted(p.name for p in evidence.iterdir()), ['sentinel'])
                    elif kind == 'file':
                        self.assertTrue(evidence.is_file())
                        self.assertFalse(evidence.is_symlink())
                        self.assertEqual(evidence.read_bytes(), payload)
                    else:
                        self.assertTrue(evidence.is_symlink())
                        self.assertFalse(evidence.exists())
                        self.assertEqual(str(evidence.readlink()), 'missing-recovery-target')

    def test_normal_and_first_install_are_allowed(self):
        for kind in ('normal', 'first_install'):
            with self.subTest(kind=kind):
                base = self.root / kind
                if kind == 'normal':
                    (base / 'runtime').mkdir(parents=True)
                result = self.preflight(base)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(result.stderr, '')
                if kind == 'first_install':
                    self.assertFalse(base.exists())

    def test_existing_edit_markers_still_refuse(self):
        for name, message in (
            ('.policy-pending', 'Recover interrupted policy save before upgrading.'),
            ('.home-settings-lock', 'An edit is in progress.'),
            ('.shared-settings-lock', 'An edit is in progress.'),
            ('.app-whitelist-lock', 'An edit is in progress.'),
        ):
            with self.subTest(marker=name):
                base = self.root / name
                (base / 'runtime').mkdir(parents=True)
                marker = base / 'config' / name
                marker.mkdir(parents=True)
                (marker / 'sentinel').write_text('keep')
                result = self.preflight(base)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertEqual(result.stderr.strip(), message)
                self.assertEqual((marker / 'sentinel').read_text(), 'keep')

    def test_existing_base_edit_lock_still_refuses(self):
        base = self.root / 'locked-base'
        (base / 'runtime').mkdir(parents=True)
        # Open the directory itself, as the production FD7 lock does.
        descriptor = os.open(base, os.O_RDONLY)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.preflight(base)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertEqual(result.stderr.strip(), 'A configuration edit is in progress.')
        finally:
            os.close(descriptor)


if __name__ == '__main__':
    unittest.main()

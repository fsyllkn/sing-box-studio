"""Isolated tests for studio-core-transaction.sh: the core-swap library.

Everything runs inside a temporary directory without network access and
without touching device data. The library itself has no execution
entry: it is only ever sourced by a minimal test driver next to an
isolated lifecycle.sh stub, and only the rendered copy is modified, to
re-point the fixed pins at small local fixtures. No core is ever
executed either - the stand-in cores are scripts that touch a marker
file if anything ever runs them, and every test asserts the marker
stays absent. Interruptions are simulated by stopping between stages
(or by writing the fixed-path record directly, as a crashed process
would leave it), and recovery is proven re-enterable.
"""
import hashlib
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / 'studio-core-transaction.sh'
CORE_SCRIPT = ROOT / 'studio-core.sh'
BETA = '1.15.0-beta.6-reF1nd.1'
STABLE = '1.14.11-reF1nd'
BUILTIN = '1.15.0-alpha.11-reF1nd'
PIN_NAMES = ('BUILTIN_VERSION', 'BUILTIN_SHA256', 'BETA_VERSION',
             'BETA_BIN_SHA256', 'STABLE_VERSION', 'STABLE_BIN_SHA256')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def core_bytes(version, marker):
    """A stand-in core, distinct per version. It is never executed by
    the transaction; if anything ever runs it as a shell script, the
    marker file appears and the tests fail."""
    return ('#!/system/bin/sh\n: > "%s"\n# core %s\n'
            % (marker, version)).encode()


class TxnLib(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.base = self.root / 'data'
        (self.base / 'bin').mkdir(parents=True)
        (self.base / 'runtime').mkdir()
        self.marker = self.root / 'executed'
        self.builtin = core_bytes(BUILTIN, self.marker)
        self.beta = core_bytes(BETA, self.marker)
        self.stable = core_bytes(STABLE, self.marker)
        self.old_cache = b'old cache data\n'
        # An isolated lifecycle stub and a minimal driver that sources
        # the library: the test itself provides the execution entry the
        # library deliberately lacks.
        scripts = self.root / 'scripts'
        scripts.mkdir()
        (scripts / 'lifecycle.sh').write_text(
            '#!/system/bin/sh\nBASE=%s\nR=$BASE/runtime\n' % self.base)
        (scripts / 'txn-driver.sh').write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-transaction.sh"\n'
            'case "${1:-}" in\n'
            '    prepare|swap|commit|rollback|recover) txn_"$1" ;;\n'
            '    *) exit 2 ;;\n'
            'esac\n')
        (scripts / 'txn-driver.sh').chmod(0o700)
        self.lib_path = scripts / 'studio-core-transaction.sh'
        self.driver = scripts / 'txn-driver.sh'

    # -- fixtures ----------------------------------------------------------
    def render(self, pins):
        text = LIB.read_text()
        for name, value in pins:
            text, count = re.subn(r'(?m)^%s=.*$' % name,
                                  '%s=%s' % (name, value), text)
            self.assertEqual(count, 1, name)
        self.lib_path.write_text(text)
        return self.lib_path

    def default_pins(self):
        return (('BUILTIN_VERSION', BUILTIN),
                ('BUILTIN_SHA256', sha(self.builtin)),
                ('BETA_VERSION', BETA),
                ('BETA_BIN_SHA256', sha(self.beta)),
                ('STABLE_VERSION', STABLE),
                ('STABLE_BIN_SHA256', sha(self.stable)))

    def run_txn(self, step):
        return subprocess.run(
            ['/system/bin/sh', str(self.driver), step],
            env={'PATH': '/system/bin'},
            capture_output=True, text=True, timeout=20)

    def run_apply(self, mode='success', state='off'):
        service = ROOT / 'studio-core-service.sh'
        text = self.lib_path.read_text()
        for name in ('prepare', 'swap', 'commit', 'rollback'):
            text = text.replace('txn_%s() {' % name,
                                'txn_%s_real() {' % name, 1)
        self.lib_path.write_text(text)
        driver = self.root / 'apply-driver.sh'
        # Use the real transaction functions against this fixture. Restore
        # is a strict stub so the test can prove the required off checks.
        driver.write_text(
            '#!/system/bin/sh\nset -eu\nBASE=%s\nR=$BASE/runtime\n' % self.base +
            '. %s\n. %s\n' % (self.lib_path, service) +
            'core_switch_restore_checked() { [ "$1" = off ] || return 1; '
            'case "%s" in verifyfail) '
            'if [ -e %s/restore-called ]; then return 1; fi; '
            ': > %s/restore-called;; esac; return 0; }\n' %
            (mode, self.root, self.root) +
            'txn_prepare() { txn_prepare_real; }\n' +
            'txn_swap() { txn_swap_real; '
            '[ "%s" = swapfail ] && txn_fail "simulated swap failure"; return 0; }\n' % mode +
            'txn_commit() { txn_commit_real; }\n' +
            'txn_rollback() { txn_rollback_real; }\n' +
            'if core_switch_apply_stopped %s; then :; else echo caught; fi\n' % state +
            'echo caller-alive\n')
        return driver

    def prepare_all(self, cache=True):
        """A ready-to-run fixture: stable current, beta candidate, an
        older previous core saved, the trusted builtin baseline, and
        an old cache in place. Every path is written as a real file,
        clearing any link a previous case may have left behind."""
        self.render(self.default_pins())
        for path, data in ((self.current(), self.stable),
                            (self.candidate(), self.beta),
                            (self.previous(), self.builtin),
                            (self.saved_builtin(), self.builtin)):
            if path.is_symlink() or path.exists():
                path.unlink()
            path.write_bytes(data)
        if cache:
            if self.cache().is_symlink() or self.cache().exists():
                self.cache().unlink()
            self.cache().write_bytes(self.old_cache)
        else:
            self.cache().unlink(missing_ok=True)

    def current(self):
        return self.base / 'bin' / 'sing-box'

    def candidate(self):
        return self.base / 'bin' / '.studio-candidate'

    def previous(self):
        return self.base / 'bin' / '.studio-previous'

    def saved_builtin(self):
        return self.base / 'bin' / '.studio-builtin'

    def cache(self):
        return self.base / 'cache.db'

    def txn(self):
        return self.base / 'runtime' / '.core-txn'

    def staging(self):
        return self.base / 'runtime' / '.core-txn-staging'

    def cleanup_dir(self):
        return self.base / 'runtime' / '.core-txn-cleanup'

    def state(self):
        return (self.txn() / 'state').read_text().strip()

    def assert_current(self, content):
        # The running path never goes missing.
        self.assertTrue(self.current().is_file() and not self.current().is_symlink())
        if content is not None:
            self.assertEqual(self.current().read_bytes(), content)

    def assert_not_executed(self):
        self.assertFalse(self.marker.exists(), 'a stand-in core was executed')

    # -- the library itself -------------------------------------------------
    def test_pins_match_studio_core(self):
        def pins(path):
            found = {}
            for line in path.read_text().splitlines():
                for name in PIN_NAMES:
                    if line.startswith(name + '='):
                        found[name] = line.split('=', 1)[1]
            self.assertEqual(set(found), set(PIN_NAMES))
            return found
        self.assertEqual(pins(LIB), pins(CORE_SCRIPT))

    def test_library_has_no_execution_entry(self):
        lib = self.render(self.default_pins())
        for argv in ([], ['prepare'], ['swap']):
            with self.subTest(argv):
                result = subprocess.run(['/system/bin/sh', str(lib), *argv],
                                        env={'PATH': '/system/bin'},
                                        capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 1)
                self.assertIn('sourced, not executed', result.stderr)
        self.assertFalse(self.marker.exists())

    def test_driver_rejects_unknown_step(self):
        # The rendered copy keeps its own basename, so sourcing it from
        # a differently named driver is the only way in.
        self.render(self.default_pins())
        self.assertEqual(self.run_txn('bogus').returncode, 2)

    # -- commit flow --------------------------------------------------------
    def test_commit_publishes_previous_and_drops_cache(self):
        self.prepare_all()
        result = self.run_txn('prepare')
        self.assertEqual(result.returncode, 0, result.stderr)
        # The old core keeps its independently verified copy, the old
        # cache is isolated, and the running path is untouched so far.
        self.assert_current(self.stable)
        self.assertEqual((self.txn() / 'sing-box.old').read_bytes(), self.stable)
        self.assertFalse(self.cache().exists())
        self.assertEqual((self.txn() / 'cache.db').read_bytes(), self.old_cache)
        self.assertEqual(self.state(), 'prepared')
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        self.assertEqual(self.candidate().read_bytes(), self.beta)
        result = self.run_txn('swap')
        self.assertEqual(result.returncode, 0, result.stderr)
        # The running path was atomically overwritten, never removed.
        self.assert_current(self.beta)
        self.assertFalse((self.txn() / 'sing-box.new').exists())
        self.assertEqual(self.state(), 'swapped')
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        self.assertEqual(self.current().stat().st_mode & 0o700, 0o700)
        result = self.run_txn('commit')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.beta)
        # The old core is the previous one, and the old cache is not
        # reused: no cache file remains for the new core.
        self.assertEqual(self.previous().read_bytes(), self.stable)
        self.assertFalse(self.candidate().exists())
        self.assertFalse(self.cache().exists())
        self.assertFalse(self.txn().exists())
        self.assert_not_executed()

    def test_rollback_restores_core_and_cache(self):
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        result = self.run_txn('rollback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertEqual(self.current().stat().st_mode & 0o700, 0o700)
        # The previous core and the staged candidate stay untouched.
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        self.assertEqual(self.candidate().read_bytes(), self.beta)
        self.assertFalse(self.txn().exists())
        self.assert_not_executed()

    def test_cache_absence_round_trips(self):
        # Without an original cache, neither commit nor rollback
        # leaves one behind.
        for final in ('commit', 'rollback'):
            with self.subTest(final):
                self.prepare_all(cache=False)
                for step in ('prepare', 'swap'):
                    self.assertEqual(self.run_txn(step).returncode, 0)
                self.assertFalse(self.cache().exists())
                self.assertEqual(self.run_txn(final).returncode, 0)
                self.assertFalse(self.cache().exists())
        self.assert_not_executed()

    # -- builtin baseline ---------------------------------------------------
    def test_builtin_baseline_always_required(self):
        # A previous core never exempts the trusted builtin baseline:
        # with .studio-previous present, the switch is still refused.
        self.prepare_all()
        self.saved_builtin().unlink()
        result = self.run_txn('prepare')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('No builtin baseline', result.stderr)
        self.assert_current(self.stable)
        self.assertFalse(self.txn().exists())
        # Nor on the very first switch, without any previous core.
        self.previous().unlink()
        self.assertIn('No builtin baseline', self.run_txn('prepare').stderr)
        # An untrusted or unsafe baseline is just as unusable.
        self.saved_builtin().write_bytes(b'not the builtin\n')
        self.assertIn('Untrusted builtin baseline',
                      self.run_txn('prepare').stderr)
        self.saved_builtin().unlink()
        os.symlink(self.base / 'bin' / 'elsewhere', self.saved_builtin())
        self.assertIn('Unsafe builtin baseline',
                      self.run_txn('prepare').stderr)
        # A trusted baseline lets the switch through, and the baseline
        # itself is preserved.
        self.saved_builtin().unlink()
        self.saved_builtin().write_bytes(self.builtin)
        for step in ('prepare', 'swap', 'commit'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        self.assertEqual(self.previous().read_bytes(), self.stable)
        self.assertEqual(self.saved_builtin().read_bytes(), self.builtin)
        self.assert_not_executed()

    # -- refusals -----------------------------------------------------------
    def test_prepare_refuses_unknown_same_and_unsafe(self):
        # A same-version candidate: the staged copy is byte-identical
        # to the current core.
        self.prepare_all()
        self.candidate().write_bytes(self.stable)
        result = self.run_txn('prepare')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Same core version', result.stderr)
        self.assert_current(self.stable)
        self.assertFalse(self.txn().exists())
        # Unknown and linked stand-ins for every identity.
        cases = (
            ('candidate', b'unrelated core\n', 'Unknown core file.'),
            ('current', b'unrelated core\n', 'Unknown core file.'),
            ('candidate', None, 'Unsafe core file.'),
            ('current', None, 'Unsafe core file.'),
            ('cache', None, 'Unsafe cache file.'),
            ('previous', None, 'Unsafe previous core.'),
        )
        for target, content, message in cases:
            with self.subTest('%s %s' % (target, message[:12])):
                self.prepare_all()
                path = {'candidate': self.candidate(), 'current': self.current(),
                        'cache': self.cache(), 'previous': self.previous()}[target]
                path.unlink()
                if content is not None:
                    path.write_bytes(content)
                else:  # a linked stand-in, dangling
                    os.symlink(self.base / 'bin' / 'elsewhere', path)
                result = self.run_txn('prepare')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                self.assertFalse(self.txn().exists())
                if target != 'current':
                    # The running core is untouched by every refusal.
                    self.assert_current(self.stable)
        # A missing current core or candidate is refused as well.
        for name, path, message in (('current', self.current(), 'No current core.'),
                                    ('candidate', self.candidate(),
                                     'No staged core candidate.')):
            with self.subTest('missing ' + name):
                self.prepare_all()
                path.unlink()
                result = self.run_txn('prepare')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                self.assertFalse(self.txn().exists())
        self.assert_not_executed()

    # -- interruptions and recovery ------------------------------------------
    def test_recover_after_each_interruption(self):
        # Interrupted right after prepare: automatic rollback.
        self.prepare_all()
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertEqual(self.candidate().read_bytes(), self.beta)
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        self.assertFalse(self.txn().exists())
        # Interrupted after swap: automatic rollback all the same.
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        self.assertEqual(self.run_txn('swap').returncode, 0)
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        self.assertEqual(self.candidate().read_bytes(), self.beta)
        self.assertFalse(self.txn().exists())
        # Interrupted after the commit point but before the cleanup:
        # recovery finishes it instead of rolling back.
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        self.assertEqual(self.run_txn('swap').returncode, 0)
        (self.txn() / 'state').write_text('committed\n')
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.beta)
        self.assertEqual(self.previous().read_bytes(), self.stable)
        self.assertFalse(self.candidate().exists())
        self.assertFalse(self.cache().exists())
        self.assertFalse(self.txn().exists())
        # Running recover again is a quiet no-op.
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('No core transaction', result.stdout)
        self.assert_not_executed()

    def test_recover_after_mid_prepare_crash(self):
        # A crash between the record files and the old core copy: the
        # running core was never replaced, so recovery just clears out.
        self.prepare_all()
        txn = self.txn()
        txn.mkdir()
        old_hash = sha(self.stable)
        (txn / 'old.hash').write_text(old_hash + '\n')
        (txn / 'new.hash').write_text(sha(self.beta) + '\n')
        # A valid record carries its cache marker and hash: the
        # original cache was never isolated by this half prepare.
        (txn / 'cache.had').write_text('1\n')
        (txn / 'cache.hash').write_text(sha(self.old_cache) + '\n')
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertFalse(txn.exists())
        self.assert_not_executed()

    def test_corrupt_record_is_data_not_code(self):
        # A state word with shell metacharacters is never evaluated:
        # it simply counts as uncommitted and is rolled back.
        self.prepare_all()
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        self.assertEqual(self.run_txn('swap').returncode, 0)
        (self.txn() / 'state').write_text('$(rm -rf); prepared\n')
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        self.assertTrue(self.base.is_dir() and self.current().is_file())
        self.assert_not_executed()
        # A hash record that is not a 64-character hash is refused and
        # the recovery material is kept.
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        (self.txn() / 'old.hash').write_text('../../etc\n')
        result = self.run_txn('recover')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Corrupt transaction record', result.stderr)
        self.assertTrue(self.txn().is_dir())

    def test_tampering_detected_before_commit(self):
        # The candidate changing between prepare and swap stops the
        # swap; recovery rolls everything back.
        self.prepare_all()
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        self.candidate().write_bytes(b'tampered candidate\n')
        result = self.run_txn('swap')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Candidate changed', result.stderr)
        self.assertEqual(self.state(), 'prepared')
        self.assertEqual(self.run_txn('recover').returncode, 0)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertEqual(self.candidate().read_bytes(), b'tampered candidate\n')
        # The installed core changing between swap and commit stops the
        # commit; the material is kept for recovery. The stand-in is a
        # pin-recognized core, so it is the record mismatch - not just
        # the unknown-shape check - that must catch it.
        self.candidate().write_bytes(self.beta)
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        self.assertEqual(self.run_txn('swap').returncode, 0)
        self.current().write_bytes(self.stable)
        result = self.run_txn('commit')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Installed core changed', result.stderr)
        self.assertTrue(self.txn().is_dir())
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        # Recovery still rolls the original core back.
        self.assertEqual(self.run_txn('recover').returncode, 0)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assert_not_executed()

    def test_sequence_and_state_errors(self):
        self.prepare_all()
        for step, message in (('swap', 'No transaction record.'),
                              ('commit', 'No transaction record.'),
                              ('rollback', 'No transaction record.')):
            with self.subTest(step):
                result = self.run_txn(step)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
        # A second prepare over an existing record is refused.
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        self.assertIn('A transaction record exists',
                      self.run_txn('prepare').stderr)
        # Commit before swap, then a repeated swap.
        self.assertIn('Transaction not swapped', self.run_txn('commit').stderr)
        self.assertEqual(self.run_txn('swap').returncode, 0)
        self.assertIn('Transaction not prepared', self.run_txn('swap').stderr)
        # Interrupted right after the commit point: a rollback is
        # refused, recovery finishes the committed cleanup instead.
        (self.txn() / 'state').write_text('committed\n')
        self.assertIn('already committed', self.run_txn('rollback').stderr)
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.beta)
        self.assertEqual(self.previous().read_bytes(), self.stable)
        self.assertFalse(self.candidate().exists())
        # A finished transaction leaves nothing to roll back.
        self.assertIn('No transaction record', self.run_txn('rollback').stderr)
        self.assert_current(self.beta)
        self.assert_not_executed()

    def test_consecutive_switches(self):
        self.prepare_all()
        for step in ('prepare', 'swap', 'commit'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        self.assert_current(self.beta)
        self.assertEqual(self.previous().read_bytes(), self.stable)
        # The builtin baseline is required on every switch, not just
        # the first one.
        self.candidate().write_bytes(self.stable)
        self.saved_builtin().unlink()
        result = self.run_txn('prepare')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('No builtin baseline', result.stderr)
        self.assertFalse(self.txn().exists())
        self.saved_builtin().write_bytes(self.builtin)
        for step in ('prepare', 'swap', 'commit'):
            result = self.run_txn(step)
            self.assertEqual(result.returncode, 0, result.stderr)
        # The previous core is now the one replaced by the second
        # switch, and the running path never went missing.
        self.assert_current(self.stable)
        self.assertEqual(self.previous().read_bytes(), self.beta)
        self.assertFalse(self.cache().exists())
        self.assertFalse(self.txn().exists())
        self.assert_not_executed()

    # -- the reworked failure modes -----------------------------------------
    def test_new_cache_is_removed_on_rollback(self):
        # Without an original cache, one that appeared during the
        # transaction is removed by the rollback - not left behind.
        self.prepare_all(cache=False)
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        self.assertEqual(self.run_txn('swap').returncode, 0)
        self.cache().write_bytes(b'new cache\n')
        result = self.run_txn('rollback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.cache().exists())
        self.assert_current(self.stable)
        self.assertEqual(self.candidate().read_bytes(), self.beta)
        self.assert_not_executed()

    def test_isolated_cache_restored_before_interruption(self):
        # A rollback interrupted after the cache was already moved
        # back: a re-run must not mistake the restored original for a
        # new cache and delete it.
        self.prepare_all()
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        # Simulate a crash right after the cache isolation was undone
        # by rollback, but before the record was cleaned: the isolated
        # copy is back in place, the record still exists.
        import shutil
        shutil.move(str(self.txn() / 'cache.db'), str(self.cache()))
        result = self.run_txn('rollback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertFalse(self.txn().exists())
        self.assert_current(self.stable)
        self.assert_not_executed()

    def test_tampered_old_copy_never_published(self):
        # The independently kept old copy, tampered with before the
        # commit: the commit fails and the material is kept.
        self.prepare_all()
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        self.assertEqual(self.run_txn('swap').returncode, 0)
        (self.txn() / 'sing-box.old').write_bytes(b'bad\n')
        result = self.run_txn('commit')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Old core copy mismatch', result.stderr)
        self.assertTrue(self.txn().is_dir())
        # The previous core was never replaced by the tampered copy.
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        # Recovery cannot verify the old copy either: it fails loudly
        # and keeps the material for manual inspection.
        result = self.run_txn('recover')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Old core copy mismatch', result.stderr)
        self.assertTrue(self.txn().is_dir())
        self.assert_current(self.beta)
        self.assert_not_executed()

    def test_special_files_never_block_or_follow(self):
        # FIFOs at the official paths and at the record's temp
        # targets: every step refuses them before any tool could
        # block on one or follow it out of the tree.
        self.prepare_all()
        self.cache().unlink()
        os.mkfifo(self.cache())
        result = self.run_txn('prepare')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe cache file', result.stderr)
        self.cache().unlink()
        # A FIFO as the temp old-core copy inside a hand-made record.
        txn = self.txn()
        txn.mkdir()
        os.mkfifo(txn / 'sing-box.old')
        (txn / 'old.hash').write_text(sha(self.stable) + '\n')
        (txn / 'new.hash').write_text(sha(self.beta) + '\n')
        (txn / 'state').write_text('prepared\n')
        (txn / 'cache.had').write_text('0\n')
        result = self.run_txn('swap')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe transaction record', result.stderr)
        result = self.run_txn('rollback')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe transaction record', result.stderr)
        self.assertTrue(txn.is_dir())
        # A FIFO as the temp staging copy of the rollback.
        (txn / 'sing-box.old').unlink()
        txn.joinpath('sing-box.old').write_bytes(self.stable)
        (txn / 'cache.had').write_text('0\n')
        os.mkfifo(txn / 'sing-box.rst')
        result = self.run_txn('rollback')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe transaction record', result.stderr)
        self.assertTrue(txn.is_dir())
        self.assert_current(self.stable)
        self.assert_not_executed()

    def test_half_copied_prepare_recovers(self):
        # A crash mid-copy, before the state word: the record exists
        # but is incomplete, official data is untouched, and recover
        # clears it out without trusting the half copy.
        self.prepare_all()
        txn = self.txn()
        txn.mkdir()
        (txn / 'old.hash').write_text(sha(self.stable) + '\n')
        (txn / 'new.hash').write_text(sha(self.beta) + '\n')
        (txn / 'cache.had').write_text('1\n')
        (txn / 'cache.hash').write_text(sha(self.old_cache) + '\n')
        (txn / 'sing-box.old').write_bytes(self.stable[:20])  # half copy
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertFalse(txn.exists())
        # The same for a crash before any old copy exists at all.
        txn.mkdir()
        (txn / 'old.hash').write_text(sha(self.stable) + '\n')
        (txn / 'new.hash').write_text(sha(self.beta) + '\n')
        (txn / 'cache.had').write_text('0\n')
        (txn / 'state').write_text('prepared\n')
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertFalse(self.cache().exists())
        self.assertFalse(txn.exists())
        self.assert_not_executed()

    def test_interruptions_mid_cleanup_are_reentrant(self):
        # Committed, then the previous core already published but the
        # record not yet cleaned: recovery verifies the published
        # previous core before finishing.
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        (self.txn() / 'state').write_text('committed\n')
        import shutil
        shutil.move(str(self.txn() / 'sing-box.old'), str(self.previous()))
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.beta)
        self.assertEqual(self.previous().read_bytes(), self.stable)
        self.assertFalse(self.candidate().exists())
        self.assertFalse(self.txn().exists())
        # A different candidate staged after a committed interruption
        # is not consumed by the cleanup. The fixture is re-created
        # from scratch: the candidate above was already consumed, and
        # the running core is back to the stable one.
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        (self.txn() / 'state').write_text('committed\n')
        self.candidate().write_bytes(self.stable)
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.candidate().read_bytes(), self.stable)
        self.assertFalse(self.txn().exists())
        # But a published previous core that does not match the record
        # stops the recovery: nothing is silently trusted.
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        (self.txn() / 'state').write_text('committed\n')
        shutil.move(str(self.txn() / 'sing-box.old'), str(self.previous()))
        self.previous().write_bytes(b'not the old core\n')
        result = self.run_txn('recover')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Previous core mismatch', result.stderr)
        self.assertTrue(self.txn().is_dir())
        self.assert_not_executed()

    def test_half_prepared_staging_is_discarded(self):
        # A crash before the record is published leaves only the
        # staging directory; official data is untouched, prepare is
        # refused until recover discards it, and everything still
        # works afterwards.
        self.prepare_all()
        stage = self.staging()
        stage.mkdir()
        (stage / 'old.hash').write_text(sha(self.stable) + '\n')
        (stage / 'sing-box.old').write_bytes(self.stable[:20])  # half copy
        self.assertIn('A transaction record exists', self.run_txn('prepare').stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Discarded an unfinished', result.stdout)
        self.assertFalse(stage.exists())
        self.assertFalse(self.txn().exists())
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        # A new switch goes through normally afterwards.
        for step in ('prepare', 'swap', 'commit'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        self.assert_current(self.beta)
        # A linked staging directory is refused, never followed.
        os.symlink(self.root / 'elsewhere-stage', stage)
        result = self.run_txn('recover')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe transaction record', result.stderr)
        self.assertTrue(stage.is_symlink())
        self.assert_not_executed()

    def test_half_deleted_cleanup_is_finished(self):
        # The record is renamed into the dedicated cleanup directory
        # before it is deleted; a crash in between leaves the
        # transaction fully applied, and recover finishes the
        # deletion.
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        import shutil
        (self.txn() / 'state').write_text('committed\n')
        shutil.move(str(self.txn() / 'sing-box.old'), str(self.previous()))
        self.candidate().unlink()
        clean = self.cleanup_dir()
        shutil.move(str(self.txn()), str(clean))
        # While the leftover is there, a new switch is refused.
        self.assertIn('A transaction record exists', self.run_txn('prepare').stderr)
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Finished cleaning', result.stdout)
        self.assertFalse(clean.exists())
        self.assertFalse(self.txn().exists())
        self.assert_current(self.beta)
        self.assertEqual(self.previous().read_bytes(), self.stable)
        # The isolated old cache went with it: not reused.
        self.assertFalse(self.cache().exists())
        # A new switch works afterwards.
        self.candidate().write_bytes(self.stable)
        for step in ('prepare', 'swap', 'commit'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        self.assert_current(self.stable)
        self.assert_not_executed()

    def test_pins_reverified_before_commit_point(self):
        # A 64-hex word that is not a pinned core must never pass as
        # the old copy, even when the recorded hash happens to match
        # its content: the commit refuses it on pin grounds, before
        # the commit point, and nothing is published.
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        rogue = b'a rogue core with a recorded hash\n'
        (self.txn() / 'sing-box.old').write_bytes(rogue)
        (self.txn() / 'old.hash').write_text(sha(rogue) + '\n')
        result = self.run_txn('commit')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unknown core file.', result.stderr)
        self.assertTrue(self.txn().is_dir())
        # The tampered copy was never published as the previous core.
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        self.assert_not_executed()

    def test_rollback_refuses_unsafe_cache_target(self):
        # A directory at the cache path would swallow the isolated
        # cache (mv moves INTO it), a link would lead outside: the
        # rollback refuses them up front, keeps the record with the
        # isolated cache, and a retry afterwards completes.
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        # The original cache is isolated inside the record now.
        self.assertFalse(self.cache().exists())
        self.cache().mkdir()
        result = self.run_txn('rollback')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe cache file', result.stderr)
        # Nothing was moved into the directory, and the record - with
        # the isolated cache - is kept.
        self.assertTrue(self.cache().is_dir() and not list(self.cache().iterdir()))
        self.assertEqual((self.txn() / 'cache.db').read_bytes(), self.old_cache)
        self.assertTrue(self.txn().is_dir())
        self.assert_current(self.beta)
        # A link at the cache path is refused the same way.
        import shutil
        shutil.rmtree(self.cache())
        os.symlink(self.root / 'elsewhere-cache', self.cache())
        result = self.run_txn('rollback')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe cache file', result.stderr)
        self.assertTrue((self.txn() / 'cache.db').exists())
        self.assertTrue(self.cache().is_symlink())
        # Once the obstacle is gone the rollback completes.
        self.cache().unlink()
        result = self.run_txn('rollback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertFalse(self.txn().exists())
        # With no original cache, an unsafe new-cache path is refused
        # as well instead of being removed blind.
        self.prepare_all(cache=False)
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        self.cache().mkdir()
        result = self.run_txn('rollback')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe cache file', result.stderr)
        self.assertTrue(self.cache().is_dir())
        self.assert_not_executed()

    def test_lost_cache_marker_keeps_isolated_cache(self):
        # A record whose cache marker was lost still holds the
        # isolated cache: the rollback refuses to proceed - above all
        # it never deletes the isolated cache along with the record.
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        (self.txn() / 'cache.had').unlink()
        result = self.run_txn('recover')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Corrupt transaction record', result.stderr)
        # The material is kept for inspection, the isolated cache
        # above all.
        self.assertTrue(self.txn().is_dir())
        self.assertEqual((self.txn() / 'cache.db').read_bytes(), self.old_cache)
        self.assertFalse(self.cache().exists())
        self.assert_current(self.beta)
        # Repairing the marker lets the rollback finish.
        (self.txn() / 'cache.had').write_text('1\n')
        result = self.run_txn('rollback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertFalse(self.txn().exists())
        self.assert_not_executed()

    def test_lost_cache_marker_with_new_cache_stops_recover(self):
        # Without an original cache, a marker lost after a new cache
        # appeared during the transaction is just as inconsistent: the
        # recovery refuses to guess, keeps every file byte-for-byte,
        # and only a repaired marker lets it finish the rollback.
        self.prepare_all(cache=False)
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        self.cache().write_bytes(b'new cache\n')
        (self.txn() / 'cache.had').unlink()
        # The state of every file at the moment of the failure.
        official = (self.current(), self.previous(), self.candidate(),
                    self.saved_builtin(), self.cache())
        official_before = [p.read_bytes() for p in official]
        record = sorted(self.txn().iterdir())
        record_before = [p.read_bytes() for p in record]
        result = self.run_txn('recover')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Corrupt transaction record', result.stderr)
        self.assertIn('缓存状态记录缺失', result.stderr)
        # Nothing was touched: official data and record alike.
        self.assertEqual([p.read_bytes() for p in official], official_before)
        self.assertEqual(sorted(self.txn().iterdir()), record)
        self.assertEqual([p.read_bytes() for p in record], record_before)
        # Repairing the marker - no original cache - lets the recovery
        # finish: the old core is back, the new cache that only
        # appeared during the transaction is removed, and the record
        # is cleaned.
        (self.txn() / 'cache.had').write_text('0\n')
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertFalse(self.cache().exists())
        self.assertFalse(self.txn().exists())
        self.assertEqual(self.previous().read_bytes(), self.builtin)
        self.assertEqual(self.candidate().read_bytes(), self.beta)
        self.assert_not_executed()

    def test_cache_record_gates_every_writing_stage(self):
        # swap, commit and the committed recovery re-read the cache
        # record before any write: a missing marker stops the stage
        # with every file untouched, and repairing it continues the
        # stage; a corrupted isolated cache and a had=0 leftover in
        # the record are refused just the same.
        def reach(stage, cache=True):
            # prepare_all resets the official files only: a record
            # left by the previous subTest must be cleared first.
            import shutil
            for path in (self.txn(), self.staging(), self.cleanup_dir()):
                if path.is_symlink():
                    path.unlink()
                elif path.exists():
                    shutil.rmtree(path)
            self.prepare_all(cache=cache)
            self.assertEqual(self.run_txn('prepare').returncode, 0)
            if stage != 'swap':
                self.assertEqual(self.run_txn('swap').returncode, 0)
            if stage == 'recover':
                (self.txn() / 'state').write_text('committed\n')

        def snapshot():
            official = (self.current(), self.previous(), self.candidate(),
                        self.saved_builtin())
            record = sorted(self.txn().iterdir())
            return ([p.read_bytes() for p in official],
                    record, [p.read_bytes() for p in record])

        for stage in ('swap', 'commit', 'recover'):
            with self.subTest('missing marker ' + stage):
                reach(stage)
                (self.txn() / 'cache.had').unlink()
                before = snapshot()
                result = self.run_txn(stage)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Corrupt transaction record', result.stderr)
                self.assertIn('缓存状态记录缺失', result.stderr)
                self.assertEqual(snapshot(), before)
                # Repairing the marker lets the stage continue.
                (self.txn() / 'cache.had').write_text('1\n')
                result = self.run_txn(stage)
                self.assertEqual(result.returncode, 0, result.stderr)
                if stage == 'swap':
                    self.assertEqual(self.state(), 'swapped')
                    self.assertEqual((self.txn() / 'cache.db').read_bytes(),
                                     self.old_cache)
                else:
                    self.assertFalse(self.txn().exists())
                    self.assertFalse(self.cache().exists())
            with self.subTest('corrupted isolated cache ' + stage):
                reach(stage)
                (self.txn() / 'cache.db').write_bytes(b'corrupted\n')
                before = snapshot()
                result = self.run_txn(stage)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Old cache copy mismatch', result.stderr)
                self.assertEqual(snapshot(), before)
            with self.subTest('had zero leftover ' + stage):
                reach(stage, cache=False)
                (self.txn() / 'cache.hash').write_text(sha(b'stray') + '\n')
                result = self.run_txn(stage)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Corrupt transaction record', result.stderr)
                self.assertTrue(self.txn().is_dir())
                # A stray isolated cache is refused just the same.
                (self.txn() / 'cache.hash').unlink()
                (self.txn() / 'cache.db').write_bytes(b'stray\n')
                result = self.run_txn(stage)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Corrupt transaction record', result.stderr)
                self.assertTrue(self.txn().is_dir())
        self.assert_not_executed()

    def test_zero_marker_with_leftover_hash_stops_rollback(self):
        # An already-restored cache re-entering the rollback with the
        # marker wrongly rewritten to 0 - while the record still holds
        # its cache hash - contradicts itself: the rollback refuses
        # instead of deleting the restored original, and repairing
        # the marker lets it finish.
        import shutil
        self.prepare_all()
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        # The isolated cache is back in place, the marker wrongly 0.
        shutil.move(str(self.txn() / 'cache.db'), str(self.cache()))
        (self.txn() / 'cache.had').write_text('0\n')
        result = self.run_txn('recover')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Corrupt transaction record', result.stderr)
        # The restored original and the record are kept.
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertEqual((self.txn() / 'cache.hash').read_text(),
                         sha(self.old_cache) + '\n')
        self.assertEqual(self.state(), 'swapped')
        self.assert_current(self.beta)
        # Repairing the marker lets the recovery finish normally.
        (self.txn() / 'cache.had').write_text('1\n')
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        self.assertFalse(self.txn().exists())
        self.assert_not_executed()

    def test_record_writes_refuse_staged_links(self):
        # The atomic record write stages into a fixed temp name: a
        # link or special file already sitting there is refused, so
        # the redirection never follows it out of the record.
        self.prepare_all()
        self.assertEqual(self.run_txn('prepare').returncode, 0)
        os.symlink(self.root / 'elsewhere-state', self.txn() / 'state.txn-new')
        result = self.run_txn('swap')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe transaction record', result.stderr)
        self.assertEqual(self.state(), 'prepared')
        # The link was neither followed nor clobbered.
        self.assertTrue((self.txn() / 'state.txn-new').is_symlink())
        self.assertFalse((self.root / 'elsewhere-state').exists())
        # The interrupted swap is rolled back cleanly, and a full
        # switch afterwards completes.
        (self.txn() / 'state.txn-new').unlink()
        result = self.run_txn('recover')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current(self.stable)
        self.assertEqual(self.cache().read_bytes(), self.old_cache)
        for step in ('prepare', 'swap'):
            self.assertEqual(self.run_txn(step).returncode, 0)
        self.assertEqual(self.state(), 'swapped')
        # A FIFO at the staged name is refused the same way, before
        # any tool could block on it.
        os.mkfifo(self.txn() / 'state.txn-new')
        result = self.run_txn('commit')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe transaction record', result.stderr)
        self.assertEqual(self.state(), 'swapped')
        (self.txn() / 'state.txn-new').unlink()
        self.assertEqual(self.run_txn('commit').returncode, 0)
        self.assertFalse(self.txn().exists())
        self.assert_not_executed()

    def test_unsafe_transaction_records(self):
        self.prepare_all()
        # A linked record is refused by both prepare and recover.
        os.symlink(self.root / 'elsewhere-txn', self.txn())
        self.assertIn('A transaction record exists', self.run_txn('prepare').stderr)
        self.assertIn('Unsafe transaction record', self.run_txn('recover').stderr)
        self.assertTrue(self.txn().is_symlink())
        # An empty record directory has no usable data: recovery fails
        # loudly and keeps it for manual inspection.
        self.txn().unlink()
        self.txn().mkdir()
        self.assertIn('A transaction record exists', self.run_txn('prepare').stderr)
        result = self.run_txn('recover')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe transaction record', result.stderr)
        self.assertTrue(self.txn().is_dir())
        self.assert_current(self.stable)
        self.assertEqual(self.candidate().read_bytes(), self.beta)

    def test_apply_stopped_transaction_flow(self):
        for mode in ('success', 'swapfail', 'verifyfail'):
            with self.subTest(mode=mode):
                self.prepare_all()
                result = subprocess.run(
                    ['/system/bin/sh', str(self.run_apply(mode))],
                    env={'PATH': '/system/bin'}, capture_output=True,
                    text=True, timeout=20)
                self.assertIn('caller-alive', result.stdout)
                if mode == 'success':
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assert_current(self.beta)
                    self.assertEqual(self.previous().read_bytes(), self.stable)
                    self.assertFalse(self.txn().exists())
                    self.assertFalse(self.cache().exists())
                elif mode == 'swapfail':
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn('caught', result.stdout)
                    self.assert_current(self.stable)
                    self.assertEqual(self.cache().read_bytes(), self.old_cache)
                    self.assertFalse(self.txn().exists())
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assert_current(self.beta)
                    self.assertTrue(self.txn().is_dir())
                    self.assertEqual((self.txn() / 'cache.db').read_bytes(),
                                     self.old_cache)
                self.assert_not_executed()

        self.prepare_all()
        result = subprocess.run(
            ['/system/bin/sh', str(self.run_apply('success', 'on'))],
            env={'PATH': '/system/bin'}, capture_output=True,
            text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('caught', result.stdout)
        self.assert_current(self.stable)
        self.assertTrue(self.txn().is_dir())

    def running_driver(self, mode='success'):
        """The running-switch fixture: real transaction functions from
        the rendered library, stubbed switch steps, and a stop marker
        that records whether a stop request was ever made. The
        prepare-failure modes wrap the real prepare after renaming it
        in the rendered copy, exactly like run_apply: clean fails
        before anything is written, fail lets the real prepare finish
        - record published, old cache isolated - before failing, and
        corrupt additionally corrupts the published record; their
        restore stub behaves like success, so the one restart is
        judged on its own. The restore stub accepts exactly the
        single-argument off and on and the two-argument on candidate
        - anything else is refused - and records every accepted
        call's full arguments: on candidate, the checked start of
        the new core, succeeds only in the success mode, while the
        single-argument on, the checked restart of the old core,
        always succeeds."""
        service = ROOT / 'studio-core-service.sh'
        stopmark = self.root / 'stop.requested'
        stopmark.unlink(missing_ok=True)
        (self.root / 'restore.log').unlink(missing_ok=True)
        prepare_wrap = ''
        if mode in ('prepareclean', 'preparefail', 'preparecorrupt'):
            text = self.lib_path.read_text()
            text = text.replace('txn_prepare() {', 'txn_prepare_real() {', 1)
            self.lib_path.write_text(text)
            prepare_wrap = {
                'prepareclean': 'txn_prepare() { txn_fail '
                                '"simulated prepare failure"; }\n',
                'preparefail': 'txn_prepare() { txn_prepare_real; '
                               'txn_fail "simulated prepare failure"; }\n',
                'preparecorrupt': 'txn_prepare() { txn_prepare_real; '
                                  'printf \'%s\\n\' \'../../etc\' '
                                  '> "$R/.core-txn/old.hash"; '
                                  'txn_fail "simulated prepare failure"; }\n',
            }[mode]
            mode = 'success'
        driver = self.root / 'running-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\nset -eu\nBASE=%s\nR=$BASE/runtime\n' % self.base +
            '. %s\n. %s\n' % (self.lib_path, service) +
            prepare_wrap +
            'core_switch_preflight() { core_switch_was=on; supervisor=101; core=202; }\n'
            'core_switch_request_stop() { : > "%s"; [ "$1 $2" = "101 202" ]; }\n'
            'core_switch_wait_stopped() { :; }\n'
            'RESTORE_LOG=%s/restore.log\n'
            'core_switch_restore_checked() { '
            'if [ "$#" = 2 ] && [ "$1" = on ] && [ "$2" = candidate ]; then '
            'echo "on candidate" >> "$RESTORE_LOG"; '
            '[ "%s" = success ] || return 1; return 0; fi; '
            'if [ "$#" = 1 ]; then case "$1" in '
            'off) echo off >> "$RESTORE_LOG"; off_n=$((${off_n:-0}+1)); '
            'if [ "%s" = notstopped ] && [ "$off_n" -ge 2 ]; then return 1; fi; '
            'return 0;; '
            'on) echo on >> "$RESTORE_LOG"; return 0;; '
            'esac; fi; return 1; }\n' % (stopmark, self.root, mode, mode) +
            'if core_switch_apply_running extra; then echo unexpected; '
            'else echo caught; fi\n'
            'if core_switch_apply_running; then echo success; else echo failed; fi\n'
            'echo alive\n')
        return driver, stopmark

    def test_apply_running_transaction_flow(self):
        for mode in ('success', 'startfail', 'notstopped'):
            with self.subTest(mode=mode):
                self.prepare_all()
                driver, stopmark = self.running_driver(mode)
                result = subprocess.run(
                    ['/system/bin/sh', str(driver)], env={'PATH': '/system/bin'},
                    capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('alive', result.stdout)
                self.assertIn('caught', result.stdout)
                self.assertNotIn('unexpected', result.stdout)
                # A stop was requested on every one of these paths.
                self.assertTrue(stopmark.is_file())
                expected = {'success': 'off\non candidate\n',
                            'startfail': 'off\non candidate\noff\non\n',
                            'notstopped': 'off\non candidate\noff\n'}[mode]
                self.assertEqual((self.root / 'restore.log').read_text(), expected)
                if mode == 'success':
                    self.assertIn('success', result.stdout)
                    self.assert_current(self.beta)
                    self.assertFalse(self.txn().exists())
                elif mode == 'startfail':
                    self.assertIn('failed', result.stdout)
                    self.assertIn('previous service restored', result.stderr)
                    self.assert_current(self.stable)
                    self.assertEqual(self.cache().read_bytes(), self.old_cache)
                    self.assertFalse(self.txn().exists())
                else:
                    self.assertIn('failed', result.stdout)
                    self.assert_current(self.beta)
                    self.assertTrue(self.txn().is_dir())
                    self.assertEqual((self.txn() / 'cache.db').read_bytes(),
                                     self.old_cache)

    def test_apply_running_prepare_failure_recovers_service(self):
        # A prepare failure after the confirmed stop must not leave
        # the original-on service stopped: the stopped state is
        # re-confirmed, the current core re-checked against the
        # pre-check hash, and only what this prepare could have left
        # is recovered through txn_recover - after which exactly one
        # checked restart runs and the switch still fails, the error
        # alone saying whether the previous service came back. A
        # record the recovery refuses is kept as it stands, and
        # nothing is ever started for it.
        for mode in ('prepareclean', 'preparefail', 'preparecorrupt'):
            with self.subTest(mode=mode):
                self.prepare_all()
                driver, stopmark = self.running_driver(mode)
                result = subprocess.run(
                    ['/system/bin/sh', str(driver)], env={'PATH': '/system/bin'},
                    capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('alive', result.stdout)
                self.assertIn('caught', result.stdout)
                self.assertNotIn('unexpected', result.stdout)
                self.assertIn('failed', result.stdout)
                self.assertNotIn('success', result.stdout)
                # The stop was requested before the prepare failed.
                self.assertTrue(stopmark.is_file())
                # The original core is untouched by every path.
                self.assert_current(self.stable)
                if mode == 'preparecorrupt':
                    # The corrupted record is refused by the recovery:
                    # no restart is ever attempted, and every material
                    # is kept exactly as it stands.
                    self.assertEqual(
                        (self.root / 'restore.log').read_text(), 'off\noff\n')
                    self.assertIn('Corrupt transaction record', result.stderr)
                    self.assertIn(
                        'recovery failed and recovery material retained',
                        result.stderr)
                    self.assertNotIn('previous service', result.stderr)
                    self.assertTrue(self.txn().is_dir())
                    self.assertEqual((self.txn() / 'old.hash').read_text(),
                                     '../../etc\n')
                    # The isolated original cache is kept in the record.
                    self.assertFalse(self.cache().exists())
                    self.assertEqual((self.txn() / 'cache.db').read_bytes(),
                                     self.old_cache)
                    self.assertFalse(self.staging().exists())
                    self.assertFalse(self.cleanup_dir().exists())
                    self.assertEqual(self.candidate().read_bytes(), self.beta)
                    self.assertEqual(self.previous().read_bytes(), self.builtin)
                else:
                    # The recovery returns the original state, exactly
                    # one restart runs, and the switch still fails.
                    self.assertEqual(
                        (self.root / 'restore.log').read_text(),
                        'off\noff\non\n')
                    self.assertIn('previous service restored', result.stderr)
                    self.assertEqual(self.cache().read_bytes(), self.old_cache)
                    self.assertFalse(self.txn().exists())
                    self.assertFalse(self.staging().exists())
                    self.assertFalse(self.cleanup_dir().exists())
                    self.assertEqual(self.candidate().read_bytes(), self.beta)
                    self.assertEqual(self.previous().read_bytes(), self.builtin)
                    if mode == 'prepareclean':
                        self.assertIn('No core transaction to recover',
                                      result.stdout)
                    else:
                        self.assertIn('Rolled back core transaction',
                                      result.stdout)
                self.assert_not_executed()

    def test_apply_running_precheck_refuses_without_stop(self):
        # The read-only transaction pre-check inside apply_running: a
        # missing, untrusted or linked builtin baseline, a same-version
        # candidate, or any existing transaction record - a broken link
        # included - is refused before any stop request. The stop
        # marker proves the refusal, and the official files are left
        # exactly as they were.
        def refusal(mutate, message):
            # prepare_all resets the official files only: a record left
            # by the previous subTest must be cleared first - and a
            # cache directory, which prepare_all cannot unlink.
            import shutil
            for path in (self.txn(), self.staging(), self.cleanup_dir(),
                         self.cache()):
                if path.is_symlink() or path.is_file():
                    path.unlink()
                elif path.exists():
                    shutil.rmtree(path)
            self.prepare_all()
            driver, stopmark = self.running_driver('success')
            mutate()
            result = subprocess.run(
                ['/system/bin/sh', str(driver)], env={'PATH': '/system/bin'},
                capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('alive', result.stdout)
            self.assertIn('caught', result.stdout)
            self.assertNotIn('unexpected', result.stdout)
            self.assertIn('failed', result.stdout)
            self.assertNotIn('success', result.stdout)
            self.assertIn(message, result.stderr)
            # No stop request, and nothing was restored either.
            self.assertFalse(stopmark.exists(), 'a stop request was made')
            self.assertFalse((self.root / 'restore.log').exists())
            self.assert_current(self.stable)
            self.assert_not_executed()

        with self.subTest('missing builtin baseline'):
            refusal(lambda: self.saved_builtin().unlink(),
                    'No builtin baseline.')
            self.assertFalse(self.txn().exists())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('untrusted builtin baseline'):
            refusal(lambda: self.saved_builtin().write_bytes(b'not the builtin\n'),
                    'Untrusted builtin baseline.')
            self.assertFalse(self.txn().exists())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('linked builtin baseline'):
            def linked_builtin():
                self.saved_builtin().unlink()
                os.symlink(self.base / 'bin' / 'elsewhere', self.saved_builtin())
            refusal(linked_builtin, 'Unsafe builtin baseline.')
            self.assertFalse(self.txn().exists())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('linked previous core'):
            def linked_previous():
                self.previous().unlink()
                os.symlink(self.base / 'bin' / 'elsewhere', self.previous())
            refusal(linked_previous, 'Unsafe previous core.')
            self.assertTrue(self.previous().is_symlink())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('cache directory'):
            refusal(lambda: (self.cache().unlink(),
                             self.cache().mkdir()),
                    'Unsafe cache file.')
            self.assertTrue(self.cache().is_dir())
            self.assertEqual(self.previous().read_bytes(), self.builtin)
        with self.subTest('same version candidate'):
            refusal(lambda: self.candidate().write_bytes(self.stable),
                    'Same core version.')
            self.assertFalse(self.txn().exists())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('missing staged candidate'):
            refusal(lambda: self.candidate().unlink(),
                    'No staged core candidate.')
            self.assertFalse(self.txn().exists())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('untrusted candidate content'):
            refusal(lambda: self.candidate().write_bytes(b'unrelated core\n'),
                    'Unknown core file.')
            self.assertFalse(self.txn().exists())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('existing transaction record'):
            def prepared():
                self.assertEqual(self.run_txn('prepare').returncode, 0)
            refusal(prepared, 'A transaction record exists')
            self.assertTrue(self.txn().is_dir())
            # The isolated old cache is kept exactly as the record
            # holds it; nothing was rolled back or stopped for it.
            self.assertFalse(self.cache().exists())
            self.assertEqual((self.txn() / 'cache.db').read_bytes(),
                             self.old_cache)
        with self.subTest('broken record link'):
            refusal(lambda: os.symlink(self.base / 'bin' / 'elsewhere',
                                        self.txn()),
                    'A transaction record exists')
            self.assertTrue(self.txn().is_symlink())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('staging leftover'):
            refusal(lambda: self.staging().mkdir(),
                    'A transaction record exists')
            self.assertTrue(self.staging().is_dir())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)
        with self.subTest('cleanup leftover'):
            refusal(lambda: self.cleanup_dir().mkdir(),
                    'A transaction record exists')
            self.assertTrue(self.cleanup_dir().is_dir())
            self.assertEqual(self.cache().read_bytes(), self.old_cache)


if __name__ == '__main__':
    unittest.main()

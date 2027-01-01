"""Isolated tests for studio-core.sh: the catalog backend.

Everything runs inside a temporary directory without network access and
without touching device data. The production script itself is copied into
a private scripts/ directory next to an isolated lifecycle.sh stub, and
only that copy is modified: the pinned constants and the curl path are
re-pointed at small local fixtures so the exact production code path
(size, hash, member and identity checks) is exercised. No environment
variable can influence the production script; that is asserted separately
against a verbatim copy.
"""
import fcntl
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'studio-core.sh'
BETA = '1.15.0-beta.6-reF1nd.1'
STABLE = '1.14.11-reF1nd'
BUILTIN = '1.15.0-alpha.11-reF1nd'
URL = ('https://github.com/reF1nd/sing-box-releases/releases/download/'
       'v{0}/sing-box-{0}-android-arm64.tar.gz')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fake_core(version, platform='android/arm64',
              tags='with_gvisor,with_ebpf,with_clash_api,with_quic', check_rc=0,
              env_guard=False):
    """A tiny executable standing in for the sing-box binary.

    With env_guard set, any invocation outside the clean fixed environment
    (PATH=/system/bin, no canary variable) fails loudly.
    """
    guard = ''
    if env_guard:
        guard = ('case "$PATH" in /system/bin) ;; *) exit 9 ;; esac\n'
                '[ -z "${STUDIO_ENV_CANARY:-}" ] || exit 9\n')
    return ('#!/system/bin/sh\n'
            'case "$1" in version) %s'
            'printf \'sing-box version %s\\n\\n'
            'Environment: go1.99 %s\\n'
            'Tags: %s\\n\' \'%s\' ;;\n'
            'check) %s'
            'exit %d ;;\n'
            '*) exit 1 ;; esac\n'
            % (guard, version, platform, tags, version, guard, check_rc)).encode()


def tarball(version, binary):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
        info = tarfile.TarInfo(f'sing-box-{version}-android-arm64/sing-box')
        info.size = len(binary)
        info.mode = 0o700
        archive.addfile(info, io.BytesIO(binary))
    return buffer.getvalue()


class StudioCore(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.base = self.root / 'data'
        (self.base / 'bin').mkdir(parents=True)
        (self.base / 'runtime').mkdir()
        self.module = self.root / 'module'
        self.module.mkdir()
        # Isolated lifecycle stub: the only source of BASE/R/MOD for the copy,
        # plus the module-state gate (allowed) the apply entry requires.
        (self.root / 'scripts').mkdir()
        (self.root / 'scripts' / 'lifecycle.sh').write_text(
            '#!/system/bin/sh\nBASE=%s\nR=$BASE/runtime\nMOD=%s\n'
            'allowed() { [ ! -e "$R/not-allowed" ]; }\n' % (self.base, self.module))
        # The curl stand-in records its invocation and serves a fixture, so
        # no test ever reaches the network.
        self.calls = self.root / 'curl.calls'
        self.payload = self.root / 'payload.bin'
        stub = self.root / 'curl'
        stub.write_text('#!/system/bin/sh\n'
                        'printf \'%s\\n\' "$*" >> "${0%/*}/curl.calls"\n'
                        'out= url=\n'
                        'while [ "$#" -gt 0 ]; do\n'
                        '  [ "$1" = -o ] && out=$2\n'
                        '  case "$1" in http*) url=$1 ;; esac\n'
                        '  shift\n'
                        'done\n'
                        '[ -n "$out" ] && [ -n "$url" ] || exit 2\n'
                        'cp "${0%/*}/payload.bin" "$out"\n')
        stub.chmod(0o700)
        self.calls.write_text('')
        self.bin_beta = fake_core(BETA)
        self.bin_stable = fake_core(STABLE)
        self.tar_beta = tarball(BETA, self.bin_beta)
        self.tar_stable = tarball(STABLE, self.bin_stable)
        self.serve(self.tar_beta)

    # -- isolated copies of the production script --------------------------
    def render(self, pins=(), curl=None):
        """Copy the production script; only the copy is ever modified."""
        text = SCRIPT.read_text()
        for name, value in pins:
            text, count = re.subn(r'(?m)^%s=.*$' % name, '%s=%s' % (name, value), text)
            self.assertEqual(count, 1, name)
        if curl:
            self.assertIn('/system/bin/curl', text)
            text = text.replace('/system/bin/curl', str(curl))
        path = self.root / 'scripts' / 'studio-core.sh'
        path.write_text(text)
        path.chmod(0o700)
        return path

    def default_pins(self):
        return (('BUILTIN_VERSION', BUILTIN),
                ('BUILTIN_SHA256', sha(fake_core(BUILTIN))),
                ('BUILTIN_BIN_SIZE', len(fake_core(BUILTIN))),
                ('BETA_VERSION', BETA),
                ('BETA_TAR_SIZE', len(self.tar_beta)),
                ('BETA_TAR_SHA256', sha(self.tar_beta)),
                ('BETA_BIN_SIZE', len(self.bin_beta)),
                ('BETA_BIN_SHA256', sha(self.bin_beta)),
                ('STABLE_VERSION', STABLE),
                ('STABLE_TAR_SIZE', len(self.tar_stable)),
                ('STABLE_TAR_SHA256', sha(self.tar_stable)),
                ('STABLE_BIN_SIZE', len(self.bin_stable)),
                ('STABLE_BIN_SHA256', sha(self.bin_stable)))

    def serve(self, data):
        self.payload.write_bytes(data)

    def env(self, **extra):
        values = {k: v for k, v in os.environ.items() if not k.startswith('SH_SINGBOX')}
        values.update(extra)
        return values

    def run_core(self, script, *args, env=None):
        # A refusal must be immediate: any hang (e.g. a blocking open)
        # exceeds the timeout and fails the test instead of stalling it.
        return subprocess.run(['/system/bin/sh', str(script), *args],
                               env=env or self.env(), capture_output=True,
                               text=True, timeout=20)

    def candidate(self):
        return self.base / 'bin' / '.studio-candidate'

    def builtin_src(self):
        return self.base / 'bin' / '.studio-builtin'

    def previous_src(self):
        return self.base / 'bin' / '.studio-previous'

    # -- success ----------------------------------------------------------
    def test_download_stages_candidate(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        result = self.run_core(script, 'download', 'beta')
        self.assertEqual(result.returncode, 0, result.stderr)
        candidate = self.candidate()
        self.assertTrue(candidate.is_file() and not candidate.is_symlink())
        self.assertEqual(candidate.read_bytes(), self.bin_beta)
        self.assertEqual(candidate.stat().st_mode & 0o700, 0o700)
        # Only the pinned URL is requested, through a restricted curl.
        argv = self.calls.read_text().splitlines()
        self.assertEqual(len(argv), 1)
        tokens = argv[0].split()
        self.assertEqual(tokens[-1], URL.format(BETA))
        for flag in ('-q', '-fsSL', '--proto', '--proto-redir', '--max-filesize',
                     '--connect-timeout', '--max-time'):
            self.assertIn(flag, tokens)
        self.assertEqual(tokens.count('=https'), 2)
        # The staging directory is gone.
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_status_reports_channels_and_candidate(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        (self.base / 'bin' / 'sing-box').write_bytes(fake_core(BUILTIN))
        self.serve(self.tar_stable)
        self.assertEqual(self.run_core(script, 'download', 'stable').returncode, 0)
        report = json.loads(self.run_core(script, 'status').stdout)
        self.assertEqual(report['module'], str(self.module))
        self.assertEqual(report['current']['channel'], 'builtin')
        self.assertEqual(report['current']['version'], BUILTIN)
        self.assertEqual(report['candidate']['channel'], 'stable')
        self.assertEqual(report['candidate']['version'], STABLE)
        # The fixed offline catalog is declared as such, with its order.
        self.assertEqual(report['catalog'], {'fixed': True, 'online': False,
                                            'order': ['stable', 'builtin', 'beta']})
        self.assertEqual([c['channel'] for c in report['available']], ['beta', 'stable'])
        self.assertEqual(report['available'][0]['tarSize'], len(self.tar_beta))
        # current builtin > available stable: a downgrade; the staged
        # stable candidate sits the same way relative to the current core.
        self.assertEqual(report['available'][0]['relation'], 'upgrade')
        self.assertEqual(report['available'][1]['relation'], 'downgrade')
        self.assertEqual(report['candidate']['relation'], 'downgrade')
        self.assertIsNone(report['previous'])
        self.assertIsNone(report['builtin']['saved'])
        self.assertEqual(report['builtin']['catalog'],
                         {'channel': 'builtin', 'version': BUILTIN,
                          'sha256': sha(fake_core(BUILTIN))})

    def test_status_identifies_unknown_core_and_no_candidate(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        (self.base / 'bin' / 'sing-box').write_bytes(b'not a sing-box')
        report = json.loads(self.run_core(script, 'status').stdout)
        self.assertEqual(report['current']['channel'], 'unknown')
        self.assertIsNone(report['current']['version'])
        self.assertIsNone(report['candidate'])
        self.assertIsNone(report['previous'])
        self.assertIsNone(report['builtin']['saved'])
        # Unknown current: relations stay unknown, nothing is guessed.
        for entry in report['available']:
            self.assertEqual(entry['relation'], 'unknown')
        # status stays offline: the curl stand-in is never invoked.
        self.assertEqual(self.calls.read_text(), '')

    def test_status_relations_by_current(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        relations = {'stable': {'beta': 'upgrade', 'stable': 'same'},
                     'builtin': {'beta': 'upgrade', 'stable': 'downgrade'},
                     'beta': {'beta': 'same', 'stable': 'downgrade'}}
        for current in ('stable', 'builtin', 'beta'):
            with self.subTest(current):
                (self.base / 'bin' / 'sing-box').write_bytes(
                    fake_core({'stable': STABLE, 'builtin': BUILTIN, 'beta': BETA}[current]))
                report = json.loads(self.run_core(script, 'status').stdout)
                self.assertEqual(report['current']['channel'], current)
                for entry in report['available']:
                    self.assertEqual(entry['relation'], relations[current][entry['channel']])
        # A missing current leaves every relation unknown as well.
        (self.base / 'bin' / 'sing-box').unlink()
        report = json.loads(self.run_core(script, 'status').stdout)
        self.assertIsNone(report['current'])
        for entry in report['available']:
            self.assertEqual(entry['relation'], 'unknown')

    def test_status_candidate_and_saved_relations(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        combos = ((BETA, BUILTIN, 'upgrade'), (STABLE, BETA, 'downgrade'),
                  (BUILTIN, BUILTIN, 'same'))
        for candidate, current, expected in combos:
            with self.subTest(expected):
                (self.base / 'bin' / 'sing-box').write_bytes(fake_core(current))
                self.candidate().write_bytes(fake_core(candidate))
                report = json.loads(self.run_core(script, 'status').stdout)
                self.assertEqual(report['candidate']['relation'], expected)
                self.candidate().unlink()
                (self.base / 'bin' / 'sing-box').unlink()
        # An unrecognized candidate keeps its identification but stays
        # unknown in relation; it is never executed to find out more.
        (self.base / 'bin' / 'sing-box').write_bytes(fake_core(BUILTIN))
        self.candidate().write_bytes(b'not a sing-box')
        report = json.loads(self.run_core(script, 'status').stdout)
        self.assertEqual(report['candidate']['channel'], 'unknown')
        self.assertEqual(report['candidate']['relation'], 'unknown')

    def test_status_identifies_previous_and_saved_builtin(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        (self.base / 'bin' / 'sing-box').write_bytes(fake_core(BETA))
        (self.base / 'bin' / '.studio-previous').write_bytes(fake_core(STABLE))
        (self.base / 'bin' / '.studio-builtin').write_bytes(fake_core(BUILTIN))
        report = json.loads(self.run_core(script, 'status').stdout)
        self.assertEqual(report['previous'], {'channel': 'stable', 'version': STABLE,
                                               'sha256': sha(self.bin_stable)})
        # The actually saved builtin snapshot is identified by its own
        # hash, independently of the catalog's declared builtin version.
        self.assertEqual(report['builtin']['saved'],
                         {'channel': 'builtin', 'version': BUILTIN,
                          'sha256': sha(fake_core(BUILTIN))})
        # And a different snapshot there is never assumed to be builtin.
        (self.base / 'bin' / '.studio-builtin').write_bytes(b'not a sing-box')
        report = json.loads(self.run_core(script, 'status').stdout)
        self.assertEqual(report['builtin']['saved']['channel'], 'unknown')
        # status never executes anything to tell the difference.
        self.assertEqual(self.calls.read_text(), '')

    def test_status_refuses_unsafe_state_files(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        for name in ('sing-box', '.studio-candidate', '.studio-previous', '.studio-builtin'):
            path = self.base / 'bin' / name
            with self.subTest(name + ':symlink'):
                path.symlink_to(self.base / 'bin' / '.elsewhere')
                result = self.run_core(script, 'status')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Unsafe core file', result.stderr)
                path.unlink()
            with self.subTest(name + ':dangling'):
                os.symlink(self.base / 'bin' / '.nowhere', path)
                result = self.run_core(script, 'status')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Unsafe core file', result.stderr)
                path.unlink()
            with self.subTest(name + ':directory'):
                path.mkdir()
                result = self.run_core(script, 'status')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Unsafe core file', result.stderr)
                path.rmdir()
        # status stays offline throughout.
        self.assertEqual(self.calls.read_text(), '')

    # -- tamper and identity rejection -------------------------------------
    def test_tampered_tarball_rejected_and_candidate_kept(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        self.serve(self.tar_stable)
        self.assertEqual(self.run_core(script, 'download', 'stable').returncode, 0)
        before = self.candidate().read_bytes()
        # One flipped bit inside the inner binary keeps its size.
        flipped = bytearray(self.bin_stable)
        flipped[len(flipped) // 2] ^= 1
        flipped = bytes(flipped)
        forged = tarball(STABLE, flipped)
        self.serve(forged)
        # Both tarball pins are recomputed for the forged fixture, so the
        # rejection must come from the inner, second hash check.
        forged_script = self.render(
            self.default_pins() + (('STABLE_TAR_SHA256', sha(forged)),
                                   ('STABLE_TAR_SIZE', len(forged))),
            curl=self.root / 'curl')
        result = self.run_core(forged_script, 'download', 'stable')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Core hash mismatch', result.stderr)
        self.assertEqual(self.candidate().read_bytes(), before)

    def test_corrupt_archive_rejected(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        self.serve(self.tar_beta + b'junk')
        result = self.run_core(script, 'download', 'beta')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.candidate().exists())

    def identity_case(self, binary, expected_error):
        forged = tarball(BETA, binary)
        self.serve(forged)
        pins = self.default_pins() + (
            ('BETA_TAR_SHA256', sha(forged)), ('BETA_TAR_SIZE', len(forged)),
            ('BETA_BIN_SHA256', sha(binary)), ('BETA_BIN_SIZE', len(binary)))
        script = self.render(pins, curl=self.root / 'curl')
        result = self.run_core(script, 'download', 'beta')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(expected_error, result.stderr)
        self.assertFalse(self.candidate().exists())

    def test_wrong_identity_rejected(self):
        # Any other version string breaks the exact full-line match.
        self.identity_case(fake_core('9.9.9-evil'), 'Unexpected core version')

    def test_wrong_platform_rejected(self):
        self.identity_case(fake_core(BETA, platform='linux/amd64'), 'Unexpected core platform')

    def test_wrong_tags_rejected(self):
        # Near-miss tag tokens must not satisfy the exact-match checks.
        self.identity_case(
            fake_core(BETA, tags='with_ebpf2,with_clash_api_x,with_quic'), 'Core lacks')

    def test_download_failure_keeps_old_candidate(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        self.serve(self.tar_stable)
        self.assertEqual(self.run_core(script, 'download', 'stable').returncode, 0)
        before = self.candidate().read_bytes()
        self.serve(b'')
        result = self.run_core(script, 'download', 'beta')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.candidate().read_bytes(), before)

    # -- locks, markers and unsafe paths -------------------------------------
    def test_concurrent_download_rejected(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        lock = open(self.base / 'runtime' / '.core-update.lock', 'w')
        self.addCleanup(lock.close)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = self.run_core(script, 'download', 'beta')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('already in progress', result.stderr)

    def test_installation_lock_rejected(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        held = os.open(self.base, os.O_RDONLY)
        self.addCleanup(lambda: os.close(held))
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = self.run_core(script, 'download', 'beta')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('installation', result.stderr)

    # -- the core-update lock itself must be openable without blocking ------
    def lock_fixture(self, make):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        self.serve(self.tar_stable)
        self.assertEqual(self.run_core(script, 'download', 'stable').returncode, 0)
        before = self.candidate().read_bytes()
        calls_before = len(self.calls.read_text().splitlines())
        lock = self.base / 'runtime' / '.core-update.lock'
        lock.unlink()  # created by the successful download above
        make(lock)

        def remove():
            if lock.is_symlink() or lock.is_fifo():
                lock.unlink()
            elif lock.is_dir():
                lock.rmdir()
        self.addCleanup(remove)
        for args in (['status'], ['download', 'beta']):
            with self.subTest(args):
                # The refusal must be immediate: a blocking open would hang
                # past the run timeout instead of failing fast.
                result = self.run_core(script, *args)
                self.assertNotEqual(result.returncode, 0, args)
                self.assertIn('Unsafe core-update lock path', result.stderr)
        # No download was attempted and the old candidate is untouched.
        self.assertEqual(len(self.calls.read_text().splitlines()), calls_before)
        self.assertEqual(self.candidate().read_bytes(), before)

    def test_fifo_core_update_lock_fails_fast(self):
        self.lock_fixture(lambda lock: os.mkfifo(lock))

    def test_directory_core_update_lock_rejected(self):
        self.lock_fixture(lambda lock: lock.mkdir())

    def test_dangling_core_update_lock_rejected(self):
        self.lock_fixture(
            lambda lock: os.symlink(self.root / 'nowhere', lock))

    def refuse_both(self, script, message, prepare):
        """A refusal must hit status and download alike, by message."""
        prepare()
        for args in (['status'], ['download', 'beta']):
            result = self.run_core(script, *args)
            self.assertNotEqual(result.returncode, 0, args)
            self.assertIn(message, result.stderr)

    def test_install_journal_rejected(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        self.refuse_both(script, 'An installation is in progress',
                         lambda: (self.root / 'data.install-lock').mkdir())
        # A dangling link counts as an installation marker too.
        (self.root / 'data.install-lock').rmdir()
        self.refuse_both(script, 'An installation is in progress',
                         lambda: os.symlink(self.root / 'nowhere',
                                            self.root / 'data.install-lock'))

    def test_hot_install_marker_rejected(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        self.refuse_both(script, 'Module activation is in progress',
                         lambda: (self.module / '.hot-install-ready').write_text('x'))

    def test_symlinked_paths_rejected(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        for path in (self.base, self.base / 'runtime', self.base / 'bin'):
            real = self.root / 'real'
            path.rename(real)
            os.symlink(real, path)
            try:
                for args in (['status'], ['download', 'beta']):
                    result = self.run_core(script, *args)
                    self.assertNotEqual(result.returncode, 0, (path, args))
                    self.assertIn('Unsafe Studio path', result.stderr)
            finally:
                path.unlink()
                real.rename(path)

    def test_unsafe_candidate_rejected(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        # A linked candidate is refused by both commands...
        os.symlink(self.base / 'bin' / 'sing-box', self.candidate())
        for args, message in ((['status'], 'Unsafe core file'),
                              (['download', 'beta'], 'Unsafe core candidate')):
            result = self.run_core(script, *args)
            self.assertNotEqual(result.returncode, 0, args)
            self.assertIn(message, result.stderr)
        self.assertTrue(self.candidate().is_symlink())
        # ...and so is a directory in its place.
        self.candidate().unlink()
        self.candidate().mkdir()
        self.assertIn('Unsafe core file', self.run_core(script, 'status').stderr)
        self.assertIn('Unsafe core candidate',
                      self.run_core(script, 'download', 'beta').stderr)
        # A regular candidate survives every refusal untouched.
        self.candidate().rmdir()
        self.serve(self.tar_stable)
        self.assertEqual(self.run_core(script, 'download', 'stable').returncode, 0)
        before = self.candidate().read_bytes()
        self.serve(b'')
        self.run_core(script, 'download', 'beta')
        self.assertEqual(self.candidate().read_bytes(), before)

    def test_unknown_arguments(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        for args in ([], ['bogus'], ['download'], ['download', 'alpha'],
                     ['status', 'extra'], ['download', 'beta', 'x']):
            with self.subTest(args):
                self.assertEqual(self.run_core(script, *args).returncode, 2)
        self.assertFalse(self.candidate().exists())

    # -- strict offline candidate check (K04) --------------------------------
    def mock_scripts(self, build_rc=0,
                     build_line='Candidate checked; dry run, runtime/config.json unchanged; provider source: user'):
        """Isolated stand-ins for the packed module scripts. They record how
        they were invoked and run the candidate binary themselves, so the
        tests can prove which binary actually performed the check."""
        scripts = self.base / 'scripts'
        scripts.mkdir(parents=True, exist_ok=True)
        (scripts / 'subscription-sources.sh').write_text(
            '#!/system/bin/sh\n'
            'check_complete() (\n'
            '    log="$BASE/runtime/mock-complete.log"\n'
            '    { printf \'YQ=%s\\nSB=%s\\nFILE=%s\\n\' "$YQ" "$SB" "$1"\n'
            '      env | grep -E \'^PATH=|^STUDIO_|^SH_\' | sort; } >> "$log"\n'
            '    [ -f "$1" ] && [ ! -L "$1" ] || exit 1\n'
            '    cd "$BASE" || exit 1\n'
            '    /system/bin/timeout -s KILL 8 "$SB" check -c "$1" >/dev/null 2>&1\n'
            ')\n')
        build = (
            '#!/system/bin/sh\n'
            'log="$SH_SINGBOX_BASE/runtime/mock-build.log"\n'
            '{ printf \'ARGC=%s\\n\' "$#"; env | grep -E \'^SH_|^PATH\' | sort; } >> "$log"\n'
            '[ "$#" -eq 0 ] || exit 2\n'
            '[ "$SH_BUILD_DRY_RUN" = 1 ] || exit 3\n'
            '[ -n "$SH_SINGBOX_BIN" ] || exit 4\n'
            '"$SH_SINGBOX_BIN" check -c "$SH_SINGBOX_BASE/runtime/dry-run.json" || exit 5\n'
            'printf \'EXEC=%s\\n\' "$SH_SINGBOX_BIN" >> "$log"\n'
            'echo \'@@LINE@@\'\n'
            'exit @@RC@@\n')
        (scripts / 'build-yq.sh').write_text(
            build.replace('@@LINE@@', build_line).replace('@@RC@@', str(build_rc)))
        for name in ('subscription-sources.sh', 'build-yq.sh'):
            (scripts / name).chmod(0o700)

    def stage(self, binary):
        self.candidate().write_bytes(binary)
        return binary

    def real_yq(self):
        """The real repository yq binary, isolated under the test base."""
        yq = self.base / 'bin' / 'yq'
        shutil.copy(ROOT / 'assets/bin/yq', yq)
        yq.chmod(0o700)
        return yq

    def runtime_logs(self):
        runtime = self.base / 'runtime'
        return {p.name: p.read_text() for p in runtime.glob('mock-*.log')}

    def test_check_complete_config_mode(self):
        script = self.render(self.default_pins())
        self.stage(fake_core(STABLE))
        self.real_yq()
        (self.base / 'config').mkdir()
        (self.base / 'config' / 'config.json').write_text(
            '{"inbounds":[{"type":"tun"}],"outbounds":[{"type":"direct","tag":"direct"}]}')
        self.mock_scripts()
        # A hostile outer environment must not leak into the complete-mode
        # checker shell.
        env = self.env(PATH='/evil/path', STUDIO_ENV_CANARY='leaked',
                       SH_POLICY_DRAFT='/evil', SH_SINGBOX_YQ='/evil/yq')
        result = self.run_core(script, 'check', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report, {'check': 'ok', 'mode': 'complete',
                                 'channel': 'stable', 'version': STABLE})
        # The shared checker ran the verified private copy, never the
        # candidate in place, with the trusted yq, in a clean fixed
        # environment: fixed PATH, no inherited variables at all.
        log = self.runtime_logs().get('mock-complete.log', '')
        self.assertIn('YQ=%s' % (self.base / 'bin' / 'yq'), log)
        sb = [line for line in log.splitlines() if line.startswith('SB=')][0][3:]
        self.assertIn('/runtime/.core.', sb)
        self.assertTrue(sb.endswith('/sing-box'))
        self.assertIn('FILE=', log)
        self.assertIn('PATH=/system/bin', log)
        for line in log.splitlines():
            self.assertFalse(line.startswith('SH_'), line)
            self.assertNotIn('STUDIO_ENV_CANARY', line)
            self.assertNotIn('/evil', line)
        # The saved config was snapshotted, not executed in place.
        self.assertNotIn(str(self.base / 'config' / 'config.json'), log)
        # No fragment build was attempted, and no temp directory is left.
        self.assertNotIn('mock-build.log', self.runtime_logs())
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_check_complete_config_failure_never_falls_back(self):
        # The candidate rejects this config: the whole check must fail, and
        # no fragment build may be attempted as a fallback.
        incompatible = fake_core(STABLE, check_rc=1)
        script = self.render(self.default_pins() + (
            ('STABLE_BIN_SHA256', sha(incompatible)),
            ('STABLE_BIN_SIZE', len(incompatible))))
        self.stage(incompatible)
        self.real_yq()
        (self.base / 'config').mkdir()
        (self.base / 'config' / 'config.json').write_text(
            '{"inbounds":[{"type":"tun"}],"outbounds":[{"type":"direct","tag":"direct"}]}')
        self.mock_scripts()
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Complete config incompatible', result.stderr)
        self.assertNotIn('mock-build.log', self.runtime_logs())
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])
        # A linked or dangling complete config is refused outright.
        for kind in ('link', 'dangling'):
            with self.subTest(kind):
                (self.base / 'config' / 'config.json').unlink(missing_ok=True)
                if kind == 'link':
                    (self.base / 'config' / 'elsewhere.json').write_text('{}')
                    os.symlink(self.base / 'config' / 'elsewhere.json',
                               self.base / 'config' / 'config.json')
                else:
                    os.symlink(self.base / 'nowhere', self.base / 'config' / 'config.json')
                result = self.run_core(script, 'check')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Unsafe complete config', result.stderr)
                (self.base / 'config' / 'config.json').unlink()

    def test_check_refuses_linked_directories(self):
        script = self.render(self.default_pins())
        self.stage(fake_core(BETA))
        (self.base / 'bin' / 'yq').write_bytes(b'placeholder\n')
        # A linked scripts directory is readable and would run fine, but it
        # is still refused: only the module's own real directory counts.
        real = self.root / 'scripts-real'
        real.mkdir()
        (real / 'subscription-sources.sh').write_text(
            '#!/system/bin/sh\ncheck_complete() ( : )\n')
        os.symlink(real, self.base / 'scripts')
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe scripts directory', result.stderr)
        self.assertTrue((self.base / 'scripts').is_symlink())
        # The same holds for a linked config directory, even a readable
        # one holding a valid complete config.
        (self.base / 'scripts').unlink()
        self.mock_scripts()
        cfg = self.root / 'config-real'
        cfg.mkdir()
        (cfg / 'config.json').write_text('{"inbounds":[]}')
        os.symlink(cfg, self.base / 'config')
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe config directory', result.stderr)
        self.assertTrue((self.base / 'config').is_symlink())
        # Nothing was executed through either link.
        self.assertEqual(self.runtime_logs(), {})
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_check_refuses_oversized_complete_config(self):
        script = self.render(self.default_pins())
        self.stage(fake_core(BETA))
        self.real_yq()
        self.mock_scripts()
        (self.base / 'config').mkdir()
        config = self.base / 'config' / 'config.json'
        # Exactly the limit, as valid JSON with a non-empty inbound list,
        # is still copied and checked...
        template = '{"inbounds":[{"type":"tun"}],"pad":""}'
        config.write_text(template[:len(template) - 2] + 'A' * (4194304 - len(template)) + '"}')
        self.assertEqual(config.stat().st_size, 4194304)
        result = self.run_core(script, 'check')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['mode'], 'complete')
        # ...but one byte more is refused before any copy is made.
        config.write_text(template[:len(template) - 2] + 'A' * (4194305 - len(template)) + '"}')
        self.assertEqual(config.stat().st_size, 4194305)
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Complete config too large', result.stderr)
        self.assertTrue(config.is_file())
        self.assertEqual(config.stat().st_size, 4194305)
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_check_runs_everything_in_clean_environment(self):
        # A candidate that refuses to run outside the clean fixed
        # environment proves that both the version report and the actual
        # check calls - in both modes - are executed with it.
        hostile = self.env(PATH='/evil/path', STUDIO_ENV_CANARY='leaked',
                           SH_SINGBOX_BIN='/evil/sing-box',
                           SH_SINGBOX_YQ='/evil/yq', SH_POLICY_DRAFT='/evil')
        for channel, version, binary in (
                ('stable', STABLE, fake_core(STABLE, env_guard=True)),
                ('beta', BETA, fake_core(BETA, env_guard=True))):
            with self.subTest(channel + '-complete'):
                pins = dict(self.default_pins())
                pins[channel.upper() + '_BIN_SHA256'] = sha(binary)
                pins[channel.upper() + '_BIN_SIZE'] = len(binary)
                script = self.render(tuple(pins.items()))
                self.stage(binary)
                self.real_yq()
                (self.base / 'config').mkdir(exist_ok=True)
                (self.base / 'config' / 'config.json').write_text(
                    '{"inbounds":[{"type":"tun"}],"outbounds":[{"type":"direct","tag":"direct"}]}')
                self.mock_scripts()
                result = self.run_core(script, 'check', env=hostile)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout),
                                 {'check': 'ok', 'mode': 'complete',
                                  'channel': channel, 'version': version})
                self.candidate().unlink()
                self.assertTrue((self.base / 'runtime' / 'mock-complete.log').exists())
                (self.base / 'config' / 'config.json').unlink(missing_ok=True)
            with self.subTest(channel + '-built'):
                script = self.render(tuple(pins.items()))
                self.stage(binary)
                (self.base / 'config').mkdir(exist_ok=True)
                self.mock_scripts()
                result = self.run_core(script, 'check', env=hostile)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout),
                                 {'check': 'ok', 'mode': 'built',
                                  'channel': channel, 'version': version})
                self.candidate().unlink()

    def test_check_config_directory_required_before_builder(self):
        # The config directory check runs under the locks, before the
        # mode split: without config.json a linked or missing directory
        # must not bypass it into the fragment builder.
        script = self.render(self.default_pins())
        self.stage(fake_core(BETA))
        self.real_yq()
        self.mock_scripts()
        elsewhere = self.root / 'config-elsewhere'
        elsewhere.mkdir()
        # A symlink to a real directory without config.json...
        os.symlink(elsewhere, self.base / 'config')
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe config directory', result.stderr)
        # ...a dangling link...
        (self.base / 'config').unlink()
        os.symlink(self.root / 'nowhere', self.base / 'config')
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe config directory', result.stderr)
        # ...and a missing directory are all refused before the builder.
        (self.base / 'config').unlink()
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe config directory', result.stderr)
        self.assertNotIn('mock-build.log', self.runtime_logs())
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])
        # A real empty directory does reach the fragment builder.
        (self.base / 'config').mkdir()
        result = self.run_core(script, 'check')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['mode'], 'built')
        self.assertIn('ARGC=0', self.runtime_logs()['mock-build.log'])

    def test_check_complete_mode_with_real_scripts(self):
        # Integration with the real repository checker and the real yq
        # binary: an isolated candidate and an isolated base, no device
        # data. The env-guarded candidate only runs in the clean fixed
        # environment, so success proves the real check_complete path
        # is clean too.
        guarded = fake_core(STABLE, env_guard=True)
        script = self.render(self.default_pins() + (
            ('STABLE_BIN_SHA256', sha(guarded)),
            ('STABLE_BIN_SIZE', len(guarded))))
        self.stage(guarded)
        (self.base / 'scripts').mkdir()
        shutil.copy(ROOT / 'test-module-src/scripts/subscription-sources.sh',
                    self.base / 'scripts' / 'subscription-sources.sh')
        shutil.copy(ROOT / 'assets/bin/yq', self.base / 'bin' / 'yq')
        (self.base / 'scripts' / 'subscription-sources.sh').chmod(0o700)
        (self.base / 'bin' / 'yq').chmod(0o700)
        (self.base / 'config').mkdir()
        valid = '{"inbounds":[{"type":"tun","tag":"t"}],"outbounds":[{"type":"direct","tag":"direct"}]}'
        config = self.base / 'config' / 'config.json'
        config.write_text(valid)
        result = self.run_core(script, 'check', env=self.env(
            PATH='/evil/path', STUDIO_ENV_CANARY='leaked', SH_SINGBOX_YQ='/evil/yq'))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout,
                         '{"check":"ok","mode":"complete","channel":"stable","version":"%s"}\n'
                         % STABLE)
        # The saved configuration is untouched.
        self.assertEqual(config.read_text(), valid)
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])
        # Empty inbounds with valid outbounds slips through the shared
        # checker's loose yq precedence, but the core's own trusted-yq
        # pre-check on the same snapshot rejects it before the candidate
        # runs, with no fallback to a fragment build.
        empty_inbounds = '{"inbounds":[],"outbounds":[{"type":"direct","tag":"direct"}]}'
        config.write_text(empty_inbounds)
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Complete config incompatible', result.stderr)
        self.assertNotIn('Missing build script', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertEqual(config.read_text(), empty_inbounds)
        # An invalid complete config is refused by the real checker, with
        # no fallback to a fragment build: only stdout stays empty.
        config.write_text('{"inbounds":[{"type":"tun","tag":"t"}]}')
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Complete config incompatible', result.stderr)
        self.assertNotIn('Missing build script', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertEqual(config.read_text(), '{"inbounds":[{"type":"tun","tag":"t"}]}')
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_check_built_mode_scrubs_environment(self):
        script = self.render(self.default_pins())
        self.stage(fake_core(BETA))
        self.real_yq()
        (self.base / 'config').mkdir()
        self.mock_scripts()
        env = self.env(PATH='/evil/path', STUDIO_ENV_CANARY='leaked',
                       SH_REQUIRE_NODES='1', SH_POLICY_DRAFT='/evil',
                       SH_FRAGMENT_FILE='base.json', SH_SINGBOX_YQ='/evil/yq')
        result = self.run_core(script, 'check', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report, {'check': 'ok', 'mode': 'built',
                                 'channel': 'beta', 'version': BETA})
        log = self.runtime_logs()['mock-build.log']
        # A clean fixed environment reached the build: dry run, trusted
        # base and yq, no inherited overrides.
        for line in ('ARGC=0', 'PATH=/system/bin', 'SH_BUILD_DRY_RUN=1',
                     'SH_SINGBOX_BASE=%s' % self.base,
                     'SH_SINGBOX_YQ=%s' % (self.base / 'bin' / 'yq')):
            self.assertIn(line, log)
        for banned in ('SH_REQUIRE_NODES', 'SH_POLICY_DRAFT', 'SH_FRAGMENT_FILE',
                       'SH_SINGBOX_YQ=/evil', 'STUDIO_ENV_CANARY', '/evil'):
            self.assertNotIn(banned, log)
        # The verified private copy ran the check itself.
        executed = [line for line in log.splitlines() if line.startswith('EXEC=')][0][5:]
        self.assertIn('/runtime/.core.', executed)
        self.assertTrue(executed.endswith('/sing-box'))
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_check_build_refused_or_unconfirmed(self):
        script = self.render(self.default_pins())
        self.stage(fake_core(BETA))
        self.real_yq()
        (self.base / 'config').mkdir()
        self.mock_scripts(build_rc=1)
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Template build or candidate check failed', result.stderr)
        self.assertNotIn('Complete config', result.stderr)
        self.mock_scripts(build_line='Configuration validated and installed; provider source: user')
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Candidate check not confirmed', result.stderr)
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_check_rejects_unusable_candidates(self):
        script = self.render(self.default_pins())
        self.mock_scripts()
        cases = [('missing', None, 'No staged core candidate.'),
                 ('unknown', b'not a sing-box', 'Unknown core candidate.')]
        for name, binary, message in cases:
            with self.subTest(name):
                if binary is not None:
                    self.stage(binary)
                result = self.run_core(script, 'check')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                if binary is not None:
                    self.candidate().unlink()
        # A linked candidate is refused before any execution.
        self.stage(fake_core(STABLE))
        self.candidate().unlink()
        os.symlink(self.base / 'bin' / 'sing-box', self.candidate())
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe core candidate', result.stderr)
        self.assertTrue(self.candidate().is_symlink())
        # Nothing was ever executed or staged anywhere.
        self.assertEqual(self.runtime_logs(), {})
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_check_accepts_trusted_builtin_candidate(self):
        # A staged candidate matching the built-in pins is checked like
        # any pinned release: fully re-verified and reported as builtin.
        script = self.render(self.default_pins())
        self.stage(fake_core(BUILTIN))
        self.real_yq()
        (self.base / 'config').mkdir()
        self.mock_scripts()
        result = self.run_core(script, 'check')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout),
                         {'check': 'ok', 'mode': 'built',
                          'channel': 'builtin', 'version': BUILTIN})

    def test_check_rejects_builtin_size_mismatch(self):
        # The same trusted built-in hash with a wrong declared size is
        # refused by the shared size pin, before anything runs.
        binary = fake_core(BUILTIN)
        script = self.render(self.default_pins() + (
            ('BUILTIN_BIN_SIZE', len(binary) + 1),))
        self.stage(binary)
        self.real_yq()
        (self.base / 'config').mkdir()
        self.mock_scripts()
        result = self.run_core(script, 'check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unexpected core size', result.stderr)
        self.assertEqual(self.candidate().read_bytes(), binary)
        self.assertEqual(self.runtime_logs(), {})
        self.assertEqual(list((self.base / 'runtime').glob('.core.*')), [])

    def test_check_locks_reject_concurrency(self):
        script = self.render(self.default_pins())
        self.stage(fake_core(BETA))
        (self.base / 'bin' / 'yq').write_bytes(b'placeholder\n')
        self.mock_scripts()
        runtime = self.base / 'runtime'
        # Held action lock, held download lock, held data lock: each must
        # fail fast without executing anything.
        action = open(runtime / 'action.lock', 'w')
        fcntl.flock(action, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = self.run_core(script, 'check')
        self.assertIn('A service action is in progress', result.stderr)
        action.close()
        download = open(runtime / '.core-update.lock', 'w')
        fcntl.flock(download, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = self.run_core(script, 'check')
        self.assertIn('A core download is already in progress', result.stderr)
        download.close()
        held = os.open(self.base, os.O_RDONLY)
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = self.run_core(script, 'check')
        self.assertIn('An installation or configuration change', result.stderr)
        os.close(held)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.runtime_logs(), {})
        # Special lock files are refused before opening them, so a FIFO
        # without a reader can never block the command.
        (runtime / 'action.lock').unlink(missing_ok=True)
        for kind in ('fifo', 'dir', 'dangling'):
            with self.subTest(kind):
                lock = runtime / 'action.lock'
                if kind == 'fifo':
                    os.mkfifo(lock)
                elif kind == 'dir':
                    lock.mkdir()
                else:
                    os.symlink(runtime / 'nowhere', lock)
                try:
                    result = self.run_core(script, 'check')
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('Unsafe action lock path', result.stderr)
                finally:
                    if kind == 'dir':
                        lock.rmdir()
                    else:
                        lock.unlink()

    def test_check_rejects_arguments(self):
        script = self.render(self.default_pins())
        self.assertEqual(self.run_core(script, 'check', 'x').returncode, 2)

    # -- offline staging of saved snapshots (K06c) ---------------------------
    def test_stage_builtin_and_previous(self):
        script = self.render(self.default_pins())
        self.builtin_src().write_bytes(fake_core(BUILTIN))
        self.previous_src().write_bytes(fake_core(STABLE))
        for source, version, binary in (
                ('builtin', BUILTIN, fake_core(BUILTIN)),
                ('previous', STABLE, fake_core(STABLE))):
            with self.subTest(source):
                result = self.run_core(script, 'stage', source)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.candidate().read_bytes(), binary)
                self.assertEqual(self.candidate().stat().st_mode & 0o700, 0o700)
                self.assertIn('Staged %s core candidate: %s' % (source, version),
                              result.stdout)
        # Both sources survive untouched and no staging leftovers remain.
        self.assertEqual(self.builtin_src().read_bytes(), fake_core(BUILTIN))
        self.assertEqual(self.previous_src().read_bytes(), fake_core(STABLE))
        self.assertEqual(sorted(p.name for p in (self.base / 'bin').iterdir()),
                         ['.studio-builtin', '.studio-candidate', '.studio-previous'])
        # Staging never reaches the network.
        self.assertEqual(self.calls.read_text(), '')

    def test_stage_rejects_wrong_source_and_bad_hash(self):
        script = self.render(self.default_pins())
        self.candidate().write_bytes(b'precious old candidate')
        # A known but non-built-in core in the built-in slot is a wrong
        # source: only the built-in hash is ever accepted there.
        self.builtin_src().write_bytes(fake_core(BETA))
        result = self.run_core(script, 'stage', 'builtin')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Built-in core hash mismatch', result.stderr)
        # A corrupted source is an unknown hash...
        self.builtin_src().write_bytes(b'not a sing-box')
        result = self.run_core(script, 'stage', 'builtin')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unknown core source', result.stderr)
        # ...for the previous slot as well, which otherwise accepts any
        # of the three pinned cores.
        self.previous_src().write_bytes(b'not a sing-box either')
        result = self.run_core(script, 'stage', 'previous')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unknown core source', result.stderr)
        # Every refusal leaves the candidate, the sources and the bin
        # directory untouched - and downloads nothing.
        self.assertEqual(self.candidate().read_bytes(), b'precious old candidate')
        self.assertEqual(self.builtin_src().read_bytes(), b'not a sing-box')
        self.assertEqual(self.previous_src().read_bytes(), b'not a sing-box either')
        self.assertEqual(list((self.base / 'bin').glob('.studio-candidate.*')), [])
        self.assertEqual(self.calls.read_text(), '')

    def test_stage_rejects_unsafe_sources_and_targets(self):
        script = self.render(self.default_pins())
        self.candidate().write_bytes(b'precious old candidate')
        # A linked source - even one pointing at the real trusted core -
        # a dangling link and a directory are all refused before any
        # copy is made.
        for kind in ('link', 'dangling', 'directory'):
            with self.subTest(kind):
                src = self.builtin_src()
                if kind == 'link':
                    (self.base / 'bin' / '.elsewhere').write_bytes(fake_core(BUILTIN))
                    os.symlink(self.base / 'bin' / '.elsewhere', src)
                elif kind == 'dangling':
                    os.symlink(self.base / 'bin' / '.nowhere', src)
                else:
                    src.mkdir()
                result = self.run_core(script, 'stage', 'builtin')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Unsafe core source', result.stderr)
                self.assertEqual(self.candidate().read_bytes(),
                                 b'precious old candidate')
                if kind == 'directory':
                    src.rmdir()
                else:
                    src.unlink()
        (self.base / 'bin' / '.elsewhere').unlink()
        # A missing source is refused as missing.
        result = self.run_core(script, 'stage', 'previous')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Missing core source', result.stderr)
        # An unsafe existing candidate - a link or a directory - is
        # refused before any copy, and stays exactly as it was.
        self.builtin_src().write_bytes(fake_core(BUILTIN))
        for kind in ('link', 'directory'):
            with self.subTest('target:' + kind):
                self.candidate().unlink(missing_ok=True)
                if kind == 'link':
                    os.symlink(self.base / 'bin' / 'sing-box', self.candidate())
                else:
                    self.candidate().mkdir()
                result = self.run_core(script, 'stage', 'builtin')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Unsafe core candidate', result.stderr)
                if kind == 'link':
                    self.assertTrue(self.candidate().is_symlink())
                    self.candidate().unlink()
                else:
                    self.assertTrue(self.candidate().is_dir())
                    self.candidate().rmdir()
        self.assertEqual(list((self.base / 'bin').glob('.studio-candidate.*')), [])

    def test_stage_and_download_refuse_transaction_residue(self):
        script = self.render(self.default_pins(), curl=self.root / 'curl')
        self.builtin_src().write_bytes(fake_core(BUILTIN))
        self.previous_src().write_bytes(fake_core(STABLE))
        self.candidate().write_bytes(b'precious old candidate')
        calls_before = len(self.calls.read_text().splitlines())
        # Any leftover record path of a core-switch transaction - as a
        # directory or as a dangling link - refuses staging and download
        # alike: recovery may still need the staged candidate.
        for name in ('.core-txn', '.core-txn-staging', '.core-txn-cleanup'):
            for form in ('directory', 'dangling'):
                with self.subTest(name + ':' + form):
                    path = self.base / 'runtime' / name
                    if form == 'directory':
                        path.mkdir()
                    else:
                        os.symlink(self.base / 'runtime' / 'nowhere', path)
                    for args in (['stage', 'builtin'], ['stage', 'previous'],
                                 ['download', 'beta']):
                        result = self.run_core(script, *args)
                        self.assertNotEqual(result.returncode, 0,
                                            (name, form, args))
                        self.assertIn('An unfinished core switch is present',
                                      result.stderr)
                    # No download was attempted and nothing changed.
                    self.assertEqual(len(self.calls.read_text().splitlines()),
                                     calls_before)
                    self.assertEqual(self.candidate().read_bytes(),
                                     b'precious old candidate')
                    self.assertEqual(self.builtin_src().read_bytes(),
                                     fake_core(BUILTIN))
                    self.assertEqual(self.previous_src().read_bytes(),
                                     fake_core(STABLE))
                    if form == 'directory':
                        path.rmdir()
                    else:
                        path.unlink()
        self.assertEqual(list((self.base / 'bin').glob('.studio-candidate.*')), [])

    def test_stage_rejects_arguments(self):
        script = self.render(self.default_pins())
        self.builtin_src().write_bytes(fake_core(BUILTIN))
        for args in (['stage'], ['stage', 'alpha'], ['stage', 'builtin', 'x'],
                     ['stage', '']):
            with self.subTest(args):
                self.assertEqual(self.run_core(script, *args).returncode, 2)
        self.assertFalse(self.candidate().exists())

    def test_stage_rejects_held_locks(self):
        script = self.render(self.default_pins())
        self.builtin_src().write_bytes(fake_core(BUILTIN))
        lock = open(self.base / 'runtime' / '.core-update.lock', 'w')
        self.addCleanup(lock.close)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = self.run_core(script, 'stage', 'builtin')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('already in progress', result.stderr)
        self.assertFalse(self.candidate().exists())
        lock.close()
        held = os.open(self.base, os.O_RDONLY)
        self.addCleanup(lambda: os.close(held))
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = self.run_core(script, 'stage', 'builtin')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('installation', result.stderr)
        self.assertFalse(self.candidate().exists())

    # -- strict checked core switch (K06d) ------------------------------
    def stub_switch_libraries(self, was='on'):
        """Stand-ins for the two internal switch libraries, placed beside
        the copied studio-core.sh exactly where the production ones sit.
        The service stub decides its preflight verdict from control files
        in the isolated runtime, and both switch entries record their
        dispatch through the transaction stub: the tests prove which
        entry ran, with which argument, and that both libraries were
        actually sourced. No device process or service is touched."""
        scripts = self.root / 'scripts'
        (scripts / 'studio-core-transaction.sh').write_text(
            '#!/system/bin/sh\n'
            'txn_commit_stub() {\n'
            '    printf \'%s\\n\' "$1" >> "$R/stub-txn.log"\n'
            '    rm -f "$BASE/bin/.studio-candidate"\n'
            '    return 0\n'
            '}\n')
        (scripts / 'studio-core-service.sh').write_text(
            '#!/system/bin/sh\n'
            'core_switch_preflight() {\n'
            '    if [ -e "$R/preflight-fail" ]; then\n'
            "        echo 'studio-core-service: preflight refused' >&2\n"
            '        return 1\n'
            '    fi\n'
            '    core_switch_was=$(cat "$R/switch-was")\n'
            '    return 0\n'
            '}\n'
            'core_switch_apply_running() {\n'
            "    echo 'running switch internal stdout'\n"
            '    if [ -e "$R/apply-fail" ]; then\n'
            "        echo 'studio-core-service: apply refused' >&2\n"
            '        return 1\n'
            '    fi\n'
            '    txn_commit_stub running\n'
            '    return 0\n'
            '}\n'
            'core_switch_apply_stopped() {\n'
            '    if [ "$#" -ne 1 ] || [ "$1" != off ]; then\n'
            "        echo 'studio-core-service: bad apply arguments' >&2\n"
            '        return 1\n'
            '    fi\n'
            "    echo 'stopped switch internal stdout'\n"
            '    if [ -e "$R/apply-fail" ]; then\n'
            "        echo 'studio-core-service: apply refused' >&2\n"
            '        return 1\n'
            '    fi\n'
            '    txn_commit_stub stopped-off\n'
            '    return 0\n'
            '}\n')
        (self.base / 'runtime' / 'switch-was').write_text(was + '\n')
        log = self.base / 'runtime' / 'stub-txn.log'
        log.unlink(missing_ok=True)
        return log

    def apply_fixture(self, was='on'):
        """A fully checkable candidate plus the stubbed switch libraries:
        the strict check itself runs for real through the existing
        check fixtures, and the switch side is exercised against the
        isolated stubs."""
        script = self.render(self.default_pins())
        self.stage(fake_core(BETA))
        self.real_yq()
        (self.base / 'config').mkdir(exist_ok=True)
        self.mock_scripts()
        log = self.stub_switch_libraries(was)
        return script, sha(self.bin_beta), log

    def core_leftovers(self):
        return [p.name for p in (self.base / 'runtime').glob('.core.*')]

    def test_apply_dispatches_running_and_stopped(self):
        for was, marker in (('on', 'running'), ('off', 'stopped-off')):
            with self.subTest(was):
                script, expected, log = self.apply_fixture(was=was)
                result = self.run_core(script, 'apply', expected)
                self.assertEqual(result.returncode, 0, result.stderr)
                # Exactly one fixed success line: the confirmed hash and
                # the original on/off state, with all internal stdout
                # (the check result and the libraries') discarded.
                self.assertEqual(result.stdout,
                                 '{"apply":"ok","sha256":"%s","was":"%s"}\n'
                                 % (expected, was))
                self.assertNotIn('internal', result.stdout)
                # The matching switch entry ran - with exactly the off
                # argument for an original off - and the switch consumed
                # the candidate through the transaction library.
                self.assertEqual(log.read_text(), marker + '\n')
                self.assertFalse(self.candidate().exists())
                # The strict check really ran in the same invocation,
                # and no private temp directory is left behind.
                self.assertTrue(
                    (self.base / 'runtime' / 'mock-build.log').exists())
                self.assertEqual(self.core_leftovers(), [])

    def test_apply_rejects_wrong_expected_hash(self):
        script, expected, log = self.apply_fixture()
        # A well-formed hash of a different pinned core: the internal
        # check stops at the identified pin, before any lock or switch.
        result = self.run_core(script, 'apply', sha(fake_core(STABLE)))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unexpected core candidate.', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertEqual(self.candidate().read_bytes(), self.bin_beta)
        self.assertFalse(log.exists())
        self.assertEqual(self.core_leftovers(), [])
        # An unpinned candidate is refused as unknown, and never
        # dispatched anywhere.
        self.candidate().write_bytes(b'not a sing-box')
        result = self.run_core(script, 'apply', sha(b'not a sing-box'))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unknown core candidate.', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertFalse(log.exists())

    def test_apply_preflight_failure_dispatches_nothing(self):
        script, expected, log = self.apply_fixture()
        (self.base / 'runtime' / 'preflight-fail').write_text('x')
        result = self.run_core(script, 'apply', expected)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('preflight refused', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertFalse(log.exists())
        self.assertTrue(self.candidate().is_file())
        self.assertEqual(self.core_leftovers(), [])

    def test_apply_rejects_unexpected_switch_state(self):
        script, expected, log = self.apply_fixture(was='weird')
        result = self.run_core(script, 'apply', expected)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unexpected switch state.', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertFalse(log.exists())
        self.assertTrue(self.candidate().is_file())

    def test_apply_refuses_residual_transaction(self):
        script, expected, log = self.apply_fixture()
        for form in ('directory', 'dangling'):
            with self.subTest(form):
                path = self.base / 'runtime' / '.core-txn'
                if form == 'directory':
                    path.mkdir()
                else:
                    os.symlink(self.base / 'runtime' / 'nowhere', path)
                result = self.run_core(script, 'apply', expected)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('An unfinished core switch is present',
                              result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertEqual(self.candidate().read_bytes(), self.bin_beta)
                self.assertFalse(log.exists())
                if form == 'directory':
                    path.rmdir()
                else:
                    path.unlink()

    def test_apply_failure_outputs_no_success(self):
        for was in ('on', 'off'):
            with self.subTest(was):
                script, expected, log = self.apply_fixture(was=was)
                (self.base / 'runtime' / 'apply-fail').write_text('x')
                result = self.run_core(script, 'apply', expected)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('apply refused', result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertFalse(log.exists())
                self.assertTrue(self.candidate().is_file())
                self.assertEqual(self.core_leftovers(), [])

    def test_apply_rejects_bad_arguments_and_gates(self):
        script, expected, log = self.apply_fixture()
        # Exactly one 64-character lowercase hex argument, alone.
        for args in ([], ['apply'], ['apply', 'x'], ['apply', ''],
                     ['apply', expected + 'f'], ['apply', expected[:-1]],
                     ['apply', expected.upper()], ['apply', expected, 'extra']):
            with self.subTest(args):
                self.assertEqual(self.run_core(script, *args).returncode, 2,
                                 args)
        self.assertTrue(self.candidate().is_file())
        # A module state that does not allow a switch refuses before the
        # check itself ever runs.
        (self.base / 'runtime' / 'not-allowed').write_text('x')
        result = self.run_core(script, 'apply', expected)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('not enabled for a core switch', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertEqual(self.runtime_logs(), {})
        self.assertTrue(self.candidate().is_file())
        (self.base / 'runtime' / 'not-allowed').unlink()
        # The internal libraries are loaded only as plain, non-linked
        # files from the fixed neighbouring paths.
        svc = self.root / 'scripts' / 'studio-core-service.sh'
        svc.unlink()
        os.symlink(self.root / 'nowhere', svc)
        result = self.run_core(script, 'apply', expected)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsafe core service library.', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(self.candidate().is_file())
        self.assertFalse(log.exists())
        # A missing transaction library is refused alike.
        svc.unlink()
        (self.root / 'scripts' / 'studio-core-transaction.sh').unlink()
        result = self.run_core(script, 'apply', expected)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Missing core transaction library.', result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(self.candidate().is_file())

    # -- end-to-end off switch over the real libraries (K06e) ------------
    def render_real_switch_libraries(self, lifecycle=None):
        """The real internal switch libraries, copied beside the
        rendered studio-core.sh exactly where the production ones sit.
        The transaction copy has only its pin constants re-pointed at
        the fixture cores - no transaction function is touched; the
        service copy has only its one fixed ps call re-pointed at a
        lifecycle stand-in that lists the reading shell's own PID and
        nothing else, so no real process listing ever runs. The
        lifecycle itself is replaced too: by default the stopped
        service with a free watcher guard; a running-service
        simulation may be passed instead. No device data, no network,
        no process."""
        text = (ROOT / 'studio-core-transaction.sh').read_text()
        for name, value in (('BUILTIN_VERSION', BUILTIN),
                            ('BUILTIN_SHA256', sha(fake_core(BUILTIN))),
                            ('BETA_VERSION', BETA),
                            ('BETA_BIN_SHA256', sha(self.bin_beta)),
                            ('STABLE_VERSION', STABLE),
                            ('STABLE_BIN_SHA256', sha(self.bin_stable))):
            text, count = re.subn(r'(?m)^%s=.*$' % name,
                                  '%s=%s' % (name, value), text)
            self.assertEqual(count, 1, name)
        (self.root / 'scripts' / 'studio-core-transaction.sh').write_text(text)
        service = (ROOT / 'studio-core-service.sh').read_text()
        self.assertEqual(service.count('/system/bin/ps'), 1)
        (self.root / 'scripts' / 'studio-core-service.sh').write_text(
            service.replace('/system/bin/ps', 'studio_test_ps'))
        if lifecycle is None:
            lifecycle = self.off_lifecycle()
        (self.root / 'scripts' / 'lifecycle.sh').write_text(lifecycle)

    def off_lifecycle(self):
        """The stopped-service lifecycle: the service is off and the
        guard free, and the ps stand-in lists the reading shell itself
        - every call is recorded, so the tests can prove the scan ran
        through the stand-in, never through the real listing."""
        return (
            '#!/system/bin/sh\n'
            'BASE=%s\nR=$BASE/runtime\nMOD=%s\n'
            'allowed() { [ ! -e "$R/not-allowed" ]; }\n'
            'service_state() { service=off supervisor= core= status=stopped; }\n'
            'guard_free() { return 0; }\n'
            'studio_test_ps() {\n'
            '    printf \'%%s\\n\' "$$" >> "$R/test-scans.log"\n'
            '    printf \'PID NAME\\n%%s sh\\n\' "$$"\n'
            '}\n' % (self.base, self.module))

    def test_apply_off_end_to_end(self):
        # One full off switch chain, twice over the real libraries: the
        # real CLI, the real transaction and service code (only pins
        # and the one ps call re-pointed at fixtures), a stopped
        # service and an old cache. The stable core is installed, the
        # builtin snapshot saved and no previous core exists yet: the
        # builtin is staged and applied, then the previous core (the
        # old stable) is staged and applied back.
        self.render_real_switch_libraries()
        script = self.render(self.default_pins())
        self.real_yq()
        (self.base / 'config').mkdir()
        self.mock_scripts()
        # A start canary in the module: any execution of the action
        # entry leaves a mark, so zero startups is provable.
        (self.module / 'scripts').mkdir()
        started = self.root / 'started-marker'
        entry = self.module / 'scripts' / 'action.sh'
        entry.write_text('#!/system/bin/sh\n: > "%s"\n' % started)
        entry.chmod(0o700)
        (self.base / 'bin' / 'sing-box').write_bytes(self.bin_stable)
        self.builtin_src().write_bytes(fake_core(BUILTIN))
        (self.base / 'cache.db').write_bytes(b'old cache data\n')
        builtin_bin = fake_core(BUILTIN)
        builtin_hash = sha(builtin_bin)
        stable_hash = sha(self.bin_stable)
        for source, candidate_hash, applied, previous_after in (
                ('builtin', builtin_hash, builtin_bin, self.bin_stable),
                ('previous', stable_hash, self.bin_stable, builtin_bin)):
            self.assertEqual(
                self.run_core(script, 'stage', source).returncode, 0)
            result = self.run_core(script, 'apply', candidate_hash)
            self.assertEqual(result.returncode, 0, result.stderr)
            # Exactly the one result line, with the original off state.
            self.assertEqual(result.stdout,
                             '{"apply":"ok","sha256":"%s","was":"off"}\n'
                             % candidate_hash)
            # The switch really happened: current and previous traded
            # places, the builtin baseline stayed, the candidate was
            # consumed and the old cache is gone for good.
            self.assertEqual((self.base / 'bin' / 'sing-box').read_bytes(),
                             applied)
            self.assertEqual(self.previous_src().read_bytes(), previous_after)
            self.assertEqual(self.builtin_src().read_bytes(), builtin_bin)
            self.assertFalse(self.candidate().exists())
            self.assertFalse((self.base / 'cache.db').exists())
            # No transaction record in any form, no private temp left.
            for name in ('.core-txn', '.core-txn-staging', '.core-txn-cleanup'):
                self.assertFalse((self.base / 'runtime' / name).exists())
            self.assertEqual(self.core_leftovers(), [])
        # The scan ran through the stand-in alone, every reading a
        # valid PID, nothing was ever started, and no network call was
        # made.
        scans = (self.base / 'runtime' / 'test-scans.log').read_text()
        self.assertGreater(len(scans.splitlines()), 0)
        for pid in scans.splitlines():
            self.assertTrue(pid.isdigit() and int(pid) > 0, pid)
        self.assertFalse(started.exists())
        self.assertEqual(self.calls.read_text(), '')

    # -- end-to-end running switch over the real libraries (K06e-2) ----
    def running_lifecycle(self):
        """The simulated on/off lifecycle for a running-service switch.
        One state file drives service_state, the ps stand-in, alive and
        the stop simulation together. Receiving a stop marker simulates
        the watcher: the addressed pair exits, the service goes off and
        stopped, and the marker is consumed. No real process is ever
        scanned, signalled or started, and no device data is touched."""
        return (
            '#!/system/bin/sh\n'
            'BASE=%s\nR=$BASE/runtime\nMOD=%s\n'
            'allowed() { [ ! -e "$R/not-allowed" ]; }\n'
            'service_state() {\n'
            '    service=unknown supervisor= core= status=\n'
            '    [ -s "$R/.test-state" ] || return 0\n'
            '    read -r service status supervisor core < "$R/.test-state"\n'
            '}\n'
            'guard_free() { return 0; }\n'
            'clock() { now=$(( ${now:-0} + 1 )); }\n'
            'alive() {\n'
            '    [ -s "$R/.test-state" ] || return 1\n'
            '    read -r a b c d < "$R/.test-state"\n'
            '    [ "$1" = "$c" ] || [ "$1" = "$d" ]\n'
            '}\n'
            'publish() (\n'
            '    /system/bin/printf \'stop %%s\\n\' "${1##*/}" >> "$R/test-ops.log"\n'
            '    [ "$2" = stop ] || return 1\n'
            '    /system/bin/printf \'%%s\\n\' "$2" > "$1.new.$$"\n'
            '    /system/bin/mv -f "$1.new.$$" "$1"\n'
            '    /system/bin/printf \'off stopped\\n\' > "$R/.test-state"\n'
            '    /system/bin/printf \'stopped\\n\' > "$R/status"\n'
            '    /system/bin/rm -f "$1" "$R/core.pid" "$R/watcher.lock"\n'
            ')\n'
            'studio_test_ps() {\n'
            '    /system/bin/printf \'PID NAME\\n%%s sh\\n\' "$$"\n'
            '    [ -s "$R/.test-state" ] || return 0\n'
            '    read -r s t u c < "$R/.test-state"\n'
            '    [ "$s" = on ] && /system/bin/printf \'%%s sing-box\\n\' "$c"\n'
            '    return 0\n'
            '}\n' % (self.base, self.module))

    def switch_entry(self):
        """The module's action-entry stand-in for the locked start: it
        records the core it started (by hash, from the isolated bin),
        the new PIDs and the status it came back in, answers the
        protocol with a valid fd 6 receipt pair, and drives the
        simulated service state. The status of each start is read from
        a fixed plan file, one line per start."""
        entry = self.module / 'scripts' / 'action.sh'
        entry.write_text(
            '#!/system/bin/sh\n'
            'BASE=%s\n'
            'R=$BASE/runtime\n'
            'n=$(/system/bin/cat "$R/test-start-n" 2>/dev/null '
            '|| /system/bin/echo 0)\n'
            'n=$((n + 1))\n'
            '/system/bin/printf \'%%s\\n\' "$n" > "$R/test-start-n"\n'
            'status=$(/system/bin/sed -n "${n}p" "$R/test-start-plan")\n'
            'sup=$((5000 + n * 1000))\n'
            'core=$((sup + 1))\n'
            'h=$(/system/bin/sha256sum "$BASE/bin/sing-box" '
            '| /system/bin/cut -d \' \' -f1)\n'
            '/system/bin/printf \'start %%s sup=%%s core=%%s status=%%s\\n\' '
            '"$h" "$sup" "$core" "$status" >> "$R/test-ops.log"\n'
            '/system/bin/printf \'%%s %%s\\n\' "$sup" "$core" >&6\n'
            '/system/bin/printf \'on %%s %%s %%s\\n\' "$status" "$sup" "$core" '
            '> "$R/.test-state"\n'
            % self.base)
        entry.chmod(0o700)
        return entry

    def test_apply_running_end_to_end(self):
        # A full running-service switch chain over the real CLI and the
        # real libraries: only the lifecycle (state, ps, clock, alive,
        # guard, stop marker) and the module's action entry are
        # simulated, all inside the temporary root. The stable core
        # runs as the saved user configuration with an old cache and
        # the builtin baseline present; the builtin is staged and
        # applied. The normal scenario commits after exactly one start;
        # the fallback scenario stops only the candidate's own start
        # instance, rolls the old core and cache back, and brings the
        # old service back with a second start of the old core.
        builtin_bin = fake_core(BUILTIN)
        builtin_hash = sha(builtin_bin)
        stable_hash = sha(self.bin_stable)
        for name, plan, committed in (
                ('normal', 'running\n', True),
                ('fallback', 'fallback\nrunning\n', False)):
            with self.subTest(name):
                self.render_real_switch_libraries(
                    lifecycle=self.running_lifecycle())
                script = self.render(self.default_pins())
                self.real_yq()
                (self.base / 'config').mkdir(exist_ok=True)
                self.mock_scripts()
                (self.module / 'scripts').mkdir(exist_ok=True)
                self.switch_entry()
                runtime = self.base / 'runtime'
                # The initial state: the stable core running the saved
                # user configuration, the old cache, the builtin
                # baseline - and no previous core, no residue.
                (self.base / 'bin' / 'sing-box').write_bytes(self.bin_stable)
                self.builtin_src().write_bytes(builtin_bin)
                self.previous_src().unlink(missing_ok=True)
                self.candidate().unlink(missing_ok=True)
                (self.base / 'cache.db').write_bytes(b'old cache data\n')
                (runtime / '.test-state').write_text('on running 4241 4242\n')
                (runtime / 'active.mode').write_text('user')
                (runtime / 'test-start-plan').write_text(plan)
                for leftover in ('test-ops.log', 'test-start-n', 'status',
                                 'not-allowed'):
                    (runtime / leftover).unlink(missing_ok=True)
                self.assertEqual(
                    self.run_core(script, 'stage', 'builtin').returncode, 0)
                result = self.run_core(script, 'apply', builtin_hash)
                # The recorded order: which stops were requested, and
                # which core each start ran.
                ops = (runtime / 'test-ops.log').read_text().splitlines()
                stops = [line for line in ops if line.startswith('stop ')]
                starts = [line for line in ops if line.startswith('start ')]
                if committed:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(
                        result.stdout,
                        '{"apply":"ok","sha256":"%s","was":"on"}\n'
                        % builtin_hash)
                    # The original service is stopped once, the new
                    # core started once, and it came back running.
                    self.assertEqual(stops, ['stop stop.4241'])
                    self.assertEqual(
                        starts,
                        ['start %s sup=6000 core=6001 status=running'
                         % builtin_hash])
                    self.assertEqual(
                        (self.base / 'bin' / 'sing-box').read_bytes(),
                        builtin_bin)
                    self.assertEqual(self.previous_src().read_bytes(),
                                     self.bin_stable)
                    self.assertFalse((self.base / 'cache.db').exists())
                    self.assertFalse(self.candidate().exists())
                    self.assertEqual(
                        (runtime / '.test-state').read_text(),
                        'on running 6000 6001\n')
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, '')
                    self.assertIn('previous service restored', result.stderr)
                    # The original stop, then only the candidate's own
                    # start instance is stopped - never the second
                    # start of the restored old core.
                    self.assertEqual(stops, ['stop stop.4241',
                                             'stop stop.6000'])
                    self.assertEqual(
                        starts,
                        ['start %s sup=6000 core=6001 status=fallback'
                         % builtin_hash,
                         'start %s sup=7000 core=7001 status=running'
                         % stable_hash])
                    # The old core and the old cache are back, nothing
                    # was published as previous, and the candidate
                    # survived the rollback untouched.
                    self.assertEqual(
                        (self.base / 'bin' / 'sing-box').read_bytes(),
                        self.bin_stable)
                    self.assertEqual((self.base / 'cache.db').read_bytes(),
                                     b'old cache data\n')
                    self.assertFalse(self.previous_src().exists())
                    self.assertEqual(self.candidate().read_bytes(),
                                     builtin_bin)
                    self.assertEqual(
                        (runtime / '.test-state').read_text(),
                        'on running 7000 7001\n')
                # Both scenarios: the builtin baseline never changed,
                # no transaction record in any form, no private temp
                # left, and nothing ever reached the network.
                self.assertEqual(self.builtin_src().read_bytes(), builtin_bin)
                for txnpath in ('.core-txn', '.core-txn-staging',
                                '.core-txn-cleanup'):
                    self.assertFalse((runtime / txnpath).exists())
                self.assertEqual(self.core_leftovers(), [])
                self.assertEqual(self.calls.read_text(), '')

    # -- the environment can never rewire the production script -------------
    def test_environment_cannot_override(self):
        # A verbatim copy: no pin or tool rewrites, only the isolated
        # lifecycle.sh beside it. Adversarial SH_SINGBOX_* values must be
        # ignored completely - paths come from lifecycle.sh only.
        script = self.render()
        decoy = self.root / 'decoy'
        (decoy / 'bin').mkdir(parents=True)
        (decoy / 'bin' / 'sing-box').write_bytes(b'decoy core')
        self.base.joinpath('bin', 'sing-box').write_bytes(b'real core')
        env = self.env(SH_SINGBOX_BASE=str(decoy),
                       SH_SINGBOX_MOD='/adversarial/module',
                       SH_SINGBOX_CURL=str(self.root / 'curl'),
                       SH_SINGBOX_CORE_BETA_SHA256='0' * 64,
                       SH_SINGBOX_CORE_BUILTIN_SHA256=sha(b'real core'),
                       SH_SINGBOX_CORE_BETA_VERSION='9.9.9')
        result = self.run_core(script, 'status', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report['module'], str(self.module))
        self.assertEqual(report['current']['sha256'], sha(b'real core'))
        self.assertEqual(report['candidate'], None)
        # The status of the decoy root is never inspected.
        self.assertEqual((decoy / 'bin' / 'sing-box').read_bytes(), b'decoy core')
        # A download under the same adversarial environment still uses the
        # real pins: no fixture can match them, and curl is never reached
        # from here anyway (status made no network call).
        self.assertEqual(self.calls.read_text(), '')


# -- installer built-in core snapshot (K06a) ------------------------------
class StudioBuiltinSnapshot(unittest.TestCase):
    """The installer snippet that stages the built-in core snapshot.

    The snippet is extracted from a real rendered Studio build - built
    once into a private temporary ZIP, never from a hand-copied file -
    and runs only against isolated temporary stage/payload trees inside
    this test session. The shipped payload binary is used read-only; no
    device data, process or privileged command is involved, and no
    repository file is ever modified.
    """

    @classmethod
    def setUpClass(cls):
        build = tempfile.TemporaryDirectory()
        cls.addClassCleanup(build.cleanup)
        result = subprocess.run(
            [sys.executable, str(ROOT / 'build-studio.py')],
            capture_output=True, text=True, timeout=240, cwd=str(ROOT),
            env={**os.environ, 'STUDIO_OUT_DIR': build.name})
        if result.returncode != 0:
            raise AssertionError(result.stderr)
        zip_path = next(Path(build.name).glob('*.zip'))
        cls.zip_path = zip_path
        cls.payload = Path(build.name) / 'payload'
        (cls.payload / 'bin').mkdir(parents=True)
        with zipfile.ZipFile(zip_path) as archive:
            installer = archive.read('scripts/install-full-data.sh').decode()
            (cls.payload / 'bin' / 'sing-box').write_bytes(
                archive.read('payload/bin/sing-box'))
        begin = ('# Studio built-in core snapshot: begin '
                 '(pin from scripts/studio-core.sh)\n')
        end = '# Studio built-in core snapshot: end'
        if installer.count(begin) != 1 or installer.count(end) != 1:
            raise AssertionError('unexpected snapshot markers in the rendered installer')
        cls.installer = installer
        cls.snippet = installer[installer.index(begin) + len(begin):installer.index(end)]
        # The rendered pin must appear exactly twice, be the catalog's
        # unique pin, and describe the binary the ZIP actually ships.
        pins = re.findall(r"'([0-9a-f]{64})'", cls.snippet)
        catalog = re.findall(r'(?m)^BUILTIN_SHA256=([0-9a-f]{64})$',
                             (ROOT / 'studio-core.sh').read_text())
        if len(pins) != 2 or pins[0] != pins[1] or catalog != [pins[0]]:
            raise AssertionError('snapshot pin does not match studio-core.sh')
        if sha((cls.payload / 'bin' / 'sing-box').read_bytes()) != pins[0]:
            raise AssertionError('snapshot pin does not match the shipped payload binary')
        cls.pin = pins[0]

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.count = 0

    def new_stage(self):
        """A fresh isolated staging tree with a core already in place."""
        self.count += 1
        self.stage = self.root / ('stage-%d' % self.count)
        (self.stage / 'bin').mkdir(parents=True)
        (self.stage / 'bin' / 'sing-box').write_bytes(b'user chosen core')
        return self.stage

    def snapshot(self):
        return self.stage / 'bin' / '.studio-builtin'

    def payload_core(self):
        return type(self).payload / 'bin' / 'sing-box'

    def leftovers(self):
        return sorted(p.name for p in (self.stage / 'bin').glob('.studio-builtin.*'))

    def run_snippet(self, payload):
        """Run the exact rendered snippet against an isolated tree."""
        driver = self.root / ('driver-%d.sh' % self.count)
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            'stage=%s\n'
            'payload=%s\n'
            'fail() { echo "installer error: $*" >&2; exit 1; }\n'
            % (self.stage, payload) + self.snippet)
        return subprocess.run(['/system/bin/sh', str(driver)],
                              capture_output=True, text=True, timeout=120)

    def test_rendered_placement_and_pin(self):
        chmod_line = 'chmod 700 "$stage/bin/sing-box" "$stage/bin/yq" "$stage/scripts/"*.sh'
        upgrade = '/system/bin/sh "$mod/scripts/studio-upgrade.sh" "$stage"'
        seed = 'BASE="$stage" seed_builtin "$stage/config"'
        begin = '# Studio built-in core snapshot: begin'
        for anchor in (chmod_line, upgrade, seed, begin):
            self.assertEqual(self.installer.count(anchor), 1, anchor)
        # The snippet runs on the permission-fixed stage tree, strictly
        # between the chmod step and the studio-upgrade call.
        self.assertLess(self.installer.index(chmod_line), self.installer.index(begin))
        self.assertLess(self.installer.index(begin), self.installer.index(upgrade))
        self.assertLess(self.installer.index(upgrade), self.installer.index(seed))
        # The complete rendered installer stays valid shell.
        check = subprocess.run(['/system/bin/sh', '-n'], input=self.installer,
                               capture_output=True, text=True)
        self.assertEqual(check.returncode, 0, check.stderr)

    def test_core_scripts_registered_verbatim(self):
        # All three catalog scripts ship exactly once, byte-for-byte
        # identical to their repository sources, and FILES.sha256 carries
        # the matching digest for every one of them. action.sh keeps the
        # locked core-switch entry point.
        with zipfile.ZipFile(type(self).zip_path) as archive:
            names = archive.namelist()
            manifest = dict((key, digest) for digest, key in
                            (line.split('  ', 1)
                             for line in archive.read('FILES.sha256').decode().splitlines()))
            for name in ('studio-core.sh', 'studio-core-service.sh',
                         'studio-core-transaction.sh'):
                key = 'scripts/' + name
                self.assertEqual(names.count(key), 1, key)
                content = archive.read(key)
                self.assertEqual(content, (ROOT / name).read_bytes(), key)
                self.assertEqual(manifest.get(key), sha(content), key)
            self.assertIn('--core-switch-locked',
                          archive.read('scripts/action.sh').decode())

    def test_fresh_install_stages_snapshot(self):
        stage = self.new_stage()
        (stage / 'bin' / 'yq').write_bytes(b'fresh staged yq')
        result = self.run_snippet(type(self).payload)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        snap = self.snapshot()
        self.assertTrue(snap.is_file() and not snap.is_symlink())
        self.assertEqual(snap.stat().st_mode & 0o777, 0o600)
        self.assertEqual(snap.read_bytes(), self.payload_core().read_bytes())
        self.assertEqual((stage / 'bin' / 'sing-box').read_bytes(), b'user chosen core')
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(sorted(p.name for p in (stage / 'bin').iterdir()),
                         ['.studio-builtin', 'sing-box', 'yq'])

    def test_upgrade_replaces_old_baseline_only(self):
        stage = self.new_stage()
        (stage / 'bin' / '.studio-previous').write_bytes(b'saved previous core')
        self.snapshot().write_bytes(b'old baseline snapshot')
        result = self.run_snippet(type(self).payload)
        self.assertEqual(result.returncode, 0, result.stderr)
        snap = self.snapshot()
        self.assertTrue(snap.is_file() and not snap.is_symlink())
        self.assertEqual(snap.stat().st_mode & 0o777, 0o600)
        self.assertEqual(snap.read_bytes(), self.payload_core().read_bytes())
        # The user core and the saved previous core are never touched.
        self.assertEqual((stage / 'bin' / 'sing-box').read_bytes(), b'user chosen core')
        self.assertEqual((stage / 'bin' / '.studio-previous').read_bytes(),
                         b'saved previous core')
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(sorted(p.name for p in (stage / 'bin').iterdir()),
                         ['.studio-builtin', '.studio-previous', 'sing-box'])

    def test_bad_source_rejected_state_kept(self):
        stage = self.new_stage()
        self.snapshot().write_bytes(b'old baseline snapshot')
        (stage / 'bin' / '.studio-previous').write_bytes(b'saved previous core')
        payload = self.root / 'tampered' / 'payload'
        (payload / 'bin').mkdir(parents=True)
        (payload / 'bin' / 'sing-box').write_bytes(b'tampered core')
        result = self.run_snippet(payload)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Built-in core hash mismatch.', result.stderr)
        # The refusal happens before any copy: the whole staging tree
        # keeps its previous state.
        self.assertEqual(self.snapshot().read_bytes(), b'old baseline snapshot')
        self.assertEqual((stage / 'bin' / 'sing-box').read_bytes(), b'user chosen core')
        self.assertEqual((stage / 'bin' / '.studio-previous').read_bytes(),
                         b'saved previous core')
        self.assertEqual(self.leftovers(), [])

    def test_unsafe_paths_refused_before_any_write(self):
        realdir = self.root / 'real-bin'
        realdir.mkdir()
        payload = type(self).payload

        def missing_source():
            stage = self.new_stage()
            empty = self.root / 'empty' / 'payload'
            (empty / 'bin').mkdir(parents=True)
            return empty, lambda: not self.snapshot().exists()

        def linked_source():
            stage = self.new_stage()
            linked = self.root / 'linked' / 'payload'
            (linked / 'bin').mkdir(parents=True)
            os.symlink(type(self).payload / 'bin' / 'sing-box',
                       linked / 'bin' / 'sing-box')
            return linked, lambda: not self.snapshot().exists()

        def linked_bin():
            stage = self.new_stage()
            (stage / 'bin').rename(self.root / 'plain-bin')
            os.symlink(realdir, stage / 'bin')
            return payload, lambda: (self.stage / 'bin').is_symlink()

        def linked_target():
            self.new_stage()
            os.symlink(self.root / 'elsewhere', self.snapshot())
            return payload, self.snapshot().is_symlink

        def directory_target():
            self.new_stage()
            self.snapshot().mkdir()
            return payload, self.snapshot().is_dir

        def linked_payload_bin():
            # A linked payload/bin that resolves to the real trusted tree:
            # the source must never be read through a link.
            self.new_stage()
            linked = self.root / 'linked-bin' / 'payload'
            (linked).mkdir(parents=True)
            os.symlink(type(self).payload / 'bin', linked / 'bin')
            return linked, lambda: not self.snapshot().exists()

        def linked_payload_root():
            self.new_stage()
            return (self.root / 'linked-root',
                    lambda: not self.snapshot().exists())

        os.symlink(type(self).payload, self.root / 'linked-root')
        for message, prepare in (
                ('Unsafe staging bin directory.', linked_bin),
                ('Unsafe built-in payload path.', linked_payload_bin),
                ('Unsafe built-in payload path.', linked_payload_root),
                ('Unsafe built-in core source.', missing_source),
                ('Unsafe built-in core source.', linked_source),
                ('Unsafe built-in core target.', linked_target),
                ('Unsafe built-in core target.', directory_target)):
            with self.subTest(message):
                source, intact = prepare()
                result = self.run_snippet(source)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                # Nothing was written into the staging tree...
                self.assertEqual(self.leftovers(), [])
                self.assertTrue(intact())
                # ...and the user core in the staging tree is untouched
                # (the linked-bin case moved the real one aside).
                real_bin = (self.root / 'plain-bin'
                            if (self.stage / 'bin').is_symlink()
                            else self.stage / 'bin')
                self.assertEqual(
                    (real_bin / 'sing-box').read_bytes(), b'user chosen core')


if __name__ == '__main__':
    unittest.main()

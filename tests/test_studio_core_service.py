"""Isolated tests for studio-core-service.sh: the switch pre-flight gate.

Everything runs inside a temporary directory without network access and
without touching device data. The library itself has no execution entry:
it is only ever sourced by a minimal test driver next to an isolated
lifecycle.sh stub. The stub's service_state is driven from a file the
test writes, and its guard_free is the real one verbatim, so a held
guard is proven against a genuine flock taken from this process. Only
the unambiguous states pass: on must be running in user mode with the
saved complete config and its flag standing and falling together, off
must be at rest with a free guard; everything else - the recovery and
setup statuses, recovering, stopping, unknown, blocked, a held guard,
and any link or special file - is refused. The snapshot is read-only:
the data tree is asserted byte-identical before and after every run.
"""
import fcntl
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / 'studio-core-service.sh'
# The production module source the mock entry reuses its lock logic from.
MODULE_LIFECYCLE = ROOT / 'test-module-src' / 'scripts' / 'lifecycle.sh'
# The production action entry whose inherited-lock start is tested.
MODULE_ACTION = ROOT / 'test-module-src' / 'scripts' / 'action.sh'


class SvcLib(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.base = self.root / 'data'
        self.r = self.base / 'runtime'
        (self.base / 'config').mkdir(parents=True)
        self.r.mkdir()
        # An isolated lifecycle stub: service_state is driven from a
        # file the test writes, guard_free is the real one verbatim.
        scripts = self.root / 'scripts'
        scripts.mkdir()
        (scripts / 'lifecycle.sh').write_text(
            '#!/system/bin/sh\n'
            'BASE=' + str(self.base) + '\n'
            'R=$BASE/runtime\n'
            'service_state() {\n'
            '    service=unknown supervisor= core= status=\n'
            '    [ -s "$R/.test-state" ] || return 0\n'
            '    read -r service status core < "$R/.test-state"\n'
            '    [ ! -s "$R/.test-sup" ] || read -r supervisor < "$R/.test-sup"\n'
            '}\n'
            'alive() {\n'
            '    [ -s "$R/.test-alive" ] || return 1\n'
            '    /system/bin/grep -qw -- "$1" "$R/.test-alive" 2>/dev/null\n'
            '}\n'
            'clock() {\n'
            '    now=$(/system/bin/cat "$R/.test-clock" 2>/dev/null || echo 0)\n'
            '    now=$((now + ${TEST_CLOCK_STEP:-1}))\n'
            '    /system/bin/printf "%s\\n" "$now" > "$R/.test-clock"\n'
            '}\n'
            'publish() {\n'
            '    /system/bin/printf "%s %s\\n" "$1" "$2" >> "$R/.test-publish"\n'
            '    [ -z "${PUBLISH_FAIL:-}" ] || return 1\n'
            '    /system/bin/printf "%s\\n" "$2" > "$1.new.$$" \\\n'
            '        && mv -f "$1.new.$$" "$1"\n'
            '}\n'
            'guard_free() (\n'
            '    [ -e "$R/watcher.guard" ] || exit 0\n'
            '    exec 8<"$R/watcher.guard"\n'
            '    /system/bin/flock -n 0 <&8\n'
            ')\n')
        (scripts / 'svc-driver.sh').write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'core_switch_snapshot\n'
            "/system/bin/printf 'was=%s\\n' \"$core_switch_was\"\n")
        (scripts / 'svc-driver.sh').chmod(0o700)
        (scripts / 'studio-core-service.sh').write_bytes(LIB.read_bytes())
        self.lib_copy = scripts / 'studio-core-service.sh'
        self.driver = scripts / 'svc-driver.sh'
        # A second driver for the pure PID check: the arguments are the
        # caller's, so the function sees them exactly as given.
        (scripts / 'svc-pids-driver.sh').write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'core_switch_match_pids "$@"\n'
            "/system/bin/printf 'ok\\n'\n")
        (scripts / 'svc-pids-driver.sh').chmod(0o700)
        self.pid_driver = scripts / 'svc-pids-driver.sh'

    # -- fixtures ----------------------------------------------------------
    def set_state(self, service, status=None, core=None):
        # None stands for "no state file at all": the real service_state
        # defaults to unknown there, and so does the stub. The third
        # word models the lifecycle-confirmed core PID.
        path = self.r / '.test-state'
        if service is None:
            path.unlink(missing_ok=True)
            return
        words = [service]
        if status is not None:
            words.append(status)
        if core is not None:
            words.append(core)
        path.write_text(' '.join(words))

    def set_mode(self, content):
        (self.r / 'active.mode').write_text(content)

    def complete(self, present):
        """The saved complete config and its flag: real files that
        stand and fall together, exactly as build-yq.sh leaves them."""
        for path, data in ((self.base / 'config' / 'config.json', b'{}'),
                           (self.r / '.complete-mode', b'')):
            if present:
                path.write_bytes(data)
            else:
                path.unlink(missing_ok=True)

    def guard(self):
        return self.r / 'watcher.guard'

    def clear(self, path):
        """Remove a fixture in any form - a plain file, a link (even a
        dangling one), a special file or a directory - so the next case
        always starts from a clean path."""
        if path.is_symlink() or path.exists():
            if path.is_dir() and not path.is_symlink():
                path.rmdir()
            else:
                path.unlink()

    def function_body(self, name):
        """The source of exactly one library function: from its own
        definition to its own closing brace at the start of a line -
        never past it into the next function. A missing boundary fails
        the test instead of silently reading to the end of the file."""
        text = LIB.read_text()
        self.assertIn(name + '() {', text)
        start = text.index(name + '() {')
        end = text.find('\n}\n', start)
        self.assertNotEqual(end, -1, 'no closing boundary for ' + name)
        return text[start:end]

    def run_snapshot(self, timeout=20):
        # A hang would surface as the timeout, so a fixture that blocks
        # a tool (a FIFO where a plain file is required) fails the run.
        return subprocess.run(
            ['/system/bin/sh', str(self.driver)],
            env={'PATH': '/system/bin'},
            capture_output=True, text=True, timeout=timeout)

    def assert_accepts(self, was):
        result = self.run_snapshot()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'was=%s\n' % was)
        return result

    def assert_rejects(self, message=None):
        result = self.run_snapshot()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertNotIn('was=', result.stdout)
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        if message is not None:
            self.assertIn(message, result.stderr)
        return result

    def tree(self):
        """Every entry under the data root, byte for byte - including
        the dotfiles the runtime is made of."""
        out = {}
        for dirpath, dirnames, filenames in os.walk(self.base):
            for name in dirnames + filenames:
                path = Path(dirpath) / name
                rel = str(path.relative_to(self.base))
                if path.is_symlink():
                    out[rel] = ('link', os.readlink(path))
                elif path.is_dir():
                    out[rel] = ('dir',)
                else:
                    out[rel] = ('file', path.read_bytes())
        return out

    # -- the library itself -------------------------------------------------
    def test_library_has_no_execution_entry(self):
        for argv in ([], ['snapshot']):
            with self.subTest(argv):
                result = subprocess.run(
                    ['/system/bin/sh', str(self.lib_copy), *argv],
                    env={'PATH': '/system/bin'},
                    capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 1)
                self.assertIn('sourced, not executed', result.stderr)

    def test_snapshot_survives_set_e_caller(self):
        # A future caller may run under set -e: the state functions
        # report through their variables, so their return status must
        # never kill the snapshot. The state file has no trailing
        # newline, so the stub's read returns non-zero while still
        # setting the state.
        driver = self.root / 'scripts' / 'svc-driver-e.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'core_switch_snapshot\n'
            "/system/bin/printf 'was=%s\\n' \"$core_switch_was\"\n")
        (self.r / '.test-state').write_text('off')
        self.guard().write_text('')
        result = subprocess.run(
            ['/system/bin/sh', str(driver)],
            env={'PATH': '/system/bin'},
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'was=off\n')

    # -- accepted states ----------------------------------------------------
    def test_on_running_user_without_complete_config(self):
        self.set_state('on', 'running')
        self.set_mode('user\n')
        self.complete(False)
        self.assert_accepts('on')

    def test_on_running_user_with_complete_config(self):
        self.set_state('on', 'running')
        self.set_mode('user\n')
        self.complete(True)
        self.assert_accepts('on')

    def test_off_without_guard_file(self):
        # The off branch needs none of the on-branch fixtures: a stopped
        # service accepts even with a user mode and a complete config
        # still on disk.
        self.set_state('off')
        self.set_mode('user\n')
        self.complete(True)
        self.assert_accepts('off')

    def test_off_with_free_guard_file(self):
        self.set_state('off')
        self.guard().write_text('')
        self.assert_accepts('off')

    # -- refused service states ---------------------------------------------
    def test_refuses_in_flight_states(self):
        for service in ('recovering', 'stopping', 'unknown', 'blocked'):
            with self.subTest(service):
                self.set_state(service)
                self.assert_rejects()
        with self.subTest('no state file'):
            self.set_state(None)
            self.assert_rejects()

    def test_refuses_recovery_statuses(self):
        # setup and running_default_providers run in user mode: the
        # status alone must refuse them. An empty status cannot come
        # from the real service_state, but is refused all the same.
        for status, mode in (('fallback', 'fallback\n'),
                             ('default', 'default\n'),
                             ('setup', 'user\n'),
                             ('running_default_providers', 'user\n')):
            with self.subTest(status):
                self.set_state('on', status)
                self.set_mode(mode)
                self.assert_rejects(
                    'Service is not running the saved user configuration.')
        with self.subTest('empty status'):
            self.set_state('on')
            self.set_mode('user\n')
            self.assert_rejects('Unexpected service status.')

    # -- the running mode ---------------------------------------------------
    def test_refuses_missing_or_wrong_mode(self):
        self.set_state('on', 'running')
        self.complete(True)
        with self.subTest('missing'):
            (self.r / 'active.mode').unlink(missing_ok=True)
            self.assert_rejects('Missing active mode.')
        for content in ('fallback\n', 'default\n', '\n', 'user extra\n'):
            with self.subTest(content):
                self.set_mode(content)
                self.assert_rejects('Service is not running in user mode.')

    def test_refuses_unsafe_mode_file(self):
        self.set_state('on', 'running')
        # Even a link to a perfectly valid mode file is refused: the
        # file, not the content behind it, is what is trusted.
        target = self.root / 'mode-user'
        target.write_text('user\n')
        mode = self.r / 'active.mode'
        for kind in ('link', 'fifo', 'dir'):
            with self.subTest(kind):
                self.clear(mode)
                if kind == 'link':
                    mode.symlink_to(target)
                elif kind == 'fifo':
                    os.mkfifo(str(mode))
                else:
                    mode.mkdir()
                self.assert_rejects('Unsafe active mode file.')

    # -- the complete config and its flag -----------------------------------
    def test_refuses_inconsistent_complete_mode(self):
        self.set_state('on', 'running')
        self.set_mode('user\n')
        full = self.base / 'config' / 'config.json'
        flag = self.r / '.complete-mode'
        with self.subTest('config without flag'):
            self.clear(full)
            self.clear(flag)
            full.write_bytes(b'{}')
            self.assert_rejects('Inconsistent complete-mode state.')
        with self.subTest('flag without config'):
            self.clear(full)
            self.clear(flag)
            flag.write_text('')
            self.assert_rejects('Inconsistent complete-mode state.')

    def test_refuses_unsafe_complete_files(self):
        self.set_state('on', 'running')
        self.set_mode('user\n')
        target = self.root / 'plain'
        target.write_bytes(b'{}')
        full = self.base / 'config' / 'config.json'
        flag = self.r / '.complete-mode'
        for path, kind, message in (
                (full, 'link', 'Unsafe complete config.'),
                (full, 'fifo', 'Unsafe complete config.'),
                (full, 'dir', 'Unsafe complete config.'),
                (flag, 'link', 'Unsafe complete-mode flag.'),
                (flag, 'fifo', 'Unsafe complete-mode flag.'),
                (flag, 'dir', 'Unsafe complete-mode flag.')):
            with self.subTest('%s:%s' % (path.name, kind)):
                # Both paths start clean, so only the fixture under test
                # decides which check refuses.
                self.clear(full)
                self.clear(flag)
                if kind == 'link':
                    path.symlink_to(target)
                elif kind == 'fifo':
                    os.mkfifo(str(path))
                else:
                    path.mkdir()
                self.assert_rejects(message)

    # -- the guard -----------------------------------------------------------
    def test_refuses_held_guard(self):
        self.set_state('off')
        guard = self.guard()
        guard.write_text('')
        # A genuine exclusive flock on the very file guard_free opens.
        holder = guard.open('r')
        self.addCleanup(holder.close)
        fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assert_rejects('The watcher guard is held.')
        # The same file, once released, is a free guard again.
        fcntl.flock(holder, fcntl.LOCK_UN)
        self.assert_accepts('off')

    def test_refuses_unsafe_guard_paths(self):
        self.set_state('off')
        target = self.root / 'guard-target'
        target.write_text('')
        guard = self.guard()
        for kind in ('link', 'dangling', 'fifo', 'dir'):
            with self.subTest(kind):
                self.clear(guard)
                if kind == 'link':
                    guard.symlink_to(target)
                elif kind == 'dangling':
                    guard.symlink_to(self.root / 'nowhere')
                elif kind == 'fifo':
                    os.mkfifo(str(guard))
                else:
                    guard.mkdir()
                self.assert_rejects('Unsafe watcher guard path.')

    # -- read-only -----------------------------------------------------------
    def test_snapshot_writes_nothing(self):
        self.set_state('on', 'running')
        self.set_mode('user\n')
        self.complete(True)
        (self.r / 'watcher.lock').write_text('')
        before = self.tree()
        self.assert_accepts('on')
        self.assertEqual(self.tree(), before)
        self.set_state('off')
        self.guard().write_text('')
        before = self.tree()
        self.assert_accepts('off')
        self.assertEqual(self.tree(), before)

    # -- core_switch_match_pids ----------------------------------------------
    def run_pids(self, *args, cwd=None):
        return subprocess.run(
            ['/system/bin/sh', str(self.pid_driver), *args],
            env={'PATH': '/system/bin'}, cwd=cwd,
            capture_output=True, text=True, timeout=20)

    def assert_pids_accepts(self, state, core, raw):
        result = self.run_pids(state, core, raw)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'ok\n')

    def assert_pids_rejects(self, state, core, raw, message=None):
        result = self.run_pids(state, core, raw)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        if message is not None:
            self.assertIn(message, result.stderr)

    def test_pids_on_accepts_only_the_core_pid(self):
        # Surrounding whitespace is inherent to a raw list string; it
        # still is a single PID, and it is the core's.
        for raw in ('123', ' 123', '123 ', '\t123', ' 123 \n\t '):
            with self.subTest(repr(raw)):
                self.assert_pids_accepts('on', '123', raw)

    def test_pids_on_rejects_extra_duplicate_or_wrong_pids(self):
        for raw in ('', '123 456', '123 123', '456', '123\n456',
                    '123 123 123', '456 123', '123a 45'):
            with self.subTest(repr(raw)):
                self.assert_pids_rejects(
                    'on', '123', raw, 'Foreign sing-box processes.')

    def test_pids_on_rejects_invalid_pids(self):
        for raw in ('abc', '12x', '-5', '1.5', '0', '0123'):
            with self.subTest(repr(raw)):
                self.assert_pids_rejects(
                    'on', '123', raw, 'Invalid sing-box PID.')
        # A recorded core PID that is not a number never matches a
        # valid scan word either.
        self.assert_pids_rejects('on', 'abc', 'abc', 'Invalid sing-box PID.')

    def test_pids_off_accepts_an_empty_list_only(self):
        # The recorded core PID is ignored when off: a leftover record
        # means nothing is running.
        for core in ('123', '0', '', 'abc'):
            with self.subTest(repr(core)):
                for raw in ('', ' ', '\t', '\n', ' \n\t '):
                    with self.subTest(repr(raw)):
                        self.assert_pids_accepts('off', core, raw)

    def test_pids_off_rejects_any_pid(self):
        for core, raw in (('123', '123'), ('', '123'), ('123', ' 123 '),
                          ('123', '123 123'), ('123', '123\n456')):
            with self.subTest((core, raw)):
                self.assert_pids_rejects(
                    'off', core, raw, 'Foreign sing-box processes.')

    def test_pids_rejects_unknown_state(self):
        for state in ('', 'ON', 'Off', 'stop', 'on off', 'unknown'):
            with self.subTest(repr(state)):
                self.assert_pids_rejects(
                    state, '123', '123', 'Unknown switch state.')

    def test_pids_rejects_wrong_argument_count(self):
        for argv in ((), ('on',), ('on', '123'),
                     ('on', '123', '456', '789')):
            with self.subTest(argv):
                result = self.run_pids(*argv)
                self.assertEqual(result.returncode, 1,
                                 result.stdout + result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertIn('Bad arguments.', result.stderr)

    def test_pids_never_expands_patterns(self):
        # The driver runs in a directory holding a file named exactly
        # like the core PID: a list word that looks like a pattern must
        # stay literal and be refused, never expanded into that match.
        room = self.root / 'pattern-room'
        room.mkdir()
        (room / '123').write_text('')
        result = self.run_pids('on', '123', '*', cwd=str(room))
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('Invalid sing-box PID.', result.stderr)
        result = self.run_pids('off', '123', '*', cwd=str(room))
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('Foreign sing-box processes.', result.stderr)

    def test_pids_uses_no_process_tools(self):
        # The check is pure string validation: the function body must
        # not look anything up, signal anything or re-assemble commands.
        body = LIB.read_text().split('core_switch_match_pids()', 1)[1]
        for banned in ('pidof', '/proc', 'kill', 'eval'):
            self.assertNotIn(banned, body, banned)

    def test_pids_preserves_caller_positionals(self):
        # The split happens out of the caller's way: the caller's own
        # arguments are still there after the check.
        driver = self.root / 'scripts' / 'svc-args-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'core_switch_match_pids "$@"\n'
            "/system/bin/printf '[%s]\\n' \"$@\"\n")
        result = subprocess.run(
            ['/system/bin/sh', str(driver), 'on', '123', ' 123 '],
            env={'PATH': '/system/bin'},
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '[on]\n[123]\n[ 123 ]\n')

    def test_pids_survives_set_e_caller(self):
        driver = self.root / 'scripts' / 'svc-pids-driver-e.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'core_switch_match_pids "$@"\n'
            "/system/bin/printf 'ok\\n'\n")
        for state, core, raw in (('on', '123', '123'), ('off', '123', '')):
            with self.subTest((state, core, raw)):
                result = subprocess.run(
                    ['/system/bin/sh', str(driver), state, core, raw],
                    env={'PATH': '/system/bin'},
                    capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, 'ok\n')

    # -- core_switch_scan_pids ----------------------------------------------
    def render_scan_lib(self):
        """The ps stub and the library copy with only the fixed ps path
        re-pointed at it; the repo source itself keeps /system/bin/ps.
        The stub replays a fixture listing, substituting the caller's
        own PID for the __SELF__ token so the self-visibility check is
        real. When PS_MARK names a path, the stub touches it: proof
        of whether the scan ran at all. When PS_STATE names a path,
        the stub counts its calls there and, past PS_FIRST_CALLS of
        them, replays PS_FIXTURE2 instead - the listing changing once
        the watched core has exited. When PS_REWRITE holds a path, a
        space and a value, that same counted threshold gates one more
        effect: the file at the path is overwritten with the value,
        so a state file can change between two readings that the
        library makes around the one scan."""
        stub = self.root / 'scripts' / 'ps-stub.sh'
        stub.write_text(
            '#!/system/bin/sh\n'
            '[ -z "${PS_MARK:-}" ] || : > "$PS_MARK"\n'
            '[ -z "${PS_EXIT:-}" ] || exit "$PS_EXIT"\n'
            'n=0\n'
            '[ -z "${PS_STATE:-}" ] || {\n'
            '    n=$(($(/system/bin/cat "$PS_STATE" 2>/dev/null || echo 0) + 1))\n'
            '    /system/bin/printf "%s\\n" "$n" > "$PS_STATE"\n'
            '}\n'
            'if [ -n "${PS_REWRITE:-}" ] && [ "$n" -gt "${PS_FIRST_CALLS:-1}" ]; then\n'
            '    /system/bin/printf "%s\\n" "${PS_REWRITE#* }" > "${PS_REWRITE%% *}"\n'
            'fi\n'
            '[ "$n" -gt "${PS_FIRST_CALLS:-1}" ] || '
            'exec /system/bin/sed "s/__SELF__/${SCAN_SELF:-0}/g" "${PS_FIXTURE:?}"\n'
            'exec /system/bin/sed "s/__SELF__/${SCAN_SELF:-0}/g" "${PS_FIXTURE2:?}"\n')
        stub.chmod(0o700)
        text = LIB.read_text()
        self.assertEqual(text.count('/system/bin/ps'), 1)
        scan_lib = self.root / 'scripts' / 'studio-core-scan.sh'
        scan_lib.write_text(text.replace('/system/bin/ps', str(stub)))
        return stub

    def render_scan(self):
        self.render_scan_lib()
        driver = self.root / 'scripts' / 'svc-scan-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-scan.sh"\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'core_switch_scan_pids\n'
            "/system/bin/printf 'pids=[%s]\\n' \"$svc_scan_pids\"\n")
        driver.chmod(0o700)
        return driver

    def run_scan(self, fixture, exit_code=None, timeout=20):
        env = {'PATH': '/system/bin'}
        if exit_code is not None:
            env['PS_EXIT'] = str(exit_code)
        return subprocess.run(
            ['/system/bin/sh', str(self.render_scan()), str(fixture)],
            env=env, capture_output=True, text=True, timeout=timeout)

    def assert_scan_accepts(self, fixture, expected):
        result = self.run_scan(fixture)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'pids=[%s]\n' % expected)

    def assert_scan_rejects(self, fixture=None, exit_code=None, message=None):
        result = self.run_scan(fixture, exit_code=exit_code)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        if message is not None:
            self.assertIn(message, result.stderr)

    def fixture(self, lines):
        path = self.root / 'listing.txt'
        path.write_text(''.join(line + '\n' for line in lines))
        return path

    def test_scan_uses_the_fixed_production_ps(self):
        # The repo source really calls the fixed command; the re-pointed
        # copy exists only inside this test run.
        self.assertEqual(
            LIB.read_text().count('/system/bin/ps -A -o PID,NAME'), 1)

    def test_scan_no_match_is_an_empty_list(self):
        self.assert_scan_accepts(self.fixture([
            '   PID NAME',
            ' __SELF__ sh',
            '  100 com.android.system',
            '  205 /system/bin/trickle',
        ]), '')

    def test_scan_collects_every_sing_box_instance(self):
        # By bare name and by a name that is a path ending in its last
        # segment; near-miss names stay out of the list.
        self.assert_scan_accepts(self.fixture([
            '   PID NAME',
            ' __SELF__ sh',
            '  1234 sing-box',
            '  5678 /data/adb/sh_singbox_test/bin/sing-box',
            '  2001 sing-boxy',
            '  2002 mysing-box',
            '  2003 /opt/not-sing-box',
            '  2004 com.foo:singbox',
            '  2005 sing-box',
        ]), '1234 5678 2005')

    def test_scan_refuses_a_failed_listing(self):
        self.assert_scan_rejects(
            exit_code=1, message='The process listing failed.')

    def test_scan_refuses_empty_output(self):
        # The command succeeds but prints nothing: no header to trust.
        self.assert_scan_rejects(
            self.fixture([]), message='The process listing cannot be parsed.')

    def test_scan_refuses_a_listing_without_itself(self):
        # A listing that cannot show the shell reading it is not
        # trusted, even when it otherwise looks complete.
        self.assert_scan_rejects(self.fixture([
            '   PID NAME',
            '  1234 sing-box',
        ]), message='The process listing is incomplete.')

    def test_scan_refuses_a_bad_header(self):
        self.assert_scan_rejects(self.fixture([
            '   PID COMMAND',
            ' __SELF__ sh',
        ]), message='The process listing cannot be parsed.')

    def test_scan_refuses_an_unparseable_line(self):
        for line in ('  abc sh', '  0 sing-box', '  0123 sing-box'):
            with self.subTest(line):
                self.assert_scan_rejects(self.fixture([
                    '   PID NAME',
                    ' __SELF__ sh',
                    line,
                ]), message='The process listing cannot be parsed.')

    def test_scan_refuses_a_row_without_a_name(self):
        # Reproduced from review: a PID with no name column parsed as
        # an empty match instead of refusing.
        self.assert_scan_rejects(self.fixture([
            '   PID NAME',
            ' __SELF__ sh',
            ' 1234',
        ]), message='The process listing cannot be parsed.')

    def test_scan_refuses_an_extra_header_column(self):
        # Reproduced from review: a header with an extra column must not
        # pass as the fixed listing's header.
        self.assert_scan_rejects(self.fixture([
            '   PID NAME EXTRA',
            ' __SELF__ sh',
        ]), message='The process listing cannot be parsed.')

    def test_scan_accepts_names_with_spaces(self):
        # A name may continue in further columns: both rows parse, the
        # sing-box one by its leading name word, the other as a plain
        # non-matching process.
        self.assert_scan_accepts(self.fixture([
            '   PID NAME',
            ' __SELF__ sh',
            '  205 /system/bin/trickle -v --strict',
            '  300 sing-box run -c config.json',
        ]), '300')

    def test_scan_survives_set_e_caller(self):
        fixture = self.fixture(['   PID NAME', ' __SELF__ sh', '  7 sing-box'])
        stub = self.root / 'scripts' / 'ps-stub.sh'
        stub.write_text(
            '#!/system/bin/sh\n'
            'exec /system/bin/sed "s/__SELF__/${SCAN_SELF:-0}/g" "${PS_FIXTURE:?}"\n')
        stub.chmod(0o700)
        scan_lib = self.root / 'scripts' / 'studio-core-scan.sh'
        scan_lib.write_text(
            LIB.read_text().replace('/system/bin/ps', str(stub)))
        driver = self.root / 'scripts' / 'svc-scan-driver-e.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-scan.sh"\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'core_switch_scan_pids\n'
            "/system/bin/printf 'pids=[%s]\\n' \"$svc_scan_pids\"\n")
        result = subprocess.run(
            ['/system/bin/sh', str(driver), str(fixture)],
            env={'PATH': '/system/bin'},
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'pids=[7]\n')

    # -- core_switch_preflight ----------------------------------------------
    def render_preflight(self):
        """A driver that runs the whole chained gate against the ps
        stub, reusing the isolated lifecycle stub and the re-pointed
        library copy; the state fixtures drive the snapshot the same
        way as the direct tests."""
        self.render_scan_lib()
        driver = self.root / 'scripts' / 'svc-preflight-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-scan.sh"\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'core_switch_preflight\n'
            "/system/bin/printf 'was=%s core=%s pids=[%s]\\n'"
            ' "$core_switch_was" "${core:-}" "$svc_scan_pids"\n')
        driver.chmod(0o700)
        return driver

    def run_preflight(self, fixture, exit_code=None, mark=None):
        env = {'PATH': '/system/bin'}
        if exit_code is not None:
            env['PS_EXIT'] = str(exit_code)
        if mark is not None:
            env['PS_MARK'] = str(mark)
        return subprocess.run(
            ['/system/bin/sh', str(self.render_preflight()), str(fixture)],
            env=env, capture_output=True, text=True, timeout=20)

    def assert_preflight_rejects(self, fixture, exit_code=None, message=None,
                                 mark=None):
        result = self.run_preflight(fixture, exit_code=exit_code, mark=mark)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        if message is not None:
            self.assertIn(message, result.stderr)

    def test_preflight_calls_the_gates_in_order(self):
        # The chain is exactly the three gates in the fixed order, with
        # the snapshot state, the lifecycle-confirmed core PID and the
        # scan result as the match input - and nothing else: no lock,
        # no exec, no entry point of its own.
        body = self.function_body('core_switch_preflight')
        gates = [body.index('core_switch_snapshot'),
                 body.index('core_switch_scan_pids'),
                 body.index('core_switch_match_pids "$core_switch_was" '
                            '"${core:-}" "$svc_scan_pids"')]
        self.assertEqual(gates, sorted(gates))
        for banned in ('exec ', 'flock', 'pidof'):
            self.assertNotIn(banned, body, banned)

    def test_preflight_on_with_own_pid_passes(self):
        self.set_state('on', 'running', '1234')
        self.set_mode('user\n')
        self.complete(True)
        mark = self.root / 'scan-ran'
        result = self.run_preflight(self.fixture([
            '   PID NAME',
            ' __SELF__ sh',
            ' 1234 sing-box',
        ]), mark=str(mark))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'was=on core=1234 pids=[1234]\n')
        # The recorded state, the confirmed core PID and the scan
        # result all stay with the caller - and the scan really ran.
        self.assertTrue(mark.exists())

    def test_preflight_off_with_empty_list_passes(self):
        self.set_state('off')
        self.guard().write_text('')
        result = self.run_preflight(self.fixture([
            '   PID NAME',
            ' __SELF__ sh',
            '  205 /system/bin/trickle',
        ]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'was=off core= pids=[]\n')

    def test_preflight_refuses_foreign_pids(self):
        # On: an extra sing-box instance next to the core's own PID.
        self.set_state('on', 'running', '1234')
        self.set_mode('user\n')
        self.complete(False)
        self.assert_preflight_rejects(self.fixture([
            '   PID NAME',
            ' __SELF__ sh',
            ' 1234 sing-box',
            ' 5678 /data/adb/sh_singbox_test/bin/sing-box',
        ]), message='Foreign sing-box processes.')
        # Off: any sing-box at all is a foreign process.
        self.set_state('off')
        self.assert_preflight_rejects(self.fixture([
            '   PID NAME',
            ' __SELF__ sh',
            ' 5678 sing-box',
        ]), message='Foreign sing-box processes.')

    def test_preflight_refuses_a_failed_scan(self):
        self.set_state('on', 'running', '1234')
        self.set_mode('user\n')
        self.complete(True)
        self.assert_preflight_rejects(
            self.fixture(['   PID NAME', ' __SELF__ sh']),
            exit_code=1, message='The process listing failed.')

    def test_preflight_rejects_bad_state_before_scanning(self):
        # A state the snapshot refuses stops the chain before the
        # listing runs at all: the scan marker never appears.
        self.set_state('unknown')
        mark = self.root / 'scan-ran'
        self.assert_preflight_rejects(
            self.fixture(['   PID NAME', ' __SELF__ sh']),
            message='Service state is unknown.', mark=str(mark))
        self.assertFalse(mark.exists(), 'the scan ran on a refused state')

    # -- core_switch_confirm_stopped ----------------------------------------
    def render_confirm(self):
        """A driver for the last read-only stop confirmation, against
        the ps stub and the mock alive of the isolated lifecycle. The
        recorded switch state is pre-set by the driver, so the output
        proves the confirmation leaves it untouched."""
        self.render_scan_lib()
        driver = self.root / 'scripts' / 'svc-confirm-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-scan.sh"\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'shift\n'
            'core_switch_was=off\n'
            'core_switch_confirm_stopped "$@"\n'
            "/system/bin/printf 'was=%s pids=[%s]\\n'"
            ' "$core_switch_was" "$svc_scan_pids"\n')
        driver.chmod(0o700)
        return driver

    def run_confirm(self, fixture, *args, exit_code=None):
        env = {'PATH': '/system/bin'}
        if exit_code is not None:
            env['PS_EXIT'] = str(exit_code)
        return subprocess.run(
            ['/system/bin/sh', str(self.render_confirm()), str(fixture), *args],
            env=env, capture_output=True, text=True, timeout=20)

    def assert_confirm_accepts(self, fixture, *args):
        result = self.run_confirm(fixture, *args)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'was=off pids=[]\n')

    def assert_confirm_rejects(self, fixture, *args, message=None,
                               exit_code=None):
        result = self.run_confirm(fixture, *args, exit_code=exit_code)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        if message is not None:
            self.assertIn(message, result.stderr)

    def set_alive(self, *pids):
        # The mock alive: exactly the listed PIDs count as living.
        path = self.r / '.test-alive'
        if pids:
            path.write_text(' '.join(str(p) for p in pids))
        else:
            path.unlink(missing_ok=True)

    def remove_any(self, path):
        if path.is_symlink() or path.exists():
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            else:
                path.unlink()

    def stopped_fixture(self, lines=None):
        """The full green stop state: both PIDs dead, no runtime pid
        records, the status file saying stopped, a free guard, and a
        listing with nothing matching."""
        self.set_alive()
        (self.r / 'status').write_text('stopped\n')
        self.guard().write_text('')
        if lines is None:
            lines = ['   PID NAME', ' __SELF__ sh', '  205 /system/bin/trickle']
        return self.fixture(lines)

    def test_confirm_stopped_passes(self):
        fixture = self.stopped_fixture()
        self.assert_confirm_accepts(fixture, '100', '200')
        # No guard file at all is equally fine.
        self.guard().unlink()
        self.assert_confirm_accepts(fixture, '100', '200')

    def test_confirm_stopped_rejects_a_leftover_watcher_lock_file(self):
        # The watcher must re-create the lock path itself after the
        # core swap; a plain leftover file in its place makes that
        # mkdir fail and the restart with it, so nothing may be left
        # there at all.
        fixture = self.stopped_fixture()
        (self.r / 'watcher.lock').write_text('')
        self.assert_confirm_rejects(fixture, '100', '200',
                                     message='The watcher lock is still present.')

    def test_confirm_stopped_rejects_invalid_pids(self):
        fixture = self.stopped_fixture()
        for args in ((), ('100',), ('100', '200', '300')):
            with self.subTest(args):
                self.assert_confirm_rejects(fixture, *args,
                                            message='Bad arguments.')
        for args in (('0', '200'), ('1', '200'), ('abc', '200'),
                     ('0123', '200'), ('', '200'), ('100', '1'),
                     ('100', '0'), ('100', 'abc'), ('100', '')):
            with self.subTest(args):
                self.assert_confirm_rejects(fixture, *args,
                                            message='Invalid process ID.')

    def test_confirm_stopped_rejects_still_alive(self):
        fixture = self.stopped_fixture()
        self.set_alive('100')
        self.assert_confirm_rejects(
            fixture, '100', '200', message='The supervisor is still running.')
        self.set_alive('200')
        self.assert_confirm_rejects(
            fixture, '100', '200', message='The core is still running.')

    def test_confirm_stopped_rejects_leftover_pid_records(self):
        fixture = self.stopped_fixture()
        core_pid = self.r / 'core.pid'
        lock = self.r / 'watcher.lock'
        for kind in ('file', 'dangling'):
            with self.subTest(('core.pid', kind)):
                self.clear(core_pid)
                self.remove_any(lock)
                if kind == 'file':
                    core_pid.write_text('200\n')
                else:
                    core_pid.symlink_to(self.root / 'nowhere')
                self.assert_confirm_rejects(
                    fixture, '100', '200',
                    message='The runtime still records a process.')
        for kind in ('file', 'dangling'):
            with self.subTest(('watcher.lock/pid', kind)):
                self.clear(core_pid)
                self.remove_any(lock)
                lock.mkdir()
                if kind == 'file':
                    (lock / 'pid').write_text('100\n')
                else:
                    (lock / 'pid').symlink_to(self.root / 'nowhere')
                # The lock directory itself is a leftover: the parent
                # is refused before the pid child under it is even
                # looked at.
                self.assert_confirm_rejects(
                    fixture, '100', '200',
                    message='The watcher lock is still present.')

    def test_confirm_stopped_rejects_unsafe_watcher_lock(self):
        # Whatever form the leftover lock path takes - a directory,
        # a plain file, a FIFO, a link, even a dangling one - the
        # confirmation refuses it, and a link is refused as the
        # parent itself, before anything under it is followed.
        fixture = self.stopped_fixture()
        lock = self.r / 'watcher.lock'
        for kind in ('dir', 'file', 'fifo', 'link', 'dangling'):
            with self.subTest(kind):
                self.remove_any(lock)
                if kind == 'dir':
                    lock.mkdir()
                elif kind == 'file':
                    lock.write_text('')
                elif kind == 'fifo':
                    os.mkfifo(str(lock))
                elif kind == 'link':
                    lock.symlink_to(self.root)
                else:
                    lock.symlink_to(self.root / 'nowhere')
                self.assert_confirm_rejects(
                    fixture, '100', '200',
                    message='The watcher lock is still present.')

    def test_confirm_stopped_rejects_bad_status(self):
        fixture = self.stopped_fixture()
        status = self.r / 'status'
        for kind, message in (
                ('missing', 'Unsafe status file.'),
                ('link', 'Unsafe status file.'),
                ('fifo', 'Unsafe status file.'),
                ('running', 'The service did not stop.'),
                ('empty', 'The service did not stop.')):
            with self.subTest(kind):
                self.clear(status)
                if kind == 'link':
                    status.symlink_to(fixture)
                elif kind == 'fifo':
                    os.mkfifo(str(status))
                elif kind == 'running':
                    status.write_text('running\n')
                elif kind == 'empty':
                    status.write_text('')
                self.assert_confirm_rejects(fixture, '100', '200',
                                            message=message)

    def test_confirm_stopped_rejects_guard_issues(self):
        fixture = self.stopped_fixture()
        guard = self.guard()
        # A FIFO must be refused before it is ever opened - no hang.
        self.clear(guard)
        os.mkfifo(str(guard))
        self.assert_confirm_rejects(fixture, '100', '200',
                                    message='Unsafe watcher guard path.')
        # A held guard is refused; released, the same file passes.
        self.clear(guard)
        guard.write_text('')
        holder = guard.open('r')
        self.addCleanup(holder.close)
        fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assert_confirm_rejects(fixture, '100', '200',
                                    message='The watcher guard is held.')
        fcntl.flock(holder, fcntl.LOCK_UN)
        self.assert_confirm_accepts(fixture, '100', '200')
        # A dangling guard link is refused too.
        self.clear(guard)
        guard.symlink_to(self.root / 'nowhere')
        self.assert_confirm_rejects(fixture, '100', '200',
                                    message='Unsafe watcher guard path.')

    def test_confirm_stopped_rejects_scan_results(self):
        # A foreign sing-box PID in the listing, and a failed listing
        # that must not pass as an empty one.
        self.assert_confirm_rejects(
            self.stopped_fixture(['   PID NAME', ' __SELF__ sh',
                                  ' 5678 sing-box']),
            '100', '200', message='Foreign sing-box processes.')
        self.assert_confirm_rejects(
            self.stopped_fixture(), '100', '200', exit_code=1,
            message='The process listing failed.')

    def test_confirm_stopped_uses_no_process_tools(self):
        # Read-only judgement: alive decides liveness, the scan feeds
        # the off match, and nothing waits, signals, re-assembles
        # commands or touches the recorded switch state.
        body = self.function_body('core_switch_confirm_stopped')
        self.assertLess(body.index('core_switch_scan_pids'),
                        body.index('core_switch_match_pids off'))
        self.assertIn('alive', body)
        self.assertIn('guard_free', body)
        for banned in ('kill', 'pidof', 'sleep', 'eval', '/proc',
                       'core_switch_was='):
            self.assertNotIn(banned, body, banned)

    # -- core_switch_request_stop -------------------------------------------
    def render_request(self):
        """A driver for the stop request against the ps stub and the
        mocked publish of the isolated lifecycle. STAGE_BAIT lets a
        case pre-create the staging path under the driver's own PID -
        the very one the checked write would use - and PUBLISH_FAIL
        makes the mock refuse while the log still records the call.
        REQ_RECEIPT_SUP and REQ_RECEIPT_CORE pre-load the restart
        receipt pair the failed-start form must match."""
        self.render_scan_lib()
        driver = self.root / 'scripts' / 'svc-request-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-scan.sh"\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'REQ_SUP=$2\n'
            'shift\n'
            '[ -z "${REQ_RECEIPT_SUP:-}" ] || svc_run_sup_pid=$REQ_RECEIPT_SUP\n'
            '[ -z "${REQ_RECEIPT_CORE:-}" ] || svc_run_core_pid=$REQ_RECEIPT_CORE\n'
            '[ -z "${STAGE_BAIT:-}" ] || : > "$R/stop.$REQ_SUP.new.$$"\n'
            'core_switch_request_stop "$@"\n'
            '/system/bin/printf \'was=%s\\n\' "$core_switch_was"\n'
            'if [ -e "$R/stop.$REQ_SUP" ]; then\n'
            '    /system/bin/printf \'marker=[%s]\\n\' "$(cat "$R/stop.$REQ_SUP")"\n'
            'else\n'
            '    /system/bin/printf \'marker=[]\\n\'\n'
            'fi\n')
        driver.chmod(0o700)
        return driver

    def run_request(self, fixture, *args, stage_bait=False, publish_fail=False,
                    receipt=None, ps_rewrite=None):
        env = {'PATH': '/system/bin'}
        if stage_bait:
            env['STAGE_BAIT'] = '1'
        if publish_fail:
            env['PUBLISH_FAIL'] = '1'
        if receipt is not None:
            env['REQ_RECEIPT_SUP'] = receipt[0]
            env['REQ_RECEIPT_CORE'] = receipt[1]
        if ps_rewrite is not None:
            # The one ps call happens between the two state readings;
            # past a zero threshold the stub rewrites the file named by
            # the first word with the rest of the value, and replays
            # the same listing - so the second reading sees the change.
            env['PS_STATE'] = str(self.r / '.test-ps')
            env['PS_FIRST_CALLS'] = '0'
            env['PS_FIXTURE2'] = str(fixture)
            env['PS_REWRITE'] = ps_rewrite
        return subprocess.run(
            ['/system/bin/sh', str(self.render_request()), str(fixture), *args],
            env=env, capture_output=True, text=True, timeout=20)

    def assert_request_rejects(self, fixture, *args, message=None, **kw):
        result = self.run_request(fixture, *args, **kw)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        if message is not None:
            self.assertIn(message, result.stderr)

    def set_sup(self, pid):
        # The supervisor identity the stubbed service_state reports.
        path = self.r / '.test-sup'
        if pid is None:
            path.unlink(missing_ok=True)
        else:
            path.write_text(str(pid))

    def publish_log(self):
        path = self.r / '.test-publish'
        return path.read_text() if path.exists() else ''

    def on_fixture(self, lines=None):
        """The green on state: running the saved user config, the
        supervisor 100 and core 200 confirmed by the lifecycle, and a
        listing showing only the core itself."""
        self.set_state('on', 'running', '200')
        self.set_sup('100')
        self.set_mode('user\n')
        self.complete(True)
        if lines is None:
            lines = ['   PID NAME', ' __SELF__ sh', ' 200 sing-box']
        return self.fixture(lines)

    def test_request_stop_publishes_the_single_marker(self):
        fixture = self.on_fixture()
        result = self.run_request(fixture, '100', '200')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'was=on\nmarker=[stop]\n')
        # One marker, for this supervisor only, with the one protocol
        # word, and no staging path left behind.
        marker = self.r / 'stop.100'
        self.assertEqual(marker.read_text(), 'stop\n')
        self.assertEqual(sorted(p.name for p in self.r.glob('stop.*')),
                         ['stop.100'])
        self.assertEqual(list(self.r.glob('stop.*.new.*')), [])
        self.assertEqual(self.publish_log(), str(marker) + ' stop\n')

    def test_request_stop_rejects_bad_args(self):
        fixture = self.on_fixture()
        for args in ((), ('100',), ('100', '200', '300')):
            with self.subTest(args):
                self.assert_request_rejects(fixture, *args,
                                             message='Bad arguments.')
        for args in (('0', '200'), ('1', '200'), ('abc', '200'),
                     ('0123', '200'), ('', '200'), ('100', '1'),
                     ('100', '0'), ('100', 'abc'), ('100', ''),
                     ('100', '100')):
            with self.subTest(args):
                self.assert_request_rejects(fixture, *args,
                                             message='Invalid process ID.')
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.publish_log(), '')

    def test_request_stop_rejects_a_non_on_state(self):
        # Off passes the pre-flight cleanly - and is still refused:
        # only an on service may be asked to stop.
        self.set_state('off')
        self.guard().write_text('')
        self.assert_request_rejects(
            self.fixture(['   PID NAME', ' __SELF__ sh']), '100', '200',
            message='The service is not on.')
        self.set_state('stopping')
        self.assert_request_rejects(
            self.fixture(['   PID NAME', ' __SELF__ sh']), '100', '200',
            message='Service is stopping.')
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.publish_log(), '')

    def test_request_stop_rejects_identity_change(self):
        # The lifecycle now reports supervisor 101, not the confirmed
        # 100 the caller carries.
        fixture = self.on_fixture()
        self.set_sup('101')
        self.assert_request_rejects(fixture, '100', '200',
                                    message='The confirmed process identity '
                                           'changed.')
        # And a new core 201: the scan agrees with it, and the stale
        # confirmed pair is still refused.
        self.set_sup('100')
        self.set_state('on', 'running', '201')
        self.assert_request_rejects(
            self.fixture(['   PID NAME', ' __SELF__ sh', ' 201 sing-box']),
            '100', '200',
            message='The confirmed process identity changed.')
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.publish_log(), '')

    def test_request_stop_rejects_occupied_marker_paths(self):
        fixture = self.on_fixture()
        marker = self.r / 'stop.100'
        for kind in ('file', 'link', 'dangling'):
            with self.subTest(kind):
                self.clear(marker)
                if kind == 'file':
                    marker.write_text('junk\n')
                elif kind == 'link':
                    marker.symlink_to(self.r / 'status')
                else:
                    marker.symlink_to(self.root / 'nowhere')
                self.assert_request_rejects(fixture, '100', '200',
                                            message='A stop marker is '
                                                   'already present.')
                if kind == 'file':
                    # The occupied marker is never overwritten.
                    self.assertEqual(marker.read_text(), 'junk\n')
        # A leftover staging path under the caller's own PID is just
        # as occupied, and the write is never attempted.
        self.clear(marker)
        self.assert_request_rejects(fixture, '100', '200',
                                    message='A stop marker is already '
                                           'present.',
                                    stage_bait=True)
        self.assertEqual(list(self.r.glob('stop.100')), [])
        self.assertEqual(self.publish_log(), '')

    def test_request_stop_rejects_a_failed_write(self):
        fixture = self.on_fixture()
        self.assert_request_rejects(fixture, '100', '200',
                                    message='The stop request failed.',
                                    publish_fail=True)
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.publish_log().count(' stop\n'), 1)

    def test_request_stop_is_only_a_request(self):
        # The pre-flight re-run comes before the single protocol write,
        # and nothing waits, signals, re-runs a confirmation, starts
        # or stops anything by itself.
        body = self.function_body('core_switch_request_stop')
        self.assertLess(body.index('core_switch_preflight'),
                        body.index('publish "$svc_req_target" stop'))
        self.assertEqual(
            body.count('publish "$svc_req_target" stop'), 1)
        for banned in ('kill', 'pidof', 'sleep', 'eval', 'exec ',
                       'core_switch_confirm_stopped', 'core_switch_was='):
            self.assertNotIn(banned, body, banned)

    def failed_start_fixture(self, status):
        """The state a failed restart itself leaves: on, but in one of
        the four statuses short of the saved user run, with the
        receipt pair 100/200 confirmed by the lifecycle and only the
        restarted core itself in the listing."""
        self.set_state('on', status, '200')
        self.set_sup('100')
        return self.fixture(['   PID NAME', ' __SELF__ sh', ' 200 sing-box'])

    def test_request_stop_failed_start_publishes_for_all_four_statuses(self):
        # The internal three-word stop of a failed start: every one of
        # the four statuses a failed start itself leaves is stoppable,
        # and the very same single marker goes out for the receipt pair.
        for status in ('fallback', 'default', 'setup',
                       'running_default_providers'):
            with self.subTest(status):
                fixture = self.failed_start_fixture(status)
                result = self.run_request(fixture, '100', '200',
                                          'failed_start',
                                          receipt=('100', '200'))
                self.assertEqual(result.returncode, 0, result.stderr)
                # The internal form runs no plain pre-flight, so no
                # switch state is fabricated on the way.
                self.assertEqual(result.stdout, 'was=\nmarker=[stop]\n')
                marker = self.r / 'stop.100'
                self.assertEqual(marker.read_text(), 'stop\n')
                self.assertEqual(sorted(p.name for p in self.r.glob('stop.*')),
                                 ['stop.100'])
                self.assertEqual(list(self.r.glob('stop.*.new.*')), [])
                self.assertEqual(self.publish_log(), str(marker) + ' stop\n')
                self.clear(marker)
                (self.r / '.test-publish').unlink()

    def test_request_stop_failed_start_requires_the_receipt_pair(self):
        # A start that proved no receipt is never stopped by name, and
        # a pair that differs from the receipt in either word is
        # refused - nothing is written in any of the three shapes.
        fixture = self.failed_start_fixture('fallback')
        self.assert_request_rejects(
            fixture, '100', '200', 'failed_start',
            message='The restart receipt does not match.')
        for receipt in (('101', '200'), ('100', '201')):
            with self.subTest(receipt):
                self.assert_request_rejects(
                    fixture, '100', '200', 'failed_start',
                    message='The restart receipt does not match.',
                    receipt=receipt)
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.publish_log(), '')

    def test_request_stop_failed_start_refuses_a_running_or_foreign_listing(
            self):
        # A running service is not a failed start - it keeps the plain
        # form - and a listing that shows a sing-box beside the
        # restarted core is a foreign process: neither is addressed,
        # no marker, no publish.
        self.set_state('on', 'running', '200')
        self.set_sup('100')
        self.assert_request_rejects(
            self.fixture(['   PID NAME', ' __SELF__ sh', ' 200 sing-box']),
            '100', '200', 'failed_start',
            message='The service is not in a failed start.',
            receipt=('100', '200'))
        self.failed_start_fixture('fallback')
        self.assert_request_rejects(
            self.fixture(['   PID NAME', ' __SELF__ sh', ' 200 sing-box',
                          ' 300 sing-box']),
            '100', '200', 'failed_start',
            message='Foreign sing-box processes.',
            receipt=('100', '200'))
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.publish_log(), '')

    def test_request_stop_failed_start_refuses_a_changed_identity(self):
        # The lifecycle now reports another supervisor, or another
        # core the scan agrees with: the stale receipt pair is refused
        # on the first reading already.
        fixture = self.failed_start_fixture('fallback')
        self.set_sup('101')
        self.assert_request_rejects(fixture, '100', '200', 'failed_start',
                                     message='The confirmed process identity '
                                            'changed.',
                                     receipt=('100', '200'))
        self.set_sup('100')
        self.set_state('on', 'fallback', '201')
        self.assert_request_rejects(
            self.fixture(['   PID NAME', ' __SELF__ sh', ' 201 sing-box']),
            '100', '200', 'failed_start',
            message='The confirmed process identity changed.',
            receipt=('100', '200'))
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.publish_log(), '')

    def test_request_stop_failed_start_rereads_the_state_and_identity(self):
        # The state is read a second time after the scan: a status that
        # changed to running mid-request, or a supervisor that was
        # replaced in between, is never addressed by the stale pair.
        # The ps stub rewrites the state files on its single call,
        # between the two readings.
        fixture = self.failed_start_fixture('fallback')
        state_path = self.r / '.test-state'
        sup_path = self.r / '.test-sup'
        for path, content, message in (
                (state_path, 'on running 200',
                 'The service is not in a failed start.'),
                (sup_path, '101',
                 'The confirmed process identity changed.')):
            with self.subTest(content):
                # Reset what the previous subtest rewrote.
                self.failed_start_fixture('fallback')
                self.assert_request_rejects(
                    fixture, '100', '200', 'failed_start', message=message,
                    receipt=('100', '200'),
                    ps_rewrite='%s %s' % (path, content))
                self.assertFalse((self.r / 'stop.100').exists())
                self.assertEqual(self.publish_log(), '')

    def test_request_stop_failed_start_keeps_the_plain_form_strict(self):
        # The internal form does not loosen the plain two-word request:
        # a failed-start state still fails the plain pre-flight exactly
        # as before, and any other third word is just bad arguments.
        for status in ('fallback', 'default', 'setup',
                      'running_default_providers'):
            with self.subTest(status):
                self.assert_request_rejects(
                    self.failed_start_fixture(status), '100', '200',
                    message='Service is not running the saved user '
                           'configuration.')
        for extra in (('running',), ('',), ('failed-start',),
                      ('failed_start', 'x')):
            with self.subTest(extra):
                self.assert_request_rejects(
                    self.failed_start_fixture('fallback'),
                    '100', '200', *extra,
                    message='Bad arguments.')
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.publish_log(), '')

    # -- core_switch_wait_stopped ------------------------------------------
    def render_wait(self):
        """The library copy with both fixed tools re-pointed at
        stubs: the ps stub from the scan tests, and a sleep stub that
        counts its calls and, after DIE_AT of them, clears the mock
        alive list - so the processes exit on their own mid-wait. The
        mock clock advances in tenths of a second, TEST_CLOCK_STEP
        per call."""
        sleep_stub = self.root / 'scripts' / 'sleep-stub.sh'
        sleep_stub.write_text(
            '#!/system/bin/sh\n'
            'R=${R:?}\n'
            'n=$(($(/system/bin/cat "$R/.test-sleeps" 2>/dev/null || echo 0) + 1))\n'
            '/system/bin/printf "%s\\n" "$n" > "$R/.test-sleeps"\n'
            '[ "$n" -lt "${DIE_AT:-1}" ] || rm -f "$R/.test-alive"\n')
        sleep_stub.chmod(0o700)
        text = LIB.read_text()
        self.assertEqual(text.count('/system/bin/sleep'), 1)
        self.render_scan_lib()
        scan_text = (self.root / 'scripts' / 'studio-core-scan.sh').read_text()
        wait_lib = self.root / 'scripts' / 'studio-core-wait.sh'
        wait_lib.write_text(scan_text.replace('/system/bin/sleep',
                                               str(sleep_stub)))
        driver = self.root / 'scripts' / 'svc-wait-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-wait.sh"\n'
            'R=$BASE/runtime; export R\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'shift\n'
            'core_switch_wait_stopped "$@"\n'
            "/system/bin/printf 'done\\n'\n")
        driver.chmod(0o700)
        return driver

    def run_wait(self, fixture, *args, clock_step=None, die_at=None):
        env = {'PATH': '/system/bin'}
        if clock_step is not None:
            env['TEST_CLOCK_STEP'] = str(clock_step)
        if die_at is not None:
            env['DIE_AT'] = str(die_at)
        return subprocess.run(
            ['/system/bin/sh', str(self.render_wait()), str(fixture), *args],
            env=env, capture_output=True, text=True, timeout=20)

    def assert_wait_rejects(self, fixture, *args, message=None, **kw):
        result = self.run_wait(fixture, *args, **kw)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        if message is not None:
            self.assertIn(message, result.stderr)

    def sleep_count(self):
        path = self.r / '.test-sleeps'
        return int(path.read_text()) if path.exists() else 0

    def test_wait_stopped_succeeds_immediately(self):
        # Both PIDs are already gone: no interval is slept through, and
        # the one confirmation passes over the clean stop state.
        fixture = self.stopped_fixture()
        result = self.run_wait(fixture, '100', '200')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'done\n')
        self.assertEqual(self.sleep_count(), 0)
        self.assertEqual((self.r / '.test-clock').read_text(), '1\n')
        self.assertFalse((self.r / 'stop.100').exists())

    def test_wait_stopped_succeeds_after_a_delay(self):
        # Both PIDs keep answering for two intervals, then exit on
        # their own; the wait rides it out and confirms once.
        fixture = self.stopped_fixture()
        self.set_alive('100', '200')
        result = self.run_wait(fixture, '100', '200', die_at=2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'done\n')
        self.assertEqual(self.sleep_count(), 2)

    def test_wait_stopped_times_out(self):
        # The clock races past the ten second ceiling while both PIDs
        # keep answering: refused, with nothing cleaned up behind it.
        fixture = self.stopped_fixture()
        self.set_alive('100', '200')
        self.assert_wait_rejects(fixture, '100', '200',
                                 message='The service did not stop in time.',
                                 clock_step=60, die_at=999)
        self.assertEqual(self.sleep_count(), 1)
        # The mock alive list is untouched - no signal was ever sent.
        self.assertEqual((self.r / '.test-alive').read_text(), '100 200')

    def test_wait_stopped_rejects_a_leftover_marker(self):
        # Both PIDs are gone but the marker they answered to is not:
        # refused in every form, and never removed by the wait.
        fixture = self.stopped_fixture()
        marker = self.r / 'stop.100'
        for kind in ('file', 'link', 'dangling'):
            with self.subTest(kind):
                self.clear(marker)
                if kind == 'file':
                    marker.write_text('junk\n')
                elif kind == 'link':
                    marker.symlink_to(self.r / 'status')
                else:
                    marker.symlink_to(self.root / 'nowhere')
                self.assert_wait_rejects(
                    fixture, '100', '200',
                    message='The stop marker is still present.')
                self.assertTrue(marker.exists() or marker.is_symlink(),
                                'the wait removed the marker')
                if kind == 'file':
                    self.assertEqual(marker.read_text(), 'junk\n')
        self.assertEqual(self.sleep_count(), 0)

    def test_wait_stopped_refuses_on_a_failed_confirmation(self):
        # Both PIDs are gone and the marker too, but the final
        # confirmation refuses: its own message surfaces, unchanged.
        fixture = self.stopped_fixture()
        status = self.r / 'status'
        status.write_text('running\n')
        self.assert_wait_rejects(fixture, '100', '200',
                                 message='The service did not stop.')
        self.clear(status)
        self.assert_wait_rejects(fixture, '100', '200',
                                 message='Unsafe status file.')
        self.assertEqual(self.sleep_count(), 0)

    def test_wait_stopped_rejects_bad_args(self):
        fixture = self.stopped_fixture()
        for args in ((), ('100',), ('100', '200', '300')):
            with self.subTest(args):
                self.assert_wait_rejects(fixture, *args,
                                         message='Bad arguments.')
        for args in (('0', '200'), ('1', '200'), ('abc', '200'),
                     ('0123', '200'), ('', '200'), ('100', '1'),
                     ('100', '0'), ('100', 'abc'), ('100', ''),
                     ('100', '100')):
            with self.subTest(args):
                self.assert_wait_rejects(fixture, *args,
                                         message='Invalid process ID.')
        self.assertEqual(self.sleep_count(), 0)

    def test_wait_stopped_waits_and_confirms_only(self):
        # The ceiling is paced by the clock with the one fixed sleep,
        # the marker is judged before the single confirmation runs,
        # and nothing signals, re-requests, deletes or writes.
        self.assertEqual(LIB.read_text().count('/system/bin/sleep'), 1)
        body = self.function_body('core_switch_wait_stopped')
        self.assertIn('/system/bin/sleep 0.1', body)
        self.assertIn('clock', body)
        self.assertIn('alive', body)
        self.assertLess(body.index('svc_wait_marker'),
                        body.index('core_switch_confirm_stopped "$svc_wait_sup"'))
        self.assertEqual(body.count('core_switch_confirm_stopped'), 1)
        for banned in ('kill', 'pidof', 'publish', 'eval', 'rm ',
                       'core_switch_request_stop', 'core_switch_was='):
            self.assertNotIn(banned, body, banned)

    # -- the integrated stop flow ------------------------------------------
    def test_switch_stop_flow_runs_in_one_shell(self):
        """The whole stop chain in one set -eu shell: the pre-flight
        passes on the confirmed pair, exactly one marker goes out, the
        watcher answers it - the core exits, the status says stopped,
        the EXIT trap drops the marker - and the bounded wait rides
        out the supervisor and confirms the stop, while the recorded
        on state and the original PIDs survive it all."""
        self.set_state('on', 'running', '200')
        self.set_sup('100')
        self.set_mode('user\n')
        self.complete(True)
        self.set_alive('100', '200')
        self.guard().write_text('')
        # Two separate listing files: the fixture helper reuses one
        # path, and the second listing must not overwrite the first.
        running = self.root / 'listing-running.txt'
        running.write_text(
            '   PID NAME\n __SELF__ sh\n 200 sing-box\n')
        exited = self.root / 'listing-exited.txt'
        exited.write_text(
            '   PID NAME\n __SELF__ sh\n  205 /system/bin/trickle\n')
        self.render_wait()
        driver = self.root / 'scripts' / 'svc-switch-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-wait.sh"\n'
            'R=$BASE/runtime; export R\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'PS_FIXTURE2=$2; export PS_FIXTURE2\n'
            'PS_FIRST_CALLS=2; export PS_FIRST_CALLS\n'
            'PS_STATE=$R/.test-ps; export PS_STATE\n'
            'core_switch_preflight\n'
            "/system/bin/printf 'phase1 was=%s sup=%s core=%s\\n' "
            '"$core_switch_was" "$supervisor" "$core"\n'
            'core_switch_request_stop "$supervisor" "$core"\n'
            '# The watcher answers the marker: its core exits, the\n'
            '# status says stopped, and its EXIT trap drops the marker\n'
            '# and the lock before the supervisor is gone too.\n'
            "/system/bin/printf '100\\n' > \"$R/.test-alive\"\n"
            "/system/bin/printf 'stopped\\n' > \"$R/status\"\n"
            'rm -f "$R/stop.$supervisor"\n'
            'core_switch_wait_stopped "$supervisor" "$core"\n'
            "/system/bin/printf 'phase2 was=%s sup=%s core=%s\\n' "
            '"$core_switch_was" "$supervisor" "$core"\n')
        driver.chmod(0o700)
        result = subprocess.run(
            ['/system/bin/sh', str(driver), str(running), str(exited)],
            env={'PATH': '/system/bin'},
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        # The recorded on state and the confirmed pair survive the
        # whole chain, untouched by the request and the wait alike.
        self.assertEqual(result.stdout,
                         'phase1 was=on sup=100 core=200\n'
                         'phase2 was=on sup=100 core=200\n')
        # Exactly one marker was published, for the right supervisor
        # and the one protocol word - and nothing is left of it.
        marker = self.r / 'stop.100'
        self.assertEqual(self.publish_log(), str(marker) + ' stop\n')
        self.assertEqual(list(self.r.glob('stop.*')), [])
        # The wait rode out exactly one interval, and the listing was
        # consulted exactly three times: twice for the two pre-flights
        # - the one before the chain and the one re-run inside the
        # request - and once for the final confirmation.
        self.assertEqual(self.sleep_count(), 1)
        self.assertEqual((self.r / '.test-ps').read_text(), '3\n')

    # -- core_switch_restore_plan ------------------------------------------
    def render_plan(self):
        """A driver for the restore decision against the ps stub. The
        caller's recorded state and confirmed PIDs are pre-set to a
        sentinel, so the output proves the sub-shelled pre-flight
        never reaches them."""
        self.render_scan_lib()
        driver = self.root / 'scripts' / 'svc-plan-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-scan.sh"\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'shift\n'
            'core_switch_was=SENTINEL\n'
            'supervisor=SENTINEL core=SENTINEL\n'
            'core_switch_restore_plan "$@"\n'
            "/system/bin/printf 'action=%s was=%s sup=%s core=%s\\n'"
            ' "$svc_restore_action" "$core_switch_was" "$supervisor" "$core"\n')
        driver.chmod(0o700)
        return driver

    def run_plan(self, fixture, *args, timeout=20):
        return subprocess.run(
            ['/system/bin/sh', str(self.render_plan()), str(fixture), *args],
            env={'PATH': '/system/bin'},
            capture_output=True, text=True, timeout=timeout)

    def assert_plan_rejects(self, fixture, *args, messages=()):
        result = self.run_plan(fixture, *args)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        for message in messages:
            self.assertIn(message, result.stderr)

    def at_rest_fixture(self, lines=None):
        """The current off state: at rest with a free guard, an empty
        listing, and nothing left of the stopped runtime."""
        self.set_state('off')
        self.guard().write_text('')
        if lines is None:
            lines = ['   PID NAME', ' __SELF__ sh']
        return self.fixture(lines)

    def test_restore_plan_original_on_decides_start(self):
        result = self.run_plan(self.at_rest_fixture(), 'on')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout,
                         'action=start was=SENTINEL sup=SENTINEL '
                         'core=SENTINEL\n')

    def test_restore_plan_original_off_decides_keep_stopped(self):
        result = self.run_plan(self.at_rest_fixture(), 'off')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout,
                         'action=keep_stopped was=SENTINEL sup=SENTINEL '
                         'core=SENTINEL\n')

    def test_restore_plan_rejects_a_service_that_is_on_again(self):
        # The switch is over but something started the service back
        # up: restoring on top of that would clobber it.
        self.set_state('on', 'running', '200')
        self.set_sup('100')
        self.set_mode('user\n')
        self.complete(True)
        fixture = self.fixture(['   PID NAME', ' __SELF__ sh',
                                ' 200 sing-box'])
        for original in ('on', 'off'):
            with self.subTest(original):
                self.assert_plan_rejects(
                    fixture, original,
                    messages=('The service is not at rest.',))

    def test_restore_plan_rejects_a_conflicted_current_state(self):
        # At rest, but a foreign sing-box is running: the pre-flight
        # refuses inside the sub-shell, and its reason surfaces with
        # the plan's own refusal.
        self.set_state('off')
        self.guard().write_text('')
        fixture = self.fixture(['   PID NAME', ' __SELF__ sh',
                                ' 5678 sing-box'])
        self.assert_plan_rejects(fixture, 'on', messages=(
            'Foreign sing-box processes.', 'The service is not at rest.'))

    def test_restore_plan_rejects_leftovers(self):
        # At rest and clean-listed, but a leftover lock path or pid
        # record - in any form - refuses the decision.
        fixture = self.at_rest_fixture()
        lock = self.r / 'watcher.lock'
        for kind in ('file', 'dir', 'dangling'):
            with self.subTest(('watcher.lock', kind)):
                self.remove_any(lock)
                self.clear(self.r / 'core.pid')
                if kind == 'file':
                    lock.write_text('')
                elif kind == 'dir':
                    lock.mkdir()
                else:
                    lock.symlink_to(self.root / 'nowhere')
                self.assert_plan_rejects(
                    fixture, 'on',
                    messages=('The watcher lock is still present.',))
        core_pid = self.r / 'core.pid'
        for kind in ('file', 'dangling'):
            with self.subTest(('core.pid', kind)):
                self.remove_any(lock)
                self.clear(core_pid)
                if kind == 'file':
                    core_pid.write_text('200\n')
                else:
                    core_pid.symlink_to(self.root / 'nowhere')
                self.assert_plan_rejects(
                    fixture, 'on',
                    messages=('The runtime still records a process.',))

    def test_restore_plan_rejects_bad_args(self):
        fixture = self.at_rest_fixture()
        for args in ((), ('on', 'off'), ('running',), ('ON',), ('',)):
            with self.subTest(args):
                self.assert_plan_rejects(fixture, *args,
                                         messages=('Bad arguments.',))

    def test_restore_plan_decides_only(self):
        # The pre-flight runs inside a sub-shell, the two actions are
        # the only assignments it makes, and nothing starts, stops,
        # writes or signals.
        body = self.function_body('core_switch_restore_plan')
        self.assertIn('( core_switch_preflight', body)
        self.assertIn('svc_restore_action=start', body)
        self.assertIn('svc_restore_action=keep_stopped', body)
        for banned in ('action.sh', 'publish', 'kill', 'pidof', 'sleep',
                       'eval', 'rm ', 'exec ', 'core_switch_was=',
                       'core_switch_request_stop', 'core_switch_wait_stopped'):
            self.assertNotIn(banned, body, banned)

    # -- core_switch_run_restore ------------------------------------------
    def render_restore(self):
        """A driver for the restore execution against the plain
        library copy - this step scans and sleeps nowhere. It prints
        the function's return status, so a start failure shows up as
        a printed rc instead of the shell dying: proof the failure
        is returned, not exited."""
        driver = self.root / 'scripts' / 'svc-restore-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'MOD=$1\n'
            'shift\n'
            'core_switch_run_restore "$@"\n'
            'rc=$?\n'
            "/system/bin/printf 'rc=%s\\n' \"$rc\"\n")
        driver.chmod(0o700)
        return driver

    def mock_mod(self):
        """A stand-in module: its action entry records the fixed
        arguments and always talks sensitive-looking output on both
        channels, so a leak cannot hide."""
        mod = self.root / 'mod'
        (mod / 'scripts').mkdir(parents=True)
        (mod / 'scripts' / 'action.sh').write_text(
            '#!/system/bin/sh\n'
            '/system/bin/printf \'%s\\n\' "$*" >> "${ACTION_LOG:?}"\n'
            '/system/bin/printf \'SENSITIVE-STDOUT\\n\'\n'
            '/system/bin/printf \'SENSITIVE-STDERR\\n\' >&2\n'
            '[ -z "${MOCK_ACTION_FAIL:-}" ] || exit 3\n'
            'exit 0\n')
        return mod

    def run_restore(self, mod, *args, fail=False):
        log = self.root / 'action.log'
        env = {'PATH': '/system/bin', 'ACTION_LOG': str(log)}
        if fail:
            env['MOCK_ACTION_FAIL'] = '1'
        result = subprocess.run(
            ['/system/bin/sh', str(self.render_restore()), str(mod), *args],
            env=env, capture_output=True, text=True, timeout=20)
        return result, log

    def test_run_restore_keep_stopped_calls_nothing(self):
        mod = self.mock_mod()
        result, log = self.run_restore(mod, 'keep_stopped')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'rc=0\n')
        self.assertFalse(log.exists())
        # Not even a module path is needed: nothing is called.
        result, log = self.run_restore('', 'keep_stopped')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'rc=0\n')
        self.assertFalse(log.exists())

    def test_run_restore_start_invokes_the_fixed_entry(self):
        mod = self.mock_mod()
        result, log = self.run_restore(mod, 'start')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'rc=0\n')
        self.assertNotIn('SENSITIVE', result.stdout)
        self.assertNotIn('SENSITIVE', result.stderr)
        # One invocation, with exactly the one fixed argument.
        self.assertEqual(log.read_text(), '--start-only\n')

    def test_run_restore_start_failure_returns_not_exits(self):
        mod = self.mock_mod()
        result, log = self.run_restore(mod, 'start', fail=True)
        # The shell survived to print, so the failure came back as a
        # return - the caller can fall back on its own terms - and
        # the child's raw output never leaked either way.
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'rc=1\n')
        self.assertNotIn('SENSITIVE', result.stdout)
        self.assertNotIn('SENSITIVE', result.stderr)
        self.assertEqual(log.read_text(), '--start-only\n')

    def test_run_restore_rejects_dangerous_paths(self):
        good = self.mock_mod()
        mod_link = self.root / 'mod-link'
        mod_link.symlink_to(good)
        mod_file = self.root / 'mod-file'
        mod_file.write_text('')
        scripts_link = self.root / 'mod-scripts-link'
        scripts_link.mkdir()
        (scripts_link / 'scripts').symlink_to(good / 'scripts')
        no_scripts = self.root / 'mod-noscripts'
        no_scripts.mkdir()
        entry_link = self.root / 'mod-entry-link'
        (entry_link / 'scripts').mkdir(parents=True)
        (entry_link / 'scripts' / 'action.sh').symlink_to(
            good / 'scripts' / 'action.sh')
        entry_dangling = self.root / 'mod-entry-dangling'
        (entry_dangling / 'scripts').mkdir(parents=True)
        (entry_dangling / 'scripts' / 'action.sh').symlink_to(
            self.root / 'nowhere')
        entry_dir = self.root / 'mod-entry-dir'
        (entry_dir / 'scripts' / 'action.sh').mkdir(parents=True)
        for mod, message in (
                (mod_link, 'Unsafe module path.'),
                (mod_file, 'Unsafe module path.'),
                (scripts_link, 'Unsafe module scripts path.'),
                (no_scripts, 'Unsafe module scripts path.'),
                (entry_link, 'Unsafe action entry.'),
                (entry_dangling, 'Unsafe action entry.'),
                (entry_dir, 'Unsafe action entry.')):
            with self.subTest(message):
                result, log = self.run_restore(mod, 'start')
                # The refusal comes back as a printed rc: the shell
                # itself stays alive.
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, 'rc=1\n')
                self.assertIn(message, result.stderr)
                # Nothing ran: no entry was ever invoked.
                self.assertFalse(log.exists())
        result, log = self.run_restore('', 'start')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'rc=1\n')
        self.assertIn('Missing module path.', result.stderr)
        self.assertFalse(log.exists())

    def test_run_restore_rejects_bad_actions(self):
        mod = self.mock_mod()
        for args in ((), ('stop',), ('Start',), ('',), ('start', 'extra')):
            with self.subTest(args):
                result, log = self.run_restore(mod, *args)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, 'rc=1\n')
                self.assertIn('Bad arguments.', result.stderr)
                self.assertFalse(log.exists())

    def test_run_restore_failures_survive_set_e_caller(self):
        # Reproduced from review: under set -eu the refusals used to
        # exit the whole shell, so the caller's fallback never ran.
        # Every refusal must come back through the if, with the
        # original message, while nothing is ever started.
        good = self.mock_mod()
        entry_dangling = self.root / 'mod-entry-dangling'
        (entry_dangling / 'scripts').mkdir(parents=True)
        (entry_dangling / 'scripts' / 'action.sh').symlink_to(
            self.root / 'nowhere')
        log = self.root / 'action.log'
        driver = self.root / 'scripts' / 'svc-restore-driver-e.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'MOD=$1\n'
            'shift\n'
            'if core_switch_run_restore "$@"; then\n'
            "    /system/bin/printf 'unexpected\\n'\n"
            'else\n'
            "    /system/bin/printf 'caught\\n'\n"
            'fi\n'
            "/system/bin/printf 'survived\\n'\n")
        driver.chmod(0o700)
        for mod, args, message in (
                ('', ('start',), 'Missing module path.'),
                (entry_dangling, ('start',), 'Unsafe action entry.'),
                (good, ('stop',), 'Bad arguments.'),
                (good, ('',), 'Bad arguments.'),
                (good, ('start', 'extra'), 'Bad arguments.')):
            with self.subTest((str(mod), args)):
                result = subprocess.run(
                    ['/system/bin/sh', str(driver), str(mod), *args],
                    env={'PATH': '/system/bin', 'ACTION_LOG': str(log)},
                    capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, 'caught\nsurvived\n')
                self.assertIn(message, result.stderr)
        self.assertFalse(log.exists())

    def test_run_restore_runs_only_the_fixed_entry(self):
        body = self.function_body('core_switch_run_restore')
        # Two fixed invocations, each exactly once: the plain start
        # and the locked handover - nothing else is ever run.
        self.assertEqual(
            body.count(
                '/system/bin/sh "$MOD/scripts/action.sh" --start-only'), 2)
        self.assertIn('>/dev/null 2>&1 7>&- 8>&- 9>&-', body)
        self.assertIn(
            '--core-switch-locked 6>&1 >/dev/null 2>&1 9>&8 8>&- 7>&7',
            body)
        self.assertIn('|| return 1', body)
        # The locked start captures the one receipt line on fd 6, into
        # a receipt cleared before the capture and recorded as the
        # two PID variables - only once the whole validation passed.
        self.assertIn('svc_run_receipt= svc_run_sup_pid= svc_run_core_pid=',
                      body)
        self.assertIn('svc_run_sup_word=${svc_run_receipt%% *}', body)
        self.assertIn('svc_run_core_word=${svc_run_receipt#* }', body)
        self.assertIn('svc_run_sup_pid=$svc_run_sup_word', body)
        self.assertIn('svc_run_core_pid=$svc_run_core_word', body)
        self.assertIn(
            '[ "$svc_run_sup_word" -gt 1 ]'
            ' && [ "$svc_run_core_word" -gt 1 ]', body)
        self.assertIn('[ "$svc_run_sup_word" != "$svc_run_core_word" ]',
                      body)
        # The one honoured pair, exactly as spelled: start locked.
        self.assertIn('[ "$1" = start ] && [ "$2" = locked ]', body)
        for banned in ('flock', 'lock_action', 'kill', 'pidof', 'publish',
                       'eval', 'rm ', 'exec ', 'svc_fail', 'exit ',
                       'core_switch_preflight',
                       'core_switch_request_stop', 'core_switch_wait_stopped',
                       'core_switch_restore_plan'):
            self.assertNotIn(banned, body, banned)
        # The mandated warnings stay in the function's comment.
        text = LIB.read_text()
        for note in ('must already have released',
                     'inherited descriptors is not releasing',
                     'not proof of a healthy service',
                     'never takes or releases any lock',
                     'no production wiring'):
            self.assertIn(note, text, note)

    def test_run_restore_start_under_the_real_parent_locks(self):
        """The start against real Android flocks, in one set -eu parent
        shell holding the action lock exclusively on fd 8 and the BASE
        lock shared on fd 7 - the same pair the production lock_action
        takes. The child cannot take the action lock, so the failure
        comes back through the caller's if while the shell survives,
        and both parent locks still hold. Once the parent releases
        only the action lock, the very same start succeeds against
        the still-held shared BASE lock - a shared flock is compatible
        with itself across processes - and the parent's shared lock
        outlives the run."""
        mod = self.locked_mod()
        driver = self.root / 'scripts' / 'svc-restore-lock-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'export BASE R\n'
            'MOD=$1\n'
            '# The parent takes the real production lock pair itself:\n'
            '# the action lock exclusive on fd 8, the BASE lock shared\n'
            '# on fd 7, exactly as lock_action takes it.\n'
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7\n'
            'if core_switch_run_restore start; then\n'
            "    /system/bin/printf 'unexpected-start\\n'\n"
            'else\n'
            "    /system/bin/printf 'caught\\n'\n"
            'fi\n'
            "/system/bin/printf 'survived\\n'\n"
            'if ( exec 9>>"$R/action.lock"; /system/bin/flock -n 0 <&9 ); then\n'
            "    /system/bin/printf 'action-lock-leaked\\n'\n"
            'else\n'
            "    /system/bin/printf 'action-lock-held\\n'\n"
            'fi\n'
            'if ( exec 9<"$BASE"; /system/bin/flock -n 0 <&9 ); then\n'
            "    /system/bin/printf 'base-lock-leaked\\n'\n"
            'else\n'
            "    /system/bin/printf 'base-lock-held\\n'\n"
            'fi\n'
            '# Releasing only the action lock: the shared BASE lock stays.\n'
            'exec 8>&-\n'
            'if core_switch_run_restore start; then\n'
            "    /system/bin/printf 'restore=ok\\n'\n"
            'else\n'
            "    /system/bin/printf 'unexpected-fail\\n'\n"
            'fi\n'
            'if ( exec 9>>"$R/action.lock"; /system/bin/flock -n 0 <&9 ); then\n'
            "    /system/bin/printf 'action-lock-free\\n'\n"
            'else\n'
            "    /system/bin/printf 'action-lock-still-held\\n'\n"
            'fi\n'
            'if ( exec 9<"$BASE"; /system/bin/flock -n 0 <&9 ); then\n'
            "    /system/bin/printf 'base-lock-leaked\\n'\n"
            'else\n'
            "    /system/bin/printf 'base-lock-held\\n'\n"
            'fi\n')
        driver.chmod(0o700)
        log = self.root / 'action.log'
        # A hang would surface as the timeout: every flock here is
        # non-blocking, and the whole run is bounded.
        result = subprocess.run(
            ['/system/bin/sh', str(driver), str(mod)],
            env={'PATH': '/system/bin', 'ACTION_LOG': str(log)},
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        # The child's refusal text never leaks either way.
        self.assertEqual(result.stderr, '')
        self.assertEqual(result.stdout,
                         'caught\n'
                         'survived\n'
                         'action-lock-held\n'
                         'base-lock-held\n'
                         'restore=ok\n'
                         'action-lock-free\n'
                         'base-lock-held\n')
        # Exactly one start ever got past the locks: the first was
        # refused before the entry ran, the second ran with exactly
        # the fixed argument.
        self.assertEqual(log.read_text(), '--start-only\n')

    def test_run_restore_start_refused_while_a_service_competitor_holds_the_lock(self):
        """The handover race, made deterministic. The parent shell holds
        the switch command's full production lock set - the action lock
        exclusive on fd 8, the core update lock exclusive on fd 9 and
        the BASE lock shared on fd 7 - and then releases only the action
        lock, exactly as it must before the restore entry may run. An
        independent simulated service command, one synchronous
        sub-shell running the production lock_action itself, closes the
        inherited parent descriptors, takes the service locks and holds
        them - and only then, inside the held lock, the restore entry is
        attempted: no background process, no sleep, the ordering is the
        script's own sequence. Even with the update lock and the shared
        BASE lock still held by the parent, the competitor takes the
        service lock; the restore entry is refused - its start cannot
        take the action lock the competitor holds - and no start is ever
        recorded, while the parent's own two locks never move."""
        mod = self.locked_mod()
        driver = self.root / 'scripts' / 'svc-restore-handover-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'export BASE R\n'
            'MOD=$1\n'
            '# The parent shell stands for the switch command in the\n'
            '# middle of its handover: it holds the whole production\n'
            '# lock set - the action lock exclusive on fd 8, the core\n'
            '# update lock exclusive on fd 9 and the BASE lock shared\n'
            '# on fd 7.\n'
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8\n'
            'exec 9>>"$R/.core-update.lock"\n'
            '/system/bin/flock -n 0 <&9\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7\n'
            '# Only the action lock is handed over: the update lock and\n'
            '# the shared BASE lock stay with the parent across the\n'
            '# whole handover.\n'
            'exec 8>&-\n'
            '# The production lock-taking itself, so the competitor below\n'
            '# takes the very locks a real service command takes.\n'
            + self.real_lock_action_locks() +
            '# The independent simulated service command: one synchronous\n'
            '# sub-shell closes the inherited parent descriptors, then\n'
            '# takes the production service locks and holds them - and\n'
            '# only then, inside the held lock, the restore entry is\n'
            '# attempted. One sequential shell, so the ordering needs no\n'
            '# timing at all.\n'
            'if (\n'
            '    exec 7>&- 9>&-\n'
            '    lock_action\n'
            "    /system/bin/printf 'service-lock-taken\\n'\n"
            '    if core_switch_run_restore start; then\n'
            "        /system/bin/printf 'unexpected-start\\n'\n"
            '    else\n'
            "        /system/bin/printf 'restore-refused\\n'\n"
            '    fi\n'
            "    /system/bin/printf 'survived\\n'\n"
            '    # The lock was this shell\'s own while the entry ran: a\n'
            '    # fresh exclusive try from a new descriptor must fail\n'
            '    # against it.\n'
            '    if ( exec 8>>"$R/action.lock"; /system/bin/flock -n 0 <&8 ); then\n'
            "        /system/bin/printf 'service-lock-leaked\\n'\n"
            '    else\n'
            "        /system/bin/printf 'service-lock-held\\n'\n"
            '    fi\n'
            '); then\n'
            '    :\n'
            'fi\n'
            "# The parent's own handover locks never moved through any of\n"
            '# it.\n'
            'if ( exec 8>>"$R/.core-update.lock"; /system/bin/flock -n 0 <&8 ); then\n'
            "    /system/bin/printf 'update-lock-leaked\\n'\n"
            'else\n'
            "    /system/bin/printf 'update-lock-held\\n'\n"
            'fi\n'
            'if ( exec 8<"$BASE"; /system/bin/flock -n 0 <&8 ); then\n'
            "    /system/bin/printf 'base-lock-leaked\\n'\n"
            'else\n'
            "    /system/bin/printf 'base-lock-held\\n'\n"
            'fi\n')
        driver.chmod(0o700)
        log = self.root / 'action.log'
        # Every flock is non-blocking and the whole handover is one
        # bounded script: a hang would surface as the timeout.
        result = subprocess.run(
            ['/system/bin/sh', str(driver), str(mod)],
            env={'PATH': '/system/bin', 'ACTION_LOG': str(log)},
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        # Nothing of the refused start ever leaks, either way.
        self.assertEqual(result.stderr, '')
        self.assertEqual(result.stdout,
                         'service-lock-taken\n'
                         'restore-refused\n'
                         'survived\n'
                         'service-lock-held\n'
                         'update-lock-held\n'
                         'base-lock-held\n')
        # The start was refused before the entry ran: no invocation was
        # ever recorded.
        self.assertFalse(log.exists())

    def real_lock_action_locks(self):
        """The lock-taking part of the production lock_action, verbatim
        from the module source: everything up to the module-state
        gate, which the mock never runs - only the two real flocks on
        their fixed descriptors are reused, never any service logic."""
        source = MODULE_LIFECYCLE.read_text()
        self.assertIn('lock_action() {', source)
        start = source.index('lock_action() {')
        end = source.find('\n}\n', start)
        self.assertNotEqual(end, -1, 'no closing boundary for lock_action')
        body = source[start:end]
        self.assertIn('    allowed ||', body, 'no module-state boundary')
        locks = body[:body.index('    allowed ||')] + '}\n'
        for line in ('exec 9>>"$R/action.lock"',
                     '/system/bin/flock -n 0 <&9',
                     'exec 7<"$BASE"',
                     '/system/bin/flock -n -s 0 <&7'):
            self.assertIn(line, locks, line)
        self.assertNotIn('allowed', locks)
        return locks

    def locked_mod(self):
        """A stand-in module whose action entry takes the production
        lock_action's real locks - and does nothing else: no service
        is ever started, the fixed arguments are only recorded once
        the locks are held."""
        mod = self.root / 'locked-mod'
        (mod / 'scripts').mkdir(parents=True)
        (mod / 'scripts' / 'action.sh').write_text(
            '#!/system/bin/sh\n'
            + self.real_lock_action_locks() +
            'lock_action\n'
            '/system/bin/printf \'%s\\n\' "$*" >> "${ACTION_LOG:?}"\n'
            'exit 0\n')
        return mod

    # -- the integrated restore flow ---------------------------------------
    def render_restore_flow(self):
        """The restore flow driver: one set -eu shell runs the plan
        and hands its decision straight to the execution, so a start
        failure must come back through the if for the shell to
        survive. The recorded state and the confirmed PIDs are
        pre-set to a sentinel, proving nothing overwrites them."""
        self.render_scan_lib()
        driver = self.root / 'scripts' / 'svc-restore-flow-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-scan.sh"\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'R=$BASE/runtime; export R\n'
            'MOD=$2\n'
            'shift 2\n'
            'core_switch_was=SENTINEL\n'
            'supervisor=SENTINEL core=SENTINEL\n'
            'core_switch_restore_plan "$1"\n'
            "/system/bin/printf 'plan=%s was=%s sup=%s core=%s\\n'"
            ' "$svc_restore_action" "$core_switch_was" "$supervisor" "$core"\n'
            'if core_switch_run_restore "$svc_restore_action"; then\n'
            "    /system/bin/printf 'restore=ok\\n'\n"
            'else\n'
            "    /system/bin/printf 'restore=caught\\n'\n"
            'fi\n'
            "/system/bin/printf 'was=%s sup=%s core=%s\\n'"
            ' "$core_switch_was" "$supervisor" "$core"\n')
        driver.chmod(0o700)
        return driver

    def test_restore_flow_runs_in_one_shell(self):
        """One set -eu shell decides the restore and executes it in
        one breath, over a service already at rest: the original on
        starts exactly once with the fixed argument, the original off
        starts nothing, and a failed start is caught by the caller's
        if without ever leaking the child's output - with the
        recorded state and the original PIDs standing untouched
        throughout."""
        fixture = self.at_rest_fixture()
        mod = self.mock_mod()
        driver = self.render_restore_flow()
        log = self.root / 'action.log'
        sentinel = 'was=SENTINEL sup=SENTINEL core=SENTINEL\n'
        for original, fail, plan_line, restore_line, calls in (
                ('on', False, 'plan=start', 'restore=ok', '--start-only\n'),
                ('off', False, 'plan=keep_stopped', 'restore=ok', None),
                ('on', True, 'plan=start', 'restore=caught',
                 '--start-only\n')):
            with self.subTest((original, fail)):
                env = {'PATH': '/system/bin', 'ACTION_LOG': str(log)}
                if fail:
                    env['MOCK_ACTION_FAIL'] = '1'
                result = subprocess.run(
                    ['/system/bin/sh', str(driver), str(fixture), str(mod),
                     original],
                    env=env, capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(
                    result.stdout,
                    plan_line + ' ' + sentinel + restore_line + '\n'
                    + sentinel)
                # The child's raw output never leaks, either way.
                self.assertNotIn('SENSITIVE', result.stdout)
                self.assertNotIn('SENSITIVE', result.stderr)
                if calls is None:
                    # Original off: the entry is never invoked at all.
                    self.assertFalse(log.exists())
                else:
                    # Original on: exactly once, with exactly the
                    # fixed argument.
                    self.assertEqual(log.read_text(), calls)
                self.clear(log)


    # -- the inherited-lock start entry (K05c-6a) ----------------------------
    def entry(self):
        """The production action entry copied verbatim next to an
        isolated lifecycle stub. The stub's lock_action only records
        that the normal path was taken; its service_state records the
        marker and exits 0, so nothing past the lock phase - no pidof,
        no service script, no real watcher - can ever run: only the
        lock phase this step changes is observable. The entry copy is
        asserted byte-identical to the module source, never a mock."""
        entry = self.root / 'entry' / 'action.sh'
        if not entry.exists():
            entry.parent.mkdir(parents=True)
            (entry.parent / 'lifecycle.sh').write_text(
                '#!/system/bin/sh\n'
                'BASE=' + str(self.base) + '\n'
                'R=$BASE/runtime\n'
                'allowed() { return 0; }\n'
                'clock() { now=0; }\n'
                'lock_action() {\n'
                '    /system/bin/printf \'lock_action\\n\''
                ' >> "$R/.test-entry-lock"\n'
                '    return 0\n'
                '}\n'
                'service_state() {\n'
                '    /system/bin/printf \'service_state\\n\''
                ' >> "$R/.test-entry-state"\n'
                '    exit 0\n'
                '}\n'
                'guard_free() { return 0; }\n'
                'publish() { return 0; }\n'
                'alive() { return 0; }\n'
                'fallback_unset() { return 0; }\n')
            entry.write_bytes(MODULE_ACTION.read_bytes())
        self.assertEqual(entry.read_bytes(), MODULE_ACTION.read_bytes())
        return entry

    def run_entry_driver(self, body):
        """One bounded parent shell standing for the core switch: it
        sources the entry's own lifecycle stub (so BASE and R are
        identical on both sides), arranges the descriptors exactly as
        the body spells out, then runs the production entry copy and
        prints its exit status. A freshly opened mksh descriptor is
        close-on-exec, so a lock is only ever handed over through a
        dup - which is exactly the production mapping. Every flock in
        sight is non-blocking, so a hang would surface as the
        timeout."""
        driver = self.root / 'scripts' / 'svc-entry-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'ENTRY=$1\n'
            '. "${ENTRY%/*}/lifecycle.sh"\n'
            + body +
            'rc=$?\n'
            "/system/bin/printf 'entry-rc=%s\\n' \"$rc\"\n")
        driver.chmod(0o700)
        return subprocess.run(
            ['/system/bin/sh', str(driver), str(self.entry())],
            env={'PATH': '/system/bin'}, capture_output=True, text=True,
            timeout=20)

    def assert_entry_refused(self, result):
        """A refusal from the lock phase: exit 1, nothing printed and
        nothing written - the state stub was never reached, so no
        start could begin, and the normal lock_action never ran."""
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'entry-rc=1\n')
        self.assertEqual(result.stderr, '')
        self.assertFalse((self.r / '.test-entry-state').exists())
        self.assertFalse((self.r / '.test-entry-lock').exists())

    def test_locked_start_accepts_the_handed_over_locks(self):
        """The handover the core switch performs: it holds the action
        lock exclusive on fd 8 and the BASE lock shared on fd 7, then
        runs the entry with fd 9 as a dup of its fd 8 while closing
        its own 8 in the child, and re-dups fd 7 across the exec. The
        entry must verify both inherited descriptors - same inodes,
        same lock - and run on to the state stub, which stops it
        before anything real, while the normal lock_action is never
        taken."""
        result = self.run_entry_driver(
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8 || exit 9\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7 || exit 9\n'
            '/system/bin/sh "$ENTRY" --start-only --core-switch-locked'
            ' 9>&8 8>&- 7>&7\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'entry-rc=0\n')
        self.assertEqual(result.stderr, '')
        # The lock phase passed and the entry went on: the state stub
        # recorded the marker and stopped it there.
        self.assertEqual(
            (self.r / '.test-entry-state').read_text(), 'service_state\n')
        # The inherited path ran, not the normal lock_action.
        self.assertFalse((self.r / '.test-entry-lock').exists())

    def test_locked_start_refuses_missing_descriptors(self):
        """An inherited descriptor that is not there at all: both
        closed, then each one closed alone while the other is handed
        over intact. Every form must be refused in the lock phase,
        before any start could begin."""
        # Straight from this process: every descriptor past 2 is closed.
        result = subprocess.run(
            ['/system/bin/sh', str(self.entry()),
             '--start-only', '--core-switch-locked'],
            env={'PATH': '/system/bin'}, capture_output=True, text=True,
            timeout=20)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertEqual(result.stdout, '')
        self.assertEqual(result.stderr, '')
        self.assertFalse((self.r / '.test-entry-state').exists())
        self.assertFalse((self.r / '.test-entry-lock').exists())
        # fd 9 handed over, fd 7 closed.
        result = self.run_entry_driver(
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8 || exit 9\n'
            '/system/bin/sh "$ENTRY" --start-only --core-switch-locked'
            ' 9>&8 8>&- 7>&-\n')
        self.assert_entry_refused(result)
        # fd 7 handed over, fd 9 closed.
        result = self.run_entry_driver(
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7 || exit 9\n'
            '/system/bin/sh "$ENTRY" --start-only --core-switch-locked'
            ' 9>&- 7>&7\n')
        self.assert_entry_refused(result)

    def test_locked_start_refuses_mismatched_descriptors(self):
        """A descriptor standing on the wrong file: fd 9 on another
        regular file while the lock file exists, and fd 7 on another
        file while fd 9 is the correctly handed-over action lock. Both
        must be refused by the inode check, before any lock - let
        alone a start - is taken."""
        # fd 9 on a different file than the action lock.
        result = self.run_entry_driver(
            ': >> "$R/action.lock"\n'
            ': >> "$R/other.file"\n'
            'exec 5<"$R/other.file"\n'
            'exec 7<"$BASE"\n'
            '/system/bin/sh "$ENTRY" --start-only --core-switch-locked'
            ' 9>&5 7>&7\n')
        self.assert_entry_refused(result)
        # fd 7 on a different file than BASE, with fd 9 handed over
        # from a genuinely held action lock.
        result = self.run_entry_driver(
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8 || exit 9\n'
            ': >> "$R/other.file"\n'
            'exec 6<"$R/other.file"\n'
            '/system/bin/sh "$ENTRY" --start-only --core-switch-locked'
            ' 9>&8 8>&- 7>&6\n')
        self.assert_entry_refused(result)

    def test_locked_start_refuses_an_independently_opened_lock(self):
        """The conflict refusals, where the inode checks pass but the
        locks do not: fd 9 opened on the lock file by the caller's own
        fresh open - a different open file description, not the
        handed-over one - while the parent holds the action lock
        exclusively; and fd 7 freshly opened on a BASE held
        exclusively by the parent, as the install path holds it. The
        flock re-taking must refuse both, with no start ever begun."""
        # fd 9 independently opened while the parent holds the
        # exclusive action lock on its own descriptor: same inode, so
        # only the flock catches it.
        result = self.run_entry_driver(
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8 || exit 9\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7 || exit 9\n'
            '( exec 5>>"$R/action.lock"\n'
            '  exec /system/bin/sh "$ENTRY" --start-only'
            ' --core-switch-locked 9>&5 7>&7 )\n')
        self.assert_entry_refused(result)
        # fd 7 independently opened while the parent holds BASE
        # exclusively on its own descriptor; fd 9 comes as a dup of
        # the parent's genuinely held action lock.
        result = self.run_entry_driver(
            'exec 5>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&5 || exit 9\n'
            'exec 6<"$BASE"\n'
            '/system/bin/flock -n 0 <&6 || exit 9\n'
            '( exec 7<"$BASE"\n'
            '  exec /system/bin/sh "$ENTRY" --start-only'
            ' --core-switch-locked 9>&5 7>&7 )\n')
        self.assert_entry_refused(result)

    def test_start_only_still_takes_lock_action(self):
        """The normal path is unchanged: every invocation that is not
        exactly the two locked-start arguments goes to lock_action -
        the plain start, the bare flag, the reversed pair and an extra
        argument - and runs on to the state stub. Without the exact
        pair, nothing is ever demanded of the inherited descriptors."""
        for args in (('--start-only',),
                     ('--core-switch-locked',),
                     ('--core-switch-locked', '--start-only'),
                     ('--start-only', '--core-switch-locked', 'extra')):
            with self.subTest(args):
                result = subprocess.run(
                    ['/system/bin/sh', str(self.entry()), *args],
                    env={'PATH': '/system/bin'}, capture_output=True,
                    text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertEqual(result.stderr, '')
                self.assertEqual(
                    (self.r / '.test-entry-lock').read_text(),
                    'lock_action\n')
                self.assertEqual(
                    (self.r / '.test-entry-state').read_text(),
                    'service_state\n')
                self.clear(self.r / '.test-entry-lock')
                self.clear(self.r / '.test-entry-state')

    # -- the locked restore handover (K05c-6b) -------------------------------
    def entry_mod(self):
        """A module directory fit for the restore function's path
        checks: its scripts/action.sh is the production entry
        verbatim, next to its own isolated lifecycle stub. The
        stub's truncating service_state records the marker, then
        speaks the one receipt line a started entry reports - a
        valid PID pair on fd 6, exactly as the locked start's
        identity report would; ENTRY_RECEIPT overrides the line the
        fixture wants to test, and an empty ENTRY_RECEIPT speaks
        nothing at all - and exits 0, so the locked capture is held
        against a controlled receipt while the entry is still
        stopped before anything real can run."""
        mod = self.root / 'entry-mod'
        if not (mod / 'scripts' / 'action.sh').exists():
            (mod / 'scripts').mkdir(parents=True)
            (mod / 'scripts' / 'lifecycle.sh').write_text(
                '#!/system/bin/sh\n'
                'BASE=' + str(self.base) + '\n'
                'R=$BASE/runtime\n'
                'allowed() { return 0; }\n'
                'clock() { now=0; }\n'
                'lock_action() {\n'
                '    /system/bin/printf \'lock_action\\n\''
                ' >> "$R/.test-entry-lock"\n'
                '    return 0\n'
                '}\n'
                'service_state() {\n'
                '    /system/bin/printf \'service_state\\n\''
                ' >> "$R/.test-entry-state"\n'
                '    if [ "${ENTRY_RECEIPT+set}" = set ]; then\n'
                '        [ -z "$ENTRY_RECEIPT" ] || '
                '/system/bin/printf \'%s\\n\' "$ENTRY_RECEIPT" >&6\n'
                '    else\n'
                '        /system/bin/printf \'100 300\\n\' >&6\n'
                '    fi\n'
                '    exit 0\n'
                '}\n'
                'guard_free() { return 0; }\n'
                'publish() { return 0; }\n'
                'alive() { return 0; }\n'
                'fallback_unset() { return 0; }\n')
            (mod / 'scripts' / 'action.sh').write_bytes(
                MODULE_ACTION.read_bytes())
        self.assertEqual(
            (mod / 'scripts' / 'action.sh').read_bytes(),
            MODULE_ACTION.read_bytes())
        return mod

    def test_run_restore_locked_start_uses_the_held_locks(self):
        """The switch handover against the real flocks: one set -eu
        caller holds the switch command's full production lock set -
        the action lock exclusive on fd 8, the core update lock
        exclusive on fd 9 and the BASE lock shared on fd 7 - and runs
        the locked start, which hands the caller's own action and
        BASE locks to the production entry as fd 9 and fd 7. The
        entry verifies them and runs on to the state stub, which
        records the marker and stops it before anything real; the
        call comes back through the if while the shell survives, and
        an independent competitor with fresh opens finds all three
        of the caller's locks still held: the handover duplicated the
        locks, it never released them."""
        driver = self.root / 'scripts' / 'svc-locked-restore-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'export BASE R\n'
            'MOD=$1\n'
            '# The caller stands for the switch command mid-handover:\n'
            '# the action lock exclusive on fd 8, the core update lock\n'
            '# exclusive on fd 9 and the BASE lock shared on fd 7.\n'
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8\n'
            'exec 9>>"$R/.core-update.lock"\n'
            '/system/bin/flock -n 0 <&9\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7\n'
            'if core_switch_run_restore start locked; then\n'
            "    /system/bin/printf 'restore=ok\\n'\n"
            'else\n'
            "    /system/bin/printf 'restore=caught\\n'\n"
            'fi\n'
            "/system/bin/printf 'survived\\n'\n"
            '# An independent competitor - fresh opens of its own -\n'
            '# must find every one of the three locks still held.\n'
            'if ( exec 3>>"$R/action.lock"; /system/bin/flock -n 0 <&3 ); then\n'
            "    /system/bin/printf 'action-lock-leaked\\n'\n"
            'else\n'
            "    /system/bin/printf 'action-lock-held\\n'\n"
            'fi\n'
            'if ( exec 3>>"$R/.core-update.lock"; /system/bin/flock -n 0 <&3 ); then\n'
            "    /system/bin/printf 'update-lock-leaked\\n'\n"
            'else\n'
            "    /system/bin/printf 'update-lock-held\\n'\n"
            'fi\n'
            'if ( exec 3<"$BASE"; /system/bin/flock -n 0 <&3 ); then\n'
            "    /system/bin/printf 'base-lock-leaked\\n'\n"
            'else\n'
            "    /system/bin/printf 'base-lock-held\\n'\n"
            'fi\n')
        driver.chmod(0o700)
        result = subprocess.run(
            ['/system/bin/sh', str(driver), str(self.entry_mod())],
            env={'PATH': '/system/bin'}, capture_output=True, text=True,
            timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        # The entry's raw output never leaks, either way.
        self.assertEqual(result.stderr, '')
        self.assertEqual(result.stdout,
                         'restore=ok\n'
                         'survived\n'
                         'action-lock-held\n'
                         'update-lock-held\n'
                         'base-lock-held\n')
        # The production entry really ran through the locked handover,
        # and the state stub stopped it before anything real.
        self.assertEqual(
            (self.r / '.test-entry-state').read_text(), 'service_state\n')
        # The normal lock path was never taken by the entry.
        self.assertFalse((self.r / '.test-entry-lock').exists())

    def test_run_restore_locked_start_without_fd8_is_catchable(self):
        """A locked start whose caller does not hold fd 8: the
        handover's own redirection fails, so the fixed command itself
        fails - the refusal comes back through the caller's if while
        the set -eu shell survives, and nothing runs at all: no state
        marker from the entry, and no fall-back to the plain start's
        normal lock path either."""
        driver = self.root / 'scripts' / 'svc-locked-restore-nofd8.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'export BASE R\n'
            'MOD=$1\n'
            '# The caller holds the core update lock and the shared\n'
            '# BASE lock - but not the action lock on fd 8.\n'
            'exec 9>>"$R/.core-update.lock"\n'
            '/system/bin/flock -n 0 <&9\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7\n'
            'if core_switch_run_restore start locked; then\n'
            "    /system/bin/printf 'unexpected-ok\\n'\n"
            'else\n'
            "    /system/bin/printf 'caught\\n'\n"
            'fi\n'
            "/system/bin/printf 'survived\\n'\n")
        driver.chmod(0o700)
        result = subprocess.run(
            ['/system/bin/sh', str(driver), str(self.entry_mod())],
            env={'PATH': '/system/bin'}, capture_output=True, text=True,
            timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        # The redirection failure never leaks through either channel.
        self.assertEqual(result.stderr, '')
        self.assertEqual(result.stdout, 'caught\nsurvived\n')
        # Nothing ran at all: the entry's state stub was never
        # reached, and the plain start's normal lock path never ran
        # as a fall-back.
        self.assertFalse((self.r / '.test-entry-state').exists())
        self.assertFalse((self.r / '.test-entry-lock').exists())

    def test_run_restore_rejects_other_two_word_calls(self):
        """Every two-word call except the exact start locked is
        refused like a bad action, and the locked handover reuses
        the path checks: a dangerous entry is refused before any
        command runs."""
        mod = self.mock_mod()
        for args in (('start', 'unlocked'), ('start', 'LOCKED'),
                     ('start', ''), ('keep_stopped', 'locked'),
                     ('stop', 'locked'), ('start', 'locked', 'extra')):
            with self.subTest(args):
                result, log = self.run_restore(mod, *args)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, 'rc=1\n')
                self.assertIn('Bad arguments.', result.stderr)
                # Nothing ran: no entry was ever invoked.
                self.assertFalse(log.exists())
        # The locked start reuses the path checks: a dangling entry is
        # refused before anything runs.
        dangling = self.root / 'mod-entry-dangling'
        (dangling / 'scripts').mkdir(parents=True)
        (dangling / 'scripts' / 'action.sh').symlink_to(
            self.root / 'nowhere')
        result, log = self.run_restore(dangling, 'start', 'locked')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'rc=1\n')
        self.assertIn('Unsafe action entry.', result.stderr)
        self.assertFalse(log.exists())

    def run_locked_receipt(self, mod, receipt=None):
        """One bounded set -eu caller holding the action lock
        exclusive on fd 8 and the BASE lock shared on fd 7 - runs
        the locked start against the real production entry copy and
        prints the capture's verdict: the return status plus the
        three receipt variables, so both a successful capture and a
        refused one - with the old values cleared, never a stale
        pair - are observable from outside. ENTRY_RECEIPT decides
        the one fd 6 line the started entry reports."""
        driver = self.root / 'scripts' / 'svc-locked-receipt-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-service.sh"\n'
            'export BASE R\n'
            'MOD=$1\n'
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7\n'
            'svc_run_receipt=OLD svc_run_sup_pid=OLD svc_run_core_pid=OLD\n'
            'if core_switch_run_restore start locked; then\n'
            '    /system/bin/printf \'rc=0 sup=%s core=%s\\n\''
            ' "$svc_run_sup_pid" "$svc_run_core_pid"\n'
            'else\n'
            '    /system/bin/printf \'rc=1 sup=%s core=%s receipt=[%s]\\n\''
            ' "$svc_run_sup_pid" "$svc_run_core_pid"'
            ' "$svc_run_receipt"\n'
            'fi\n'
            "/system/bin/printf 'survived\\n'\n")
        driver.chmod(0o700)
        env = {'PATH': '/system/bin'}
        if receipt is not None:
            env['ENTRY_RECEIPT'] = receipt
        return subprocess.run(
            ['/system/bin/sh', str(driver), str(mod)],
            env=env, capture_output=True, text=True, timeout=20)

    def test_run_restore_locked_start_captures_the_receipt(self):
        """The locked handover against the real production entry: the
        started entry reports exactly one line on fd 6, and the
        capture records the two reported PIDs - replacing the old
        values - while the entry's own channels still never leak and
        the caller survives in its if under set -eu."""
        result = self.run_locked_receipt(self.entry_mod())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        self.assertEqual(result.stdout,
                         'rc=0 sup=100 core=300\nsurvived\n')
        # The entry really ran through the locked handover, and the
        # normal lock path was never taken.
        self.assertEqual(
            (self.r / '.test-entry-state').read_text(), 'service_state\n')
        self.assertFalse((self.r / '.test-entry-lock').exists())

    def test_run_restore_locked_start_refuses_bad_receipts(self):
        """A started entry that reports anything but two different
        valid decimal PIDs greater than 1 - nothing at all, one
        word, a non-number, a leading zero, a PID of 1, a doubled
        word, extra words, a doubled space or an overlong number -
        is refused like a failed start: returned, never an exit, the
        old values cleared so no stale pair survives, and the
        entry's own channels still never leak. The state marker
        proves the entry really ran each time, so the refusal is
        about the receipt alone."""
        mod = self.entry_mod()
        for receipt in ('', '100', 'abc 300', '100 abc', '0300 300',
                        '100 0300', '1 300', '100 1', '100 100',
                        '100 300 400', '100  300', ' 100 300',
                        '100 300 ', '100\t300', '-100 300',
                        '1234567890 300', '99999999999 88888888888'):
            with self.subTest(repr(receipt)):
                self.clear(self.r / '.test-entry-state')
                result = self.run_locked_receipt(mod, receipt)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout,
                                 'rc=1 sup= core= receipt=[%s]\n'
                                 'survived\n' % receipt)
                self.assertTrue(
                    result.stderr.startswith('studio-core-service:'),
                    result.stderr)
                self.assertIn('The restart receipt is invalid.',
                              result.stderr)
                self.assertNotIn('SENSITIVE', result.stderr)
                # The entry really ran through the locked handover
                # this time too: the refusal is about the receipt
                # alone, never a failed start.
                self.assertEqual(
                    (self.r / '.test-entry-state').read_text(),
                    'service_state\n')
        self.assertFalse((self.r / '.test-entry-lock').exists())

    # -- core_switch_restore_checked (K05d-1) -------------------------------
    def checked_mod(self):
        """A stand-in module for the checked restore: its action entry
        records the fixed arguments and always talks sensitive-looking
        output on both channels, so a leak cannot hide. Once it has
        reported success it rewrites the service state file exactly as
        the started watcher the test directs: ENTRY_STATE decides
        whether the service comes back on with a new core, stays off
        or lands in a recovery status, and ENTRY_RECEIPT is the one
        fd 6 receipt line the started entry reports - a legal pair by
        default, and whatever the fixture wants to test instead."""
        mod = self.root / 'checked-mod'
        if not (mod / 'scripts' / 'action.sh').exists():
            (mod / 'scripts').mkdir(parents=True)
            (mod / 'scripts' / 'action.sh').write_text(
                '#!/system/bin/sh\n'
                'R=${R:?}\n'
                '/system/bin/printf \'%s\\n\' "$*" >> "${ACTION_LOG:?}"\n'
                '/system/bin/printf \'SENSITIVE-STDOUT\\n\'\n'
                '/system/bin/printf \'SENSITIVE-STDERR\\n\' >&2\n'
                '[ -z "${MOCK_ACTION_FAIL:-}" ] || exit 3\n'
                '[ -z "${ENTRY_STATE:-}" ] || '
                '/system/bin/printf \'%s\\n\' "$ENTRY_STATE"'
                ' > "$R/.test-state"\n'
                '[ -z "${ENTRY_RECEIPT:-}" ] || '
                '/system/bin/printf \'%s\\n\' "$ENTRY_RECEIPT" >&6\n'
                'exit 0\n')
        return mod

    def listing_file(self, name, lines):
        # Two listings never share one path: the fixture helper
        # reuses its own, and the second listing must not overwrite
        # the first.
        path = self.root / name
        path.write_text(''.join(line + '\n' for line in lines))
        return path

    def checked_at_rest(self):
        """The green pre-restore state: off, at rest with a free
        guard, nothing left of the stopped runtime, and an empty
        listing for the plan's pre-flight."""
        self.set_state('off')
        self.guard().write_text('')
        return self.listing_file('checked-at-rest.txt',
                                 ['   PID NAME', ' __SELF__ sh'])

    def render_checked(self):
        """The checked-restore driver: one set -eu shell holding the
        switch command's full production lock set - the action lock
        exclusive on fd 8, the core update lock exclusive on fd 9 and
        the BASE lock shared on fd 7 - runs the checked restore in
        the caller's if, so every refusal must come back through it
        while the shell survives. The recorded switch state and the
        confirmed PIDs are pre-set to a sentinel: the sub-shelled body
        must leave all three untouched. The ps stub serves one listing
        for the plan's pre-flight and a second for the proof, and
        counts its calls."""
        self.render_scan_lib()
        driver = self.root / 'scripts' / 'svc-checked-driver.sh'
        driver.write_text(
            '#!/system/bin/sh\n'
            'set -eu\n'
            '. "${0%/*}/lifecycle.sh"\n'
            '. "${0%/*}/studio-core-scan.sh"\n'
            'R=$BASE/runtime; export R\n'
            'SCAN_SELF=$$; export SCAN_SELF\n'
            'PS_FIXTURE=$1; export PS_FIXTURE\n'
            'PS_FIXTURE2=$2; export PS_FIXTURE2\n'
            'PS_FIRST_CALLS=1; export PS_FIRST_CALLS\n'
            'PS_STATE=$R/.test-ps; export PS_STATE\n'
            'MOD=$3\n'
            'shift 3\n'
            'core_switch_was=SENTINEL\n'
            'supervisor=SENTINEL\n'
            'core=SENTINEL\n'
            '# The mocked bounded wait for the candidate tests: the two\n'
            '# PIDs it was given are recorded into the same log the real\n'
            '# stop request\'s marker publish wrote - one log, one order -\n'
            '# and it can be made to fail, so the caller\'s catch is\n'
            '# proven both ways.\n'
            'if [ -n "${MOCK_WAIT:-}" ]; then\n'
            '    core_switch_wait_stopped() {\n'
            '        /system/bin/printf \'wait %s %s\\n\' "$1" "$2" '
            '>> "$R/.test-publish"\n'
            '        [ -z "${MOCK_WAIT_FAIL:-}" ] || return 1\n'
            '        return 0\n'
            '    }\n'
            'fi\n'
            '# The caller stands for the switch command mid-restore,\n'
            '# holding its full production lock set.\n'
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8\n'
            'exec 9>>"$R/.core-update.lock"\n'
            '/system/bin/flock -n 0 <&9\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7\n'
            'if core_switch_restore_checked "$@"; then\n'
            "    /system/bin/printf 'restore=ok\\n'\n"
            'else\n'
            "    /system/bin/printf 'restore=caught\\n'\n"
            'fi\n'
            "/system/bin/printf 'survived was=%s sup=%s core=%s\\n'"
            ' "$core_switch_was" "$supervisor" "$core"\n')
        driver.chmod(0o700)
        return driver

    def run_checked(self, at_rest, after, *args, entry_state=None,
                    fail=False, receipt='100 300', publish_fail=False,
                    mock_wait=False, mock_wait_fail=False):
        # receipt is the one fd 6 line the entry reports: a legal
        # pair by default, '' for a start that reports success
        # without any receipt line at all, or any other string whose
        # capture the fixture wants to see judged.
        log = self.root / 'action.log'
        env = {'PATH': '/system/bin', 'ACTION_LOG': str(log),
               'ENTRY_RECEIPT': receipt}
        if fail:
            env['MOCK_ACTION_FAIL'] = '1'
        if entry_state is not None:
            env['ENTRY_STATE'] = entry_state
        if publish_fail:
            env['PUBLISH_FAIL'] = '1'
        if mock_wait:
            env['MOCK_WAIT'] = '1'
        if mock_wait_fail:
            env['MOCK_WAIT_FAIL'] = '1'
        result = subprocess.run(
            ['/system/bin/sh', str(self.render_checked()), str(at_rest),
             str(after), str(self.checked_mod()), *args],
            env=env, capture_output=True, text=True, timeout=20)
        return result, log

    def scan_count(self):
        path = self.r / '.test-ps'
        return int(path.read_text()) if path.exists() else 0

    def assert_checked(self, result, verdict):
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout,
            verdict + '\nsurvived was=SENTINEL sup=SENTINEL '
            'core=SENTINEL\n')

    def test_restore_checked_original_on_starts_once_and_proves_it(self):
        # Original on: the plan decides start, exactly one locked
        # start runs, and the one pre-flight afterwards finds the
        # service on again - running the saved user configuration,
        # the new core PID the only sing-box in the listing - with
        # the supervisor and core it confirms being exactly the two
        # PIDs the entry's receipt reported. The recorded state and
        # the confirmed PIDs survive it all, and the child's raw
        # output never leaks either way.
        at_rest = self.checked_at_rest()
        restarted = self.listing_file(
            'checked-restarted.txt',
            ['   PID NAME', ' __SELF__ sh', ' 300 sing-box'])
        self.set_mode('user\n')
        self.complete(True)
        self.set_sup('100')
        result, log = self.run_checked(at_rest, restarted, 'on',
                                       entry_state='on running 300')
        self.assert_checked(result, 'restore=ok')
        self.assertEqual(result.stderr, '')
        # Exactly one locked start, with exactly the fixed arguments.
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        # No polling: one scan for the plan, one for the proof.
        self.assertEqual(self.scan_count(), 2)

    def test_restore_checked_original_off_starts_nothing(self):
        # Original off: the plan alone confirms the service stopped
        # and at rest, and that is the whole success - the entry is
        # never invoked at all, and only the plan's scan runs.
        at_rest = self.checked_at_rest()
        result, log = self.run_checked(at_rest, at_rest, 'off')
        self.assert_checked(result, 'restore=ok')
        self.assertEqual(result.stderr, '')
        self.assertFalse(log.exists())
        self.assertEqual(self.scan_count(), 1)

    def test_restore_checked_a_failed_start_is_catchable(self):
        # The one locked start reports failure: the refusal comes
        # back through the caller's if while the set -eu shell
        # survives, the proof never runs, and the child's raw output
        # never leaks.
        at_rest = self.checked_at_rest()
        result, log = self.run_checked(at_rest, at_rest, 'on', fail=True)
        self.assert_checked(result, 'restore=caught')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        self.assertIn('The restart failed.', result.stderr)
        self.assertNotIn('SENSITIVE', result.stderr)
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        self.assertEqual(self.scan_count(), 1)

    def test_restore_checked_refuses_a_start_that_left_the_service_off(self):
        # The start command succeeded, but the service is still off:
        # the proof pre-flight passes with was=off, and only the
        # explicit on requirement refuses the restore.
        at_rest = self.checked_at_rest()
        self.set_mode('user\n')
        self.complete(True)
        result, log = self.run_checked(at_rest, at_rest, 'on',
                                       entry_state='off')
        self.assert_checked(result, 'restore=caught')
        self.assertIn('The service did not restart.', result.stderr)
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        self.assertEqual(self.scan_count(), 2)

    def test_restore_checked_refuses_recovery_statuses(self):
        # The start command succeeded, but the service came back in a
        # recovery status instead of running the saved user
        # configuration: the proof snapshot refuses it before the
        # second scan ever runs.
        at_rest = self.checked_at_rest()
        self.set_mode('user\n')
        self.complete(True)
        for status in ('fallback', 'default', 'setup',
                       'running_default_providers'):
            with self.subTest(status):
                self.set_state('off')
                self.clear(self.r / '.test-ps')
                self.clear(self.root / 'action.log')
                result, log = self.run_checked(
                    at_rest, at_rest, 'on', entry_state='on ' + status)
                self.assert_checked(result, 'restore=caught')
                self.assertIn('Service is not running the saved user '
                              'configuration.', result.stderr)
                self.assertEqual(log.read_text(),
                                 '--start-only --core-switch-locked\n')
                self.assertEqual(self.scan_count(), 1)
                # The plain one-word restore never stops anything:
                # no marker was ever published.
                self.assertEqual(self.publish_log(), '')
                self.assertFalse((self.r / 'stop.100').exists())

    def test_restore_checked_refuses_foreign_pids_after_the_start(self):
        # The start command succeeded and the service reports on with
        # a new core, but the listing shows another sing-box next to
        # it: the proof match refuses it, exactly as before the
        # switch.
        at_rest = self.checked_at_rest()
        crowded = self.listing_file(
            'checked-crowded.txt',
            ['   PID NAME', ' __SELF__ sh', ' 300 sing-box',
             ' 5678 /data/adb/sh_singbox_test/bin/sing-box'])
        self.set_mode('user\n')
        self.complete(True)
        result, log = self.run_checked(
            at_rest, crowded, 'on', entry_state='on running 300')
        self.assert_checked(result, 'restore=caught')
        self.assertIn('Foreign sing-box processes.', result.stderr)
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        self.assertEqual(self.scan_count(), 2)

    def test_restore_checked_refuses_a_missing_receipt(self):
        # The locked start reported success, the service is on again
        # with its own core the only sing-box in the listing - but no
        # receipt line ever arrived on fd 6: the restore refuses at
        # the capture itself, before any proof runs, with exactly
        # one start ever made and the child's raw output still never
        # leaking.
        at_rest = self.checked_at_rest()
        restarted = self.listing_file(
            'checked-restarted.txt',
            ['   PID NAME', ' __SELF__ sh', ' 300 sing-box'])
        self.set_mode('user\n')
        self.complete(True)
        self.set_sup('100')
        result, log = self.run_checked(at_rest, restarted, 'on',
                                        entry_state='on running 300',
                                        receipt='')
        self.assert_checked(result, 'restore=caught')
        self.assertTrue(result.stderr.startswith('studio-core-service:'),
                        result.stderr)
        self.assertIn('The restart receipt is invalid.', result.stderr)
        self.assertNotIn('SENSITIVE', result.stderr)
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        # No proof ran: only the plan's scan.
        self.assertEqual(self.scan_count(), 1)

    def test_restore_checked_refuses_malformed_receipts(self):
        # A receipt that is not exactly two different valid decimal
        # PIDs greater than 1 - a non-number, a leading zero, a PID
        # of 1, a doubled word, extra words, a doubled space or a
        # leading blank - is refused exactly like a missing one:
        # before any proof runs, one start only, catchable, and
        # nothing of the child's own output leaking.
        at_rest = self.checked_at_rest()
        self.set_mode('user\n')
        self.complete(True)
        self.set_sup('100')
        for receipt in ('100', 'abc 300', '100 abc', '0300 300',
                        '100 0300', '1 300', '100 1', '100 100',
                        '100 300 400', '100  300', ' 100 300',
                        '100 300 ', '100\t300'):
            with self.subTest(repr(receipt)):
                self.set_state('off')
                self.clear(self.r / '.test-ps')
                self.clear(self.root / 'action.log')
                result, log = self.run_checked(at_rest, at_rest, 'on',
                                               entry_state='on running 300',
                                               receipt=receipt)
                self.assert_checked(result, 'restore=caught')
                self.assertIn('The restart receipt is invalid.',
                              result.stderr)
                self.assertNotIn('SENSITIVE', result.stderr)
                self.assertEqual(log.read_text(),
                                 '--start-only --core-switch-locked\n')
                self.assertEqual(self.scan_count(), 1)

    def test_restore_checked_refuses_a_mismatched_identity(self):
        # The receipt is a perfectly legal pair and the whole
        # pre-flight passes - the service is on again, running the
        # saved user configuration, its own core the only sing-box
        # in the listing - but the supervisor and core the
        # lifecycle now confirms are not the two PIDs the entry
        # reported: the restart that cannot prove its own identity
        # is refused, and only refused - no stop, no rollback, no
        # second start - while the caller still catches it.
        at_rest = self.checked_at_rest()
        for sup, core, listing, entry_state in (
                # The restarted service runs under supervisor 101
                # while the receipt still reports 100.
                ('101', '300',
                 ['   PID NAME', ' __SELF__ sh', ' 300 sing-box'],
                 'on running 300'),
                # The restarted service runs core 301 while the
                # receipt still reports 300.
                ('100', '301',
                 ['   PID NAME', ' __SELF__ sh', ' 301 sing-box'],
                 'on running 301')):
            with self.subTest((sup, core)):
                self.set_state('off')
                self.clear(self.r / '.test-ps')
                self.clear(self.root / 'action.log')
                self.set_sup(sup)
                restarted = self.listing_file(
                    'checked-restarted.txt', listing)
                self.set_mode('user\n')
                self.complete(True)
                result, log = self.run_checked(at_rest, restarted, 'on',
                                                entry_state=entry_state)
                self.assert_checked(result, 'restore=caught')
                self.assertIn('The restart identity does not match.',
                              result.stderr)
                self.assertEqual(log.read_text(),
                                 '--start-only --core-switch-locked\n')
                # The full proof ran - one scan for the plan, one for
                # the pre-flight - and no second start followed.
                self.assertEqual(self.scan_count(), 2)

    def test_restore_checked_rejects_bad_args(self):
        # The argument gate refuses before anything runs: no scan, no
        # entry invocation, and the caller still catches it - the
        # two-word form is exactly on candidate, and nothing else.
        at_rest = self.checked_at_rest()
        for args in ((), ('on', 'off'), ('running',),
                     ('off', 'candidate'), ('on', 'candidates'),
                     ('candidate',), ('on', 'candidate', 'x')):
            with self.subTest(args):
                self.clear(self.r / '.test-ps')
                self.clear(self.root / 'action.log')
                result, log = self.run_checked(at_rest, at_rest, *args)
                self.assert_checked(result, 'restore=caught')
                self.assertIn('Bad arguments.', result.stderr)
                self.assertFalse(log.exists())
                self.assertEqual(self.scan_count(), 0)

    def test_restore_checked_runs_only_the_fixed_steps(self):
        # The definition is one sub-shell - its refusals are exits of
        # that sub-shell, catchable in a plain if - and the steps are
        # exactly the plan, the single locked start for an original
        # on and the one proving pre-flight: nothing polls, retries,
        # signals, writes or adds an entry of its own.
        text = LIB.read_text()
        self.assertIn('core_switch_restore_checked() (', text)
        self.assertNotIn('core_switch_restore_checked() {', text)
        start = text.index('core_switch_restore_checked() (')
        end = text.find('\n)\n', start)
        self.assertNotEqual(end, -1,
                             'no closing boundary for the sub-shell')
        body = text[start:end]
        self.assertEqual(body.count('core_switch_restore_plan "$1"'), 1)
        self.assertEqual(
            body.count('core_switch_run_restore start locked'), 1)
        self.assertEqual(body.count('core_switch_preflight'), 1)
        self.assertIn('[ "$svc_restore_action" = keep_stopped ]', body)
        self.assertIn('[ "$core_switch_was" = on ]', body)
        # The identity proof: the confirmed supervisor and core must
        # be exactly the two PIDs the entry's receipt reported -
        # judged only, nothing is stopped or rolled back for a
        # refusal.
        self.assertIn('[ "$supervisor" = "$svc_run_sup_pid" ]', body)
        self.assertIn('[ "$core" = "$svc_run_core_pid" ]', body)
        self.assertIn("svc_fail 'The restart identity does not match.'",
                      body)
        # The one two-word form, on candidate, is the only path to a
        # stop: the exact gate, the failed-start branch and its two
        # existing calls appear exactly once each, inside the gate,
        # in the fixed order - the stop request before the wait.
        self.assertIn('[ "$1" = on ] && [ "$2" = candidate ]', body)
        self.assertIn('[ -n "$svc_checked_candidate" ]', body)
        self.assertIn('fallback|default|setup|running_default_providers)',
                      body)
        self.assertEqual(body.count('core_switch_request_stop'), 1)
        self.assertEqual(body.count('core_switch_wait_stopped'), 1)
        self.assertLess(body.index('[ -n "$svc_checked_candidate" ]'),
                        body.index('core_switch_request_stop'))
        self.assertLess(body.index('core_switch_request_stop'),
                        body.index('core_switch_wait_stopped'))
        self.assertLess(body.index('core_switch_wait_stopped'),
                        body.index('core_switch_preflight'))
        for banned in ('kill', 'pidof', 'sleep', 'eval', 'rm ', 'exec ',
                       'flock', 'publish', 'action.sh',
                       'svc_restore_action=', 'core_switch_was=',
                       'core_switch_snapshot',
                       'core_switch_scan_pids', 'core_switch_match_pids'):
            self.assertNotIn(banned, body, banned)

    # -- the candidate restart (K05d-5d) --------------------------------------
    def test_restore_checked_candidate_success_stops_nothing(self):
        # The candidate form over a healthy restart runs exactly the
        # plain restore's steps: the same plan, the same single
        # locked start and the same proving pre-flight - the service
        # is on again running the saved user configuration, the
        # receipt's own PIDs confirmed - and nothing is ever stopped:
        # no marker, no publish, and the success stands.
        at_rest = self.checked_at_rest()
        restarted = self.listing_file(
            'checked-restarted.txt',
            ['   PID NAME', ' __SELF__ sh', ' 300 sing-box'])
        self.set_mode('user\n')
        self.complete(True)
        self.set_sup('100')
        result, log = self.run_checked(at_rest, restarted, 'on',
                                        'candidate',
                                        entry_state='on running 300')
        self.assert_checked(result, 'restore=ok')
        self.assertEqual(result.stderr, '')
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        self.assertEqual(self.scan_count(), 2)
        self.assertEqual(self.publish_log(), '')
        self.assertFalse((self.r / 'stop.100').exists())

    def test_restore_checked_candidate_failed_start_is_stopped_once(self):
        # The start reported success, but the service came back on in
        # one of the four statuses a failed start itself leaves: the
        # existing stop request runs for real - once - under the
        # failed-start flag with the receipt's own two PIDs, and the
        # bounded wait that follows gets exactly the same pair. The
        # mocked wait records its two PIDs into the same log the stop
        # marker's publish wrote - one log, one order - and even the
        # success of both still refuses, so the caller catches it and
        # goes on to its stopped-state re-check and rollback.
        at_rest = self.checked_at_rest()
        restarted = self.listing_file(
            'checked-restarted.txt',
            ['   PID NAME', ' __SELF__ sh', ' 300 sing-box'])
        marker = self.r / 'stop.100'
        for status in ('fallback', 'default', 'setup',
                       'running_default_providers'):
            with self.subTest(status):
                self.set_state('off')
                self.clear(self.r / '.test-ps')
                self.clear(self.root / 'action.log')
                self.clear(self.r / '.test-publish')
                self.clear(marker)
                self.set_sup('100')
                self.set_mode('user\n')
                self.complete(True)
                result, log = self.run_checked(
                    at_rest, restarted, 'on', 'candidate',
                    entry_state='on ' + status + ' 300', mock_wait=True)
                self.assert_checked(result, 'restore=caught')
                self.assertIn('The restarted service is not running the '
                              'saved user configuration; it was stopped.',
                              result.stderr)
                self.assertNotIn('SENSITIVE', result.stderr)
                # Exactly one start, and exactly one real stop request:
                # a single marker published for the receipt's
                # supervisor, then the wait over the same pair.
                self.assertEqual(log.read_text(),
                                 '--start-only --core-switch-locked\n')
                self.assertEqual(
                    self.publish_log(),
                    str(marker) + ' stop\nwait 100 300\n')
                self.assertEqual(marker.read_text(), 'stop\n')
                self.assertEqual(
                    list(self.r.glob('stop.*.new.*')), [])
                # The plan's scan and the stop request's scan - and no
                # proof ever ran over a service being stopped.
                self.assertEqual(self.scan_count(), 2)

    def test_restore_checked_candidate_refuses_when_the_stop_request_fails(
            self):
        # The stop request's own marker write fails: the refusal comes
        # back through the caller's if, the bounded wait never runs,
        # and no marker is left behind.
        at_rest = self.checked_at_rest()
        restarted = self.listing_file(
            'checked-restarted.txt',
            ['   PID NAME', ' __SELF__ sh', ' 300 sing-box'])
        self.set_mode('user\n')
        self.complete(True)
        self.set_sup('100')
        result, log = self.run_checked(
            at_rest, restarted, 'on', 'candidate',
            entry_state='on fallback 300',
            publish_fail=True, mock_wait=True)
        self.assert_checked(result, 'restore=caught')
        self.assertIn('The stop request failed.', result.stderr)
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        self.assertEqual(self.publish_log(),
                         str(self.r / 'stop.100') + ' stop\n')
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.scan_count(), 2)

    def test_restore_checked_candidate_refuses_when_the_wait_fails(self):
        # The bounded wait reports failure: the refusal is caught,
        # the stop request had already spoken for real, and the
        # message says the restart was not carried through.
        at_rest = self.checked_at_rest()
        restarted = self.listing_file(
            'checked-restarted.txt',
            ['   PID NAME', ' __SELF__ sh', ' 300 sing-box'])
        self.set_mode('user\n')
        self.complete(True)
        self.set_sup('100')
        result, log = self.run_checked(
            at_rest, restarted, 'on', 'candidate',
            entry_state='on fallback 300',
            mock_wait=True, mock_wait_fail=True)
        self.assert_checked(result, 'restore=caught')
        self.assertIn('The restarted service did not stop.',
                      result.stderr)
        self.assertNotIn('it was stopped.', result.stderr)
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        self.assertEqual(
            self.publish_log(),
            str(self.r / 'stop.100') + ' stop\nwait 100 300\n')
        self.assertEqual(self.scan_count(), 2)

    def test_restore_checked_candidate_mismatch_is_never_published(self):
        # Two identity mismatches, and neither ever stops anything.
        # A healthy restart whose confirmed supervisor is not the
        # receipt's pair is refused by the plain proof - no stop, no
        # rollback - and a failed start whose identity changed is
        # refused by the stop request's own gate, before the marker
        # is ever written.
        at_rest = self.checked_at_rest()
        restarted = self.listing_file(
            'checked-restarted.txt',
            ['   PID NAME', ' __SELF__ sh', ' 300 sing-box'])
        self.set_mode('user\n')
        self.complete(True)
        for status, message, scans in (
                # The restarted service runs under supervisor 101
                # while the receipt still reports 100, running the
                # saved user configuration: the plain proof refuses.
                ('running', 'The restart identity does not match.', 2),
                # The same 101 under a failed-start status: the stop
                # request's own identity gate refuses, before the
                # scan it would take and before any marker.
                ('fallback', 'The confirmed process identity changed.',
                 1)):
            with self.subTest(status):
                self.set_state('off')
                self.clear(self.r / '.test-ps')
                self.clear(self.root / 'action.log')
                self.set_sup('101')
                result, log = self.run_checked(
                    at_rest, restarted, 'on', 'candidate',
                    entry_state='on ' + status + ' 300', mock_wait=True)
                self.assert_checked(result, 'restore=caught')
                self.assertIn(message, result.stderr)
                self.assertEqual(log.read_text(),
                                 '--start-only --core-switch-locked\n')
                self.assertEqual(self.scan_count(), scans)
                self.assertEqual(self.publish_log(), '')
                self.assertFalse((self.r / 'stop.100').exists())

    def test_restore_checked_candidate_requires_this_runs_receipt(self):
        # A start that proved no receipt never reaches the stop: the
        # candidate form is refused at the receipt itself, before any
        # state reading, stop request or wait.
        at_rest = self.checked_at_rest()
        self.set_mode('user\n')
        self.complete(True)
        self.set_sup('100')
        result, log = self.run_checked(at_rest, at_rest, 'on', 'candidate',
                                        entry_state='on fallback 300',
                                        receipt='')
        self.assert_checked(result, 'restore=caught')
        self.assertIn('The restart receipt is invalid.', result.stderr)
        self.assertNotIn('SENSITIVE', result.stderr)
        self.assertEqual(log.read_text(),
                         '--start-only --core-switch-locked\n')
        self.assertEqual(self.publish_log(), '')
        self.assertFalse((self.r / 'stop.100').exists())
        self.assertEqual(self.scan_count(), 1)


    # -- the locked start's identity report (K05d-5a) -------------------------
    def identity_mod(self):
        """A stand-in module for the locked start's whole run: its
        scripts/action.sh is the production entry verbatim, next to a
        lifecycle stub whose service_state, alive and clock are driven
        from files the test writes, a select-matched stub, and a
        service.sh stub that plays the watcher: it answers the restart
        request with result.$id and rewrites the service-state fixtures
        exactly as the started watcher the test directs. A pidof stub
        shadows the real command through PATH, so no real process or
        device data is ever consulted."""
        mod = self.root / 'identity-mod'
        if not (mod / 'scripts' / 'action.sh').exists():
            (mod / 'scripts').mkdir(parents=True)
            (mod / 'scripts' / 'lifecycle.sh').write_text(
                '#!/system/bin/sh\n'
                'BASE=' + str(self.base) + '\n'
                'R=$BASE/runtime\n'
                'MOD=' + str(mod) + '\n'
                'allowed() { return 0; }\n'
                'clock() {\n'
                '    now=$(/system/bin/cat "$R/.test-clock" 2>/dev/null'
                ' || echo 0)\n'
                '    now=$((now + 1))\n'
                '    /system/bin/printf "%s\\n" "$now" > "$R/.test-clock"\n'
                '}\n'
                'publish() {\n'
                '    /system/bin/printf "%s\\n" "$2" > "$1.new.$$" \\\n'
                '        && mv -f "$1.new.$$" "$1"\n'
                '}\n'
                'alive() {\n'
                '    [ -s "$R/.test-alive" ] || return 1\n'
                '    /system/bin/grep -qw -- "$1" "$R/.test-alive"'
                ' 2>/dev/null\n'
                '}\n'
                'service_state() {\n'
                '    service=unknown supervisor= core= status=\n'
                '    [ -s "$R/.test-state" ] || return 0\n'
                '    read -r service status core < "$R/.test-state"\n'
                '    [ ! -s "$R/.test-sup" ] ||'
                ' read -r supervisor < "$R/.test-sup"\n'
                '}\n'
                'lock_action() {\n'
                '    /system/bin/printf \'lock_action\\n\''
                ' >> "$R/.test-k05d-lock"\n'
                '    return 0\n'
                '}\n'
                'guard_free() { return 0; }\n'
                'fallback_unset() { return 0; }\n')
            (mod / 'scripts' / 'action.sh').write_bytes(
                MODULE_ACTION.read_bytes())
            (mod / 'scripts' / 'select-matched.sh').write_text(
                '#!/system/bin/sh\n'
                'exit 0\n')
            (mod / 'scripts' / 'service.sh').write_text(
                '#!/system/bin/sh\n'
                'R=' + str(self.r) + '\n'
                'RECORD=' + str(self.root / 'service-sh-record') + '\n'
                '# Proof the entry closed fd 6 for the service command:\n'
                '# the descriptor must simply not be there.\n'
                'if [ -e /proc/self/fd/6 ]; then\n'
                '    /system/bin/printf \'holds-fd6\\n\' >> "$RECORD"\n'
                'else\n'
                '    /system/bin/printf \'no-fd6\\n\' >> "$RECORD"\n'
                'fi\n'
                'read -r rid rpid rdeadline < "$R/restart"\n'
                '/system/bin/printf \'running %s 5 5 0\\n\''
                ' "${STUB_RESULT_PID:?}" > "$R/result.$rid"\n'
                '/system/bin/printf \'%s running %s\\n\''
                ' "${STUB_SERVICE:-on}" "${STUB_CORE:?}"'
                ' > "$R/.test-state"\n'
                '/system/bin/printf \'%s\\n\' "${STUB_SUPER-}"'
                ' > "$R/.test-sup"\n'
                'exit 0\n')
        self.assertEqual(
            (mod / 'scripts' / 'action.sh').read_bytes(),
            MODULE_ACTION.read_bytes())
        return mod

    def pidof_bin(self):
        """A directory holding a pidof stub that reports nothing: it
        shadows the real command through PATH, so the entry's foreign
        instance check never consults real processes."""
        stub = self.root / 'pidof-bin'
        if not stub.exists():
            stub.mkdir()
            (stub / 'pidof').write_text(
                '#!/system/bin/sh\n'
                'exit 0\n')
            (stub / 'pidof').chmod(0o700)
        return stub

    def run_locked_start(self, env_extra=None, open_fd6=True):
        """One bounded parent shell standing for the core-switch
        caller: it holds the action lock exclusive on fd 8 and the
        BASE lock shared on fd 7 - the pair the locked entry verifies -
        runs the production entry copy with fd 6 pointed at the
        private result file and fd 9 as a dup of its own 8, then prints
        the entry's exit status. With open_fd6 false the entry runs
        with no fd 6 at all: a locked start whose caller forgot the
        result file."""
        mod = self.identity_mod()
        out = self.root / 'identity-out'
        driver = self.root / 'scripts' / 'svc-k05d-driver.sh'
        redirection = ' 6>"$OUT"' if open_fd6 else ''
        driver.write_text(
            '#!/system/bin/sh\n'
            '. "$1/scripts/lifecycle.sh"\n'
            'OUT=$2\n'
            'exec 8>>"$R/action.lock"\n'
            '/system/bin/flock -n 0 <&8 || exit 9\n'
            'exec 7<"$BASE"\n'
            '/system/bin/flock -n -s 0 <&7 || exit 9\n'
            '/system/bin/sh "$MOD/scripts/action.sh"'
            ' --start-only --core-switch-locked'
            + redirection + ' 9>&8 8>&- 7>&7\n'
            'rc=$?\n'
            "/system/bin/printf 'entry-rc=%s\\n' \"$rc\"\n")
        driver.chmod(0o700)
        env = {'PATH': str(self.pidof_bin()) + ':/system/bin'}
        if env_extra:
            env.update(env_extra)
        result = subprocess.run(
            ['/system/bin/sh', str(driver), str(mod), str(out)],
            env=env, capture_output=True, text=True, timeout=20)
        return result, out

    def service_sh_record(self):
        path = self.root / 'service-sh-record'
        return path.read_text() if path.exists() else ''

    def test_locked_start_reports_the_started_identity_on_fd6(self):
        """The locked handover over a service that was off: the watcher
        answers the restart request with its core, the lifecycle
        confirms the service on with that very core, and the entry
        speaks exactly one line - supervisor and core - to the caller's
        private fd 6 alone, while the normal output is unchanged and
        the service command never held fd 6 at all."""
        self.set_state('off')
        self.set_alive('300')
        result, out = self.run_locked_start(env_extra={
            'STUB_RESULT_PID': '300', 'STUB_CORE': '300',
            'STUB_SUPER': '100'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        self.assertIn('entry-rc=0\n', result.stdout)
        # The normal output stands, exactly as before the report.
        self.assertIn('Sing-box 已启动：用户配置。PID=300', result.stdout)
        # Exactly one identity line, on fd 6 alone.
        self.assertEqual(out.read_text(), '100 300\n')
        # The lifecycle-confirmed on state is what the entry re-read.
        self.assertEqual((self.r / '.test-state').read_text(),
                         'on running 300\n')
        # The service command was run without fd 6: the daemon never
        # held the caller's result pipe.
        self.assertEqual(self.service_sh_record(), 'no-fd6\n')
        # Nothing the entry owns is left behind in the runtime.
        self.assertEqual(list(self.r.glob('pending.*')), [])
        self.assertEqual(list(self.r.glob('result.*')), [])

    def test_locked_start_refuses_a_service_that_is_on_again(self):
        """The handover arrives but the service is already on: some
        other start has taken the place of the confirmed stop, and the
        locked entry must refuse - never claim it as its own start -
        with nothing ever spoken to fd 6 and nothing ever started."""
        self.set_state('on', 'running', '200')
        self.set_sup('100')
        result, out = self.run_locked_start()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        self.assertEqual(result.stdout,
                         '服务意外仍在运行，锁定启动拒绝冒认本次启动。\n'
                         'entry-rc=1\n')
        self.assertEqual(out.read_text(), '')
        # Nothing ran: no service command, no start request.
        self.assertEqual(self.service_sh_record(), '')
        self.assertEqual(list(self.r.glob('pending.*')), [])
        self.assertEqual(list(self.r.glob('restart')), [])

    def test_locked_start_refuses_a_mismatched_identity(self):
        """The watcher answered with core 300, but the lifecycle
        confirms a different core: the identity is not this start's,
        so fd 6 stays empty and the entry refuses."""
        self.set_state('off')
        self.set_alive('300')
        result, out = self.run_locked_start(env_extra={
            'STUB_RESULT_PID': '300', 'STUB_CORE': '301',
            'STUB_SUPER': '100'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('entry-rc=1\n', result.stdout)
        self.assertIn('启动结果身份不符，锁定启动已拒绝。', result.stdout)
        self.assertNotIn('Sing-box 已启动', result.stdout)
        self.assertEqual(out.read_text(), '')

    def test_locked_start_refuses_invalid_or_non_on_identities(self):
        """The identity checks themselves: the supervisor and the core
        must be two different valid PIDs greater than 1, and the
        service must be on again - every violation refuses with fd 6
        untouched."""
        cases = (
            # supervisor, core, service - the result always says 300.
            ('100', '100', 'on'),    # supervisor equals core
            ('1', '300', 'on'),     # supervisor not > 1
            ('abc', '300', 'on'),   # supervisor not a number
            ('', '300', 'on'),      # supervisor empty
            ('0300', '300', 'on'),  # supervisor with a leading zero
            ('100', '0300', 'on'),  # core with a leading zero
            ('100', '300', 'recovering'),  # service not on again
        )
        for super_pid, core, service in cases:
            with self.subTest((super_pid, core, service)):
                self.set_state('off')
                self.set_alive('300')
                result, out = self.run_locked_start(env_extra={
                    'STUB_RESULT_PID': '300', 'STUB_CORE': core,
                    'STUB_SUPER': super_pid, 'STUB_SERVICE': service})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('entry-rc=1\n', result.stdout)
                self.assertIn('启动结果身份不符，锁定启动已拒绝。',
                              result.stdout)
                self.assertNotIn('Sing-box 已启动', result.stdout)
                self.assertEqual(out.read_text(), '')

    def test_locked_start_fails_when_fd6_cannot_be_written(self):
        """A locked start whose caller forgot the result file: the
        identity checks pass, but the one report line cannot be
        written - the entry fails rather than pretend success, and
        the normal started line is never spoken."""
        self.set_state('off')
        self.set_alive('300')
        result, out = self.run_locked_start(
            env_extra={'STUB_RESULT_PID': '300', 'STUB_CORE': '300',
                       'STUB_SUPER': '100'},
            open_fd6=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('entry-rc=1\n', result.stdout)
        self.assertIn('启动结果输出失败。', result.stdout)
        self.assertNotIn('Sing-box 已启动', result.stdout)
        self.assertFalse(out.exists())

    def test_the_locked_mode_cannot_be_triggered_by_the_environment(self):
        """A hostile environment hands the internal marker over, but
        the entry clears it at the top of the script: a plain start
        over a service that is on is still the friendly 'already
        running' - never the locked refusal - and the normal lock path
        is the one that runs."""
        mod = self.identity_mod()
        self.set_state('on', 'running', '200')
        self.set_sup('100')
        result = subprocess.run(
            ['/system/bin/sh', str(mod / 'scripts' / 'action.sh'),
             '--start-only'],
            env={'PATH': str(self.pidof_bin()) + ':/system/bin',
                 'core_switch_locked': '1'},
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'Test 已在运行。\n')
        # The normal lock path ran, not the inherited-lock one.
        self.assertEqual((self.r / '.test-k05d-lock').read_text(),
                         'lock_action\n')


if __name__ == '__main__':
    unittest.main()

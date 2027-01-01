"""Only run the source offline-validation loop against synthetic receipts."""
from pathlib import Path
import subprocess
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parents[1] / 'full-module-src/scripts/install-full-data.sh'
RECEIPT = 'Candidate checked; dry run, runtime/config.json unchanged; provider source: '
SENTINEL = 'SENTINEL://private-report'


class StudioMigrationGuard(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        text = SOURCE.read_text()
        start = 'for profile in default default-with-providers user; do\n'
        end = "printf 'stopped\\n'"
        if text.count(start) != 1 or text.count(end) != 1:
            raise AssertionError('Offline loop extraction anchors changed')
        cls.loop = text.split(start, 1)[1].split(end, 1)[0]
        cls.loop = start + cls.loop
        if not cls.loop.rstrip().endswith('done'):
            raise AssertionError('Offline loop is not complete')

    def simulate(self, faults=None, source='user', complete=False):
        faults = faults or {}
        with tempfile.TemporaryDirectory(prefix='studio-migration-guard.') as temporary:
            stage = Path(temporary) / 'stage'
            for name in ('scripts', 'runtime', 'config'):
                (stage / name).mkdir(parents=True)
            if complete:
                (stage / 'config/config.json').write_text('{}')
            stub = '''set -eu
profile=${1:---user}
profile=${profile#--}
printf '%s\n' "$profile" >> "$SH_SINGBOX_BASE/calls"
case "$profile" in
'''
            for profile in ('default', 'default-with-providers', 'user'):
                code, output = faults.get(profile, (0, RECEIPT + source + '\n'))
                # Receipt cargo lives in fixture files, never interpolated as
                # shell code. A timeout is represented by its nonzero status;
                # the real fixed 30-second timeout command remains unchanged.
                (stage / (profile + '.receipt')).write_text(output)
                stub += f'{profile}) cat "$SH_SINGBOX_BASE/{profile}.receipt"; exit {code} ;;\n'
            stub += '*) exit 99 ;;\nesac\n'
            (stage / 'scripts/build-yq.sh').write_text(stub)
            result = subprocess.run([
                '/system/bin/sh', '-c',
                'set -eu\nstage=$1\nfail() { printf "%s\\n" "$*" >&2; exit 1; }\n'
                + self.loop + '\nprintf after-loop > "$stage/after"\n',
                'migration-loop-test', str(stage)], capture_output=True, text=True, timeout=10)
            calls = (stage / 'calls').read_text().splitlines()
            after = (stage / 'after').exists()
            self.assertNotIn(SENTINEL, result.stdout + result.stderr)
            if result.returncode:
                self.assertFalse(after, 'refusal must stop subsequent installation steps')
            else:
                self.assertTrue(after)
            return result, calls

    def test_normal_user_default_and_setup_receipts_are_allowed(self):
        for source in ('user', 'default', 'setup'):
            with self.subTest(source=source):
                result, calls = self.simulate(source=source)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(calls, ['default', 'default-with-providers', 'user'])
                if source == 'setup':
                    self.assertIn('初始化模式', result.stdout)

    def test_security_exit_78_refuses_every_profile(self):
        profiles = ['default', 'default-with-providers', 'user']
        for index, profile in enumerate(profiles):
            with self.subTest(profile=profile):
                result, calls = self.simulate({profile: (78, SENTINEL)})
                self.assertEqual(result.returncode, 1)
                self.assertIn('离线校验触发安全拒绝', result.stderr)
                self.assertEqual(calls, profiles[:index + 1])

    def test_user_failure_and_timeout_status_refuse(self):
        for code in (1, 124, 137):
            with self.subTest(code=code):
                result, calls = self.simulate({'user': (code, RECEIPT + 'user\n' + SENTINEL)})
                self.assertEqual(result.returncode, 1)
                self.assertIn('用户配置离线校验失败', result.stderr)
                self.assertEqual(calls[-1], 'user')

    def test_default_failure_or_blocked_group_still_refuses(self):
        for code, report in ((1, SENTINEL), (0, 'WARNING: empty default group blocked\n' + SENTINEL)):
            with self.subTest(code=code):
                result, calls = self.simulate({'default': (code, report)})
                self.assertEqual(result.returncode, 1)
                self.assertIn('Independent defaults failed core or group validation', result.stderr)
                self.assertEqual(calls, ['default'])

    def test_auxiliary_failure_still_warns_and_continues(self):
        for code, report in ((1, SENTINEL), (124, SENTINEL),
                             (0, 'WARNING: empty default group blocked\n' + SENTINEL)):
            with self.subTest(code=code, report=report[:7]):
                result, calls = self.simulate({'default-with-providers': (code, report)})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('WARNING: default-with-providers requires fallback.', result.stdout)
                self.assertEqual(calls, ['default', 'default-with-providers', 'user'])

    def test_bad_or_duplicate_user_receipts_refuse(self):
        for report in ('', SENTINEL, RECEIPT + 'other\n',
                       RECEIPT.replace('config.json', 'configXjson') + 'user\n',
                       RECEIPT + 'user \n', 'Candidate checked; provider source: user\n',
                       RECEIPT + 'user\n' + RECEIPT + 'default\n',
                       RECEIPT + 'user\nCandidate checked; malformed\n'):
            with self.subTest(report=report):
                result, _ = self.simulate({'user': (0, report)})
                self.assertEqual(result.returncode, 1)
                self.assertIn('用户配置校验回执无效', result.stderr)

    def test_explicit_user_fallback_warnings_refuse(self):
        for warning in ('WARNING: empty default group blocked', 'WARNING: user providers invalid'):
            with self.subTest(warning=warning):
                result, _ = self.simulate({'user': (0, RECEIPT + 'default\n' + warning + '\n' + SENTINEL)})
                self.assertEqual(result.returncode, 1)
                self.assertIn('用户配置需要回退', result.stderr)

    def test_complete_configuration_skips_only_auxiliary_profile(self):
        result, calls = self.simulate({'default-with-providers': (78, SENTINEL)}, complete=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, ['default', 'user'])
        result, calls = self.simulate({'user': (78, SENTINEL)}, complete=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(calls, ['default', 'user'])

    def test_complete_configuration_fallback_report_refuses_despite_user_success(self):
        report = ('Complete config validation failed; trying fragments and subscriptions\n'
                  + RECEIPT + 'user\n' + SENTINEL)
        result, calls = self.simulate({'user': (0, report)}, complete=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('用户配置需要回退', result.stderr)
        self.assertNotIn('Complete config validation failed', result.stdout + result.stderr)
        self.assertEqual(calls, ['default', 'user'])

    def test_complete_configuration_requires_user_receipt_source(self):
        for source in ('user', 'default', 'setup'):
            with self.subTest(source=source):
                result, calls = self.simulate(source=source, complete=True)
                self.assertEqual(calls, ['default', 'user'])
                if source == 'user':
                    self.assertEqual(result.returncode, 0, result.stderr)
                else:
                    self.assertEqual(result.returncode, 1)
                    self.assertIn('用户配置校验回执无效', result.stderr)


if __name__ == '__main__':
    unittest.main()

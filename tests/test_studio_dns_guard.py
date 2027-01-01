"""Exercise only the real watcher attempt() with isolated shell doubles."""

from pathlib import Path
import re
import subprocess
import tempfile
import unittest


WATCHER = Path(__file__).resolve().parents[1] / "test-module-src/scripts/watcher.sh"
SAFETY_MESSAGE = "Unsafe DNS configuration; start refused without fallback"


class StudioDnsGuardTests(unittest.TestCase):
    def run_attempt(self, user_rc, fallback_rc=1, default_rc=1):
        text = WATCHER.read_text()
        functions = re.findall(r"^attempt\(\) \{\n.*?^\}", text, re.MULTILINE | re.DOTALL)
        self.assertEqual(len(functions), 1, "must extract exactly the real attempt()")
        with tempfile.TemporaryDirectory(prefix="studio-dns-guard-") as directory:
            root = Path(directory)
            script = r'''
R=$TEST_ROOT
BASE=$R
MOD=$R
work=$R
err=$R/error.log
trace=$R/trace
build_ticks=0
launch_ticks=0
repair_ticks=0
now=0
valid() { return 0; }
event() { printf 'event:%s\n' "$1" >> "$trace"; }
set_status() { printf 'status:%s\n' "$1" >> "$trace"; }
clock() { now=$((now+1)); }
run_job() {
    printf 'job:%s:%s:%s\n' "$mode" "$SH_REQUIRE_NODES" "$*" >> "$trace"
    case "$mode" in
        user) fake_rc=$USER_RC ;;
        fallback) fake_rc=$FALLBACK_RC ;;
        default) fake_rc=$DEFAULT_RC ;;
    esac
    printf 'fake build diagnostic\n'
    if [ "$fake_rc" = 0 ]; then
        printf 'Configuration validated and installed; provider source: setup\n'
    fi
    return "$fake_rc"
}
launch() { printf 'launch:%s\n' "$mode" >> "$trace"; pid=fake; return 0; }
publish() { printf 'publish:%s:%s\n' "$1" "$2" >> "$trace"; }
alive() { [ "$1" = fake ]; }
stop_core() { printf 'stop_core\n' >> "$trace"; }
'''
            result = subprocess.run(
                ["/system/bin/sh", "-c", script + "\n" + functions[0] + "\nattempt\n"],
                cwd=root,
                env={
                    "PATH": "/system/bin",
                    "HOME": directory,
                    "TMPDIR": directory,
                    "TEST_ROOT": directory,
                    "USER_RC": str(user_rc),
                    "FALLBACK_RC": str(fallback_rc),
                    "DEFAULT_RC": str(default_rc),
                },
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(result.stdout, "")
            self.assertEqual(result.stderr, "")
            trace = (root / "trace").read_text().splitlines()
            error = (root / "error.log").read_text() if (root / "error.log").exists() else ""
            logs = {path.name: path.read_text() for path in root.glob("*build.log")}
            return result.returncode, trace, error, logs, directory

    def test_dns_guard_stops_user_without_launch_or_fallback(self):
        rc, trace, error, logs, directory = self.run_attempt(78)
        self.assertEqual(rc, 1)
        self.assertEqual(trace, [
            "event:try_user", "status:building",
            f"job:user:0:300 {directory}/scripts/build-yq.sh",
            "event:build_failed_user",
        ])
        self.assertEqual(error, f"user build failed: {directory}/build.log\n{SAFETY_MESSAGE}\n")
        self.assertEqual(logs, {"build.log": "fake build diagnostic\n"})

    def test_ordinary_failure_still_tries_fallback_and_default(self):
        rc, trace, error, logs, directory = self.run_attempt(1)
        self.assertEqual(rc, 1)
        self.assertEqual([line for line in trace if line.startswith("event:")], [
            "event:try_user", "event:build_failed_user",
            "event:try_fallback", "event:build_failed_fallback",
            "event:try_default", "event:build_failed_default",
        ])
        self.assertEqual([line for line in trace if line.startswith("job:")], [
            f"job:user:0:300 {directory}/scripts/build-yq.sh",
            f"job:fallback:1:300 {directory}/scripts/build-yq.sh --default-with-providers",
            f"job:default:1:300 {directory}/scripts/build-yq.sh --default",
        ])
        self.assertFalse(any(line.startswith("launch:") for line in trace))
        self.assertNotIn(SAFETY_MESSAGE, error)
        self.assertEqual(set(logs), {"build.log", "fallback-build.log", "default-build.log"})

    def test_dns_guard_in_fallback_does_not_try_default(self):
        rc, trace, error, logs, _ = self.run_attempt(1, 78)
        self.assertEqual(rc, 1)
        self.assertEqual([line for line in trace if line.startswith("event:")], [
            "event:try_user", "event:build_failed_user",
            "event:try_fallback", "event:build_failed_fallback",
        ])
        self.assertFalse(any(line.startswith("launch:") for line in trace))
        self.assertTrue(error.endswith(SAFETY_MESSAGE + "\n"))
        self.assertEqual(set(logs), {"build.log", "fallback-build.log"})

    def test_success_keeps_user_setup_without_select_matched(self):
        rc, trace, error, logs, directory = self.run_attempt(0)
        self.assertEqual(rc, 0)
        self.assertEqual(trace, [
            "event:try_user", "status:building",
            f"job:user:0:300 {directory}/scripts/build-yq.sh",
            "event:nodes_setup", "status:starting", "launch:user",
            f"publish:{directory}/active.mode:user", "status:setup",
        ])
        self.assertEqual(error, "")
        self.assertEqual(set(logs), {"build.log"})


if __name__ == "__main__":
    unittest.main()

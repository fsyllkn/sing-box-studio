"""Supervisor cgroup lifecycle regression, isolated temp roots only.

The watcher must move itself into a fixed sibling group of the core group
before publishing watcher.pid or starting any core/awk, and must fail
closed with an immediate pending-result answer when the move cannot be
confirmed through /proc/$$/cgroup. Device services, the real module tree
and the real /sys/fs/cgroup/sing-box group are never touched.
"""
import json, os, signal, subprocess, tempfile, time, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / 'test-module-src'
YQ = ROOT / 'assets/bin/yq'
CORE = ROOT / 'assets/bin/sing-box'
TMP = '/data/data/com.termux/files/usr/tmp/opencode'

def uptime_readable():
    # action.sh/watcher.sh depend on clock() reading /proc/uptime; on devices
    # that hide /proc from untrusted apps the whole suite needs root.
    try:
        with open('/proc/uptime') as f:
            return bool(f.read(1))
    except OSError:
        return False


@unittest.skipUnless(uptime_readable(), 'clock() cannot read /proc/uptime on this device; run as root')
class SupervisorCgroup(unittest.TestCase):
    def prepare(self, t, cg, stub=None, real_core=False):
        b = t/'data'; m = t/'module'; r = b/'runtime'
        for p in (r, b/'bin', b/'scripts', m/'scripts'):
            p.mkdir(parents=True)
        (b/'bin/yq').symlink_to(YQ)
        core = b/'bin/sing-box'
        if real_core:
            core.symlink_to(CORE)
        else:
            core.write_text('#!/system/bin/sh\necho "INFO[0000] sing-box started (0.2s)"\nexec /system/bin/sleep 300\n')
            core.chmod(0o700)
        for f in ['lifecycle.sh','service.sh','action.sh','watcher.sh','watch-log.awk','service-control.sh','app-whitelist.sh','subscription-sources.sh']:
            s = (SRC/'scripts'/f).read_text()
            for old,new in [('/data/adb/modules/A_sh_singbox_copy_test',m),('/data/adb/modules/A_sh_singbox',t/'other'),
                            ('/data/adb/sh_singbox_test',b),('/sys/fs/cgroup/sing-box',cg),('/data/adb/ksu/bin/ksud',t/'no-ksud')]:
                s = s.replace(old,str(new))
            self.assertNotIn('/data/adb/', s)
            self.assertNotIn('/sys/fs/cgroup/sing-box', s)
            s = s.replace('pidof sing-box','pidof synthetic-no-conflict')
            if stub is not None:
                s = s.replace('/proc/$$/cgroup', str(stub))
            (m/'scripts'/f).write_text(s)
        (b/'scripts/build-yq.sh').write_text('touch build-ran\ncp input.json runtime/config.json || exit 1\necho "Configuration validated and installed; provider source: user"\n')
        (b/'scripts/prepare-rules.sh').write_text('touch unexpected')
        (b/'input.json').write_text(json.dumps(dict(log={'level':'info'},outbounds=[dict(type='direct',tag='direct')])))
        return b, m, r

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=TMP)
        self.addCleanup(self.temp.cleanup)
        self.t = t = Path(self.temp.name)
        self.stub = t/'proc-cgroup'
        self.base, self.mod, self.r = self.prepare(t, t/'cg', stub=self.stub)
        self.stub.write_text('0::/cg-supervisor\n')  # the move is confirmed by default
        self.addCleanup(self.stop)

    def start(self):
        return subprocess.Popen(['/system/bin/sh', self.mod/'scripts/action.sh'], cwd=self.base,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    def run_action(self, success):
        began = time.monotonic()
        p = self.start()
        out = p.communicate(timeout=90)[0]
        elapsed = time.monotonic() - began
        self.assertEqual(p.returncode == 0, success, out + self.logs())
        return out, elapsed

    def logs(self):
        return ''.join(f.read_text()[-400:] for f in self.r.glob('*.log'))

    def control(self, op, success=True):
        p = subprocess.Popen(['/system/bin/sh', self.mod/'scripts/service-control.sh', op], cwd=self.base,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        out = p.communicate(timeout=30)[0]
        self.assertEqual(p.returncode == 0, success, out + self.logs())
        return out.strip()

    def stop(self):
        (self.mod/'disable').touch()
        for _ in range(120):
            if not (self.r/'watcher.lock/pid').exists(): break
            time.sleep(.1)
        self.assertFalse((self.r/'core.pid').exists())
        self.assertFalse((self.r/'active.mode').exists())

    def assert_fail_closed(self, out, elapsed):
        self.assertIn('启动失败', out)
        self.assertLess(elapsed, 20)  # the request is answered instead of waiting out the deadline
        self.assertIn('Cannot join supervisor cgroup', (self.r/'error.log').read_text())
        self.assertFalse((self.r/'watcher.lock/pid').exists())
        self.assertFalse((self.r/'core.pid').exists())
        self.assertFalse((self.r/'active.mode').exists())
        self.assertFalse((self.base/'build-ran').exists())
        self.assertFalse((self.base/'unexpected').exists())
        self.assertIn('supervisor_cgroup_failed', (self.r/'watcher.log').read_text())
        self.assertIn('supervisor_cgroup_failed', self.control('logs'))
        self.assertTrue(self.control('state').startswith('off '))

    def test_group_creation_failure_fails_closed(self):
        (self.t/'cg-supervisor').touch()  # the fixed supervisor path exists as a file
        out, elapsed = self.run_action(False)
        self.assert_fail_closed(out, elapsed)

    def test_group_write_failure_fails_closed(self):
        sup = self.t/'cg-supervisor'; sup.mkdir(); (sup/'cgroup.procs').mkdir()
        out, elapsed = self.run_action(False)
        self.assert_fail_closed(out, elapsed)

    def test_verification_failure_fails_closed_and_next_request_still_works(self):
        self.stub.write_text('0::/apps/uid_10428/pid_27611\n')  # move not confirmed
        out, elapsed = self.run_action(False)
        self.assert_fail_closed(out, elapsed)
        # The failed request was answered and cleaned by its owner; nothing that a
        # newer request needs was consumed or deleted.
        self.assertFalse(list(self.r.glob('pending.*')))
        self.assertFalse(list(self.r.glob('result.*')))
        self.stub.write_text('0::/cg-supervisor\n')
        out, _ = self.run_action(True)
        self.assertIn('Sing-box 已启动', out)
        self.assertTrue((self.base/'build-ran').exists())

    def use_real_core(self):
        core = self.base/'bin/sing-box'
        core.unlink()
        core.symlink_to(CORE)  # the identity check needs the real executable

    @unittest.skipUnless(os.geteuid() == 0, 'needs root: /proc/uptime and the real core binary')
    def test_success_start_stop_cycle(self):
        self.use_real_core()
        out, _ = self.run_action(True)
        self.assertIn('Sing-box 已启动', out)
        self.assertTrue((self.r/'watcher.lock/pid').exists())
        self.assertTrue((self.base/'build-ran').exists())
        self.assertEqual((self.r/'status').read_text().strip(), 'running')
        self.assertIn('Test 已停止', self.control('stop'))
        self.assertFalse((self.r/'watcher.lock/pid').exists())
        self.assertFalse((self.r/'core.pid').exists())
        self.assertEqual((self.r/'status').read_text().strip(), 'stopped')
        out, _ = self.run_action(True)  # a fresh start works after a normal stop
        self.assertIn('Sing-box 已启动', out)
        self.assertIn('Test 已停止', self.control('stop'))
        self.assertFalse(list(self.r.glob('stop.*')))

    # ---- helpers shared with the root verification below ----
    @staticmethod
    def procs_matching(needle):
        found = []
        for entry in Path('/proc').iterdir():
            if not entry.name.isdigit():
                continue
            try:
                raw = (entry/'cmdline').read_bytes()
            except OSError:
                continue
            if needle.encode() in raw:
                found.append(int(entry.name))
        return found

    @staticmethod
    def cgroup_v2(pid):
        try:
            for line in Path(f'/proc/{pid}/cgroup').read_text().splitlines():
                if line.startswith('0::'):
                    return line
        except OSError:
            pass
        return ''

    @staticmethod
    def state_of(pid):
        try:
            return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0]
        except (OSError, IndexError):
            return ''

    def stop_tree(self, b, m, r):
        if not (r/'watcher.lock/pid').exists():
            return
        try:
            (m/'disable').touch()
        except OSError:
            return
        end = time.monotonic() + 15
        while (r/'watcher.lock/pid').exists() and time.monotonic() < end:
            time.sleep(.1)

    @staticmethod
    def reap(proc):
        if proc.poll() is None:
            try:
                os.kill(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        try:
            proc.wait(timeout=5)
        except Exception:
            pass

    def remove_group(self, group):
        if group.exists():
            try:
                group.rmdir()
            except OSError:
                pass  # never force; only the throwaway groups of this test match

    @unittest.skipUnless(os.geteuid() == 0, 'needs root for a real cgroup move')
    def test_real_cgroup_move_and_manager_death(self):
        temp = tempfile.TemporaryDirectory(dir=TMP)
        self.addCleanup(temp.cleanup)
        t = Path(temp.name)
        prefix = f'studio-t{os.getpid()}'
        root = Path('/sys/fs/cgroup')
        cg, sup, app = root/prefix, root/(prefix+'-supervisor'), root/(prefix+'-app')
        for group in (cg, sup, app):
            self.assertFalse(group.exists(), group)  # never touch the real sing-box groups
        b, m, r = self.prepare(t, cg, stub=None, real_core=True)
        app.mkdir()
        self.addCleanup(self.remove_group, app)
        self.addCleanup(self.remove_group, sup)
        self.addCleanup(self.remove_group, cg)
        self.addCleanup(self.stop_tree, b, m, r)
        act_out, act_rc = t/'act.out', t/'act.rc'
        # Manager stand-in: the whole start chain is born inside the app-like
        # group, exactly like the real manager app, then keeps running.
        manager = subprocess.Popen(['/system/bin/sh','-c',
            f'echo $$ > "{app}/cgroup.procs"\n'
            f'/system/bin/sh "{m}/scripts/action.sh" > "{act_out}" 2>&1\n'
            f'echo $? > "{act_rc}"\n'
            f'exec /system/bin/sleep 120'], cwd=b, stdin=subprocess.DEVNULL)
        self.addCleanup(self.reap, manager)
        end = time.monotonic() + 90
        while not act_rc.exists() and time.monotonic() < end:
            time.sleep(.1)
        self.assertTrue(act_rc.exists(), 'start request never finished')
        self.assertEqual(act_rc.read_text().strip(), '0', act_out.read_text())
        self.assertIn('Sing-box 已启动', act_out.read_text())
        watcher = int((r/'watcher.lock/pid').read_text())
        core = int((r/'core.pid').read_text())
        readers = self.procs_matching(str(m/'scripts/watch-log.awk'))
        self.assertEqual(len(readers), 1)
        reader = readers[0]
        # Exact /proc membership: supervisor and its awk moved out, core keeps
        # its own original group.
        self.assertEqual(self.cgroup_v2(watcher), f'0::/{prefix}-supervisor')
        self.assertEqual(self.cgroup_v2(reader), f'0::/{prefix}-supervisor')
        self.assertEqual(self.cgroup_v2(core), f'0::/{prefix}')
        self.assertEqual((r/'status').read_text().strip(), 'running')
        # Manager death kills everything left in its per-app cgroup. The only
        # member is the sleeper this test started; never touch anything else.
        victims = [int(p) for p in (app/'cgroup.procs').read_text().split()]
        self.assertEqual(victims, [manager.pid])
        os.kill(manager.pid, signal.SIGKILL)
        manager.wait(timeout=10)
        time.sleep(.6)
        for pid in (watcher, reader, core):
            self.assertNotIn(self.state_of(pid), ('', 'Z', 'X'), f'{pid} died with the manager group')
        self.assertEqual((r/'status').read_text().strip(), 'running')
        self.assertEqual((app/'cgroup.procs').read_text().strip(), '')
        # The normal user stop path still reaps everything it owns.
        p = subprocess.run(['/system/bin/sh', m/'scripts/service-control.sh', 'stop'], cwd=b,
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr + self.logs())
        self.assertIn('Test 已停止', p.stdout)
        self.assertFalse((r/'core.pid').exists())
        self.assertFalse((r/'watcher.lock/pid').exists())
        self.assertEqual((r/'status').read_text().strip(), 'stopped')
        for group in (cg, sup, app):
            self.assertEqual((group/'cgroup.procs').read_text().strip(), '', group)
            group.rmdir()
            self.assertFalse(group.exists())

if __name__ == '__main__':
    unittest.main(verbosity=2)

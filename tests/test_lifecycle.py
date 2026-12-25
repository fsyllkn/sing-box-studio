"""Real Android shell and core, synthetic config, no device service/cgroup writes."""
import fcntl, json, os, shutil, subprocess, tempfile, time, unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / 'test-module-src'
TMP = '/data/data/com.termux/files/usr/tmp/opencode'

class Lifecycle(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=TMP)
        self.addCleanup(self.temp.cleanup)
        t = Path(self.temp.name)
        self.base = b = t/'data'
        self.mod = m = t/'module'
        self.r = b/'runtime'
        for p in (self.r,b/'bin',b/'scripts',m/'scripts'): p.mkdir(parents=True)
        (b/'bin/yq').symlink_to(SRC/'bin/yq')
        (b/'bin/sing-box').symlink_to('/data/adb/sh_singbox_test/bin/sing-box')
        for f in ['lifecycle.sh','service.sh','action.sh','watcher.sh','watch-log.awk','service-control.sh','app-whitelist.sh','subscription-sources.sh']:
            s=(SRC/'scripts'/f).read_text()
            for old,new in [('/data/adb/modules/A_sh_singbox_copy_test',m),('/data/adb/modules/A_sh_singbox',t/'other'),('/data/adb/sh_singbox_test',b),('/sys/fs/cgroup/sing-box',t/'cg'),('/data/adb/ksu/bin/ksud',t/'no-ksud')]:
                s=s.replace(old,str(new))
            # The supervisor-group move is verified through /proc; stub it so the
            # isolated tree can pass the exact check without a real cgroup write.
            (m/'scripts'/f).write_text(s.replace('start+1800','start+100').replace('pidof sing-box','pidof synthetic-no-conflict').replace('/proc/$$/cgroup',str(t/'proc-cgroup')))
        (t/'proc-cgroup').write_text('0::/cg-supervisor\n')
        shutil.copyfile(SRC/'service.sh',m/'service.sh')
        (b/'scripts/build-yq.sh').write_text('cp input.json runtime/config.json || exit 1\necho "Configuration validated and installed; provider source: user"\n')
        (b/'scripts/prepare-rules.sh').write_text('touch unexpected')
        self.config({'level':'info'})
        self.addCleanup(self.stop)

    def config(self, log):
        (self.base/'input.json').write_text(json.dumps(dict(log=log,outbounds=[dict(type='direct',tag='direct')])))

    def stop(self):
        (self.mod/'disable').touch()
        for _ in range(80):
            if not (self.r/'watcher.lock/pid').exists(): break
            time.sleep(.1)
        self.assertFalse((self.r/'core.pid').exists())
        self.assertFalse((self.r/'active.mode').exists())

    def start(self):
        return subprocess.Popen(['/system/bin/sh',self.mod/'scripts/action.sh'],cwd=self.base,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)

    def check(self, p, success):
        out=p.communicate(timeout=14)[0]
        logs=''.join(f.read_text()[-400:] for f in self.r.glob('*.log'))
        self.assertEqual(p.returncode==0,success,out+logs)
        return out

    def control(self,op,success=True):
        p=subprocess.Popen(['/system/bin/sh',self.mod/'scripts/service-control.sh',op],cwd=self.base,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
        return self.check(p,success).strip()

    def test_shared_uid_logs(self):
        def warning(uid, names):
            return f'+0800 2026-12-20 14:54:48 WARN inbound/ebpf[secret]: Android packages [{names}] share UID {uid}; eBPF UID policy applies to all of them\n'
        (self.r/'core.log').write_text(warning(91001,'secret.a, secret.b')*2 +
            warning(91002,'secret.c, secret.d') + warning(91003,'secret.e, secret.f, secret.g'))
        logs=self.control('logs')
        self.assertEqual(logs.count('共享 UID'),3)
        self.assertIn('2 个包] share UID [组 1]',logs)
        self.assertIn('2 个包] share UID [组 2]',logs)
        self.assertIn('3 个包] share UID [组 3]',logs)
        self.assertEqual(logs.count('×2'),1)
        self.assertNotRegex(logs,'secret|9100|未识别')

    def test_private_logs(self):
        (self.r/'build.log').write_text("[WARNING] yq default output is now 'auto' (based on the filename extension).\n"*2+
            'WARNING: missing or empty local provider: secret.txt\n')
        (self.r/'watcher.log').write_text('2026-12-19 10:00:00 try_fallback\n2026-12-19 10:00:01 running secret\n')
        (self.r/'core.log').write_text('FATAL address already in use https://secret\n'
            '+0800 2026-12-19 10:00:01 DEBUG dns: exchanged secret NOERROR 300\n'
            '+0800 2026-12-19 10:00:02 WARN inbound/ebpf[test]: package not found: secret\n'
            '+0800 2026-12-19 10:00:03 ERROR dns: connection refused\n'
            '+0800 2026-12-19 10:00:04 ERROR connection: connection download closed: splice read: software caused connection abort secret\n'
            '+0800 2026-12-19 10:00:05 ERROR connection: connection download closed: secret: zero chunk has trailing data\n')
        (self.r/'error.log').symlink_to(self.r/'core.log')
        (self.r/'default-build.log').write_text('CONFIG_DIAG defaults/config/route.json 2:14 trailing\nCONFIG_DIAG secret 3:1 type\n')
        logs=self.control('logs')
        self.assertIn("WARN · yq default output is now 'auto'",logs)
        self.assertIn('不代表构建失败。 ×2',logs)
        self.assertIn('missing or empty local provider  ↳ 解释：本地来源',logs)
        self.assertIn('10:00:03 ERROR · connection refused  ↳ 解释：连接被拒绝',logs)
        self.assertIn('try_fallback',logs); self.assertIn('端口已被占用',logs)
        self.assertIn('eBPF 未找到',logs); self.assertIn('连接被拒绝',logs)
        self.assertIn('连接中断，可能与网络切换有关',logs)
        self.assertIn('下载连接关闭：结束分块后仍有数据',logs)
        self.assertNotIn('请在本机检查原日志',logs)
        self.assertIn('defaults/config/route.json 第2行第14列',logs)
        self.assertNotIn('secret',logs); self.assertNotIn('error.log',logs)

    def test_rule_set_download_logs(self):
        # 10:48:53-style batch from 0.11.11: every remote rule-set failed on the
        # empty-direct detour; sanitization must classify each root cause first.
        (self.r/'core.log').write_text(
            '+0800 2026-12-22 10:48:53 ERROR router: fetch rule-set ads: detour to an empty direct outbound makes no sense\n'
            '+0800 2026-12-22 10:48:53 ERROR router: fetch rule-set cn: detour to an empty direct outbound makes no sense\n'
            '+0800 2026-12-22 10:48:53 ERROR router: fetch rule-set ai: tls handshake failure: secret\n'
            '+0800 2026-12-22 10:48:53 ERROR router: fetch rule-set google-cn: dial: no such host\n'
            '+0800 2026-12-22 10:48:53 ERROR router: fetch rule-set cnip: unexpected status: 404 Not Found\n'
            '+0800 2026-12-22 10:48:53 ERROR router: fetch rule-set proxy: dial tcp 127.0.0.1:1: connect: connection refused\n'
            '+0800 2026-12-22 10:48:54 ERROR router: fetch rule-set telegram-domains: read tcp: i/o timeout\n'
            '+0800 2026-12-22 10:48:54 ERROR router: fetch rule-set telegramip: refresh failed\n')
        logs=self.control('logs')
        self.assertIn('detour to an empty direct outbound  ↳ 解释：规则集或订阅下载经空直连出站（旧模板残留），重新保存配置即按直连下载。 ×2',logs)
        self.assertIn('tls handshake  ↳ 解释：TLS 证书或握手异常',logs)
        self.assertIn('no such host  ↳ 解释：域名解析失败',logs)
        self.assertIn('unexpected status: 404  ↳ 解释：下载返回 404，规则集或订阅地址可能已失效',logs)
        self.assertIn('connection refused  ↳ 解释：连接被拒绝',logs)
        # Existing specific timeout classifications still win first.
        self.assertIn('i/o timeout  ↳ 解释：等待响应超时，请检查网络或上游服务。',logs)
        # Only the truly generic rule-set failure keeps the catch-all label.
        self.assertEqual(logs.count('规则集异常'),1)
        self.assertEqual(logs.count('×2'),1)
        self.assertNotIn('secret',logs); self.assertNotIn('127.0.0.1',logs)

    def test_boot_ignores_stale_request(self):
        (self.r/'restart').write_text(f'99-99 {os.getpid()} 999999999\n')
        (self.r/'pending.99-99').touch()
        subprocess.run(['/system/bin/sh',self.mod/'service.sh'],cwd=self.base,check=True)
        self.assertFalse((self.r/'watcher.log').exists())
        self.assertFalse((self.r/'core.pid').exists())

    def fake_manager(self):
        fake=self.base.parent/'no-ksud'
        fake.write_text('''#!/system/bin/sh
[ "$KSU_MODULE" = A_sh_singbox_copy_test ] || exit 1
[ ! -f busy ] || exit 1
if [ "$*" = 'module config get override.description' ]; then exec tail -1 labels; fi
[ "$1 $2 $3 $4 $5" = "module config set --temp override.description" ] || exit 1
if [ -f fail-once ]; then rm fail-once; exit 1; fi
echo "$6" >> labels
''')
        fake.chmod(0o700)
        return self.base/'labels'

    def test_stale_running_after_enable(self):
        labels=self.fake_manager(); old='🚀Running user_configuration\n'
        labels.write_text(old)
        (self.r/'status').write_text('running\n')
        busy=self.base/'busy'; busy.touch()
        self.assertTrue(self.control('state').startswith('off '))
        busy.unlink()
        with (self.r/'action.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.assertTrue(self.control('state').startswith('off '))
        self.assertEqual(labels.read_text(),old)
        for _ in range(2): self.assertTrue(self.control('state').startswith('off '))
        self.assertEqual(labels.read_text(),old+'🛑Stopped\n')
        self.assertFalse((self.r/'watcher.log').exists())

    def test_boot_corrects_label_unless_already_running(self):
        labels=self.fake_manager(); labels.write_text('🚀Running default_configuration\n')
        def boot(): subprocess.run(['/system/bin/sh',self.mod/'service.sh'],cwd=self.base,check=True)
        boot()
        self.assertEqual(labels.read_text().splitlines()[-1],'🛑Stopped')
        self.assertFalse((self.r/'core.pid').exists())
        self.control('start'); before=labels.read_bytes()
        boot(); self.assertTrue(self.control('state').startswith('on running '))
        self.assertEqual(before,labels.read_bytes())

    def test_disable_retries_failed_stop_label_before_reenable(self):
        labels=self.fake_manager()
        self.control('start')
        (self.base/'fail-once').touch()
        self.stop()
        (self.mod/'disable').unlink()
        self.assertEqual(labels.read_text().splitlines()[-1],'🛑Stopped')
        self.assertTrue(self.control('state').startswith('off stopped '))

    def test_ksu_template_labels(self):
        self.fake_manager()
        for mode,source,template in [('', 'user','user'),('', 'default','user'),('--default-with-providers','user','default'),('--default','default','default')]:
            (self.base/'scripts/build-yq.sh').write_text(f'''[ "$1" = "{mode}" ] || exit 1
cp input.json runtime/config.json || exit 1
echo "Configuration validated and installed; provider source: {source}"
''')
            self.check(self.start(),True)
            self.assertEqual((self.base/'labels').read_text().splitlines()[-1],f'🚀Running {template}_configuration')
        self.control('stop')
        self.assertEqual((self.base/'labels').read_text().splitlines()[-1],'🛑Stopped')

    def test_web_switch_and_locks(self):
        self.assertTrue(self.control('state').startswith('off '))
        self.control('restart',False)
        self.assertFalse((self.r/'restart').exists())
        with (self.r/'watcher.guard').open('a') as guard:
            fcntl.flock(guard,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.control('start',False); self.check(self.start(),False)
            self.assertFalse((self.r/'restart').exists())
        self.control('start')
        state=self.control('state'); self.assertTrue(state.startswith('on running '),state)
        pid=(self.r/'core.pid').read_bytes()
        self.control('start'); self.assertEqual((self.r/'core.pid').read_bytes(),pid)
        watcher=(self.r/'watcher.lock/pid').read_bytes()
        self.control('restart')
        old_pid=pid; pid=(self.r/'core.pid').read_bytes()
        self.assertNotEqual(pid,old_pid)
        self.assertEqual((self.r/'watcher.lock/pid').read_bytes(),watcher)
        self.assertTrue(self.control('state').startswith('on running '))
        with (self.r/'action.lock').open() as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.control('stop',False); self.control('start',False)
            self.control('restart',False)
        fd=os.open(self.base,os.O_RDONLY)
        try:
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.control('stop',False); self.check(self.start(),False)
        finally: os.close(fd)
        with self.assertRaises(BlockingIOError), (self.r/'watcher.guard').open() as guard:
            fcntl.flock(guard,fcntl.LOCK_EX|fcntl.LOCK_NB)
        with (self.r/'core.pid').open('w') as f: f.write(str(os.getpid())+'\n')
        try:
            self.assertTrue(self.control('state').startswith('unknown '))
            self.control('stop',False)
            self.check(self.start(),False)
        finally: (self.r/'core.pid').write_bytes(pid)
        self.control('stop'); self.control('stop')
        self.assertTrue(self.control('state').startswith('off stopped '))
        self.assertFalse((self.r/'watcher.lock/pid').exists())
        self.assertFalse((self.r/'core.pid').exists())
        self.assertFalse(list(self.r.glob('stop.*')))
        self.assertFalse((self.mod/'disable').exists())
        self.check(self.start(),True); self.control('stop')
        (self.mod/'disable').touch(); self.control('start',False)

    def test_web_stop_during_recovery(self):
        self.fake_core('echo started >> starts\necho "INFO[0000] sing-box started (0s)"\nexec /system/bin/sleep 1.2')
        self.check(self.start(),True)
        end=time.monotonic()+5
        while time.monotonic()<end and (self.r/'status').read_text().strip()!='exited': time.sleep(.05)
        self.assertTrue(self.control('state').startswith('recovering exited '))
        self.control('start',False)
        self.control('stop')
        self.assertTrue(self.control('state').startswith('off stopped '))
        self.assertEqual((self.base/'starts').read_text().splitlines(),['started'])

    def test_web_switch_during_action(self):
        (self.base/'scripts/build-yq.sh').write_text('sleep 1\n'+(self.base/'scripts/build-yq.sh').read_text())
        first=self.start()
        try:
            end=time.monotonic()+4
            while time.monotonic()<end and not (self.r/'build.log').exists(): time.sleep(.05)
            self.assertIn('已有',self.control('start',False))
            self.assertIn('已有',self.control('stop',False))
        finally: self.check(first,True)
        self.control('stop')

    def test_ready_modes_and_stop(self):
        for log in [dict(level='info',timestamp=True),dict(level='warn'),dict(disabled=True),dict(level='info',output='file.log')]:
            self.config(log)
            self.assertIn('耗时',self.check(self.start(),True))
            total, build, launch, repair = map(int,(self.r/'action.times').read_text().split())
            self.assertGreaterEqual(total,build+launch+repair)
            self.assertGreater(launch,0)
            self.assertEqual(repair,0)
            self.assertEqual((self.r/'status').read_text().strip(),'running')
            self.assertEqual(json.loads((self.r/'config.json').read_text())['log'],log)
        self.assertFalse((self.base/'unexpected').exists())
        self.stop()
        self.assertEqual((self.r/'status').read_text().strip(),'stopped')
        (self.mod/'disable').unlink()
        self.check(self.start(),True)

    def test_parallel_cancel(self):
        (self.base/'scripts/build-yq.sh').write_text('sleep 5\ntouch late')
        first=self.start()
        time.sleep(.5)
        self.assertIn('已有',self.check(self.start(),False))
        self.stop()
        self.check(first,False)
        self.assertFalse((self.base/'late').exists())

    def test_cgroup_failure(self):
        (self.base.parent/'cg').touch()
        self.check(self.start(),False)
        self.assertIn('cgroup',(self.r/'error.log').read_text())

    def test_log_rotation_keeps_requested_tail(self):
        (self.base/'config').mkdir()
        (self.base/'config/log-tail-kib').write_text('2\n')
        old=b'a'*(4*1024*1024)+b'last-line\n'
        (self.r/'core.log').write_bytes(old)
        self.check(self.start(),True)
        self.assertEqual((self.r/'core.log.1').read_bytes(),old[-2048:])
        self.assertEqual((self.r/'core-log-rotation.bytes').read_text().split(),[str(len(old)),'2048'])
        self.assertLess((self.r/'core.log').stat().st_size, len(old))

    def fake_core(self, body):
        f=self.base/'bin/sing-box'; f.unlink()
        f.write_text('#!/system/bin/sh\n'+body+'\n'); f.chmod(0o700)

    def test_crashes_stop_after_three_restarts(self):
        self.fake_core('echo started >> starts\necho "INFO[0000] sing-box started (0s)"\nexec /system/bin/sleep 1.2')
        self.check(self.start(),True)
        end=time.monotonic()+35
        while (self.r/'watcher.lock/pid').exists() and time.monotonic()<end:
            time.sleep(.2)
        self.assertFalse((self.r/'watcher.lock/pid').exists())
        self.assertEqual((self.base/'starts').read_text().splitlines(),['started']*4)
        self.assertEqual((self.r/'status').read_text().strip(),'error')
        self.assertFalse((self.r/'active.mode').exists())

    def test_old_ready_log_not_accepted(self):
        (self.r/'core.log').write_text('INFO[0000] sing-box started (0s)\n')
        self.fake_core('exec /system/bin/sleep 5')
        watcher=self.mod/'scripts/watcher.sh'
        watcher.write_text(watcher.read_text().replace('until_tick=$((now+200))','until_tick=$((now+10))'))
        self.check(self.start(),False)
        self.assertIn('readiness not confirmed',(self.r/'error.log').read_text())

    def test_disable_during_repair(self):
        self.fake_core('echo "FATAL[0000] initialize rule-set: demo: bad cache"\nexit 1')
        (self.base/'scripts/prepare-rules.sh').write_text('touch repairing\nsleep 2\ntouch late\n')
        p=self.start()
        end=time.monotonic()+6
        while not (self.base/'repairing').exists() and time.monotonic()<end:
            time.sleep(.1)
        self.stop()
        self.check(p,False)
        self.assertTrue((self.base/'repairing').exists())
        time.sleep(2)
        self.assertFalse((self.base/'late').exists())
        self.assertEqual((self.r/'status').read_text().strip(),'stopped')

    def test_deadline_cancels_slow_builder(self):
        action = self.mod/'scripts/action.sh'
        action.write_text(action.read_text().replace('start+100','start+12'))
        (self.base/'scripts/build-yq.sh').write_text('sleep 2.5\ntouch late\n')
        self.assertIn('超时',self.check(self.start(),False))
        time.sleep(2)
        self.assertFalse((self.base/'late').exists())
        self.assertFalse((self.r/'watcher.lock/pid').exists())

    def test_fatal_repairs_once_across_modes(self):
        core = self.base/'bin/sing-box'; core.unlink()
        core.write_text('#!/system/bin/sh\necho "FATAL[0000] initialize rule-set: demo: bad cache"\nexit 1\n'); core.chmod(0o700)
        (self.base/'scripts/prepare-rules.sh').write_text('grep -q demo "$1" || exit 1\necho called >> repairs\n')
        self.check(self.start(),False)
        self.assertEqual((self.base/'repairs').read_text(),'called\n')

    def test_idle_minute(self):
        self.check(self.start(),True)
        self.stop()
        status=self.r/'status'
        self.assertFalse((self.r/'watcher.lock/pid').exists())
        before=status.stat().st_mtime_ns
        time.sleep(60)
        self.assertEqual(before,status.stat().st_mtime_ns)
        self.assertEqual(status.read_text().strip(),'stopped')

    def test_early_exit_not_ready(self):
        core=self.base/'bin/sing-box'; core.unlink()
        core.write_text('#!/system/bin/sh\necho "INFO[0000] sing-box started (0s)"\nexit 1\n'); core.chmod(0o700)
        self.check(self.start(),False)
        self.assertFalse((self.base/'unexpected').exists())

if __name__=='__main__': unittest.main(verbosity=2)

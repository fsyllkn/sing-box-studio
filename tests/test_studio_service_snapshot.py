"""service-control.sh 的 snapshot 视图：保持 Go 协议且零副作用。

state 的总览专用 policy 提示不属于 snapshot 协议。

在独立临时目录（tempfile 默认 TMPDIR）中运行真实脚本：
- service-control.sh 原样复制；
- app-whitelist.sh 仅替换硬编码测试数据根 /data/adb/sh_singbox_test；
- lifecycle.sh 用桩替代：MOD/BASE/R 指向临时目录，service_state 恒为 off，
  sync_stopped 写哨兵文件。
全程以 /system/bin/sh 执行，不接触真实设备数据、进程、ksud 或网络。

StudioPackageSnapshotCli 为 Android arm64 成包集成（TEST_STUDIO_ZIP 未指定则
跳过）：仅消费本仓库 STUDIO_OUT_DIR=<临时目录> python -B build-studio.py
刚构建的临时 ZIP——提取成包 service-control.sh（须含构建注入的 secret=1）与
app-whitelist.sh（仅替换正式 BASE 为夹具 base），lifecycle 用桩改成 service
on/running、fallback_unset 恒 false，夹具 bin/yq 取仓库 assets/bin/yq；
src/backend 复制到临时目录，副本 main.go 仅替换正式 serviceControlScript
常量为临时脚本路径后离线 go build 临时 CLI，再以真实 CLI service status
穿通断言，不调用正式模块、设备数据或真实进程。

运行：python -B tests/test_studio_service_snapshot.py
"""
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / 'test-module-src'
SH = '/system/bin/sh'

# 成包集成的输入与固定端点：TEST_STUDIO_ZIP 指向本仓库
# STUDIO_OUT_DIR=<临时目录> python -B build-studio.py 刚构建的临时 ZIP。
TEST_ZIP = os.environ.get('TEST_STUDIO_ZIP')
IS_ANDROID = platform.system().lower() == 'android' or sys.platform == 'android'
ON_ANDROID_ARM64 = IS_ANDROID and platform.machine() in ('aarch64', 'arm64')
# 成包脚本与 CLI 中的正式路径常量（build-studio.py 的 render 注入 _studio）。
OFFICIAL_BASE = '/data/adb/sh_singbox_studio'
OFFICIAL_CONTROL = '/data/adb/modules/A_sh_singbox_studio/scripts/service-control.sh'
# 与 build/build-cli.py 一致的离线本机构建环境（android/arm64，无 cgo）。
BUILD_ENV = {
    'GOTOOLCHAIN': 'local', 'GOPROXY': 'off', 'GOWORK': 'off', 'GOFLAGS': '',
    'CGO_ENABLED': '0', 'GOOS': 'android', 'GOARCH': 'arm64',
}


def tree_state(root):
    """root 整棵树的形态：相对路径 → (类型, 内容/目标, mtime_ns)。"""
    state = {}
    for root_dir, dirs, files in os.walk(root):
        for name in dirs + files:
            p = Path(root_dir) / name
            st = p.lstat()
            if p.is_symlink():
                state[p.relative_to(root)] = ('link', os.readlink(p), st.st_mtime_ns)
            elif p.is_dir():
                state[p.relative_to(root)] = ('dir', '', st.st_mtime_ns)
            else:
                state[p.relative_to(root)] = ('file', p.read_bytes(), st.st_mtime_ns)
    return state


class StudioServiceSnapshot(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.t = t = Path(temp.name)
        self.base = b = t / 'base'
        self.mod = m = t / 'module'
        self.r = b / 'runtime'
        for p in (m / 'scripts', b / 'config', self.r):
            p.mkdir(parents=True)
        # 真实 app-whitelist.sh：仅替换硬编码测试数据根。
        (m / 'scripts' / 'app-whitelist.sh').write_text(
            (SRC / 'scripts' / 'app-whitelist.sh').read_text()
            .replace('/data/adb/sh_singbox_test', str(b)))
        # 真实 service-control.sh 原样复制，不做任何替换。
        (m / 'scripts' / 'service-control.sh').write_text(
            (SRC / 'scripts' / 'service-control.sh').read_text())
        # 桩 lifecycle.sh：service_state 恒 off；sync_stopped 写哨兵。
        (m / 'scripts' / 'lifecycle.sh').write_text(
            f'MOD={m}\nBASE={b}\nR={b}/runtime\n'
            'service_state() { service=off supervisor= core= status=stopped; }\n'
            'sync_stopped() { printf "sync\\n" > "$R/sync-stopped.sentinel"; }\n')
        # action.times 与 action.elapsed 匹配 → status 摘要带耗时字段。
        (self.r / 'action.times').write_text('12 3 4 5\n')
        (self.r / 'action.elapsed').write_text('12\n')
        (self.r / 'status').write_text('stopped\n')
        (b / 'config' / 'config.json').write_text('{}\n')

    def run_control(self, *args):
        return subprocess.run([SH, os.fspath(self.mod / 'scripts' / 'service-control.sh'), *args],
                               capture_output=True, text=True, timeout=30)

    def tree(self):
        """整个临时树的形态：相对路径 → (类型, 内容/目标, mtime_ns)。"""
        return tree_state(self.t)

    def test_snapshot_repeats_state_output_without_side_effects(self):
        out = self.run_control('state')
        self.assertEqual(out.returncode, 0, out.stderr)
        expected = 'off stopped 12 3 4 5 selected=complete\n'
        self.assertEqual(out.stdout, expected)
        # state 视图（off）触发 sync_stopped 停机同步。
        self.assertTrue((self.r / 'sync-stopped.sentinel').is_file())
        # 反复 snapshot：输出与 state 完全一致，且目录内容与 mtime_ns 无变化。
        before = self.tree()
        for _ in range(3):
            snap = self.run_control('snapshot')
            self.assertEqual(snap.returncode, 0, snap.stderr)
            self.assertEqual(snap.stdout, expected)
        self.assertEqual(self.tree(), before, 'snapshot 改变了目录内容或 mtime_ns')

    def test_snapshot_never_syncs_stopped(self):
        # 全新树上（哨兵不存在）snapshot 也不得写任何文件。
        before = self.tree()
        for _ in range(2):
            out = self.run_control('snapshot')
            self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(self.tree(), before)
        self.assertFalse((self.r / 'sync-stopped.sentinel').exists())

    def test_snapshot_rejects_extra_arguments(self):
        out = self.run_control('snapshot', 'extra')
        self.assertEqual(out.returncode, 2)
        self.assertEqual(out.stdout, '')
        self.assertFalse((self.r / 'sync-stopped.sentinel').exists())

    def policy_fixture(self, status='running_default_providers', service='on'):
        # 真实 state/snapshot；仅 lifecycle 与空输出 yq 为临时桩。
        (self.mod / 'scripts' / 'lifecycle.sh').write_text(
            f'MOD={self.mod}\nBASE={self.base}\nR={self.r}\n'
            f'service_state() {{ service={service} status={status}; }}\n'
            'fallback_unset() { return 1; }\n'
            'sync_stopped() { :; }\n')
        (self.r / 'status').write_text(status + '\n')
        (self.base / 'bin').mkdir(exist_ok=True)
        yq = self.base / 'bin' / 'yq'
        yq.write_text('#!/system/bin/sh\nexit 0\n')
        yq.chmod(0o700)
        config = self.r / 'config.json'
        config.write_text('{"providers": []}\n')
        return hashlib.sha256(config.read_bytes()).hexdigest()

    def assert_policy_views(self, policy=None):
        before = self.tree()
        snap = self.run_control('snapshot')
        self.assertEqual(snap.returncode, 0, snap.stderr)
        self.assertEqual(snap.stderr, '')
        self.assertNotIn('policy=', snap.stdout)
        self.assertEqual(self.tree(), before, 'snapshot 改变了临时树')
        state = self.run_control('state')
        self.assertEqual(state.returncode, 0, state.stderr)
        self.assertEqual(state.stderr, '')
        expected = snap.stdout.rstrip('\n')
        if policy:
            expected += ' policy=' + policy
        self.assertEqual(state.stdout, expected + '\n')
        self.assertEqual(self.tree(), before, '运行中 state 改变了临时树')

    def test_state_policy_values_and_snapshot_protocol(self):
        digest = self.policy_fixture()
        marker = self.r / '.policy-origin'
        for status in ('running_default_providers', 'running'):
            self.policy_fixture(status)
            for policy in ('builtin', 'user'):
                with self.subTest(status=status, policy=policy):
                    marker.write_text(f'{policy} {digest}\n')
                    self.assert_policy_views(policy)

    def test_state_policy_missing_corrupt_stale_or_linked_marker(self):
        digest = self.policy_fixture()
        marker = self.r / '.policy-origin'
        self.assert_policy_views()
        for text in ('', f'other {digest}\n', f'builtin {digest}',
                     f'builtin {digest}\n\n', f'user {digest} extra\n',
                     f'builtin {digest.upper()}\n', 'builtin ' + '0' * 64 + '\n'):
            with self.subTest(marker=text):
                marker.write_text(text)
                self.assert_policy_views()
        marker.write_text(f'builtin {digest}\n')
        (self.r / 'config.json').write_text('{}\n')
        self.assert_policy_views()
        self.policy_fixture()
        marker.unlink()
        target = self.r / 'marker-target'
        target.write_text(f'user {digest}\n')
        marker.symlink_to(target)
        self.assert_policy_views()
        marker.unlink()
        marker.mkdir()
        self.assert_policy_views()

    def test_state_policy_excludes_complete_and_unsafe_config(self):
        digest = self.policy_fixture()
        (self.r / '.policy-origin').write_text(f'builtin {digest}\n')
        complete = self.r / '.complete-mode'
        complete.write_text('')
        self.assert_policy_views()
        complete.unlink()
        config = self.r / 'config.json'
        config.rename(self.r / 'config-target')
        self.assert_policy_views()
        config.symlink_to(self.r / 'config-target')
        self.assert_policy_views()
        config.unlink()
        config.mkdir()
        self.assert_policy_views()

    def test_state_policy_excludes_other_service_states(self):
        for service, status in (('on', 'fallback'), ('on', 'starting'),
                                ('off', 'running_default_providers'),
                                ('recovering', 'running')):
            with self.subTest(service=service, status=status):
                digest = self.policy_fixture(status, service)
                (self.r / '.policy-origin').write_text(f'user {digest}\n')
                self.assert_policy_views()


@unittest.skipUnless(TEST_ZIP, '未指定 TEST_STUDIO_ZIP（应为 STUDIO_OUT_DIR=<临时目录> '
                                'python -B build-studio.py 刚构建的临时 ZIP）')
@unittest.skipUnless(ON_ANDROID_ARM64, '仅在 Android arm64 设备上执行成品')
class StudioPackageSnapshotCli(unittest.TestCase):
    """成包 service status 穿通：临时 ZIP 内真实脚本 + 临时 CLI，全程不触正式模块。

    - scripts/service-control.sh 原样提取，必须含构建注入的 secret=1 布尔位；
    - scripts/app-whitelist.sh 仅把正式 BASE 替换为夹具 base 并断言替换成功；
    - lifecycle.sh 用桩：service_state 恒 on/running，fallback_unset 恒 false；
    - 夹具 bin/yq 取仓库 assets/bin/yq；
    - src/backend 复制到临时目录，副本 main.go 仅把正式 serviceControlScript
      常量的带引号完整路径（严格 count=1）替换为临时 service-control.sh，
      编译前确认正式路径常量已替掉；离线 go build 临时 CLI，无版本注入。
    """

    @classmethod
    def setUpClass(cls):
        zip_path = Path(TEST_ZIP)
        if not zip_path.is_file():
            raise AssertionError(f'TEST_STUDIO_ZIP 不是文件: {zip_path}')
        with zipfile.ZipFile(zip_path) as z:
            control = z.read('scripts/service-control.sh').decode()
            whitelist = z.read('scripts/app-whitelist.sh').decode()
        # 必须是成包脚本：secret 只以 secret=1 布尔位出现，是构建注入的。
        if "printf ' secret=1'" not in control:
            raise AssertionError('ZIP 内 service-control.sh 缺少构建注入的 secret=1')
        # app-whitelist.sh 的正式 BASE 必须恰好出现一次（随后替换为夹具 base）。
        if whitelist.count(f'BASE={OFFICIAL_BASE}') != 1:
            raise AssertionError('ZIP 内 app-whitelist.sh 的正式 BASE 应恰好出现一次')
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.t = t = Path(temp.name)
        cls.base = b = t / 'base'
        cls.mod = m = t / 'module'
        cls.r = b / 'runtime'
        (m / 'scripts').mkdir(parents=True)
        # 真实成包 service-control.sh 原样使用，不做任何替换。
        (m / 'scripts' / 'service-control.sh').write_text(control)
        # 真实成包 app-whitelist.sh：仅替换正式 BASE 为夹具 base。
        whitelist = whitelist.replace(f'BASE={OFFICIAL_BASE}', f'BASE={b}')
        if OFFICIAL_BASE in whitelist or f'BASE={b}' not in whitelist:
            raise AssertionError('app-whitelist.sh 的正式 BASE 替换失败')
        (m / 'scripts' / 'app-whitelist.sh').write_text(whitelist)
        # 夹具 lifecycle 桩：service_state 恒 on/running，fallback_unset 恒 false。
        (m / 'scripts' / 'lifecycle.sh').write_text(
            f'MOD={m}\nBASE={b}\nR={b}/runtime\n'
            'service_state() { service=on supervisor= core= status=running; }\n'
            'fallback_unset() { return 1; }\n')
        # src/backend 副本：main.go 仅替换正式 serviceControlScript 常量。
        backend = t / 'backend'
        shutil.copytree(ROOT / 'src' / 'backend', backend)
        main_go = backend / 'cmd' / 'studio' / 'main.go'
        original = main_go.read_text()
        quoted = f'"{OFFICIAL_CONTROL}"'
        if original.count(quoted) != 1:
            raise AssertionError('main.go 正式 serviceControlScript 常量路径应恰好出现一次')
        patched = original.replace(quoted, f'"{m / "scripts" / "service-control.sh"}"')
        if quoted in patched:
            raise AssertionError('正式 serviceControlScript 路径常量未替换干净')
        main_go.write_text(patched)
        # 离线本机构建临时 CLI；无版本注入（本组用例不触 studio version）。
        cls.cli = t / 'studio'
        env = dict(os.environ)
        env.update(BUILD_ENV)
        proc = subprocess.run(
            ['go', 'build', '-trimpath', '-buildvcs=false',
             '-o', os.fspath(cls.cli), './cmd/studio'],
            cwd=os.fspath(backend), env=env, capture_output=True, text=True, timeout=600)
        if proc.returncode != 0:
            raise AssertionError(f'go build 失败:\n{proc.stdout}{proc.stderr}')

    def setUp(self):
        # 每个用例重建夹具数据树；module 脚本与 CLI 均只存在于临时目录。
        if self.base.exists():
            shutil.rmtree(self.base)
        b, r = self.base, self.r
        r.mkdir(parents=True)
        (b / 'bin').mkdir()
        shutil.copy2(ROOT / 'assets' / 'bin' / 'yq', b / 'bin' / 'yq')
        # action.times 与 action.elapsed 匹配 → status 摘要带耗时三列。
        (r / 'action.times').write_text('12 3 4 5\n')
        (r / 'action.elapsed').write_text('12\n')
        (r / 'status').write_text('running\n')

    def run_cli_status(self):
        return subprocess.run([os.fspath(self.cli), 'service', 'status'],
                               capture_output=True, text=True, timeout=120)

    def test_selected_complete_reads_runtime_web_panel_secret_timings(self):
        # 已选 complete（BASE 有 config.json）但实际运行 web 订阅 2 个来源，
        # panel=9090、配置带模拟 secret；CLI 只输出布尔，不得泄露 secret 原文。
        secret = 'fixture-secret-5d2f9a41c7b0'
        (self.base / 'config').mkdir()
        (self.base / 'config' / 'config.json').write_text('{}\n')
        (self.r / 'config.json').write_text(json.dumps({
            'experimental': {'clash_api': {
                'external_controller': '127.0.0.1:9090', 'secret': secret}},
            'providers': [
                {'path': 'config/subscriptions/a.json'},
                {'path': 'config/subscriptions/b.json'}],
        }) + '\n')
        before = tree_state(self.base)
        proc = self.run_cli_status()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn(secret, proc.stdout + proc.stderr, 'CLI 输出泄露了 secret 原文')
        envelope = json.loads(proc.stdout)
        self.assertEqual(envelope['schema'], 1)
        self.assertIs(envelope['ok'], True)
        self.assertEqual(envelope['code'], 'service.status')
        self.assertEqual(envelope['data'], {
            'service': 'on', 'status': 'running', 'elapsedMs': 1200,
            'timings': {'buildMs': 300, 'launchMs': 400, 'repairMs': 500},
            'selectedComplete': True, 'fallbackEmpty': False,
            'source': 'web', 'providerCount': 2,
            'panelPort': 9090, 'hasSecret': True,
        })
        self.assertEqual(tree_state(self.base), before, '查询改变了夹具数据树的内容或 mtime_ns')

    def test_deselected_reports_runtime_complete_mode(self):
        # 取消选中（BASE 无 config.json）而运行 .complete-mode 为真 → source=complete。
        (self.r / '.complete-mode').write_text('')
        (self.r / 'config.json').write_text('{"providers": []}\n')
        self.assertFalse((self.base / 'config' / 'config.json').exists())
        before = tree_state(self.base)
        proc = self.run_cli_status()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        envelope = json.loads(proc.stdout)
        self.assertEqual(envelope['schema'], 1)
        self.assertIs(envelope['ok'], True)
        self.assertEqual(envelope['code'], 'service.status')
        self.assertEqual(envelope['data'], {
            'service': 'on', 'status': 'running', 'elapsedMs': 1200,
            'timings': {'buildMs': 300, 'launchMs': 400, 'repairMs': 500},
            'selectedComplete': False, 'fallbackEmpty': False,
            'source': 'complete', 'providerCount': 0,
            'panelPort': 0, 'hasSecret': False,
        })
        self.assertEqual(tree_state(self.base), before, '查询改变了夹具数据树的内容或 mtime_ns')


if __name__ == '__main__':
    unittest.main()

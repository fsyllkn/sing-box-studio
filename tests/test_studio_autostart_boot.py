"""service.sh 开机 hook 的 studio autostart 集成：全假件夹具 + 真实 yq 解析。

在独立临时目录中运行真实的模块根开机 hook（test-module-src/service.sh 原样复制，
不做任何替换）：
- lifecycle.sh 用桩替代：MOD/BASE/R 指向临时目录，allowed 按 allowed.budget
  预算逐次放行（用于门口检查与 start 前复核的二次拦截），sync_stopped 只写
  哨兵记录；
- scripts/studio 与 scripts/service-control.sh 用桩替代：仅记录收到的参数，
  stdout 与退出码取自夹具文件；
- 夹具 bin/yq 复制自当前仓库 assets/bin/yq，由 hook 经 $BASE/bin/yq 真实解析。

全程以 /system/bin/sh 执行，不加载真实生命周期或 CLI、不启核心、不接触真实
设备数据、不联网。

覆盖：启用恰一次 start；默认关不启动；模块不允许时不读 CLI；start 前复核
allowed 的二次拦截；CLI 缺失或不可执行、CLI 非零退出、无效 schema 或 code、
字符串 "true"、损坏 JSON 或多文档均拒绝；start 失败不重试且 hook 退出 0；
sync_stopped 始终保留。

运行：python -B tests/test_studio_autostart_boot.py
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / 'test-module-src'
YQ_ASSET = ROOT / 'assets' / 'bin' / 'yq'
SH = '/system/bin/sh'
TMP = '/data/data/com.termux/files/usr/tmp/opencode'
# 开机环境的固定 PATH：桩与 yq 仅用系统 toybox 工具，不依赖宿主环境。
BOOT_ENV = {'PATH': '/system/bin:/system/xbin'}


def autostart_json(enabled=True, schema=1, ok=True, code='autostart.status'):
    """构造 studio autostart status 风格的单行 JSON 信封（data.enabled 默认 false）。"""
    return json.dumps({'schema': schema, 'ok': ok, 'code': code,
                      'message': '开机自启动状态获取成功',
                      'data': {'enabled': enabled}}, ensure_ascii=False)


class StudioAutostartBoot(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=TMP)
        self.addCleanup(temp.cleanup)
        self.t = t = Path(temp.name)
        self.base = b = t / 'base'
        self.mod = m = t / 'module'
        self.rec = t / 'record'
        self.fix = t / 'fixture'
        for p in (m / 'scripts', b / 'bin', self.rec, self.fix):
            p.mkdir(parents=True)
        # 真实开机 hook 原样复制：所有路径均来自 lifecycle 桩的 MOD/BASE 变量。
        shutil.copyfile(SRC / 'service.sh', m / 'service.sh')
        # 夹具 yq 取当前仓库 assets/bin/yq，由 hook 以 $BASE/bin/yq 真实执行。
        shutil.copy2(YQ_ASSET, b / 'bin' / 'yq')
        (b / 'bin' / 'yq').chmod(0o755)
        # lifecycle 桩：allowed 预算逐次放行并计数，sync_stopped 写哨兵。
        (m / 'scripts' / 'lifecycle.sh').write_text(f'''#!/system/bin/sh
MOD='{m}'
BASE='{b}'
R='{b}/runtime'
allowed() {{
    n=$(cat '{self.rec}/allowed.count' 2>/dev/null)
    case "$n" in ''|*[!0-9]*) n=0 ;; esac
    n=$((n + 1))
    printf '%s\\n' "$n" > '{self.rec}/allowed.count'
    printf 'allowed\\n' >> '{self.rec}/allowed.calls'
    [ "$n" -le "$(cat '{self.fix}/allowed.budget')" ]
}}
sync_stopped() {{
    printf 'sync_stopped\\n' >> '{self.rec}/lifecycle.calls'
}}
''')
        # studio 桩：仅记录参数；stdout 与退出码取自夹具文件。
        studio = m / 'scripts' / 'studio'
        studio.write_text(f'''#!/system/bin/sh
printf '%s\\n' "$*" >> '{self.rec}/studio.calls'
cat '{self.fix}/studio.out'
exit "$(cat '{self.fix}/studio.exit')"
''')
        studio.chmod(0o755)
        # service-control 桩：仅记录参数；退出码取自夹具文件。
        (m / 'scripts' / 'service-control.sh').write_text(f'''#!/system/bin/sh
printf '%s\\n' "$*" >> '{self.rec}/control.calls'
exit "$(cat '{self.fix}/control.exit')"
''')
        # 夹具默认值：CLI 成功返回默认关；allowed 预算默认无限；各桩成功。
        (self.fix / 'studio.out').write_text(autostart_json(enabled=False) + '\n')
        (self.fix / 'studio.exit').write_text('0\n')
        (self.fix / 'control.exit').write_text('0\n')
        (self.fix / 'allowed.budget').write_text('99\n')

    def boot(self):
        return subprocess.run([SH, os.fspath(self.mod / 'service.sh')],
                              capture_output=True, text=True, timeout=60,
                              env=BOOT_ENV)

    def calls(self, name):
        path = self.rec / f'{name}.calls'
        return path.read_text().splitlines() if path.exists() else []

    def allowed_calls(self):
        path = self.rec / 'allowed.count'
        return int(path.read_text()) if path.exists() else 0

    def clear_calls(self):
        for path in self.rec.glob('*.calls'):
            path.unlink()
        count = self.rec / 'allowed.count'
        if count.exists():
            count.unlink()

    def set_cli(self, out, code='0\n'):
        (self.fix / 'studio.out').write_text(out if out.endswith('\n') else out + '\n')
        (self.fix / 'studio.exit').write_text(code)

    def assert_hook_ok(self, proc):
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout, '', 'hook 输出一律丢弃')
        self.assertEqual(proc.stderr, '')

    def assert_never_started(self):
        self.assertEqual(self.calls('control'), [], '不得调用 service-control')

    def assert_synced(self):
        self.assertEqual(self.calls('lifecycle'), ['sync_stopped'], 'sync_stopped 必须保留')

    def assert_rejected(self, out, code='0\n'):
        """夹具 CLI 输出 out 后：hook 退出 0、读了一次 status、未复核、未启动。"""
        self.clear_calls()
        self.set_cli(out, code)
        proc = self.boot()
        self.assert_hook_ok(proc)
        self.assertEqual(self.calls('studio'), ['autostart status'])
        self.assertEqual(self.allowed_calls(), 1)
        self.assert_never_started()
        self.assert_synced()

    def test_enabled_starts_exactly_once(self):
        self.set_cli(autostart_json(enabled=True))
        proc = self.boot()
        self.assert_hook_ok(proc)
        # 只调用一次 start，绝不 toggle/restart/重试。
        self.assertEqual(self.calls('control'), ['start'])
        self.assertEqual(self.calls('studio'), ['autostart status'])
        self.assertEqual(self.allowed_calls(), 2)  # 门口一次、start 前复核一次
        self.assert_synced()

    def test_default_off_never_starts(self):
        proc = self.boot()  # 夹具默认 enabled=false
        self.assert_hook_ok(proc)
        self.assertEqual(self.calls('studio'), ['autostart status'])
        self.assertEqual(self.allowed_calls(), 1)  # yq 拒绝后不再复核
        self.assert_never_started()
        self.assert_synced()

    def test_module_not_allowed_never_reads_cli(self):
        (self.fix / 'allowed.budget').write_text('0\n')
        proc = self.boot()
        self.assert_hook_ok(proc)
        self.assertEqual(self.calls('studio'), [], '模块不允许时不得读 CLI')
        self.assertEqual(self.allowed_calls(), 1)
        self.assert_never_started()
        self.assert_synced()

    def test_second_allowed_check_blocks_start(self):
        (self.fix / 'allowed.budget').write_text('1\n')  # 第一次通过、复核失败
        self.set_cli(autostart_json(enabled=True))
        proc = self.boot()
        self.assert_hook_ok(proc)
        self.assertEqual(self.calls('studio'), ['autostart status'])
        self.assertEqual(self.allowed_calls(), 2)
        self.assert_never_started()
        self.assert_synced()

    def test_missing_cli_never_starts(self):
        (self.mod / 'scripts' / 'studio').unlink()
        proc = self.boot()
        self.assert_hook_ok(proc)
        self.assertEqual(self.calls('studio'), [])
        self.assertEqual(self.allowed_calls(), 1)
        self.assert_never_started()
        self.assert_synced()

    def test_non_executable_cli_never_starts(self):
        (self.mod / 'scripts' / 'studio').chmod(0o644)
        proc = self.boot()
        self.assert_hook_ok(proc)
        self.assertEqual(self.calls('studio'), [])
        self.assertEqual(self.allowed_calls(), 1)
        self.assert_never_started()
        self.assert_synced()

    def test_cli_nonzero_exit_rejected(self):
        # 即便 stdout 是完全合法的启用信封，CLI 非零退出也必须拒绝。
        self.assert_rejected(autostart_json(enabled=True), code='1\n')

    def test_invalid_schema_or_code_rejected(self):
        for out in [autostart_json(enabled=True, schema=2),
                    autostart_json(enabled=True, schema='1'),
                    autostart_json(enabled=True, code='autostart.set'),
                    autostart_json(enabled=True, code=None)]:
            with self.subTest(out=out):
                self.assert_rejected(out)

    def test_string_true_rejected(self):
        # 字符串 "true"/"1" 不是布尔/整数，必须整体拒绝。
        for out in [autostart_json(enabled='true'),
                    autostart_json(enabled=True, ok='true'),
                    autostart_json(enabled=True, schema='1')]:
            with self.subTest(out=out):
                self.assert_rejected(out)

    def test_corrupt_or_multidoc_rejected(self):
        valid = autostart_json(enabled=True)
        for out in ['not json', '{"schema":1,', valid + valid, '']:
            with self.subTest(out=out):
                self.assert_rejected(out)

    def test_start_failure_no_retry_and_exit_zero(self):
        (self.fix / 'control.exit').write_text('1\n')
        self.set_cli(autostart_json(enabled=True))
        proc = self.boot()
        self.assert_hook_ok(proc)
        self.assertEqual(self.calls('control'), ['start'], 'start 失败不得重试')
        self.assert_synced()


if __name__ == '__main__':
    unittest.main()

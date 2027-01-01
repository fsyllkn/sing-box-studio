"""studio CLI 离线构建脚本：仅 Python 标准库，支持任意 cwd。

用法：python -B build/build-cli.py --out <路径>

流程：定位仓库 studio-version.json 与 src/backend → 校验并规范化版本信息 →
核验 reF1nd 核心资产（studio-assets.json 的 bin/sing-box 严格小写 sha256 与
assets/bin/sing-box 普通文件流式摘要相符，再以 BUILD_ENV 离线 go version -m
读取该文件——不执行目标——确认唯一 mod 行 github.com/sagernet/sing-box
v数字.数字.数字[-alpha.N|-beta.N]-reF1nd[.N] 且 build GOOS=android
GOARCH=arm64）→ 固定环境交叉编译（android/arm64）到输出父目录下的临时目录 →
成功后以独占新建（'xb'）方式复制到目标路径并 chmod 0755：目标已存在（含断链）时
报错且原样保留，本次异常时清理自己创建的残留。父目录必须已存在，不宣称
产物原子可见。编译注入两段负载：-X main.buildInfo（版本三字段）与
-X main.corePin（去前导 v 的 {version,sha256} 独立无填充 base64url JSON）。
"""
import argparse
import base64
import contextlib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# 仓库根由脚本自身位置决定，与当前工作目录无关。
ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / 'studio-version.json'
BACKEND = ROOT / 'src' / 'backend'
ASSETS_MANIFEST = ROOT / 'studio-assets.json'
SINGBOX = ROOT / 'assets' / 'bin' / 'sing-box'

# 固定构建环境：离线、本地工具链、无 cgo 的 android/arm64 交叉编译。
BUILD_ENV = {
    'GOTOOLCHAIN': 'local',
    'GOPROXY': 'off',
    'GOWORK': 'off',
    'GOFLAGS': '',
    'CGO_ENABLED': '0',
    'GOOS': 'android',
    'GOARCH': 'arm64',
}

INT64_MAX = 2 ** 63 - 1

# Pin 核验规则：唯一可接受的主模块与版本形态、严格小写 sha256。
PIN_MODULE = 'github.com/sagernet/sing-box'
PIN_VERSION_RE = re.compile(
    r'^v\d+\.\d+\.\d+(?:-alpha\.\d+|-beta\.\d+)?-reF1nd(?:\.\d+)?$')
PIN_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')


def load_build_info():
    """读取并校验 studio-version.json，仅保留 version/versionCode/codename 三字段。

    校验规则：version、codename 为非空白字符串；versionCode 为非 bool 的
    int64 范围内正整数。返回可直接注入 -X main.buildInfo 的原始无填充
    URL-safe base64 字符串。
    """
    data = json.loads(MANIFEST.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError(f'studio-version.json 顶层必须是对象: {type(data).__name__}')
    version = data.get('version')
    codename = data.get('codename')
    version_code = data.get('versionCode')
    if not isinstance(version, str) or not version.strip():
        raise ValueError(f'studio-version.json 的 version 必须为非空白字符串: {version!r}')
    if not isinstance(codename, str) or not codename.strip():
        raise ValueError(f'studio-version.json 的 codename 必须为非空白字符串: {codename!r}')
    if (not isinstance(version_code, int) or isinstance(version_code, bool)
            or not 1 <= version_code <= INT64_MAX):
        raise ValueError(f'studio-version.json 的 versionCode 必须为 int64 范围内正整数: {version_code!r}')
    # 规范化：只取三字段，丢弃清单中的任何额外内容。
    info = {'version': version, 'versionCode': version_code, 'codename': codename}
    raw = json.dumps(info, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def verify_asset_sha256(manifest_path=ASSETS_MANIFEST, asset_path=SINGBOX):
    """核验清单内 bin/sing-box 的 sha256 与资产文件流式摘要相符。

    清单记录值必须是 64 位严格小写十六进制；资产必须是普通非链接文件
    （符号链接、目录、设备文件一律拒绝）；随后按 1MiB 分块流式计算摘要
    并与清单值全等比较。任何不符都在读取构建元数据之前先失败。
    """
    data = json.loads(manifest_path.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError(f'资产清单顶层必须是对象: {type(data).__name__}')
    recorded = data.get('bin/sing-box')
    if not isinstance(recorded, str) or not PIN_SHA256_RE.match(recorded):
        raise ValueError(
            f'studio-assets.json 的 bin/sing-box 必须为 64 位严格小写 sha256: {recorded!r}')
    if asset_path.is_symlink() or not asset_path.is_file():
        raise ValueError(f'核心资产必须是普通非链接文件: {asset_path}')
    digest = hashlib.sha256()
    with asset_path.open('rb') as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b''):
            digest.update(chunk)
    actual = digest.hexdigest()
    if actual != recorded:
        raise ValueError(f'bin/sing-box 摘要不符: 清单 {recorded} != 实际 {actual}')
    return actual


def go_version_m(path):
    """以 BUILD_ENV 离线运行 go version -m 读取元数据，绝不执行目标文件。"""
    cmd = ['go', 'version', '-m', os.fspath(path)]
    env = dict(os.environ)
    env.update(BUILD_ENV)
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True)
    if proc.returncode != 0:
        raise subprocess.CalledProcessError(proc.returncode, cmd, stderr=proc.stderr)
    return proc.stdout


def parse_pin(text):
    """解析 go version -m 输出，返回去前导 v 的 reF1nd 定制版本号。

    只接受恰好一条 mod 记录（依赖行如 golang.org/x/mod 的字样不计入），
    其模块路径必须是 github.com/sagernet/sing-box，version 必须匹配
    v数字.数字.数字[-alpha.N|-beta.N]-reF1nd[.N]；build 记录必须给出
    GOOS=android 且 GOARCH=arm64。任何一点不满足即失败。
    """
    mod_fields = None
    mod_count = 0
    build = {}
    for line in text.splitlines():
        # 制表符分隔；空字段（如 mod 行尾的空校验和）直接丢弃。
        fields = [f for f in line.split('\t') if f]
        if not fields:
            continue
        key = fields[0]
        if key == 'mod':
            mod_count += 1
            mod_fields = fields
        elif key == 'build' and len(fields) == 2:
            name, sep, value = fields[1].partition('=')
            if sep:
                build[name] = value
    if mod_count != 1:
        raise ValueError(f'go version -m 输出必须恰好含一条 mod 记录，实际 {mod_count} 条')
    if len(mod_fields) != 3:
        raise ValueError(f'mod 记录必须只含模块路径与 version 两个非空字段: {mod_fields!r}')
    module_path, version = mod_fields[1], mod_fields[2]
    if module_path != PIN_MODULE:
        raise ValueError(f'mod 模块路径必须是 {PIN_MODULE}: {module_path!r}')
    if not PIN_VERSION_RE.match(version):
        raise ValueError(
            'mod version 必须匹配 v数字.数字.数字[-alpha.N|-beta.N]-reF1nd[.N]: '
            f'{version!r}')
    if build.get('GOOS') != 'android' or build.get('GOARCH') != 'arm64':
        raise ValueError(
            'build 平台必须是 GOOS=android GOARCH=arm64: '
            f'GOOS={build.get("GOOS")!r} GOARCH={build.get("GOARCH")!r}')
    return version[1:]


def load_core_pin(manifest_path=ASSETS_MANIFEST, asset_path=SINGBOX):
    """核验 reF1nd 核心资产并返回注入 -X main.corePin 的负载。

    流程：先核验清单 sha256 与文件流式摘要相符（错误 hash 先拒），再以
    BUILD_ENV 离线 go version -m 读取该文件（不执行目标）并按 parse_pin
    规则核验唯一 mod 行与 android/arm64 平台；随后把去前导 v 的
    {version,sha256} 独立 JSON 编码为无填充 URL-safe base64 返回。
    """
    sha256 = verify_asset_sha256(manifest_path, asset_path)
    version = parse_pin(go_version_m(asset_path))
    pin = {'version': version, 'sha256': sha256}
    raw = json.dumps(pin, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def place(binary, out):
    """把编译产物复制到 out：独占新建，不改动任何已存在的目标（含断链）。

    'xb' 即 O_CREAT|O_EXCL：目标路径上已存在任何东西（文件、目录、断链）
    都会打开失败并保持原样；打开成功即证明 out 由本次新建，此后的任何
    异常都会清理这个本次创建的残留文件。
    """
    created = False
    try:
        with out.open('xb') as dst:
            created = True
            with binary.open('rb') as src:
                shutil.copyfileobj(src, dst)
            dst.flush()
            os.fsync(dst.fileno())
        out.chmod(0o755)
    except BaseException:
        if created:
            with contextlib.suppress(OSError):
                out.unlink()
        raise


def build(out):
    """校验版本清单与 reF1nd 核心资产后编译 ./cmd/studio，全程不覆盖已有文件。"""
    if not MANIFEST.is_file():
        raise FileNotFoundError(f'未找到版本清单: {MANIFEST}')
    if not (BACKEND / 'go.mod').is_file():
        raise FileNotFoundError(f'未找到 Go 模块: {BACKEND}')
    parent = out.parent
    if not parent.is_dir():
        raise NotADirectoryError(f'输出父目录必须已存在: {parent}')
    if os.path.lexists(out):
        # lexists 连断链一并视为已有文件，拒绝覆盖。
        raise FileExistsError(f'拒绝覆盖已有文件: {out}')
    payload = load_build_info()
    # 先核验 reF1nd 核心资产（错误 hash 先拒），再进入编译。
    core_pin = load_core_pin()
    tmpdir = Path(tempfile.mkdtemp(dir=parent, prefix='.studio-cli-build-'))
    try:
        binary = tmpdir / 'studio'
        # 参数以列表传递，不经 shell 拼接。
        cmd = ['go', 'build', '-o', os.fspath(binary),
               '-trimpath', '-buildvcs=false',
               '-ldflags', f'-s -w -X main.buildInfo={payload} -X main.corePin={core_pin}',
               './cmd/studio']
        env = dict(os.environ)
        env.update(BUILD_ENV)
        proc = subprocess.run(cmd, cwd=os.fspath(BACKEND), env=env)
        if proc.returncode != 0:
            raise subprocess.CalledProcessError(proc.returncode, cmd)
        # 复制落盘：独占新建，已存在目标（含断链）保持原样。
        place(binary, out)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description='离线构建 studio CLI（android/arm64）')
    parser.add_argument('--out', required=True, help='产物路径；父目录必须已存在且目标不得已存在')
    args = parser.parse_args(argv)
    # 只规范化父目录，最终文件名保持原样（不得解析可能指向目标的符号链接）。
    out = Path(os.path.normpath(os.path.abspath(os.fspath(args.out))))
    try:
        build(out)
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        print(f'构建失败: {exc}', file=sys.stderr)
        return 1
    print(out)
    return 0


if __name__ == '__main__':
    sys.exit(main())

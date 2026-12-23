#!/usr/bin/env python3
"""Release checks for the sing-box-studio GitHub release workflow.

Python standard library only (no third-party dependencies). The release
workflow (.github/workflows/release.yml) invokes these subcommands and passes
all repository-derived values as argv, so no repository value is ever
interpolated into a shell command string. Every subcommand exits non-zero
with a single diagnostic line when a check fails.

Subcommands
  resolve [--file FILE]
      Validate studio-version.json and print three lines: version,
      versionCode and the release zip name.
  check-tag TAG VERSION
      TAG must be exactly "v" + VERSION.
  check-increment VERSION CODE BASELINE
      The update info may only move forward: (VERSION, CODE) must be a strict
      increase over the baseline update.json, or exactly identical (a
      same-content rerun that must end as a no-op).
  verify-zip ZIP VERSION CODE
      Check the zip name, its .sha256 sidecar, zip integrity and module.prop
      (id/version/versionCode and exactly one real raw updateJson URL, no
      example.com).
  render-update-json OUT REPO TAG VERSION CODE
      Write the update.json payload for this release (changelog = raw
      CHANGELOG.md of the tag).
  compare-assets LOCAL_ZIP LOCAL_SHA REMOTE_ZIP REMOTE_SHA
      All four files must be byte-identical (sha256 sidecar content and zip
      digest). Used before continuing a rerun against an existing release.
"""
import argparse
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

MODULE_ID = 'A_sh_singbox_studio'
UPDATE_JSON_URL = 'https://raw.githubusercontent.com/fsyllkn/sing-box-studio/main/update.json'
VERSION_RE = re.compile(r'\A\d+\.\d+\.\d+\Z')


def fail(message):
    raise SystemExit(f'release: {message}')


def version_tuple(version):
    if not isinstance(version, str) or VERSION_RE.match(version) is None:
        fail(f'invalid version {version!r} (expected X.Y.Z)')
    return tuple(int(part) for part in version.split('.'))


def load_version(path):
    try:
        data = json.loads(Path(path).read_text())
    except (OSError, ValueError) as exc:
        fail(f'{path}: unreadable version file ({exc})')
    version, code = data.get('version'), data.get('versionCode')
    version_tuple(version)
    if isinstance(code, bool) or not isinstance(code, int) or code <= 0:
        fail(f'{path}: bad versionCode {code!r}')
    return version, code


def zip_name(version):
    return f'SH-Singbox-Studio-{version}-arm64-KSU.zip'


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def check_increment(version, code, baseline_path):
    try:
        baseline = json.loads(Path(baseline_path).read_text())
    except (OSError, ValueError) as exc:
        fail(f'{baseline_path}: unreadable update info ({exc})')
    old_version, old_code = baseline.get('version'), baseline.get('versionCode')
    version_tuple(old_version)
    if isinstance(old_code, bool) or not isinstance(old_code, int):
        fail(f'{baseline_path}: bad baseline versionCode {old_code!r}')
    if (version, code) == (old_version, old_code):
        return 'no-op'  # same-content rerun: nothing may be overwritten
    if code <= old_code:
        fail(f'versionCode {code} does not increase over baseline {old_code}')
    if version_tuple(version) <= version_tuple(old_version):
        fail(f'version {version} does not increase over baseline {old_version}')
    return 'increase'


def check_tag(tag, version):
    version_tuple(version)
    if tag != f'v{version}':
        fail(f'tag {tag!r} must be exactly v{version}')


def module_prop_checks(prop, version, code):
    if 'example.com' in prop:
        fail('module.prop still references example.com')
    fields = {}
    for line in prop.splitlines():
        if '=' not in line:
            continue
        key, value = line.split('=', 1)
        fields.setdefault(key, []).append(value)
    checks = (
        ('id', [MODULE_ID]),
        ('version', [version]),
        ('versionCode', [str(code)]),
        ('updateJson', [UPDATE_JSON_URL]),
    )
    for key, expected in checks:
        if fields.get(key) != expected:
            fail(f'module.prop {key} must be exactly {expected}, got {fields.get(key)}')


def verify_zip(zip_path, version, code):
    zip_path = Path(zip_path)
    version_tuple(version)
    if isinstance(code, bool) or not isinstance(code, int):
        fail(f'bad versionCode {code!r}')
    expected = zip_name(version)
    if zip_path.name != expected:
        fail(f'zip name {zip_path.name!r} does not match version (expected {expected!r})')
    sha_path = zip_path.with_name(zip_path.name + '.sha256')
    if not sha_path.is_file():
        fail(f'missing sha256 sidecar {sha_path}')
    digest = sha256_file(zip_path)
    if sha_path.read_text().strip() != f'{digest}  {zip_path.name}':
        fail('sha256 sidecar does not match the zip')
    try:
        with zipfile.ZipFile(zip_path) as archive:
            if archive.testzip() is not None:
                fail('zip integrity check failed')
            names = archive.namelist()
            if names.count('module.prop') != 1:
                fail('zip must contain exactly one module.prop')
            prop = archive.read('module.prop').decode()
    except zipfile.BadZipFile as exc:
        fail(f'zip integrity check failed ({exc})')
    module_prop_checks(prop, version, code)
    return digest


def update_payload(repo, tag, version, code):
    if '/' not in repo:
        fail(f'bad repository {repo!r}')
    return {
        'version': version,
        'versionCode': code,
        'zipUrl': f'https://github.com/{repo}/releases/download/{tag}/{zip_name(version)}',
        'changelog': f'https://raw.githubusercontent.com/{repo}/{tag}/CHANGELOG.md',
    }


def render_update_json(out_path, repo, tag, version, code):
    version_tuple(version)
    check_tag(tag, version)
    payload = update_payload(repo, tag, version, code)
    Path(out_path).write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')
    return payload


def compare_assets(local_zip, local_sha, remote_zip, remote_sha):
    for local, remote in ((local_zip, remote_zip), (local_sha, remote_sha)):
        try:
            if sha256_file(local) != sha256_file(remote):
                fail(f'remote asset {remote} differs from local {local}')
        except OSError as exc:
            fail(f'cannot compare assets ({exc})')


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog='release.py', description='Release checks (see module docstring)')
    sub = parser.add_subparsers(dest='cmd', required=True)

    p = sub.add_parser('resolve', help='validate studio-version.json')
    p.add_argument('--file', default='studio-version.json')

    p = sub.add_parser('check-tag', help='tag must be exactly v<version>')
    p.add_argument('tag')
    p.add_argument('version')

    p = sub.add_parser('check-increment', help='update info may only increase')
    p.add_argument('version')
    p.add_argument('code', type=int)
    p.add_argument('baseline')

    p = sub.add_parser('verify-zip', help='verify release zip, sha256, module.prop')
    p.add_argument('zip')
    p.add_argument('version')
    p.add_argument('code', type=int)

    p = sub.add_parser('render-update-json', help='write update.json payload')
    p.add_argument('out')
    p.add_argument('repo')
    p.add_argument('tag')
    p.add_argument('version')
    p.add_argument('code', type=int)

    p = sub.add_parser('compare-assets', help='remote assets must match local byte for byte')
    p.add_argument('local_zip')
    p.add_argument('local_sha')
    p.add_argument('remote_zip')
    p.add_argument('remote_sha')

    args = parser.parse_args(argv)
    if args.cmd == 'resolve':
        version, code = load_version(args.file)
        print(version)
        print(code)
        print(zip_name(version))
    elif args.cmd == 'check-tag':
        check_tag(args.tag, args.version)
    elif args.cmd == 'check-increment':
        print(check_increment(args.version, args.code, args.baseline))
    elif args.cmd == 'verify-zip':
        print(f'ok {verify_zip(args.zip, args.version, args.code)}  {Path(args.zip).name}')
    elif args.cmd == 'render-update-json':
        render_update_json(args.out, args.repo, args.tag, args.version, args.code)
    elif args.cmd == 'compare-assets':
        compare_assets(args.local_zip, args.local_sha, args.remote_zip, args.remote_sha)


if __name__ == '__main__':
    main()

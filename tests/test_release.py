"""Offline tests for tools/release.py (the release workflow helper).

Everything here runs without network access: the zip fixtures are built in a
temporary directory, and all subcommands are exercised through their CLI
entry point the same way the workflow invokes them.
"""
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import release  # noqa: E402

TMP = Path('/data/data/com.termux/files/usr/tmp/opencode')

MODULE_PROP = (
    'id=A_sh_singbox_studio\n'
    'name=SH Sing-box Studio\n'
    'version={version}\n'
    'versionCode={code}\n'
    'author=local\n'
    'description=fixture\n'
    'updateJson=https://raw.githubusercontent.com/fsyllkn/sing-box-studio/main/update.json\n'
)


def run_cli(*argv, expect_ok=True):
    result = subprocess.run(
        [sys.executable, str(ROOT / 'tools' / 'release.py'), *argv],
        capture_output=True, text=True, cwd=ROOT)
    if expect_ok:
        assert result.returncode == 0, (argv, result.stdout, result.stderr)
    else:
        assert result.returncode != 0, (argv, result.stdout, result.stderr)
    return result


class FixtureMixin:
    def make_zip(self, directory, version='0.11.16', code=1119,
                prop=None, name=None, with_sha=True):
        directory = Path(directory)
        directory.mkdir(parents=True, exist_ok=True)
        name = name or release.zip_name(version)
        zip_path = directory / name
        with zipfile.ZipFile(zip_path, 'w') as archive:
            archive.writestr('module.prop', MODULE_PROP.format(
                version=version, code=code) if prop is None else prop)
            archive.writestr('payload/bin/dummy', 'x')
        if with_sha:
            digest = hashlib.sha256(zip_path.read_bytes()).hexdigest()
            (directory / (name + '.sha256')).write_text(f'{digest}  {name}\n')
        return zip_path


class TestResolve(unittest.TestCase):
    def test_repo_version_file_is_valid(self):
        result = run_cli('resolve')
        version, code, name = result.stdout.splitlines()
        data = json.loads((ROOT / 'studio-version.json').read_text())
        self.assertEqual(version, data['version'])
        self.assertEqual(code, str(data['versionCode']))
        self.assertEqual(name, f"SH-Singbox-Studio-{data['version']}-arm64-KSU.zip")

    def test_resolve_explicit_file(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            path = Path(tmp) / 'v.json'
            path.write_text(json.dumps({'version': '1.2.3', 'versionCode': 7}))
            result = run_cli('resolve', '--file', str(path))
        self.assertEqual(result.stdout.splitlines(), ['1.2.3', '7', 'SH-Singbox-Studio-1.2.3-arm64-KSU.zip'])

    def test_resolve_rejects_bad_version_and_code(self):
        for payload in (
                {'version': '0.11.x', 'versionCode': 1119},
                {'version': '0.11.16.1', 'versionCode': 1119},
                {'version': '0.11.16', 'versionCode': '1119'},
                {'version': '0.11.16', 'versionCode': 0},
                {'version': '0.11.16', 'versionCode': True}):
            with tempfile.TemporaryDirectory(dir=TMP) as tmp:
                path = Path(tmp) / 'v.json'
                path.write_text(json.dumps(payload))
                run_cli('resolve', '--file', str(path), expect_ok=False)


class TestCheckTag(unittest.TestCase):
    def test_exact_match(self):
        run_cli('check-tag', 'v0.11.16', '0.11.16')

    def test_tag_mismatch(self):
        # version rollback: tag of the previous version
        run_cli('check-tag', 'v0.11.15', '0.11.16', expect_ok=False)
        # missing "v" prefix / typo / suffix
        run_cli('check-tag', '0.11.16', '0.11.16', expect_ok=False)
        run_cli('check-tag', 'v0.11.16.1', '0.11.16', expect_ok=False)
        run_cli('check-tag', 'v0.11.16-beta', '0.11.16', expect_ok=False)
        run_cli('check-tag', 'releases/v0.11.16', '0.11.16', expect_ok=False)


class TestCheckIncrement(unittest.TestCase, FixtureMixin):
    def baseline(self, tmp, version, code):
        path = Path(tmp) / 'update.json'
        path.write_text(json.dumps({'version': version, 'versionCode': code}))
        return path

    def test_increase_allowed(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            path = self.baseline(tmp, '0.11.15', 1118)
            self.assertEqual(
                run_cli('check-increment', '0.11.16', '1119', str(path)).stdout.strip(),
                'increase')

    def test_same_content_rerun_is_noop(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            path = self.baseline(tmp, '0.11.16', 1119)
            self.assertEqual(
                run_cli('check-increment', '0.11.16', '1119', str(path)).stdout.strip(),
                'no-op')

    def test_version_code_rollback_rejected(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            path = self.baseline(tmp, '0.11.15', 1118)
            run_cli('check-increment', '0.11.15', '1117', str(path), expect_ok=False)  # lower code
            run_cli('check-increment', '0.11.14', '1117', str(path), expect_ok=False)  # both lower
            run_cli('check-increment', '0.11.16', '1118', str(path), expect_ok=False)  # flat code

    def test_version_rollback_rejected(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            path = self.baseline(tmp, '0.11.16', 1119)
            run_cli('check-increment', '0.11.15', '1120', str(path), expect_ok=False)  # version lower
            run_cli('check-increment', '0.11.16', '1120', str(path), expect_ok=False)  # version flat

    def test_repo_baseline_is_consistent(self):
        # studio-version.json must be at or ahead of the published update.json.
        data = json.loads((ROOT / 'studio-version.json').read_text())
        run_cli('check-increment', data['version'], str(data['versionCode']),
                str(ROOT / 'update.json'))


class TestVerifyZip(unittest.TestCase, FixtureMixin):
    def test_valid_zip_passes(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            zip_path = self.make_zip(tmp)
            result = run_cli('verify-zip', str(zip_path), '0.11.16', '1119')
        self.assertIn(release.zip_name('0.11.16'), result.stdout)

    def test_wrong_names_and_missing_sidecar(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            wrong_name = self.make_zip(tmp, name='SH-Singbox-Studio-0.11.15-arm64-KSU.zip')
            run_cli('verify-zip', str(wrong_name), '0.11.16', '1119', expect_ok=False)
            no_sha = self.make_zip(tmp, version='0.11.17', with_sha=False)
            run_cli('verify-zip', str(no_sha), '0.11.17', '1119', expect_ok=False)

    def test_sha_mismatch(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            zip_path = self.make_zip(tmp)
            sidecar = zip_path.with_name(zip_path.name + '.sha256')
            sidecar.write_text(('0' * 64) + f'  {zip_path.name}\n')
            run_cli('verify-zip', str(zip_path), '0.11.16', '1119', expect_ok=False)

    def test_module_prop_regressions(self):
        cases = (
            MODULE_PROP.format(version='0.11.16', code=1119).replace(
                'id=A_sh_singbox_studio', 'id=other.module'),
            MODULE_PROP.format(version='0.11.16', code=1119).replace(
                'version=0.11.16', 'version=0.11.15'),
            MODULE_PROP.format(version='0.11.16', code=1119).replace(
                'versionCode=1119', 'versionCode=1118'),
            MODULE_PROP.format(version='0.11.16', code=1119).replace(
                'https://raw.githubusercontent.com/fsyllkn/sing-box-studio/main/update.json',
                'https://example.com/SH-Singbox-Studio/update.json'),
            MODULE_PROP.format(version='0.11.16', code=1119) +  # duplicate updateJson
            'updateJson=https://raw.githubusercontent.com/fsyllkn/sing-box-studio/main/update.json\n',
            MODULE_PROP.format(version='0.11.16', code=1119).replace(  # updateJson missing
                '\nupdateJson=https://raw.githubusercontent.com/fsyllkn/sing-box-studio/main/update.json', ''),
        )
        for prop in cases:
            with self.subTest(prop=prop.splitlines()[0]):
                with tempfile.TemporaryDirectory(dir=TMP) as tmp:
                    zip_path = self.make_zip(tmp, prop=prop)
                    run_cli('verify-zip', str(zip_path), '0.11.16', '1119', expect_ok=False)

    def test_no_module_prop(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            directory = Path(tmp)
            zip_path = directory / release.zip_name('0.11.16')
            with zipfile.ZipFile(zip_path, 'w') as archive:
                archive.writestr('payload/bin/dummy', 'x')
            digest = hashlib.sha256(zip_path.read_bytes()).hexdigest()
            (directory / (zip_path.name + '.sha256')).write_text(f'{digest}  {zip_path.name}\n')
            run_cli('verify-zip', str(zip_path), '0.11.16', '1119', expect_ok=False)


class TestRenderUpdateJson(unittest.TestCase):
    def test_payload(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            out = Path(tmp) / 'update.json'
            run_cli('render-update-json', str(out), 'fsyllkn/sing-box-studio',
                    'v0.11.16', '0.11.16', '1119')
            first = out.read_text()
            run_cli('render-update-json', str(out), 'fsyllkn/sing-box-studio',
                    'v0.11.16', '0.11.16', '1119')
            self.assertEqual(first, out.read_text())  # deterministic rerun
        self.assertEqual(json.loads(first), {
            'version': '0.11.16',
            'versionCode': 1119,
            'zipUrl': 'https://github.com/fsyllkn/sing-box-studio/releases/download/'
                      'v0.11.16/SH-Singbox-Studio-0.11.16-arm64-KSU.zip',
            'changelog': 'https://raw.githubusercontent.com/fsyllkn/sing-box-studio/'
                         'v0.11.16/CHANGELOG.md',
        })

    def test_rejects_tag_version_mismatch(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            out = Path(tmp) / 'update.json'
            run_cli('render-update-json', str(out), 'fsyllkn/sing-box-studio',
                    'v0.11.15', '0.11.16', '1119', expect_ok=False)
            self.assertFalse(out.exists())


class TestCompareAssets(unittest.TestCase, FixtureMixin):
    def test_identical_assets_pass(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            local = Path(tmp) / 'local'
            remote = Path(tmp) / 'remote'
            zip_path = self.make_zip(local)
            self.make_zip(remote)
            run_cli('compare-assets', str(zip_path), str(zip_path) + '.sha256',
                    str(remote / zip_path.name), str(remote / (zip_path.name + '.sha256')))

    def test_differring_zip_rejected(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            local = Path(tmp) / 'local'
            remote = Path(tmp) / 'remote'
            zip_path = self.make_zip(local)
            self.make_zip(remote, prop=MODULE_PROP.format(version='0.11.16', code=1119) + '# drift\n')
            run_cli('compare-assets', str(zip_path), str(zip_path) + '.sha256',
                    str(remote / zip_path.name), str(remote / (zip_path.name + '.sha256')),
                    expect_ok=False)

    def test_differring_sidecar_rejected(self):
        with tempfile.TemporaryDirectory(dir=TMP) as tmp:
            local = Path(tmp) / 'local'
            remote = Path(tmp) / 'remote'
            zip_path = self.make_zip(local)
            self.make_zip(remote)
            (remote / (zip_path.name + '.sha256')).write_text(('1' * 64) + f'  {zip_path.name}\n')
            run_cli('compare-assets', str(zip_path), str(zip_path) + '.sha256',
                    str(remote / zip_path.name), str(remote / (zip_path.name + '.sha256')),
                    expect_ok=False)


if __name__ == '__main__':
    unittest.main()

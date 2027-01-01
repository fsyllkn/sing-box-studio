"""Isolated fresh-install/full-import checks; requires TEST_STUDIO_ZIP on Termux.

No installer, service manager, or real sing-box binary is executed.  The ZIP
is deliberately copied member-by-member rather than extracted wholesale.
"""

import base64
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import tempfile
import unittest
import zipfile


class StudioFreshImportTest(unittest.TestCase):
    CONFIG_NAMES = (
        "base", "dns", "route", "groups", "home-network", "include-packages", "policy"
    )
    SCRIPTS = (
        "build-yq.sh", "subscription-sources.sh", "validate-yq.sh",
        "apply-home-network.sh", "validate-home-settings.sh", "validate-policy.sh",
        "policy-groups.sh", "policy-routes.sh", "subscriptions.sh", "json-location.awk",
    )
    SHELL = "/system/bin/sh"
    TIMEOUT = 60

    def setUp(self):
        archive = os.environ.get("TEST_STUDIO_ZIP")
        if not archive:
            self.fail("Set TEST_STUDIO_ZIP explicitly to the Studio package under test")
        if not Path(self.SHELL).is_file():
            self.skipTest("Requires Android Termux and /system/bin/sh")
        self.temp = tempfile.TemporaryDirectory(prefix="studio-fresh-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        for directory in ("config", "runtime", "providers", "defaults/providers", "bin", "scripts"):
            (self.base / directory).mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(archive) as package:
            members = [name for name in package.namelist() if not name.endswith("/")]

            def member(relative):
                matches = [name for name in members
                           if name == relative or name.endswith("/" + relative)]
                self.assertEqual(len(matches), 1, "Missing or ambiguous ZIP member: " + relative)
                return package.read(matches[0])

            def copy(source, destination):
                target = self.base / destination
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(member(source))

            for name in self.CONFIG_NAMES:
                relative = "builtin/" + name + ".json"
                copy(relative, relative)
                relative = "defaults/config/subscriptions/template/" + name + ".json"
                copy("payload/" + relative, relative)
            for name in self.SCRIPTS:
                copy("scripts/" + name, "scripts/" + name)
                if name.endswith(".sh"):
                    (self.base / "scripts" / name).chmod(0o700)
            yq = member("payload/bin/yq")
            repository_yq = Path(__file__).resolve().parents[1] / "assets/bin/yq"
            self.assertEqual(yq, repository_yq.read_bytes(), "ZIP yq differs from assets/bin/yq")
            (self.base / "bin/yq").write_bytes(yq)
            (self.base / "bin/yq").chmod(0o700)
            initial = {name: member("initial/" + name + ".json")
                       for name in ("policy", "home-network")}

        quoted = shlex.quote(str(self.base))
        (self.base / "scripts/lifecycle.sh").write_text(
            "MOD=" + quoted + "\nBASE=" + quoted + "\nR=$BASE/runtime\n"
            "umask 077\nservice_state(){ service=off; }\n", encoding="utf-8"
        )
        (self.base / "scripts/lifecycle.sh").chmod(0o700)
        self.core_log = self.base / "runtime/core-checks.log"
        (self.base / "bin/sing-box").write_text(
            "#!/system/bin/sh\n"
            "base=" + quoted + "\n"
            'printf "%s\\n" "$*" >> "$base/runtime/core-checks.log"\n'
            '[ "$#" -eq 3 ] && [ "$1" = check ] && [ "$2" = -c ] || exit 91\n'
            'case "$3" in "$base"/*) ;; *) exit 92 ;; esac\n'
            '[ -f "$3" ] || exit 93\n'
            '[ ! -e "$base/reject" ] || exit 94\n'
            "exit 0\n", encoding="utf-8"
        )
        (self.base / "bin/sing-box").chmod(0o700)
        self.env = {
            "PATH": str(self.base / "bin") + ":/system/bin:" + os.environ.get("PATH", ""),
            "TMPDIR": str(self.base / "runtime"),
            "SH_SINGBOX_BASE": str(self.base),
            "SH_BUILD_DRY_RUN": "1",
        }
        result = self.run_shell(
            "-c", 'BASE=$SH_SINGBOX_BASE; MOD=$BASE; R=$BASE/runtime; '
            '. "$BASE/scripts/subscription-sources.sh"; seed_builtin "$BASE/config"'
        )
        self.assert_success(result)
        template = self.base / "config/subscriptions/template"
        self.assertTrue(template.is_dir(), "seed_builtin did not create the template")
        for name, data in initial.items():
            (template / (name + ".json")).write_bytes(data)

    def run_shell(self, *args):
        return subprocess.run(
            [self.SHELL, *map(str, args)], cwd=self.base, env=self.env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            timeout=self.TIMEOUT, check=False,
        )

    def script(self, name, *args):
        return self.run_shell(self.base / "scripts" / name, *args)

    def assert_success(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)

    def complete(self):
        result = self.script("subscriptions.sh", "complete", "custom")
        self.assert_success(result)
        document = json.loads(result.stdout)

        def states(value):
            if isinstance(value, dict):
                if "status" in value and "revision" in value:
                    yield value
                for child in value.values():
                    yield from states(child)
            elif isinstance(value, list):
                for child in value:
                    yield from states(child)

        matches = list(states(document))
        self.assertEqual(len(matches), 1, "Expected one full-config status/revision object")
        self.assertIsInstance(matches[0]["revision"], str)
        self.assertTrue(matches[0]["revision"])
        return matches[0]

    def upload(self, data, revision, size=None):
        token = os.urandom(16).hex()
        self.assertRegex(token, r"^[0-9a-f]{32}$")
        upload = self.base / "runtime" / (".upload-custom-" + token)
        upload.write_bytes(data)
        return self.script(
            "subscriptions.sh", "install-full", "custom", revision, token,
            str(len(data) if size is None else size),
        )

    def assert_dry_run(self, expected_source, *args):
        result = self.script("build-yq.sh", *args)
        self.assert_success(result)
        output = result.stdout + "\n" + result.stderr
        self.assertRegex(output, r"provider source:\s*" + re.escape(expected_source) + r"\b")
        self.assertNotIn("empty default group blocked", output.lower())
        self.assertFalse((self.base / "runtime/config.json").exists())

    def test_fragment_import_requires_node_source(self):
        template = self.base / "config/subscriptions/template"
        packages = template / "include-packages.json"
        home = template / "home-network.json"
        original_packages = packages.read_bytes()
        original_home = home.read_bytes()

        def fragment(name, data):
            current = self.script("subscriptions.sh", "read", "custom")
            self.assert_success(current)
            state = json.loads(current.stdout)
            token = os.urandom(16).hex()
            (self.base / "runtime" / (".upload-custom-" + token)).write_bytes(data)
            request = {
                "revision": state["revision"],
                "fragmentRevision": state["fragmentRevision"],
                "token": token, "size": len(data), "name": name,
            }
            encoded = base64.b64encode(json.dumps(request).encode()).decode("ascii")
            return self.script("subscriptions.sh", "fragment", "custom", encoded)

        data = b'["org.example.fresh"]'
        result = fragment("include-packages.json", data)
        self.assertNotEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        self.assertIn(
            "当前没有可用节点来源，请先添加订阅或导入本地节点，再导入散件。原文件未变。",
            result.stderr,
        )
        self.assertEqual(packages.read_bytes(), original_packages)

        (self.base / "providers/only.json").write_text(json.dumps([
            {"type": "socks", "tag": "TEST-NODE", "server": "192.0.2.1", "server_port": 9}
        ]), encoding="utf-8")
        (self.base / "config/providers.json").write_text(json.dumps([
            {"type": "local", "tag": "only-local",
             "path": "/data/adb/sh_singbox_studio/providers/only.json"}
        ]), encoding="utf-8")
        self.assert_success(fragment("include-packages.json", data))
        self.assertEqual(packages.read_bytes(), data)

        result = fragment("include-packages.json", b'{}')
        self.assertNotEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        self.assertEqual(packages.read_bytes(), data)
        result = fragment("home-network.json", b'{"enabled":')
        self.assertNotEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        self.assertEqual(home.read_bytes(), original_home)
        self.assertEqual(packages.read_bytes(), data)
        self.assertFalse((self.base / "runtime/config.json").exists())

    def test_app_home_migration(self):
        (self.base / "providers/only.json").write_text(json.dumps([
            {"type": "socks", "tag": "TEST-NODE", "server": "192.0.2.1", "server_port": 9}
        ]), encoding="utf-8")
        (self.base / "config/providers.json").write_text(json.dumps([
            {"type": "local", "tag": "only-local",
             "path": "/data/adb/sh_singbox_studio/providers/only.json"}
        ]), encoding="utf-8")

        def fragment(name, data):
            current = self.script("subscriptions.sh", "read", "custom")
            self.assert_success(current)
            state = json.loads(current.stdout)
            token = os.urandom(16).hex()
            (self.base / "runtime" / (".upload-custom-" + token)).write_bytes(data)
            request = {
                "revision": state["revision"],
                "fragmentRevision": state["fragmentRevision"],
                "token": token, "size": len(data), "name": name,
            }
            encoded = base64.b64encode(json.dumps(request).encode()).decode("ascii")
            return self.script("subscriptions.sh", "fragment", "custom", encoded)

        home = {
            "version": 2, "enabled": True, "routes": [{
                "enabled": True, "name": "Home", "outbound": "home-network",
                "sources": ["only-local"], "node_include": "TEST",
                "ip_cidr": ["192.168.60.0/24"], "direct_wifi_ssid": ["ExampleWiFi"],
            }],
        }
        fragments = (
            ("include-packages.json", ["org.example.app"]),
            ("policy.json", {
                "version": 1, "enabled": True, "groups": [], "rules": [], "apps": [{
                    "package": "org.example.app", "mode": "override",
                    "target": {"kind": "builtin", "tag": "🚀proxy"},
                }],
            }),
            ("home-network.json", home),
        )
        template = self.base / "config/subscriptions/template"
        for name, value in fragments:
            with self.subTest(fragment=name):
                data = json.dumps(value, ensure_ascii=False).encode("utf-8")
                self.assert_success(fragment(name, data))
                self.assertEqual((template / name).read_bytes(), data)
                self.assertFalse((self.base / "runtime/config.json").exists())

        core = self.base / "bin/sing-box"
        core_script = core.read_text(encoding="utf-8")
        self.assertEqual(core_script.count("exit 0\n"), 1)
        core.write_text(core_script.replace(
            "exit 0\n", 'cp "$3" "$base/runtime/app-home-candidate.json" || exit 95\nexit 0\n'
        ), encoding="utf-8")
        self.assert_dry_run("user")
        candidate = self.base / "runtime/app-home-candidate.json"
        self.assertTrue(candidate.is_file(), "Mock core did not capture check -c JSON")
        document = json.loads(candidate.read_text(encoding="utf-8"))
        selectors = [group for group in document["outbounds"]
                     if group.get("tag") == "home-network"]
        self.assertEqual(len(selectors), 1)
        self.assertEqual(selectors[0]["type"], "selector")
        self.assertEqual(selectors[0]["providers"], ["only-local"])
        self.assertEqual(selectors[0]["include"], "TEST")
        self.assertEqual([item["tag"] for item in document["providers"]], ["only-local"])
        self.assertTrue(any(
            rule.get("package_name") == ["org.example.app"]
            and rule.get("server") == "dns-fakeip"
            and rule.get("query_type") == ["A", "AAAA"]
            for rule in document["dns"]["rules"]
        ), "Imported App override must receive A/AAAA FakeIP DNS")
        rules = document["route"]["rules"]
        app_rules = [i for i, rule in enumerate(rules)
                     if rule.get("package_name") == ["org.example.app"]
                     and rule.get("action") == "route" and rule.get("outbound") == "🚀proxy"]
        self.assertTrue(app_rules, "Imported App override must route to the proxy selector")
        wifi = {
            "type": "logical", "mode": "and",
            "rules": [{"wifi_ssid": ["ExampleWiFi"]}, {"ip_cidr": ["192.168.60.0/24"]}],
            "action": "route", "outbound": "direct",
        }
        cidr = {"ip_cidr": ["192.168.60.0/24"], "action": "route", "outbound": "home-network"}
        self.assertEqual(rules.count(wifi), 1)
        self.assertEqual(rules.count(cidr), 1)
        wifi_at, home_at = rules.index(wifi), rules.index(cidr)
        self.assertEqual([rule.get("action") for rule in rules[:2]], ["sniff", "hijack-dns"])
        self.assertGreater(min(app_rules), 1)
        mode_rules = [(i, rule) for i, rule in enumerate(rules) if "clash_mode" in rule]
        self.assertEqual([rule["clash_mode"] for _, rule in mode_rules],
                         ["direct", "global", "global"])
        self.assertTrue(mode_rules[1][1].get("ip_is_private"))
        self.assertEqual(mode_rules[1][1].get("outbound"), "direct")
        self.assertLess(min(app_rules), min(i for i, _ in mode_rules))
        self.assertLess(max(i for i, _ in mode_rules), wifi_at)
        self.assertEqual(home_at, wifi_at + 1)
        private_at = next(i for i, rule in enumerate(rules)
                          if "clash_mode" not in rule and rule.get("ip_is_private")
                          and rule.get("outbound") == "direct")
        self.assertLess(home_at, private_at)

        before = {name: (template / name).read_bytes() for name, _ in fragments}
        home["routes"][0]["sources"] = ["missing-source"]
        result = fragment("home-network.json", json.dumps(home).encode("utf-8"))
        self.assertNotEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        for name, data in before.items():
            self.assertEqual((template / name).read_bytes(), data,
                             "Rejected Home source changed " + name)
        self.assertFalse((self.base / "runtime/config.json").exists())

    def test_group_source_binding(self):
        subscriptions = self.base / "scripts/subscriptions.sh"
        original_script = subscriptions.read_text(encoding="utf-8")
        uuid_function = "uuid() { tr -d '-' < /proc/sys/kernel/random/uuid; }"
        try:
            with open("/proc/sys/kernel/random/uuid", encoding="ascii") as source:
                source.read()
            synthetic_uuid = False
        except PermissionError:
            # Termux may deny proc UUIDs. Only this test's disposable copy is
            # substituted, with a fresh safe 32-hex synthetic ID for each add.
            self.assertEqual(original_script.count(uuid_function), 1)
            synthetic_uuid = True

        core = self.base / "bin/sing-box"
        core_script = core.read_text(encoding="utf-8")
        self.assertEqual(core_script.count("exit 0\n"), 1)
        core.write_text(core_script.replace(
            "exit 0\n", 'cp "$3" "$base/runtime/binding-candidate.json" || exit 95\nexit 0\n'
        ), encoding="utf-8")
        candidate = self.base / "runtime/binding-candidate.json"
        bindings = self.base / "config/subscriptions/template/web-groups.json"
        builtin_groups = json.loads((self.base / "builtin/groups.json").read_text())
        expected_tags = [group["tag"] for group in builtin_groups]

        def read():
            result = self.script("subscriptions.sh", "read", "custom")
            self.assert_success(result)
            state = json.loads(result.stdout)
            self.assertEqual(state["mode"], "web")
            self.assertIsInstance(state["revision"], str)
            self.assertTrue(state["revision"])
            return state

        def proxy(state):
            matches = [group for group in state["groups"] if group["tag"] == "🚀proxy"]
            self.assertEqual(len(matches), 1)
            return matches[0]

        def request(operation, state, **fields):
            payload = {"revision": state["revision"], **fields}
            encoded = base64.b64encode(json.dumps(payload).encode()).decode("ascii")
            return self.script("subscriptions.sh", operation, "custom", encoded)

        def add(tag, suffix):
            if synthetic_uuid:
                token = os.urandom(16).hex()
                self.assertRegex(token, r"^[0-9a-f]{32}$")
                subscriptions.write_text(original_script.replace(
                    uuid_function, "uuid() { printf %s '" + token + "'; }"
                ), encoding="utf-8")
            self.assert_success(request(
                "add", read(), tag=tag, format="cache", interval="24h",
                url="https://example.invalid/" + suffix,
            ))
            state = read()
            self.assertEqual([item["tag"] for item in state["items"]].count(tag), 1)
            return state

        def dry_run(expected):
            if candidate.exists():
                candidate.unlink()
            self.assert_dry_run("user")
            self.assertTrue(candidate.is_file(), "Mock core did not capture check -c JSON")
            document = json.loads(candidate.read_text())
            matches = [group for group in document["outbounds"] if group["tag"] == "🚀proxy"]
            self.assertEqual(len(matches), 1)
            self.assertEqual(matches[0]["providers"], expected)
            self.assertEqual([item["tag"] for item in document["providers"]], ["A", "B"])
            self.assertEqual([group["tag"] for group in document["outbounds"]], expected_tags)
            self.assertFalse(any(group["type"] == "block" for group in document["outbounds"]))
            self.assertFalse((self.base / "runtime/config.json").exists())

        initial = read()
        self.assertEqual(initial["items"], [])
        self.assertEqual(proxy(initial)["sources"], "all")
        with_a = add("A", "a")
        self.assertEqual(proxy(with_a)["sources"], "all")
        self.assert_success(request("bind", with_a, tag="🚀proxy", sources=["A"]))
        specified = read()
        self.assertEqual(proxy(specified)["sources"], ["A"])
        with_b = add("B", "b")
        self.assertEqual([item["tag"] for item in with_b["items"]], ["A", "B"])
        self.assertEqual(proxy(with_b)["sources"], ["A"])
        self.assertNotEqual(specified["revision"], with_b["revision"])
        dry_run(["A"])

        before = bindings.read_bytes()
        for label, state, sources in (
            ("invalid source", with_b, ["missing-source"]),
            ("stale revision", specified, "all"),
        ):
            with self.subTest(rejection=label):
                result = request("bind", state, tag="🚀proxy", sources=sources)
                self.assertNotEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
                self.assertEqual(bindings.read_bytes(), before)
                unchanged = read()
                self.assertEqual(proxy(unchanged)["sources"], ["A"])
                self.assertEqual(unchanged["revision"], with_b["revision"])
                self.assertFalse((self.base / "runtime/config.json").exists())

        self.assert_success(request("bind", read(), tag="🚀proxy", sources="all"))
        self.assertEqual(proxy(read())["sources"], "all")
        dry_run(["A", "B"])

    def test_fresh_install_and_full_json_import(self):
        for args in (("--default",), ("--default-with-providers",), ()):
            with self.subTest(build=args):
                self.assert_dry_run("setup", *args)

        initial = self.complete()
        self.assertEqual(initial["status"], "none")
        data = (json.dumps({
            "inbounds": [{"type": "mixed", "tag": "mixed-in", "listen": "127.0.0.1",
                          "listen_port": 17890}],
            "outbounds": [{"type": "direct", "tag": "DIRECT"}],
        }, indent=2) + "\n").encode()
        before_import = self.core_log.read_bytes() if self.core_log.exists() else b""
        self.assert_success(self.upload(data, initial["revision"]))
        active = self.base / "config/config.json"
        self.assertEqual(active.read_bytes(), data)
        self.assertEqual(stat.S_IMODE(active.stat().st_mode), 0o600)
        self.assertTrue(self.core_log.is_file(), "Full import must invoke the mock core check")
        after_import = self.core_log.read_bytes()
        self.assertTrue(after_import.startswith(before_import))
        self.assertGreater(len(after_import), len(before_import),
                           "Full import did not add a mock core check")

        enabled = self.complete()
        self.assertEqual(enabled["status"], "active")
        self.assert_success(self.script("subscriptions.sh", "toggle-full", "custom", enabled["revision"]))
        paused = self.complete()
        self.assertEqual(paused["status"], "paused")
        self.assert_success(self.script("subscriptions.sh", "toggle-full", "custom", paused["revision"]))
        resumed = self.complete()
        self.assertEqual(resumed["status"], "active")
        self.assert_dry_run("user")
        self.assertEqual(active.read_bytes(), data)

        cases = (
            ("invalid JSON", b'{"inbounds":', None, False, False),
            ("multiple JSON documents", data + data, None, False, False),
            ("empty inbounds", b'{"inbounds":[],"outbounds":[{"type":"direct"}]}', None, False, False),
            ("empty outbounds without endpoints",
             b'{"inbounds":[{"type":"mixed"}],"outbounds":[]}', None, False, False),
            ("missing inbounds", b'{"outbounds":[{"type":"direct"}]}', None, False, False),
            ("non-array inbounds",
             b'{"inbounds":{"type":"mixed"},"outbounds":[{"type":"direct"}]}',
             None, False, False),
            ("nested duplicate key",
             b'{"inbounds":[{"type":"mixed","type":"mixed"}],'
             b'"outbounds":[{"type":"direct"}]}', None, False, False),
            ("wrong size", data, len(data) + 1, False, False),
            ("stale revision", data, None, True, False),
            ("core rejection", data, None, False, True),
        )
        for label, candidate, size, stale, reject in cases:
            with self.subTest(rejection=label):
                marker = self.base / "reject"
                try:
                    self.assertEqual(active.read_bytes(), data,
                                     label + " started with a changed configuration")
                    current = self.complete()
                    revision = initial["revision"] if stale else current["revision"]
                    if stale:
                        self.assertNotEqual(revision, current["revision"])
                    before = self.core_log.read_bytes()
                    if reject:
                        marker.touch()
                    result = self.upload(candidate, revision, size)
                    self.assertNotEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
                    self.assertEqual(active.read_bytes(), data,
                                     label + " replaced the valid configuration")
                    self.assertEqual(stat.S_IMODE(active.stat().st_mode), 0o600)
                    after = self.core_log.read_bytes()
                    if reject:
                        self.assertTrue(after.startswith(before))
                        self.assertGreater(len(after), len(before),
                                           "Core rejection case did not reach the mock core")
                    else:
                        self.assertEqual(after, before,
                                         label + " reached the core before being rejected")
                finally:
                    if reject and marker.exists():
                        marker.unlink()
                    active.write_bytes(data)
        self.assertFalse((self.base / "runtime/config.json").exists())


if __name__ == "__main__":
    unittest.main()

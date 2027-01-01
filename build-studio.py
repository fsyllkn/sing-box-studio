"""Studio release: no device access; templates and pinned assets ship in this repository."""
import hashlib, json, os, re, subprocess, sys, tempfile, zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)
os.umask(0o077)
release = json.loads((ROOT / 'studio-version.json').read_text())
VERSION = release['version']
VERSION_CODE = release['versionCode']
CODENAME = release['codename']
out = Path(os.environ.get('STUDIO_OUT_DIR', ROOT.parent)) / f'SH-Singbox-Studio-{VERSION}-arm64-KSU.zip'
if out.exists() or out.with_suffix('.zip.sha256').exists():
    raise FileExistsError(f'refusing to overwrite existing release: {out}')
sha = lambda b: hashlib.sha256(b).hexdigest()
files = {}

# Templates live in this repository (templates/) and are user-editable; the
# builder only checks that each file exists and parses as JSON. The 16 files:
#   templates/builtin/<key>.json   -> builtin/<key>.json  (default template,
#                                     FakeIP/private-CN DNS exceptions)
#   templates/fallback/<key>.json -> payload/defaults/config/subscriptions/
#                                     template/<key>.json (independent fallback)
#   templates/initial/{policy,home-network}.json -> initial/*.json
#     (first-boot drafts; also the single source of the home presets below)
TEMPLATE_KEYS = ('base', 'dns', 'groups', 'home-network', 'include-packages', 'policy', 'route')
INITIAL_KEYS = ('policy', 'home-network')
for key in TEMPLATE_KEYS:
    for folder, dest in (('builtin', f'builtin/{key}.json'),
                         ('fallback', f'payload/defaults/config/subscriptions/template/{key}.json')):
        text = (ROOT / 'templates' / folder / f'{key}.json').read_text()
        json.loads(text)  # parse check
        files[dest] = text.encode()
initial = {}
for key in INITIAL_KEYS:
    text = (ROOT / 'templates' / 'initial' / f'{key}.json').read_text()
    initial[key] = json.loads(text)
    files[f'initial/{key}.json'] = text.encode()

# The installer and the optional WebUI actions use the same draft definitions:
# the home presets are derived from the initial drafts, in file order, so the
# WebUI constants and the shipped initial/*.json can never drift apart. Field
# order follows the JSON files (group first, then route) to keep the WebUI
# payload byte-stable.
_groups, _routes = initial['policy'].get('groups'), initial['home-network'].get('routes')
if (not isinstance(_groups, list) or not isinstance(_routes, list)
        or not _groups or len(_groups) != len(_routes)):
    raise ValueError('initial policy/home-network drafts must define the same non-empty preset list')
presets = [dict(group=g, route=r) for g, r in zip(_groups, _routes)]


studio_copy = json.loads(Path('studio-copy.json').read_text())


# The trusted WebUI core-catalog pins, strictly extracted from the shipped
# studio-core.sh fixed assignments: each target assignment is located line
# by line and must appear exactly once, in the exact fixed format - a
# missing, duplicated (valid or not), indented, export/readonly-prefixed
# or otherwise malformed assignment refuses the build. Versions are [0-9A-Za-z.+-] with a leading digit, the
# three channel hashes are 64 lowercase hex characters and mutually
# distinct, the built-in hash must equal the studio-assets.json pin for
# bin/sing-box, and the tarball sizes are positive safe integers. This
# table is the one and only pin constant in the builder: the installer
# snapshot and the WebUI pins prefix below both read it, so the two can
# never disagree.
core_script = Path('studio-core.sh').read_text()
CORE_PINS = {'builtin': {}, 'stable': {}, 'beta': {}}
for pin_name, pin_channel, pin_field in (
        ('BUILTIN_VERSION', 'builtin', 'version'),
        ('BUILTIN_SHA256', 'builtin', 'sha256'),
        ('STABLE_VERSION', 'stable', 'version'),
        ('STABLE_BIN_SHA256', 'stable', 'sha256'),
        ('STABLE_TAR_SIZE', 'stable', 'tarSize'),
        ('BETA_VERSION', 'beta', 'version'),
        ('BETA_BIN_SHA256', 'beta', 'sha256'),
        ('BETA_TAR_SIZE', 'beta', 'tarSize')):
    # Every line that could really assign this pin is recognized first:
    # optional leading blanks, an optional export/readonly prefix, the
    # name, then optional blanks before the equals sign - each of those
    # shell forms assigns or overrides the value. Exactly one such line
    # may exist, and it must be the plain fixed assignment itself: the
    # bare name at column 0, a single equals sign, then the value.
    candidates = re.findall(rf'(?m)^[ \t]*(?:(?:export|readonly)[ \t]+)?'
                            rf'{re.escape(pin_name)}[ \t]*=', core_script)
    if len(candidates) != 1:
        raise ValueError(f'unexpected studio-core pin assignment: {pin_name}')
    hits = re.findall(rf'(?m)^{re.escape(pin_name)}=(.*)$', core_script)
    if len(hits) != 1:
        raise ValueError(f'unfixed studio-core pin assignment: {pin_name}')
    value = hits[0]
    if pin_field == 'version':
        if re.fullmatch(r'[0-9][0-9A-Za-z.+-]*', value) is None:
            raise ValueError(f'unexpected studio-core pin format: {pin_name}')
    elif pin_field == 'sha256':
        if re.fullmatch(r'[0-9a-f]{64}', value) is None:
            raise ValueError(f'unexpected studio-core pin format: {pin_name}')
    else:
        if re.fullmatch(r'[1-9][0-9]*', value) is None:
            raise ValueError(f'unexpected studio-core pin format: {pin_name}')
        value = int(value)
        if not 0 < value <= 9007199254740991:
            raise ValueError(f'unexpected studio-core pin format: {pin_name}')
    CORE_PINS[pin_channel][pin_field] = value
if len({CORE_PINS['builtin']['sha256'], CORE_PINS['stable']['sha256'],
         CORE_PINS['beta']['sha256']}) != 3:
    raise ValueError('studio-core channel pins are not mutually distinct')
core_assets = json.loads(Path('studio-assets.json').read_text())
if core_assets.get('bin/sing-box') != CORE_PINS['builtin']['sha256']:
    raise ValueError('studio-core builtin pin mismatch with studio-assets.json')
# The pins prefix rides at the very head of the packaged studio.js: the
# values are serialized safely (json.dumps), the global binding itself is
# defined non-writable and non-configurable, and every level of the
# table is frozen - no property can be rewritten, reconfigured or
# deleted, and a repeated load keeps the first instance. Nothing else
# defines a pin constant, and the prefix only defines
# window.StudioCorePins - it never invokes anything.
CORE_PINS_JS = (
    '// Builder-injected trusted core-catalog pins, strictly extracted from\n'
    '// the shipped scripts/studio-core.sh fixed assignments, safely\n'
    '// JSON-serialized by build-studio.py, and the only pin constant in\n'
    '// the bundle. The global binding itself is defined non-writable and\n'
    '// non-configurable, every level of the table is frozen, and a\n'
    '// repeated load keeps the first instance. Nothing here is invoked.\n' +
    '(function (global) {\n' +
    "  'use strict';\n" +
    '  if (global.StudioCorePins) return;\n' +
    '  var freeze = Object.freeze;\n' +
    '  var pins = ' + json.dumps(CORE_PINS) + ';\n' +
    "  Object.defineProperty(global, 'StudioCorePins', {\n" +
    '    value: freeze({\n' +
    '      builtin: freeze(pins.builtin),\n' +
    '      stable: freeze(pins.stable),\n' +
    '      beta: freeze(pins.beta)\n' +
    '    }),\n' +
    '    writable: false,\n' +
    '    configurable: false,\n' +
    '    enumerable: true\n' +
    '  });\n' +
    "})(typeof window !== 'undefined' ? window : globalThis);\n"
)


def render(p):
    text = p.read_text().replace('A_sh_singbox_copy_test','A_sh_singbox_studio').replace('sh_singbox_test','sh_singbox_studio')
    text = text.replace('sh_singbox(_test(/defaults)?)?', 'sh_singbox_studio(/defaults)?').replace('sh-singbox-copy-test','sh-singbox-studio')
    text = text.replace('Private Copy Test package',f'Studio {VERSION}').replace('Copy Test','Studio').replace('TEST 0.8',f'STUDIO {VERSION}')
    text = re.sub(r'\bTest\b','Studio',text)
    if p.name == 'module.prop':
        text = re.sub(r'version=.*\nversionCode=.*',f'version={VERSION}\nversionCode={VERSION_CODE}',text)
        # Online update metadata consumed by KernelSU/APatch/Magisk managers.
        # update.json lives on main and is refreshed by the release workflow
        # to point at the latest GitHub Release ZIP.
        text = text.rstrip('\n') + '\nupdateJson=https://raw.githubusercontent.com/fsyllkn/sing-box-studio/main/update.json\n'
    if p.name == 'customize.sh' and p.parent.name == 'full-module-src':
        def installer_line(old, new):
            nonlocal text
            if text.count(old) != 1: raise ValueError('unexpected Studio installer: ' + old)
            text = text.replace(old, new)
        installer_line('TEST_MODE=native', f'''TEST_MODE=native
ui_print '- Sing Box Studio · {CODENAME}'
ui_print '- 本次刷入：{VERSION}（{VERSION_CODE}）'
ui_print "- 正在校验安装包…"''')
        installer_line("    ui_print '- Checking Studio. A running Studio proxy will stop for this upgrade.'", '''    STUDIO_PREV=$(sed -n 's/^version=//p' "$TEST_LIVE/module.prop" | head -n 1 | tr -d '\\r')
    case "$STUDIO_PREV" in ''|*[!A-Za-z0-9._+-]*) STUDIO_PREV=未知 ;; esac
    ui_print "- 已安装版本：$STUDIO_PREV"
    ui_print '- 覆盖安装将停止正在运行的核心。'
elif [ -d "$TEST_DATA" ]; then
    ui_print '- 检测到已有数据，将保留原配置。'
else
    ui_print "- 首次安装，将初始化配置。"''')
        installer_line('if ! TEST_REPORT=', "ui_print '- 正在准备文件并离线校验配置…'\nif ! TEST_REPORT=")
        installer_line('if [ "$TEST_MODE" = native ]; then', '''ui_print '- 离线校验完成，等待激活。'
if [ -f "$TEST_DATA.install-lock/old.prop" ]; then
    ui_print "- 旧模块备份目录（激活后）："
    ui_print "$TEST_DATA.module-backups/module.$TEST_TOKEN"
fi
if [ -d "$TEST_DATA" ]; then
    ui_print '- 原数据备份目录（激活后）：'
    ui_print "$TEST_DATA.backup.full.$TEST_TOKEN"
fi
if [ "$TEST_MODE" = native ]; then''')
        installer_line('Native hot installation requested; no reboot required.', '已请求 KernelSU 热安装，无需重启设备。')
        installer_line('Hot activation will finalize after KernelSU exits; refresh the module list.', '安装程序退出后将自动激活，请稍后刷新模块列表。')
        installer_line(f'Studio {VERSION}. Start manually via WebUI.', '激活后请在 WebUI → 总览 手动启动核心。')
        # The scripts/studio CLI binary is not a *.sh file, so the loop above
        # leaves it at the 0644 set by set_perm_recursive; pin it explicitly
        # (still after every set_perm_recursive) and abort if the mode did
        # not take, before the activation token is generated.
        installer_line('for TEST_FILE in "$MODPATH/"*.sh "$MODPATH/scripts/"*.sh; do set_perm "$TEST_FILE" 0 0 0755; done', '''for TEST_FILE in "$MODPATH/"*.sh "$MODPATH/scripts/"*.sh; do set_perm "$TEST_FILE" 0 0 0755; done
set_perm "$MODPATH/scripts/studio" 0 0 0755
[ -x "$MODPATH/scripts/studio" ] || abort 'Cannot prepare the Studio CLI.' ''')
    if p.name == 'activate-data.sh':
        anchor = 'if [ "$label_reset" = blocked ]; then'
        if text.count(anchor) != 1: raise ValueError('unexpected Studio activation')
        text = text.replace(anchor, '''# Record only confirmed backups, including on asynchronous legacy installs.
{
    if [ -f "$old/module.prop" ]; then
        prev=$(sed -n 's/^version=//p' "$old/module.prop" | head -n 1 | tr -d '\\r')
        case "$prev" in ''|*[!A-Za-z0-9._+-]*) prev=未知 ;; esac
        echo "旧模块备份（$prev）：$old"
    fi
    if [ -d "$saved" ]; then echo "原数据备份：$saved"; fi
} | tee "$base/runtime/backup-report.log" || :
''' + anchor)
    if p.name == 'subscription-sources.sh':
        text += '\n' + Path('studio-selectors.sh').read_text()
    if p.name == 'validate-policy.sh':
        anchor = '(kind == "map") and ((keys | sort | join(",")) | (. == "apps,enabled,groups,network,rules,version" or . == "apps,enabled,groups,rules,version"))'
        if text.count(anchor) != 1: raise ValueError('unexpected policy schema')
        prefix, schema = text.split(anchor)
        schema, suffix = schema.split("\n' \"$file\"", 1)
        text = prefix + Path('studio-schema.yq').read_text() + '\n  del(.builtins) | (' + anchor + schema + ")\n' \"$file\"" + suffix
    if p.name == 'subscriptions.js':
        # The reader and the upload libraries ride right after the selectors
        # flag: the bare source page carries no build-time library, and the
        # libraries themselves stay idempotent (first instance wins) if
        # loaded again. The update actuator rides right after the upload
        # library, ahead of the old page: its error whitelist quotes the
        # backend die texts verbatim, so its text alone gets the same
        # Test->Studio brand pass render applies to the page (line 59) -
        # the packaged subscriptions.sh is branded the same way, and the
        # whitelist keeps matching what the backend actually dies with.
        text = ('window.studioSelectors = true;\n' +
                Path('src/webui/subscription-reader.js').read_text() + '\n' +
                Path('src/webui/subscription-upload.js').read_text() + '\n' +
                re.sub(r'\bTest\b','Studio',Path('src/webui/subscription-update.js').read_text()) + '\n' + text)
    if p.name == 'studio.js':
        # The builder-injected trusted core pins ride first: the frozen
        # window.StudioCorePins table (strictly extracted from the shipped
        # studio-core.sh fixed assignments) is the only pin constant in
        # the bundle. The strict offline catalog projection
        # (window.StudioCoreCatalog) rides right after it, ahead of the
        # read-only core identity view (window.StudioCoreView): all three
        # are classic-script IIFEs that keep their first instance when
        # loaded again and only define globals - nothing is auto-invoked.
        # The shared group gate follows: the picker and the diagnostics
        # below reach the panel only through window.StudioGroupGate over the
        # read-only Studio bridge. The group sources checkbox list helper
        # (window.StudioGroupSources.options) follows right after the gate,
        # and the policy scope pure-function library
        # (window.StudioPolicyScope) follows the sources helper. The rules
        # editor pure-function library (window.StudioRulesEditor) follows
        # the scope library - its save reference guard throws on the
        # StudioPolicyScope.candidate gate, so the gate must load first -
        # and precedes the runtime proxy API layer, node picker and
        # diagnostics panel that also ride at the top of studio.js: index.html
        # keeps its single script tag, and the presence of
        # window.createStudioProxies is what switches renderGroups to the
        # compact runtime cards. The node filter library
        # (window.StudioNodeFilter) sits after the app-network layer and
        # ahead of the runtime proxy layer: the picker below compiles its
        # search box query through it (pipe-separated multi-word, emoji,
        # anchored regex with a literal fallback for invalid patterns),
        # so it must be defined before studio-group-picker.js evaluates.
        text = (CORE_PINS_JS +
                Path('src/webui/core-catalog.js').read_text() + '\n' +
                Path('src/webui/core-view.js').read_text() + '\n' +
                Path('src/webui/service-state.js').read_text() + '\n' +
                Path('src/webui/core-workflow.js').read_text() + '\n' +
                Path('src/webui/core-actions.js').read_text() + '\n' +
                Path('src/webui/group-gate.js').read_text() + '\n' +
                Path('src/webui/group-sources.js').read_text() + '\n' +
                Path('src/webui/policy-scope.js').read_text() + '\n' +
                Path('src/webui/rules-editor.js').read_text() + '\n' +
                Path('src/webui/app-network.js').read_text() + '\n' +
                Path('src/webui/node-filter.js').read_text() + '\n' +
                Path('studio-proxies.js').read_text() + '\n' +
                Path('studio-group-picker.js').read_text() + '\n' +
                Path('studio-diagnostics.js').read_text() + '\n' + text)
    if p.name == 'build-yq.sh':
        check = '"$SCRIPT_DIR/validate-yq.sh" "$candidate" "$YQ" || exit 1'
        if text.count(check) != 1: raise ValueError('unexpected config validation step')
        modes = Path('studio-modes.sh').read_text()
        # Official Studio DNS/RTC policy: hash-guarded, runs before config validation.
        trial = Path('studio-dns-trial.sh').read_text()
        for key in ('dns', 'route'):
            trial = trial.replace(f'@{key.upper()}_HASH@', sha(files[f'builtin/{key}.json']))
        modes += '\n' + trial
        # Network policy layer: after modes/trial (their index-based shape
        # checks must run on the untouched ruleset), before validation.
        network = Path('studio-network.sh').read_text()
        for key in ('dns', 'route'):
            network = network.replace(f'@{key.upper()}_HASH@', sha(files[f'builtin/{key}.json']))
        modes += '\n' + network
        text = text.replace(check, modes + '\n' + check)
    if p.name == 'install-full-data.sh':
        anchor = '    exec 7<&-'
        if text.count(anchor) != 1: raise ValueError('unexpected Studio preference migration anchor')
        preference = r'''    # Studio autostart preference migration: begin
    [ ! -e "$stage/studio-autostart" ] && [ ! -L "$stage/studio-autostart" ] || fail 'Cannot migrate Studio autostart preference.'
    if [ -e "$base/studio-autostart" ] || [ -L "$base/studio-autostart" ]; then
        [ ! -L "$base/studio-autostart" ] && [ -f "$base/studio-autostart" ] || fail 'Cannot migrate Studio autostart preference.'
        printf '1\n' | /system/bin/cmp -s - "$base/studio-autostart" || fail 'Cannot migrate Studio autostart preference.'
        printf '1\n' > "$stage/studio-autostart" || fail 'Cannot migrate Studio autostart preference.'
        chmod 600 "$stage/studio-autostart" || fail 'Cannot migrate Studio autostart preference.'
    fi
    # Studio autostart preference migration: end
'''
        text = text.replace(anchor, preference + anchor)
        text = text.replace('    for dir in bin board defaults geo; do', '''    board_hash() { sha256sum "$stage/board/$1" 2>/dev/null | cut -d ' ' -f1; }
    case "$(board_hash index.html):$(board_hash sw.js)" in
        ccb57224409f90baaf5c1b42f9d834f8cfd415f52b6a8e80b21a4d243e840e57:b048314e31d9ceb8ab213a1066bcb00b1b27db6f7093b98138e2b8a6071594df)
            old=index-DKgg5UgL.js; digest=b75b844a28663c6a2889e58617930e04247870da5c07d11181d1f55f22cc2155 ;;
        a54fa77a81746c6dc537146c37e3a21523c6a1a22b2b0ca194bff2c6936611d2:f8459a7827a15e84350384adb7c9b240742eea28fb794960b6799aa5251279b8)
            old=index-studio081.js; digest=c3779d0b094fb954a2463cb143e97e42aa2492231fe58538f7287ab1c3d53a9e ;;
        278e3690a43ff0b8f140ed1843d233f41dac658ceec6ca27c2a5bdf3ef51889e:770d921d66969ae5720f4425df7d7f11b687988c58f32f83893f86f2307116ca)
            old=index-studio082.js; digest=3120716e445c4b9e55311260d5492ba31929cff2169118ba518f28082dc46520 ;;
        *) old= ;;
    esac
    if [ -n "$old" ] && [ "$(board_hash assets/$old)" = "$digest" ]; then
        cp "$payload/board/assets/"*studio101.js "$stage/board/assets/"
        cp "$payload/board/index.html" "$payload/board/sw.js" "$stage/board/"
    fi
    for dir in bin board defaults geo; do''')
        seed = 'BASE="$stage" seed_builtin "$stage/config" || fail \'Cannot initialize user template.\''
        if text.count(seed) != 1: raise ValueError('unexpected installer seed step')
        # The built-in core snapshot is staged from the pinned payload binary
        # before the upgrade call, i.e. after the stage tree is permission
        # fixed. The pin comes from the one strictly validated studio-core.sh
        # extraction above (CORE_PINS), so the installer snapshot and the
        # WebUI core pins can never disagree about the built-in channel.
        # Both sides of
        # the copy - the payload tree and the staging bin directory - must be
        # real non-linked directories, so the source is never read through a
        # link. Any refusal aborts the whole installation (the journal is
        # discarded); only the staging root is ever written, never
        # stage/bin/sing-box, the saved previous core, or user configuration.
        pin = CORE_PINS['builtin']['sha256']
        snapshot = '''# Studio built-in core snapshot: begin (pin from scripts/studio-core.sh)
[ -d "$stage/bin" ] && [ ! -L "$stage/bin" ] || fail 'Unsafe staging bin directory.'
[ -d "$payload" ] && [ ! -L "$payload" ] && [ -d "$payload/bin" ] && [ ! -L "$payload/bin" ] || fail 'Unsafe built-in payload path.'
[ -f "$payload/bin/sing-box" ] && [ ! -L "$payload/bin/sing-box" ] || fail 'Unsafe built-in core source.'
[ "$(sha256sum "$payload/bin/sing-box" | cut -d ' ' -f1)" = '%s' ] || fail 'Built-in core hash mismatch.'
if [ -e "$stage/bin/.studio-builtin" ] || [ -L "$stage/bin/.studio-builtin" ]; then
    [ -f "$stage/bin/.studio-builtin" ] && [ ! -L "$stage/bin/.studio-builtin" ] || fail 'Unsafe built-in core target.'
fi
studio_builtin_tmp=$(mktemp "$stage/bin/.studio-builtin.XXXXXXXX")
cp "$payload/bin/sing-box" "$studio_builtin_tmp"
chmod 600 "$studio_builtin_tmp"
[ "$(sha256sum "$studio_builtin_tmp" | cut -d ' ' -f1)" = '%s' ] || fail 'Built-in snapshot hash mismatch.'
mv -f "$studio_builtin_tmp" "$stage/bin/.studio-builtin"
# Studio built-in core snapshot: end
''' % (pin, pin)
        text = text.replace(seed, snapshot + '/system/bin/sh "$mod/scripts/studio-upgrade.sh" "$stage"\n' + seed + '''
if [ ! -e "$base" ] && [ ! -f "$live/module.prop" ]; then
    cp "$mod/initial/policy.json" "$mod/initial/home-network.json" "$stage/config/subscriptions/template/"
fi''')
        text = re.sub(r'^    .*scripts/migrate-.*\n','',text,flags=re.M).replace('the private snapshot','empty Studio templates')
    if p.name == 'README.txt':
        text = f'SH Sing-box Studio {VERSION} · arm64 KernelSU\n订阅中添加远程来源或导入本地节点，保存应用后从总览手动启动。回家预置默认停用，请先在分组页选择来源并启用，再到回家路由填写网段。\n'
    if p.name == 'home.js':
        # The home routes pure-function library (window.StudioHomeRoutes)
        # rides ahead of the presets line and the page's own text: the page
        # reaches it only through the global, and the classic-script IIFE
        # keeps its first instance if a bare-source page loads it again.
        text = (Path('src/webui/home-routes.js').read_text() + '\n' +
                'window.studioPresets = ' + json.dumps(presets, ensure_ascii=False) + ';\n' + text)
    if p.name == 'service-control.sh':
        anchor = """                case "${api%:*}" in
                    localhost|127.0.0.1|0.0.0.0|'[::]'|'[::1]'|'')
                        port=${api##*:}
                        case "$port" in ''|*[!0-9]*|??????*) ;; *) printf ' panel=%s' "$port" ;; esac ;;
                esac"""
        if text.count(anchor) != 1: raise ValueError('unexpected panel state fields')
        # Studio traffic mode: a boolean only, the secret itself never leaves the config.
        text = text.replace(anchor, anchor + """
                # Studio traffic mode: a boolean only, the secret itself never leaves the config.
                secret_len=$("$BASE/bin/yq" -p=json -r '(.experimental.clash_api.secret // "") | length' "$R/config.json" 2>/dev/null)
                case "$secret_len" in
                    ''|*[!0-9]*|0) ;;
                    *) printf ' secret=1' ;;
                esac""")
    if p.name == 'whitelist.js':
        # The layout drives the legacy panel adapter.
        # The logs view controller (window.StudioLogsView) and the history
        # view controller (window.StudioHistoryView) ride at the top of the
        # page's own text, ahead of the studio-link/studio-traffic wiring
        # block below: both are classic-script IIFEs that keep their first
        # instance, so their ride order is free, and the anchors below stay
        # anchored in the page's own text either way.
        text = (Path('src/webui/layout.js').read_text() + '\n' +
                Path('src/webui/logs-view.js').read_text() + '\n' +
                Path('src/webui/history-view.js').read_text() + '\n' + text)
        for anchor, replacement in [
            ('  function syncSwitch() {', Path('studio-link.js').read_text() + Path('studio-traffic.js').read_text() + '''
  let trafficTick = () => {};
  try {
    trafficTick = window.createStudioTraffic({rootExec, scripts, state:() => serviceState, page:() => page, hidden:() => document.hidden, panel:() => trafficPanel}).tick;
    document.addEventListener('visibilitychange', trafficTick);
  } catch (_) {}
  function syncSwitch() {
    linkControls();
    trafficTick();'''),
            ('      page = id;', '      page = id;\n      trafficTick();'),
            ('    syncSwitch();\n  }\n  $(\'refresh-status\')', '    syncSwitch();\n    updateLink();\n  }\n  $(\'refresh-status\')'),
            # Runtime node picker wiring: the picker lives at the top of
            # studio.js; this snippet connects it to the page state.
            ('  const events={try_user:', Path('studio-group-wiring.js').read_text() + '\n  const events={try_user:'),
            # Page switches tick after renderGroups - also when leaving groups.
            ("      if (page === 'groups') studio.renderGroups();",
             "      if (page === 'groups') studio.renderGroups();\n      groupTick();"),
            # Busy changes tick so the picker invalidates and reloads on time.
            ('''    for (const row of rows.values()) row.input.disabled = value;
    updateControls();
    syncShared();
  }''', '''    for (const row of rows.values()) row.input.disabled = value;
    updateControls();
    syncShared();
    groupTick();
  }''')]:
            if text.count(anchor) != 1: raise ValueError('unexpected overview controller')
            text = text.replace(anchor, replacement)
    if p.name == 'index.html':
        # Overview layout targets the built DOM, not the source template:
        # core service -> runtime status (fallback hint right under #runtime)
        # -> live rate -> AI egress link -> shared
        # networking. Each widget injects as a whole .ovs section at its own
        # anchor, and every anchor is checked for uniqueness.
        anchor = '      <!-- studio-traffic -->'
        if text.count(anchor) != 1: raise ValueError('unexpected overview traffic slot')
        text = text.replace(anchor, Path('studio-traffic.html').read_text().rstrip())
        anchor = '      <div class="ovs"><label class="master">热点与 USB 共享代理'
        if text.count(anchor) != 1: raise ValueError('unexpected overview layout')
        text = text.replace(anchor, Path('studio-link.html').read_text().rstrip() + '\n' + anchor)
        text = text.replace('<footer>SH SING-BOX ', '<footer>Sing Box ')
        text = text.replace('POLICY STUDIO &nbsp; · &nbsp; ', f'POLICY STUDIO {CODENAME} &nbsp; · &nbsp; ')
        text, count = re.subn(r'(<footer>[^<]*POLICY STUDIO[^<]*?· &nbsp; )[^<]+(?=</footer>)', rf'\g<1>v{VERSION}', text)
        if count != 1: raise ValueError('unexpected Studio footer')
        # Custom groups now sit below the built-in list in the source page;
        # the build only rewrites the built-in list title - the builtins
        # guidance itself lives in the groups help root.
        text = text.replace('内置出站 · 只读','内置策略组')
        # Runtime node picker chrome: the refresh button and status line sit
        # at the top of the groups panel - located by the panel's own start
        # tag - and the collapsed runtime diagnostics follow right after
        # the bar. The panel's short Compatible warning stays in place;
        # the full risk and startup logic live in help-groups.
        anchor = '    <section id="groups-panel" class="card" hidden>'
        warning = '      <p class="notice">无匹配节点时 Compatible 兼容直连，流量不经代理。</p>'
        if text.count(anchor) != 1: raise ValueError('unexpected groups panel')
        if text.count(warning) != 1: raise ValueError('unexpected groups panel warning')
        text = text.replace(anchor, anchor + '\n      <div class="proxy-bar"><button id="proxy-refresh" type="button">刷新运行节点</button><p id="proxy-status" role="status"></p></div>\n' + Path('studio-diag.html').read_text().rstrip())
    if p.parent.name == 'webroot':
        for original, revised in studio_copy.get(p.name, {}).items():
            if original not in text:
                raise ValueError(f'outdated Studio label in {p.name}: {original}')
            text = text.replace(original, revised)
        if p.name == 'index.html':
            start = text.index('    <details class="help" id="overview-help">')
            end = text.index('  </main>', start)
            help_html = Path('studio-help.html').read_text()
            if set(re.findall(r'id="([^"]+)"', text[start:end])) - set(re.findall(r'id="([^"]+)"', help_html)):
                raise ValueError('missing Studio help controls')
            text = text[:start] + help_html.rstrip() + '\n' + text[end:]
    return text.encode()


files['scripts/studio-link.sh'] = Path('studio-link.sh').read_bytes()
files['scripts/studio-traffic.sh'] = Path('studio-traffic.sh').read_bytes()
files['scripts/studio-proxies.sh'] = Path('studio-proxies.sh').read_bytes()
files['scripts/studio-upgrade.sh'] = Path('studio-upgrade.sh').read_bytes()
files['scripts/studio-core.sh'] = Path('studio-core.sh').read_bytes()
files['scripts/studio-core-service.sh'] = Path('studio-core-service.sh').read_bytes()
files['scripts/studio-core-transaction.sh'] = Path('studio-core-transaction.sh').read_bytes()
for folder in ('test-module-src','full-module-src'):
    for name in subprocess.check_output(['git','ls-files',folder],text=True).splitlines():
        p = Path(name)
        key = p.relative_to(folder).as_posix()
        if key.startswith(('scripts/migrate-', 'scripts/upgrade-data')): continue
        if key.startswith(('scripts/','webroot/')) or key in ('customize.sh','hotinstall.sh','service.sh','watcher.sh','skip_mount','module.prop','README.txt'):
            files[key] = render(p)
# The Studio CLI ships as scripts/studio: build/build-cli.py compiles it
# offline (android/arm64 cross-build, never executed by this builder) into a
# temporary directory that is always cleaned up; the fresh binary is packed
# only under a key no module source already claimed, and before FILES.sha256.
if 'scripts/studio' in files:
    raise FileExistsError('scripts/studio already packed: refusing to overwrite')
with tempfile.TemporaryDirectory() as cli_dir:
    cli_out = Path(cli_dir) / 'studio'
    subprocess.run([sys.executable, '-B', os.fspath(ROOT / 'build' / 'build-cli.py'),
                    '--out', os.fspath(cli_out)], check=True)
    files['scripts/studio'] = cli_out.read_bytes()
# Pinned static assets ship in assets/ (bin, board, geo); every file is
# still hash-checked against studio-assets.json before it enters the release.
for key, digest in json.loads(Path('studio-assets.json').read_text()).items():
    path = Path('assets') / key
    data = path.read_bytes()
    if sha(data) != digest: raise ValueError(key)
    files['payload/'+key] = data
# Pin the board input above. Refresh both browser and service worker cache keys.
asset = 'index-DKgg5UgL.js'
updated = 'index-studio101.js'
js = files.pop('payload/board/assets/'+asset)
needle = b'if(jC!==e)return;let r=t.GLOBAL'
if js.count(needle) != 1: raise ValueError('unexpected board revision')
patch = Path('studio-board.js').read_bytes()
# Version lazy imports too: both chunks import the main module back.
for key in list(files):
    if key.startswith('payload/board/assets/') and key.endswith('.js') and asset.encode() in files[key]:
        new = key[:-3] + '-studio101.js'
        files[new] = files.pop(key).replace(asset.encode(), updated.encode())
        for target in ('payload/board/sw.js', 'payload/board/index.html'):
            files[target] = files[target].replace(Path(key).name.encode(), Path(new).name.encode())
        js = js.replace(Path(key).name.encode(), Path(new).name.encode())
click = b'NC=async(e,t)=>{'
if js.count(click) != 1: raise ValueError('unknown selection handler')
js = js.replace(click, click + 'if(t==="Policy Studio · 阻断")return;'.encode())
# The core's synthetic GLOBAL fallback is not the selector used by Studio.
display = b'if(Rh.value)return LS.value?.mode.toUpperCase()===`GLOBAL`?A9(qx(bp),!1):A9(Nx.value);'
if js.count(display) != 1: raise ValueError('unexpected mode display logic')
js = js.replace(display, Path('studio-mode-display.js').read_bytes() + display)
files['payload/board/assets/'+updated] = js.replace(needle,b'if(jC!==e)return;'+patch+b'let r=t.GLOBAL')
for name in ['payload/board/index.html','payload/board/sw.js']:
    files[name] = files[name].replace(asset.encode(),updated.encode()).replace(b'919f9c188aed59456f77ea70b2a9086f',b'studio101')
files['payload/board/sw.js'] += b"\nself.addEventListener('activate',e=>e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>Promise.all(cs.filter(c=>c.url.startsWith(self.registration.scope)).map(c=>c.navigate(c.url).catch(()=>{}))))));"
# The WebUI root bridge ships byte-exact from the refactored source tree
# (src/webui/root-bridge.js): packed only under a key no module source
# already claimed, and only loaded - never auto-invoked - by the head below.
if 'webroot/root-bridge.js' in files:
    raise FileExistsError('webroot/root-bridge.js already packed: refusing to overwrite')
files['webroot/root-bridge.js'] = (ROOT / 'src' / 'webui' / 'root-bridge.js').read_bytes()
# Inject the release version into the archive WebUI head and verify its local
# references: exactly one stylesheet plus six deferred scripts (the read-only
# root bridge first) must resolve to packed files (cache queries like ?v= are
# stripped first), the dynamic app-placeholder.svg fallback stays packed and
# referenced, the meta tags must not pre-exist (a double injection fails),
# and the values must match the module.prop this same build renders.
if not (isinstance(VERSION, str) and re.fullmatch(r'\d+\.\d+\.\d+', VERSION)):
    raise ValueError(f'bad release version: {VERSION!r}')
if not (isinstance(VERSION_CODE, int) and not isinstance(VERSION_CODE, bool) and VERSION_CODE > 0):
    raise ValueError(f'bad release versionCode: {VERSION_CODE!r}')
index = files['webroot/index.html'].decode()
for meta in ('studio-version', 'studio-version-code'):
    if f'name="{meta}"' in index: raise ValueError(f'duplicate meta injection: {meta}')
anchors = list(re.finditer(r'  <link rel="stylesheet" href="style\.css(?:\?[^"]*)?">', index))
if len(anchors) != 1: raise ValueError('unexpected index head stylesheet')
metas = f'  <meta name="studio-version" content="{VERSION}">\n' \
        f'  <meta name="studio-version-code" content="{VERSION_CODE}">\n'
index = index[:anchors[0].start()] + metas + index[anchors[0].start():]
# The root bridge is the first deferred script, ahead of whitelist-core.js:
# inserted at the uniquely counted existing first tag, so the order check
# below is what proves the injection happened exactly once.
anchor = '  <script defer src="whitelist-core.js"></script>'
if index.count(anchor) != 1: raise ValueError('unexpected head first script')
index = index.replace(anchor, '  <script defer src="root-bridge.js"></script>\n' + anchor)
styles = [r.split('?')[0] for r in re.findall(r'<link rel="stylesheet" href="([^"]+)"', index)]
scripts = [r.split('?')[0] for r in re.findall(r'<script defer src="([^"]+)"></script>', index)]
if styles != ['style.css']: raise ValueError(f'unexpected head stylesheets: {styles}')
if scripts != ['root-bridge.js', 'whitelist-core.js', 'home.js', 'studio.js', 'subscriptions.js', 'whitelist.js']:
    raise ValueError(f'unexpected head scripts: {scripts}')
for ref in styles + scripts:
    if f'webroot/{ref}' not in files: raise ValueError(f'head reference not packed: {ref}')
if 'webroot/app-placeholder.svg' not in files: raise ValueError('app-placeholder.svg missing from webroot')
if b'app-placeholder.svg' not in files['webroot/whitelist.js']: raise ValueError('app-placeholder.svg no longer referenced')
if f'version={VERSION}\nversionCode={VERSION_CODE}\n' not in files['module.prop'].decode():
    raise ValueError('module.prop version mismatch')
files['webroot/index.html'] = index.encode()
# Cache-busting keys for the local references: each head reference and the
# dynamic app-placeholder.svg fallback in whitelist.js gets
# ?v=<VERSION_CODE>-<first 12 hex of the referenced file's own sha256>. The
# SVG references are rewritten first so the whitelist.js key below covers
# them; a reference that already carries a query fails the build. File
# names stay untouched, and remote URLs, ksu:// icons and the third-party
# panel are never rewritten. The loop runs over the strictly validated
# styles+scripts closure above, so no second list is maintained here.
svg_name = 'app-placeholder.svg'
wl = files['webroot/whitelist.js'].decode()
if f'{svg_name}?' in wl: raise ValueError(f'{svg_name} already carries a query')
if wl.count(svg_name) != 3: raise ValueError(f'unexpected {svg_name} reference count')
svg_key = f'{VERSION_CODE}-{sha(files["webroot/" + svg_name])[:12]}'
wl = wl.replace(svg_name, f'{svg_name}?v={svg_key}')
files['webroot/whitelist.js'] = wl.encode()
index = files['webroot/index.html'].decode()
for name in styles + scripts:
    if f'{name}?' in index: raise ValueError(f'head reference already carries a query: {name}')
    if index.count(f'{name}"') != 1: raise ValueError(f'unexpected head reference: {name}')
    key = f'{VERSION_CODE}-{sha(files["webroot/" + name])[:12]}'
    index = index.replace(f'{name}"', f'{name}?v={key}"')
files['webroot/index.html'] = index.encode()
if re.search(r'''<meta\b[^>]*\bname\s*=\s*["']studio-build-id["']''', index, re.I):
    raise ValueError('studio-build-id already present')
module_prop = files['module.prop'].decode()
if re.search(r'(?m)^studioBuildId=', module_prop):
    raise ValueError('studioBuildId already present')
if not module_prop.endswith('\n'):
    raise ValueError('module.prop must end with LF')
build_manifest = ''.join(f'{sha(v)}  {k}\n' for k,v in sorted(files.items()) if k != 'FILES.sha256')
build_id = sha(build_manifest.encode())
build_anchor = f'  <meta name="studio-version-code" content="{VERSION_CODE}">\n'
if index.count(build_anchor) != 1:
    raise ValueError('unexpected build identity meta anchor')
index = index.replace(build_anchor, build_anchor + f'  <meta name="studio-build-id" content="{build_id}">\n')
files['webroot/index.html'] = index.encode()
files['module.prop'] = (module_prop + f'studioBuildId={build_id}\n').encode()
files['FILES.sha256'] = ''.join(f'{sha(v)}  {k}\n' for k,v in sorted(files.items())).encode()
tmp = out.with_suffix('.zip.tmp')
with zipfile.ZipFile(tmp,'w',zipfile.ZIP_DEFLATED,compresslevel=3) as z:
    for k,v in sorted(files.items()):
        info = zipfile.ZipInfo(k)
        if k == 'scripts/studio':
            # The only entry with explicit mode bits: Unix regular file 0755,
            # because unzip paths (managers) ignore the umask-driven archive
            # default; every other entry stays exactly as before.
            info.external_attr = 0o100755 << 16
        z.writestr(info,v,compress_type=zipfile.ZIP_DEFLATED,compresslevel=3)
with zipfile.ZipFile(tmp) as z:
    if any(z.read(k)!=v for k,v in files.items()): raise ValueError('archive mismatch')
tmp.replace(out)
record = f'{sha(out.read_bytes())}  {out.name}\n'
out.with_suffix('.zip.sha256').write_text(record)
print(record)

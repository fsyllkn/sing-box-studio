"""Studio release: no device access; templates and pinned assets ship in this repository."""
import hashlib, json, os, re, subprocess, zipfile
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
        text = 'window.studioSelectors = true;\n' + text
    if p.name == 'studio.js':
        # Runtime proxy API layer, node picker and diagnostics panel ride at
        # the top of studio.js: index.html keeps its single script tag, and
        # the presence of window.createStudioProxies is what switches
        # renderGroups to the compact runtime cards.
        text = (Path('studio-proxies.js').read_text() + '\n' +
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
        text = text.replace(seed, '/system/bin/sh "$mod/scripts/studio-upgrade.sh" "$stage"\n' + seed + '''
if [ ! -e "$base" ] && [ ! -f "$live/module.prop" ]; then
    cp "$mod/initial/policy.json" "$mod/initial/home-network.json" "$stage/config/subscriptions/template/"
fi''')
        text = re.sub(r'^    .*scripts/migrate-.*\n','',text,flags=re.M).replace('the private snapshot','empty Studio templates')
    if p.name == 'README.txt':
        text = f'SH Sing-box Studio {VERSION} · arm64 KernelSU\n订阅中添加远程来源或导入本地节点，保存应用后从总览手动启动。回家预置默认停用，请先在分组页选择来源并启用，再到回家路由填写网段。\n'
    if p.name == 'home.js':
        text = 'window.studioPresets = ' + json.dumps(presets, ensure_ascii=False) + ';\n' + text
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
        # -> live rate -> global IP policy -> AI egress link -> shared
        # networking. Each widget injects as a whole .ovs section at its own
        # anchor, and every anchor is checked for uniqueness.
        anchor = '      <div class="ovs">\n        <div class="toolbar"><h2>全局 IP 策略</h2>'
        if text.count(anchor) != 1: raise ValueError('unexpected overview traffic slot')
        text = text.replace(anchor, Path('studio-traffic.html').read_text().rstrip() + '\n' + anchor)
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
for folder in ('test-module-src','full-module-src'):
    for name in subprocess.check_output(['git','ls-files',folder],text=True).splitlines():
        p = Path(name)
        key = p.relative_to(folder).as_posix()
        if key.startswith(('scripts/migrate-', 'scripts/upgrade-data')): continue
        if key.startswith(('scripts/','webroot/')) or key in ('customize.sh','hotinstall.sh','service.sh','watcher.sh','skip_mount','module.prop','README.txt'):
            files[key] = render(p)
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
# Inject the release version into the archive WebUI head and verify its local
# references: exactly one stylesheet plus five deferred scripts must resolve
# to packed files (cache queries like ?v= are stripped first), the dynamic
# app-placeholder.svg fallback stays packed and referenced, the meta tags
# must not pre-exist (a double injection fails), and the values must match
# the module.prop this same build renders.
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
styles = [r.split('?')[0] for r in re.findall(r'<link rel="stylesheet" href="([^"]+)"', index)]
scripts = [r.split('?')[0] for r in re.findall(r'<script defer src="([^"]+)"></script>', index)]
if styles != ['style.css']: raise ValueError(f'unexpected head stylesheets: {styles}')
if scripts != ['whitelist-core.js', 'home.js', 'studio.js', 'subscriptions.js', 'whitelist.js']:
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
# panel are never rewritten.
svg_name = 'app-placeholder.svg'
wl = files['webroot/whitelist.js'].decode()
if f'{svg_name}?' in wl: raise ValueError(f'{svg_name} already carries a query')
if wl.count(svg_name) != 3: raise ValueError(f'unexpected {svg_name} reference count')
svg_key = f'{VERSION_CODE}-{sha(files["webroot/" + svg_name])[:12]}'
wl = wl.replace(svg_name, f'{svg_name}?v={svg_key}')
files['webroot/whitelist.js'] = wl.encode()
index = files['webroot/index.html'].decode()
for name in ('style.css', 'whitelist-core.js', 'home.js', 'studio.js', 'subscriptions.js', 'whitelist.js'):
    if f'{name}?' in index: raise ValueError(f'head reference already carries a query: {name}')
    if index.count(f'{name}"') != 1: raise ValueError(f'unexpected head reference: {name}')
    key = f'{VERSION_CODE}-{sha(files["webroot/" + name])[:12]}'
    index = index.replace(f'{name}"', f'{name}?v={key}"')
files['webroot/index.html'] = index.encode()
files['FILES.sha256'] = ''.join(f'{sha(v)}  {k}\n' for k,v in sorted(files.items())).encode()
tmp = out.with_suffix('.zip.tmp')
with zipfile.ZipFile(tmp,'w',zipfile.ZIP_DEFLATED,compresslevel=3) as z:
    for k,v in sorted(files.items()): z.writestr(zipfile.ZipInfo(k),v,compress_type=zipfile.ZIP_DEFLATED,compresslevel=3)
with zipfile.ZipFile(tmp) as z:
    if any(z.read(k)!=v for k,v in files.items()): raise ValueError('archive mismatch')
tmp.replace(out)
record = f'{sha(out.read_bytes())}  {out.name}\n'
out.with_suffix('.zip.sha256').write_text(record)
print(record)

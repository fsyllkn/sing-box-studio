'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');
const core = require('../test-module-src/webroot/whitelist-core.js');
const webroot = path.join(__dirname, '../test-module-src/webroot');
const revision = 'a'.repeat(64), nextRevision = 'b'.repeat(64);

function fixture({ bridge = 'modern', packages = ['com.example.keep', 'org.missing.app'], legacyApps = [], rules = [], routes = {template:{rules:[]},state:'unavailable'}, failRead = false, failHomeRead = false, failHomeReadAfter = Infinity, failSave = false, failCheck = false, empty = false, homeRoutes = [], homeEnabled = true, homeOutbounds = ['direct'], traffic = false, network = null } = {}) {
  // Mirrors build-studio.py: the traffic and link widgets only exist in the
  // rendered module, injected into whitelist.js and index.html at build time.
  const trafficWiring = source => {
    for (const [anchor, replacement] of [
      ['  function syncSwitch() {', fs.readFileSync(path.join(__dirname, '../studio-link.js'), 'utf8') +
        fs.readFileSync(path.join(__dirname, '../studio-traffic.js'), 'utf8') + `
  let trafficTick = () => {};
  try {
    trafficTick = window.createStudioTraffic({rootExec, scripts, state:() => serviceState, page:() => page, hidden:() => document.hidden, panel:() => trafficPanel}).tick;
    document.addEventListener('visibilitychange', trafficTick);
  } catch (_) {}
  function syncSwitch() {
    linkControls();
    trafficTick();`],
      ['      page = id;', '      page = id;\n      trafficTick();'],
      ["    syncSwitch();\n  }\n  $('refresh-status')", "    syncSwitch();\n    updateLink();\n  }\n  $('refresh-status')"]]) {
      assert.equal(source.split(anchor).length - 1, 1, `unexpected anchor drift: ${JSON.stringify(anchor)}`);
      source = source.replace(anchor, replacement);
    }
    return source;
  };
  let html = fs.readFileSync(path.join(webroot, 'index.html'), 'utf8');
  if (traffic) {
    const before = html;
    // Mirrors the build: the live-rate section lands at its own slot, the AI egress section right before the shared one -
    // after runtime status and the fallback hint.
    const trafficSlot = '      <!-- studio-traffic -->';
    const sharedSlot = '      <div class="ovs"><label class="master">热点与 USB 共享代理';
    for (const slot of [trafficSlot, sharedSlot]) assert.equal(html.split(slot).length - 1, 1, `anchor drift: ${JSON.stringify(slot)}`);
    html = html.replace(trafficSlot, fs.readFileSync(path.join(__dirname, '../studio-traffic.html'), 'utf8').trimEnd());
    html = html.replace(sharedSlot, fs.readFileSync(path.join(__dirname, '../studio-link.html'), 'utf8').trimEnd() + '\n' + sharedSlot);
    assert.notEqual(html, before);
  }
  if (arguments[0]?.diag) {
    // Mirrors the build: the runtime diagnostics panel rides in the body,
    // carrying the version and last-install header lines.
    html = html.replace('</body>', '      ' +
      fs.readFileSync(path.join(__dirname, '../studio-diag.html'), 'utf8').trimEnd() + '\n    </body>');
    assert.ok(html.includes('id="diag-version"'));
  }
  const window = new Window({settings:{disableJavaScriptFileLoading:true,disableCSSFileLoading:true}});
  const trafficSockets = [];
  if (traffic) window.WebSocket = class {  // the page must talk to this fake socket only
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; trafficSockets.push(this); }
    send(data) { this.sent.push(String(data)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; if (this.onclose) this.onclose({code: 1000}); }
    open() { if (this.readyState !== 0) return; this.readyState = 1; if (this.onopen) this.onopen({}); }
    message(data) { if (this.readyState !== 1) return; if (this.onmessage) this.onmessage({data: typeof data === 'string' ? data : JSON.stringify(data)}); }
  };
  window.studioPresets = [{group:{name:'Home LAN',type:'selector',enabled:false,sources:[],interrupt_exist_connections:true,
    filter:{mode:'keyword',match:'any',include:['home'],exclude:[],ignore_case:true}},
    route:{name:'家庭局域网',enabled:false,outbound:'Home LAN',ip_cidr:[],direct_wifi_ssid:[]}}];
  const document = window.document;
  document.body.innerHTML = html.split('<body>')[1].split('</body>')[0];
  // The version check only runs when the build stamped the head meta, so
  // tests opt in by planting the two meta tags the release carries;
  // versionHead plants raw head HTML for malformed or duplicated metas.
  if (arguments[0]?.versionMeta)
    document.head.innerHTML = `<meta name="studio-version" content="${arguments[0].versionMeta.version}">` +
      `<meta name="studio-version-code" content="${arguments[0].versionMeta.code}">`;
  else if (arguments[0]?.versionHead) document.head.innerHTML = arguments[0].versionHead;
  if (arguments[0]?.buildMeta !== undefined) {
    const tag = document.createElement('meta');
    tag.name = 'studio-build-id'; tag.content = arguments[0].buildMeta;
    document.head.append(tag);
  }
  const elements = new Proxy({}, {get:(_,id) => document.getElementById(id)});
  Object.defineProperty(elements['app-scroll'],'clientHeight',{value:348});
  window.HTMLElement.prototype.fire = async function (event) {
    this.dispatchEvent(new window.Event(event));
    await loaded({elements});
    // Raw log reads settle independently of the summary and policy controls.
    if (['logs-tab','logs-kind','logs-refresh'].includes(this.id) && !calls.rawHang) {
      const raw=elements['logs-raw'];
      for (let i=0; i<300 && raw.textContent==='正在读取原文…'; i++)
        await new Promise(resolve=>setTimeout(resolve,2));
      assert.notEqual(raw.textContent,'正在读取原文…');
    }
    // The subscriptions entry read settles a microtask hop behind this
    // await (the shared reader wraps the rpc in an extra async layer), so
    // bounded-wait for the reading notice to clear instead of asserting
    // against a half-settled page: same 2ms x 300 budget as loaded, and an
    // explicit failure when the read never settles. No blind fixed sleeps.
    if (event === 'click' && this.id === 'subscriptions-tab') {
      for (let i = 0; i < 300; i++) {
        if (elements['sub-message'].textContent !== '正在读取配置…') break;
        await new Promise(resolve => setTimeout(resolve, 2));
      }
      assert.notEqual(elements['sub-message'].textContent, '正在读取配置…', 'subscriptions entry read never settled');
    }
  };
  const commands = [], saves = [], checks = [], confirmations = [];
  const f0 = arguments[0] || {};
  const pendingUpdates = [];
  const mirrors = new Map();
  // One-shot parking for the first subscriptions.sh 'read' 'custom' reply
  // (enabled by hangFirstSubRead): the mock captures the output computed at
  // that very moment plus the bridge callback, and the test later releases
  // it exactly once - with the captured success, or with a failure whose
  // stderr carries a sensitive sentinel that must never reach the page.
  const firstSubRead = { captured: null, released: false,
    release(ok) {
      if (this.released) throw new Error('the parked subscriptions read was already released');
      if (!this.captured) throw new Error('no subscriptions read was parked');
      this.released = true;
      if (ok) this.captured.callback(0, this.captured.output, '');
      else this.captured.callback(1, '', 'Synthetic stale read failure · SENTINEL://user:token@secret.example');
    } };
  const policy = {version:1,enabled:true,groups:[],apps:legacyApps,rules};
  if (network) policy.network = network;
  const saved = new Map();
  const catalog = {providers:[{tag:'self',enabled:true}],groups:[{tag:'direct',type:'direct',sources:[]},{tag:'主组',type:'selector',sources:['self'],include:'东京'}],ruleSets:['demo']};
  if (arguments[0]?.studio) {
    catalog.groups.push({tag:'🤖AI',type:'selector',sources:'all'});
    catalog.builtins=[{tag:'🤖AI',mode:'keyword',sources:'all',include:[],exclude:['HK'],ignore_case:true,interrupt_exist_connections:true}];
  }
  let allowConfirm = true;
  let homeReads = 0;
  const frames = [], calls = { list: 0, service:'on', failService:false };
  // The autostart read failure flag rides the mutable calls record (seeded
  // from the fixture option) so a test can flip it off between reads.
  if (f0.failAutostartRead) calls.failAutostartRead = true;
  window.requestAnimationFrame = fn => frames.push(fn);
  const pm = {
    // f0.installed drives a fully synthetic device inventory (a real-world
    // load test can list hundreds of packages); the default stays the
    // classic three-entry fixture.
    listPackages(type) {
      calls.list++; assert.equal(type, 'all');
      return JSON.stringify(f0.installed ? [...new Set(f0.installed.map(a => a.packageName))]
        : ['com.example.keep', 'com.example.system', 'android']);
    },
    getPackagesInfo(names) {
      const wanted = JSON.parse(names);
      assert.ok(wanted.length <= 80);
      if (f0.installed) return JSON.stringify(f0.installed.filter(a => wanted.includes(a.packageName)));
      return JSON.stringify([
        { packageName: 'com.example.keep', appLabel: '<img src=x onerror=bad()>', isSystem: false, userId: 0 },
        { packageName: 'com.example.keep', appLabel: '<img src=x onerror=bad()>', isSystem: false, userId: 10 },
        { packageName: 'com.example.system', appLabel: '系统测试', isSystem: true, userId: 0 },
      ]);
    },
  };
  if (bridge !== 'none') {
    window.ksu = {
      exec(command, options, callback) {
        commands.push(command); assert.equal(options, '{}');
        if (command.includes('hot-install.status')) {
          // The one-shot hot-install record read: a plain read-only cat of
          // the status file the install scripts maintain.
          assert.equal(command, "/system/bin/cat '/data/adb/sh_singbox_test/runtime/hot-install.status'");
          calls.hotInstalls = (calls.hotInstalls || 0) + 1;
          const mode = f0.hotInstall;
          if (mode === 'fail') window[callback](1, '', 'Synthetic hot-install failure');
          else window[callback](0, mode || '', '');
          return;
        }
        const script = command.includes('shared-settings.sh') ? 'shared-settings' : command.includes('module.prop') ? 'module-prop' : command.includes('subscriptions.sh') ? 'subscriptions' : command.includes('service-control.sh') ? 'service-control' : command.includes('studio-link.sh') ? 'studio-link' : command.includes('studio-traffic.sh') ? 'studio-traffic' : command.includes("'list'") ? 'app-whitelist' : command.includes('home-settings.sh') ? 'home-settings' : command.includes('app-routes.sh') ? 'app-routes' : 'policy-settings';
        if (script === 'studio-link') {
          assert.equal(command, '/system/bin/sh /data/adb/modules/A_sh_singbox_copy_test/scripts/studio-link.sh read');
          calls.link = (calls.link || 0) + 1;
        } else if (script === 'studio-traffic') {
          assert.equal(command, '/system/bin/sh /data/adb/modules/A_sh_singbox_copy_test/scripts/studio-traffic.sh');
          calls.traffic = (calls.traffic || 0) + 1;
        } else if (script === 'module-prop') {
          // The observational version probe: one fixed read-only sed.
          assert.equal(command, '/system/bin/sh -c ' + core.shellQuote(
            "sed -n '/^version=/p;/^versionCode=/p" + (f0.buildMeta !== undefined || f0.versionHead?.includes('studio-build-id')
              ? ';/^studioBuildId=/p' : '') + "' " + core.shellQuote('/data/adb/modules/A_sh_singbox_copy_test/module.prop')));
          calls.versionReads = (calls.versionReads || 0) + 1;
          const prop = calls.versionProp !== undefined ? calls.versionProp : f0.versionProp;
          const fail = prop === 'fail';
          const text = fail ? '' : prop || '';
          const respond = () => window[callback](fail ? 1 : 0, text, fail ? 'Synthetic prop failure' : '');
          if (calls.hangVersion || f0.hangVersion) pendingUpdates.push(respond);
          else if (f0.versionDelay) setTimeout(respond, f0.versionDelay);
          else queueMicrotask(respond);
          return;
        } else assert.ok(command.startsWith(`/system/bin/sh '/data/adb/modules/A_sh_singbox_copy_test/scripts/${script}.sh' `));
        let errno = 0, output = '', error = '';
        const target = command.includes("'defaults'") ? 'defaults' : 'custom';
        const snapshot = saved.get(target) || {revision,packages:empty?[]:packages,policy};
        const request = /'(check|save|toggle|save-apps)'/.test(command) ? JSON.parse(Buffer.from(command.split("'").at(-2),'base64').toString()) : null;
        if (script === 'shared-settings') {
          assert.ok(command.includes(`'${request?'save':'read'}' '${target}'`));
          if (request) { assert.equal(request.revision,revision); calls.shared=request.enabled; }
          output=JSON.stringify({revision,enabled:!!calls.shared});
        } else if (script === 'subscriptions') {
          const arg = command.split("'").at(-2);
          if (command.includes("'mirror'") || command.includes("'set-mirror'")) {
            if (command.includes("'set-mirror'")) {
              calls.mirror=JSON.parse(Buffer.from(arg,'base64').toString());
              mirrors.set(target,calls.mirror.prefix);
            }
            output=JSON.stringify({revision,prefix:mirrors.get(target) || ''});
            if (command.includes("'mirror' 'custom'") && f0.hangMirror) {
              pendingUpdates.push(() => window[callback](0, output, '')); return;
            }
            if (command.includes("'set-mirror'") && f0.badMirrorReceipt) output=JSON.stringify({revision,prefix:''});
          }
          else if (/'(complete|install-full|toggle-full)'/.test(command)) {
            if (command.includes("'install-full'")) calls.full='active';
            if (command.includes("'toggle-full'")) calls.full=calls.full==='active'?'paused':'active';
            // Optional fault injection for the complete fallback read: the
            // parked failure only fires when a test arms it after the
            // fragment commit, so the fallback branch can fail on demand.
            if (command.includes("'complete'") && calls.failComplete) {
              errno = 1; error = 'Synthetic complete read failure · SENTINEL://user:token@secret.example';
            }
            else output=JSON.stringify({revision,status:calls.full || 'none'});
          }
          else if (command.includes("'begin'")) output='f'.repeat(32);
          else if (command.includes("'chunk'")) (calls.chunks ||= []).push(Buffer.from(arg,'base64'));
          else if (command.includes("'update'")) {
            calls.update=JSON.parse(Buffer.from(arg,'base64').toString());
            if (f0.updateMode === 'hang') { pendingUpdates.push(() => window[callback](0,'{}','')); return; }
            if (f0.updateMode === 'fail') { errno = 1; error = '更新失败：控制器鉴权失败。\n'; }
            if (f0.updateMode === 'forge') { errno = 1; error = 'WebUI 与模块版本不一致，已阻止修改订阅来源：伪造的 stderr 前缀。\n'; }
            if (f0.updateMode === 'raw') { errno = 1; error = 'curl: (7) Failed to connect to 127.0.0.1 port 9090: Connection refused\n'; }
            if (f0.updateMode === 'leak') { errno = 1; error = '更新失败：https://user:token@host.example/subscription。\n'; }
            else output = '{}';
          }
          else if (command.includes("'view'")) {
            calls.view=JSON.parse(Buffer.from(arg,'base64').toString());
            output=JSON.stringify({content:Buffer.from('中文节点\n</textarea><script>bad()</script>').toString('base64')});
          }
          else {
            if (command.includes("'read'")) {
              // Optional fault injection: once a fragment has been committed
              // (calls.fragment set), the subscriptions read fails with a
              // sensitive sentinel in the stderr that must never reach the
              // page - it only ever fires after the fragment already landed.
              if (f0.failSubReadAfterFragment && calls.fragment) {
                errno = 1; error = 'Synthetic post-fragment read failure · SENTINEL://user:token@secret.example';
              }
            }
            if (command.includes("'restore-builtin'")) calls.templateType='builtin';
            if (command.includes("'fragment'")) calls.fragment=JSON.parse(Buffer.from(arg,'base64').toString());
            if (command.includes("'add'")) calls.sub=JSON.parse(Buffer.from(arg,'base64').toString());
            if (command.includes("'delete'")) calls.sub=null;
            if (command.includes("'edit'")) calls.edit=JSON.parse(Buffer.from(arg,'base64').toString());
            if (command.includes("'bind'")) calls.bind=JSON.parse(Buffer.from(arg,'base64').toString());
            output=JSON.stringify({revision,templateType:calls.templateType||'modified',fragmentRevision:revision,complete:{revision,status:calls.full||"none"},groups:calls.bindings,mode:calls.mode || 'web',primary:calls.mode==='primary'?(calls.primary || [{tag:'原订阅',type:'remote'}]):[],items:(calls.items ?? (calls.sub?[{tag:calls.sub.tag,file:'a.txt',update_interval:calls.sub.interval}]:[]))});
          }
        }
        else if (script === 'home-settings') {
          const homeState = () => JSON.stringify({revision,settings:request?.settings || {version:2,enabled:homeEnabled,routes:homeRoutes},outbounds:homeOutbounds});
          if (command.includes("'check'")) output = JSON.stringify({warning:false});
          else if (command.includes("'read'")) {
            if (++homeReads > (failHomeRead ? 0 : failHomeReadAfter)) { errno = 1; error = 'Synthetic home read failure'; }
            else output = homeState();
          }
          else output = homeState();
        }
        else if (script === 'studio-link') output = JSON.stringify({revision:'c'.repeat(64),main:'🚀主代理',ai:'🤖AI',canSync:true,canRestore:false,linked:false});
        else if (script === 'studio-traffic') output = JSON.stringify({uploadTotal:1024,downloadTotal:2048});
        else if (script==='app-routes') output = JSON.stringify(routes);
        else if (command.includes("'catalog'")) output = JSON.stringify(catalog);
        else if (command.includes("'check'")) {
          checks.push(request); output = f0.checkWarning ? '{"warning":true}' : '{"warning":false}';
          if (failCheck || request.revision !== snapshot.revision) {errno=1;error='检查失败';}
          else if (f0.hangCheck) { pendingUpdates.push(() => window[callback](0, output, '')); return; }
        }
        else if (command.includes("'preview'")) output = JSON.stringify([{tag:'新组',sources:[{source:'self',state:'ready',count:1,names:['东京 <b>']},{source:'other',state:'pending',count:0,names:[]}]}]);
        else if (command.includes("'history'")) {
          output = f0.historyReply ?? JSON.stringify({revision:snapshot.revision,backups:['20261213-130000-1-'+revision]});
          if (f0.hangHistory) { pendingUpdates.push(() => window[callback](0, output, '')); return; }
        }
        else if (command.includes("'restore'")) { saved.delete(target); output = JSON.stringify({revision,packages,policy}); }
        else if (command.includes("'read'")) {
          if (failRead) { errno = 1; error = 'Synthetic read failure'; }
          else output = JSON.stringify(snapshot);
        } else if (script === 'service-control') {
          const op = command.split("'").at(-2);
          assert.ok(['start','restart','stop','state','logs','logs-raw-core','logs-raw-module'].includes(op));
          if (op === 'logs') {
            if (calls.failLogs) { errno = 1; error = 'Synthetic logs failure'; }
            else output = calls.logs || '';
          }
          else if (op.startsWith('logs-raw-')) {
            // Synthetic raw text only. rawHang parks the reply so a test can
            // leave the page first and prove the late reply never backfills.
            (calls.rawOps ||= []).push(op);
            output=(calls.raw || {})[op] || '';
            if (calls.rawFail) { errno = 1; error = 'Synthetic raw log failure'; }
            else if (calls.rawHang) { pendingUpdates.push(() => window[callback](0, output, '')); return; }
          }
          else if (op === 'state') {
            if (f0.failState) { errno = 1; error = 'Synthetic state failure'; }
            else if (calls.parkStatus) { calls.replyStatus = data => window[callback](0,data,''); return; }
            else output = calls.runtime || `${calls.service} ${calls.service==='on'?'running':'stopped'} 28 15 10 0\n`;
          }
          else if (calls.failService) { errno=1; error='已有 Action'; }
          else calls.service = op === 'stop' ? 'off' : 'on';
        }
        else if (command.includes("'list'")) output = 'com.example.keep\ncom.example.system\nandroid\n';
        else if (/'(save|toggle|save-apps)'/.test(command)) {
          const change = command.includes("'toggle'") ? {enabled:request.enabled} : request.apps ? {apps:request.apps} : {};
          const next = {revision:request.revision,packages:request.packages ?? snapshot.packages,policy:request.policy ?? {...snapshot.policy,...change}};
          saves.push(next);
          if (failSave || request.revision !== snapshot.revision) { errno = 1; error = 'Whitelist changed since loading'; }
          else {
            saved.set(target,{...next,revision:(10+saves.length).toString(16).repeat(64).slice(0,64)});
            output = JSON.stringify(f0.badStrategyReceipt ? snapshot : saved.get(target));
          }
          // A hanging save keeps the reply pending until flushUpdates, so a
          // test can tap the save button again while the write is in flight.
          if (f0.hangSave && !errno) { pendingUpdates.push(() => window[callback](0, output, '')); return; }
        } else throw new Error('Unexpected RPC');
        // The optional one-shot park holds back the FIRST subscriptions
        // 'read' of the custom target: the reply - carrying the output
        // computed at that very moment - never reaches the page until the
        // test releases the captured output and callback.
        if (f0.hangFirstSubRead && !firstSubRead.captured &&
            script === 'subscriptions' && command.includes("'read' 'custom'")) {
          firstSubRead.captured = { output, callback: window[callback] };
          return;
        }
        queueMicrotask(() => window[callback](errno, output, error));
      },
    };
    if (bridge === 'modern') window.ksu.pm = () => pm;
    if (bridge === 'legacy') Object.assign(window.ksu, pm);
    if (bridge === 'broken') window.ksu.pm = () => ({ listPackages() { throw new Error('Unsupported'); } });
  }
  window.confirm = text => { confirmations.push(text); return allowConfirm; };
  // The built page loads root-bridge.js first (build-studio.py injects the
  // script tag ahead of whitelist-core.js), so the bare-source fixture
  // evaluates the real bridge before any page script - and then swaps in a
  // fake StudioBridge that records the autostart traffic: the real bridge
  // would address the studio CLI, which this ksu mock never speaks. The
  // fake's rejections carry sensitive-looking cargo (stderr sentinel) that
  // must never reach the page - the overview toggle only ever shows
  // err.message.
  window.eval(fs.readFileSync(path.join(__dirname, '../src/webui/root-bridge.js'), 'utf8'));
  const autostartCalls = { reads: [], saves: [] };
  const coreCalls = [];
  const coreActions = { calls: [], catalog: null, readHook: null };
  const autostart = { enabled: f0.autostart === true };
  const parkedAutostartSaves = [];
  const parkedAutostartReads = [];
  if (bridge !== 'none') {
    window.StudioBridge = {
      read(key) {
        if (f0.coreActions && key === 'service.status') {
          coreActions.calls.push(key);
          return Promise.resolve({service:'on',status:'running',elapsedMs:0,selectedComplete:true,
            fallbackEmpty:false,source:'complete',providerCount:0,panelPort:0,hasSecret:false});
        }
        if (key === 'core.status') {
          coreCalls.push(key);
          return Promise.resolve({builtin:{version:'1.2.3',sha256:'a'.repeat(64)},current:{state:'missing'}});
        }
        autostartCalls.reads.push(key);
        if (key !== 'autostart.status')
          return Promise.reject(new Error('fake bridge: unexpected read ' + key));
        // hangAutostartRead parks every status read for the test to release
        // exactly once; the live calls flag (seeded from failAutostartRead)
        // rejects with sensitive cargo that must never reach the page;
        // autostartReadData stands in for a malformed backend payload.
        if (f0.hangAutostartRead) return new Promise((resolve, reject) => parkedAutostartReads.push({resolve, reject}));
        if (calls.failAutostartRead) return Promise.reject(Object.assign(
          new Error('开机自启动开关暂不可用'), {code: 'autostart.unavailable', stderr: 'SENTINEL://user:token@secret.example'}));
        return Promise.resolve(f0.autostartReadData !== undefined ? f0.autostartReadData : {enabled: autostart.enabled});
      },
      saveAutostart(on) {
        autostartCalls.saves.push(on);
        if (typeof on !== 'boolean') return Promise.reject(new Error('saveAutostart 仅接受布尔开关参数'));
        if (f0.hangAutostartSave) return new Promise((resolve, reject) => parkedAutostartSaves.push({on, resolve, reject}));
        if (f0.failAutostartSave) return Promise.reject(Object.assign(
          new Error('开机自启动开关暂不可用'), {code: 'autostart.unavailable', stderr: 'SENTINEL://user:token@secret.example'}));
        autostart.enabled = on;
        return Promise.resolve(on);
      }
    };
    if (f0.coreActions) {
      // Synthetic pins and operations only: never route core writes to ksu.
      const pins = window.StudioCorePins = {
        stable:{version:'1.0',sha256:'a'.repeat(64),tarSize:1},
        beta:{version:'3.0',sha256:'b'.repeat(64),tarSize:2},
        builtin:{version:'2.0',sha256:'c'.repeat(64)}
      };
      const id = channel => ({channel,version:pins[channel].version,sha256:pins[channel].sha256});
      coreActions.catalog = {current:id('builtin'),candidate:null,previous:id('stable'),saved:id('builtin'),available:[],checkable:false};
      Object.assign(window.StudioBridge, {
        readCoreCatalog() {
          coreActions.calls.push('read');
          return coreActions.readHook ? coreActions.readHook() : structuredClone(coreActions.catalog);
        },
        prepareCore(source) {
          coreActions.calls.push('prepare:' + source);
          coreActions.catalog.candidate = {...id(source),relation:'upgrade'};
          coreActions.catalog.checkable = true;
          return {source,version:pins[source].version};
        },
        checkCore(hash) {
          coreActions.calls.push('check:' + hash);
          return {mode:'built',channel:'beta',version:pins.beta.version};
        },
        applyCore(hash) {
          coreActions.calls.push('apply:' + hash);
          if (f0.failCoreApply) throw Error('SENTINEL://user:token@secret.example /private/core');
          coreActions.catalog = {...coreActions.catalog,current:id('beta'),candidate:null,checkable:false};
          return {sha256:hash,was:'on'};
        }
      });
    }
  }
  for (const [,src] of html.matchAll(/<script defer src="([^"]+)"/g)) {
    // The bare source webroot home.js carries no build-time rides either,
    // so the home routes pure-function library rides first, ahead of the
    // presets line the build prepends before the page's own text.
    if (src === 'home.js')
      window.eval(fs.readFileSync(path.join(__dirname,'../src/webui/home-routes.js'),'utf8'));
    // The bare source webroot studio.js carries no build-time rides, so the
    // libraries it delegates to load first, in build order: the group
    // sources checkbox helper, the policy scope pure functions, then the
    // rules editor (its save reference guard throws on the
    // StudioPolicyScope.candidate gate, which must load first), and the app
    // network layer.
    if (src === 'studio.js')
      for (const lib of ['core-catalog.js','core-view.js','service-state.js','core-workflow.js','core-actions.js','group-sources.js','policy-scope.js','rules-editor.js','app-network.js'])
        window.eval(fs.readFileSync(path.join(__dirname,'../src/webui',lib),'utf8'));
    // The bare source webroot subscriptions.js carries no build-time rides
    // either, so the libraries it rides in the build load first, in build
    // order: the reader, the upload and the update helpers - the update
    // module rides raw here (no Test->Studio pass: only the build brands it).
    if (src === 'subscriptions.js')
      for (const lib of ['subscription-reader.js','subscription-upload.js','subscription-update.js'])
        window.eval(fs.readFileSync(path.join(__dirname,'../src/webui',lib),'utf8'));
    // The bare source webroot whitelist.js gets the layout, logs and history view
    // controllers prepended at the top of its own text in the build, so all
    // ride first here too, in build order - classic-script IIFEs that keep
    // their first instance, while the traffic wiring below only anchors in
    // the page's own text.
    if (src === 'whitelist.js')
      for (const lib of ['layout.js','logs-view.js','history-view.js'])
        window.eval(fs.readFileSync(path.join(__dirname,'../src/webui',lib),'utf8'));
    const source = traffic && src === 'whitelist.js' ? trafficWiring(fs.readFileSync(path.join(webroot,src),'utf8'))
      : fs.readFileSync(path.join(webroot,src),'utf8');
    window.eval(source);
  }
  return { initial:true, window, elements, commands, saves, checks, confirmations, calls, trafficSockets, firstSubRead, autostart, autostartCalls, coreCalls, coreActions,
    releaseAutostart(ok, receipt) {
      // Settles every parked autostart save (hangAutostartSave) exactly once:
      // success resolves the requested boolean - or the exact receipt a test
      // wants to stand in (a non-boolean or mismatched value) - and failure
      // rejects with the root bridge's fixed uncertain message.
      for (const parked of parkedAutostartSaves.splice(0))
        ok ? parked.resolve(receipt !== undefined ? receipt : parked.on)
          : parked.reject(Object.assign(new Error('开机自启动保存结果未知，请重新读取以确认'), {code: 'autostart.uncertain'}));
    },
    releaseAutostartRead(ok, data) {
      // Settles every parked autostart status read (hangAutostartRead) exactly
      // once: success resolves the backend value at release time - or the exact
      // payload a test passes - and failure rejects with cargo that must never
      // reach the page.
      for (const parked of parkedAutostartReads.splice(0))
        ok ? parked.resolve(data !== undefined ? data : {enabled: autostart.enabled})
          : parked.reject(Object.assign(new Error('开机自启动开关暂不可用'), {code: 'autostart.unavailable', stderr: 'SENTINEL://user:token@secret.example'}));
    },
    paint() { frames.splice(0).forEach(fn => fn()); }, denyConfirm() { allowConfirm = false; }, flushUpdates() { pendingUpdates.splice(0).forEach(flush => flush()); } };
}

async function loaded(f) {
  // The budget covers the two 64ms paint fallbacks of a rules save (no frame
  // ever painted) plus device-load margin; ordinary events resolve on the
  // first poll, so only genuinely busy spans ever wait.
  for (let i = 0; i < 300; i++) {
    if (!f.elements.reload.disabled) {
      if (f.initial) { f.initial=false; f.elements['apps-tab'].click(); }
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('UI did not finish loading');
}

// Bounded wait: resolves the moment cond() holds and fails loudly when it
// never does - the same 2ms x 300 budget as loaded, never a blind sleep.
async function waitFor(cond, what) {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail(what);
}

// Every setTimeout turn first drains all microtasks queued before it, so a
// bounded run of turns settles any microtask-only continuation chain - the
// stale parked reply schedules no timers or frames of its own.
async function drainMicrotasks() {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
}

const buildIdentity = 'c'.repeat(64);
const buildVersionMeta = {version:'1.2.3', code:'123'};
const buildVersionProp = 'version=1.2.3\nversionCode=123\n';
test('stamped autostart match permits saving through the existing bridge', async () => {
  const f = fixture({versionMeta:buildVersionMeta, buildMeta:buildIdentity,
    versionProp:buildVersionProp + `studioBuildId=${buildIdentity}\n`});
  try {
    await loaded(f);
    await waitFor(() => f.window.document.documentElement.dataset.studioVersionStatus === 'match', 'autostart build match');
    f.elements['settings-tab'].click(); f.elements['core-tab'].click();
    await waitFor(() => !f.elements['autostart-toggle'].disabled, 'autostart known');
    const reads = f.autostartCalls.reads.length;
    f.elements['autostart-toggle'].checked = true;
    f.elements['autostart-toggle'].dispatchEvent(new f.window.Event('change'));
    await drainMicrotasks();
    assert.deepEqual(f.autostartCalls.saves, [true]);
    assert.equal(f.autostartCalls.reads.length, reads);
    assert.equal(f.elements['autostart-toggle'].checked, true);
    assert.equal(f.elements['autostart-state'].textContent, '已开启');
  } finally { f.window.happyDOM.abort(); }
});

test('stamped autostart rejects mismatched unknown pending or missing guards without writes or rechecks', async () => {
  for (const mode of ['mismatch', 'unknown', 'pending', 'missing', 'throwing']) {
    const f = fixture({versionMeta:buildVersionMeta, buildMeta:buildIdentity,
      versionProp:mode === 'unknown' ? 'fail' : buildVersionProp + `studioBuildId=${mode === 'mismatch' ? 'd'.repeat(64) : buildIdentity}\n`});
    try {
      await loaded(f); await drainMicrotasks();
      f.elements['settings-tab'].click(); f.elements['core-tab'].click();
      await waitFor(() => !f.elements['autostart-toggle'].disabled, 'autostart known before rejection');
      if (mode === 'pending') {
        f.calls.hangVersion = true;
        f.window.document.dispatchEvent(new f.window.Event('visibilitychange'));
      } else if (mode === 'missing') {
        f.window.__studioGuardConfigWrite = undefined;
        assert.equal(f.window.eval('typeof window.__studioGuardConfigWrite'), 'undefined');
      }
      else if (mode === 'throwing') f.window.__studioGuardConfigWrite = () => { throw Error('SENTINEL://private'); };
      // The IIFE captured the stamp at mount; removing it cannot bypass it.
      if (mode === 'missing') f.window.document.querySelector('meta[name="studio-build-id"]').remove();
      const reads = f.autostartCalls.reads.length, commands = f.commands.length;
      f.elements['autostart-toggle'].checked = true;
      f.elements['autostart-toggle'].dispatchEvent(new f.window.Event('change'));
      await drainMicrotasks();
      assert.deepEqual(f.autostartCalls.saves, [], mode);
      assert.equal(f.autostartCalls.reads.length, reads, mode);
      assert.equal(f.commands.length, commands, mode);
      assert.equal(f.elements['autostart-toggle'].checked, false, mode);
      assert.equal(f.elements['autostart-toggle'].disabled, false, mode);
      assert.equal(f.elements['autostart-state'].textContent, '未开启', mode);
      assert.equal(f.elements['autostart-hint'].textContent, '无法核对 WebUI 与模块版本或版本不匹配，未保存开机自启动。');
      assert.doesNotMatch(f.elements['autostart-hint'].textContent, /SENTINEL|保存结果未知/);
    } finally { f.window.happyDOM.abort(); }
  }
});

function assertIdentityBlocked(f, uncertain = false) {
  const before = f.commands.length;
  assert.throws(() => f.window.__studioGuardConfigWrite('保存配置'), error => {
    assert.equal(error.studioVersionBlocked, true);
    assert.match(error.message, uncertain ? /尚未确认/ : /不一致/);
    if (uncertain) assert.doesNotMatch(error.message, /不一致/);
    assert.ok(!error.message.includes(buildIdentity));
    assert.doesNotMatch(error.message, /SENTINEL|Synthetic|studioBuildId/);
    return true;
  });
  assert.equal(f.commands.length, before, 'the write guard issues no command');
}

test('build identity match permits writes without exposing the identity', async () => {
  const f = fixture({versionMeta:buildVersionMeta, buildMeta:buildIdentity,
    versionProp:buildVersionProp + `studioBuildId=${buildIdentity}\n`});
  try {
    await loaded(f);
    await waitFor(() => f.window.document.documentElement.dataset.studioVersionStatus === 'match', 'build match');
    assert.doesNotThrow(() => f.window.__studioGuardConfigWrite('保存配置'));
    f.elements['clear-visible'].click();
    await f.elements['apps-save'].fire('click');
    assert.ok(f.saves.length > 0, 'a matched build may save its app draft');
    assert.ok(!f.window.document.body.textContent.includes(buildIdentity));
  } finally { f.window.happyDOM.abort(); }
});

test('same version with a different or missing module build identity refuses writes', async () => {
  for (const suffix of [`studioBuildId=${'d'.repeat(64)}\n`, '']) {
    const f = fixture({versionMeta:buildVersionMeta, buildMeta:buildIdentity,
      versionProp:buildVersionProp + suffix});
    try {
      await loaded(f);
      await waitFor(() => f.window.document.documentElement.dataset.studioVersionStatus === 'mismatch', 'build mismatch');
      assertIdentityBlocked(f);
      f.elements['clear-visible'].click();
      await f.elements['apps-save'].fire('click');
      assert.equal(f.saves.length, 0);
      assert.ok(!f.elements['apps-dirty'].hidden, 'blocked writes keep the draft');
      assert.ok(!f.window.document.body.textContent.includes(buildIdentity));
    } finally { f.window.happyDOM.abort(); }
  }
});

test('duplicate invalid or unreadable module build identities remain unknown and refuse writes', async () => {
  for (const versionProp of [
    buildVersionProp + `studioBuildId=${buildIdentity}\nstudioBuildId=${buildIdentity}\n`,
    buildVersionProp + 'studioBuildId=BAD-SENTINEL\n',
    buildVersionProp + `studioBuildId=${'c'.repeat(63)}\n`,
    buildVersionProp + `studioBuildId=${'C'.repeat(64)}\n`,
    'fail',
  ]) {
    const f = fixture({versionMeta:buildVersionMeta, buildMeta:buildIdentity, versionProp});
    try {
      await loaded(f); await drainMicrotasks();
      assert.equal(f.window.document.documentElement.dataset.studioVersionStatus, 'unknown');
      assertIdentityBlocked(f, true);
      f.elements['clear-visible'].click();
      await f.elements['apps-save'].fire('click');
      assert.equal(f.saves.length, 0);
      assert.ok(!f.elements['apps-dirty'].hidden);
      assert.doesNotMatch(f.window.document.body.textContent, /BAD-SENTINEL|Synthetic prop failure/);
    } finally { f.window.happyDOM.abort(); }
  }
});

test('duplicate or malformed build metas refuse writes without a legacy downgrade', async () => {
  const head = '<meta name="studio-version" content="1.2.3"><meta name="studio-version-code" content="123">';
  for (const versionHead of [
    head + `<meta name="studio-build-id" content="${buildIdentity}"><meta name="studio-build-id" content="${buildIdentity}">`,
    head + '<meta name="studio-build-id" content="BAD-SENTINEL">',
  ]) {
    const f = fixture({versionHead, versionProp:buildVersionProp + `studioBuildId=${buildIdentity}\n`});
    try {
      await loaded(f); await drainMicrotasks();
      assert.equal(f.window.document.documentElement.dataset.studioVersionStatus, 'unknown');
      assertIdentityBlocked(f, true);
      assert.equal(f.calls.versionReads || 0, 0, 'bad metas fail before the bridge');
      assert.doesNotMatch(f.window.document.body.textContent, /BAD-SENTINEL/);
    } finally { f.window.happyDOM.abort(); }
  }
});

test('build identity initial and foreground probes block writes until confirmed and meta removal cannot downgrade', async () => {
  const f = fixture({versionMeta:buildVersionMeta, buildMeta:buildIdentity, hangVersion:true,
    versionProp:buildVersionProp + `studioBuildId=${buildIdentity}\n`});
  try {
    await loaded(f);
    assertIdentityBlocked(f, true);
    f.flushUpdates();
    await waitFor(() => f.window.document.documentElement.dataset.studioVersionStatus === 'match', 'initial build match');
    assert.doesNotThrow(() => f.window.__studioGuardConfigWrite());
    const document = f.window.document;
    Object.defineProperty(document, 'hidden', {configurable:true, get:()=>true});
    document.dispatchEvent(new f.window.Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', {configurable:true, get:()=>false});
    const reads = f.calls.versionReads;
    document.dispatchEvent(new f.window.Event('visibilitychange'));
    assert.equal(f.calls.versionReads, reads + 1);
    assertIdentityBlocked(f, true);
    f.elements['clear-visible'].click();
    await f.elements['apps-save'].fire('click');
    assert.equal(f.saves.length, 0);
    assert.ok(!f.elements['apps-dirty'].hidden);
    f.flushUpdates();
    await drainMicrotasks();
    assert.doesNotThrow(() => f.window.__studioGuardConfigWrite());
    document.querySelector('meta[name="studio-build-id"]').remove();
    document.dispatchEvent(new f.window.Event('visibilitychange'));
    await drainMicrotasks();
    assert.equal(document.documentElement.dataset.studioVersionStatus, 'unknown');
    assertIdentityBlocked(f, true);
    assert.equal(f.saves.length, 0);
  } finally { f.window.happyDOM.abort(); }
});

async function readyCoreActions(f) {
  await loaded(f);
  assert.deepEqual(f.coreActions.calls, []);
  f.elements['settings-tab'].click();
  await drainMicrotasks();
  assert.deepEqual(f.coreActions.calls, []);
  f.elements['core-tab'].click();
  await waitFor(() => !f.elements['core-stage'].disabled, 'core catalog entry');
  assert.deepEqual(f.coreActions.calls, ['read']);
  f.elements['core-source'].value = 'beta';
  f.elements['core-stage'].click();
  await waitFor(() => !f.elements['core-check'].disabled, 'candidate prepared');
  assert.match(f.elements['core-feedback'].textContent, /准备成功/);
  f.elements['core-check'].click();
  await waitFor(() => !f.elements['core-apply'].disabled, 'candidate checked');
}

test('bare page core actions are lazy, simulated apply rechecks catalog/service and invalidates only identity', async () => {
  const f = fixture({coreActions:true});
  try {
    await readyCoreActions(f);
    const commands = f.commands.slice(), saves = f.saves.slice(), checks = f.checks.slice();
    const identityReads = f.coreCalls.slice(), autostartReads = f.autostartCalls.reads.slice();
    f.elements.search.value = 'core draft sentinel';
    f.elements['core-apply'].click();
    await waitFor(() => /切换成功/.test(f.elements['core-feedback'].textContent), 'core applied');
    const hash = f.window.StudioCorePins.beta.sha256;
    assert.deepEqual(f.coreActions.calls, ['read','prepare:beta','read','check:' + hash,'read','read','apply:' + hash,'read','service.status']);
    assert.equal(f.confirmations.length, 1);
    assert.ok(f.confirmations[0].includes(hash));
    assert.equal(f.elements['core-current'].textContent, '测试版 3.0');
    assert.equal(f.elements['core-identity-current'].textContent, '未确认，请刷新。');
    assert.deepEqual(f.coreCalls, identityReads);
    assert.deepEqual(f.autostartCalls.reads, autostartReads);
    assert.deepEqual(f.autostartCalls.saves, []);
    assert.deepEqual(f.commands, commands); assert.deepEqual(f.saves, saves); assert.deepEqual(f.checks, checks);
    assert.equal(f.elements.search.value, 'core draft sentinel');
  } finally { await f.window.happyDOM.close(); }
});

for (const mode of ['cancel', 'leave', 'late', 'error']) test('bare page core actions fail closed: ' + mode, async () => {
  const f = fixture({coreActions:true,failCoreApply:mode === 'error'});
  try {
    await readyCoreActions(f);
    const commands = f.commands.slice();
    if (mode === 'cancel') f.denyConfirm();
    if (mode === 'leave') f.window.confirm = text => {
      f.confirmations.push(text); f.elements['settings-back'].click(); return true;
    };
    let release;
    if (mode === 'late') f.coreActions.readHook = () => new Promise(resolve => { release = resolve; });
    f.elements['core-apply'].click();
    if (mode === 'late') {
      await waitFor(() => !!release, 'preconfirmation read parked');
      f.elements['settings-back'].click();
      release(structuredClone(f.coreActions.catalog));
    }
    await drainMicrotasks();
    assert.equal(f.coreActions.calls.filter(c => c.startsWith('apply:')).length, mode === 'error' ? 1 : 0);
    if (mode === 'cancel') assert.match(f.elements['core-feedback'].textContent, /已取消/);
    if (mode === 'error') assert.match(f.elements['core-feedback'].textContent, /结果未确认/);
    if (mode === 'leave' || mode === 'late') {
      assert.equal(f.elements['core-candidate-hash'].textContent, '尚未读取');
      assert.equal(f.elements['core-apply'].disabled, true);
    }
    assert.ok(!f.window.document.body.textContent.includes('SENTINEL://'));
    assert.ok(!f.window.document.body.textContent.includes('/private/core'));
    assert.deepEqual(f.commands, commands);
    assert.deepEqual(f.autostartCalls.saves, []);
  } finally { await f.window.happyDOM.close(); }
});

test('overview reads and saves shared settings via the shell bridge', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  await e['overview-tab'].fire('click');
  const toggle=e['shared-enabled'];
  assert.ok(!toggle.disabled && !toggle.checked);
  toggle.checked=true; await toggle.fire('change');
  assert.equal(f.calls.shared,true);
  assert.ok(toggle.checked && !toggle.disabled);
});

async function enterCore(f) {
  await loaded(f);
  f.elements['settings-tab'].click();
  f.elements['core-tab'].click();
  await drainMicrotasks();
}
async function enterHistory(f) {
  await loaded(f);
  f.elements['settings-tab'].click();
  f.elements['history-tab'].click();
}

test('settings routes reuse existing panels and preserve pending edits and focus', async()=>{
  const f=fixture(), e=f.elements, doc=f.window.document;
  const shortcuts=[...e['overview-shortcuts'].querySelectorAll('button')];
  assert.deepEqual(shortcuts.map(b=>b.dataset.open),['apps-editor','logs-view']);
  for (const button of [...shortcuts, e['settings-back'], e['settings-tab'], ...e['settings-menu'].children]) {
    assert.ok(button.disabled);
    button.click();
  }
  assert.deepEqual(f.autostartCalls.reads,[]);
  await loaded(f);
  const apps=e['apps-panel'];
  e['clear-visible'].click();
  await waitFor(()=>!e['settings-dirty'].hidden,'pending edits visible in dock');
  e['overview-tab'].click();
  shortcuts[0].click();
  assert.ok(!apps.hidden && !e['apps-dirty'].hidden && !e['apps-help'].hidden);
  assert.equal(doc.activeElement.id,'settings-back');
  assert.equal(doc.querySelector('nav [aria-pressed=true]').id,'settings-tab');
  assert.deepEqual(f.autostartCalls.reads,[]);
  e['settings-back'].click();
  assert.equal(doc.activeElement.id,'apps-tab');
  assert.ok(!e['settings-panel'].hidden && e['settings-back'].hidden && e['apps-help'].hidden);
  assert.deepEqual([...e['settings-menu'].children].map(b=>b.id),['apps-tab','rules-tab','home-tab','network-tab','core-tab','logs-tab','history-tab','about-tab']);
  e['apps-tab'].click();
  assert.ok(e['apps-panel']===apps && !apps.hidden && !e['apps-dirty'].hidden);
  e['overview-tab'].click();
  shortcuts[1].click();
  assert.ok(!e['logs-panel'].hidden && !e['logs-help'].hidden && e.reload.hidden);
  e['settings-back'].click();
  assert.ok(e['logs-panel'].hidden && e['logs-help'].hidden && !e.reload.hidden);
  assert.equal(doc.activeElement.id,'logs-tab');
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,[]);
  const entry=e['core-tab'], panel=doc.getElementById(entry.getAttribute('aria-controls'));
  const link=e['core-panel'], href=link.href;
  assert.equal(link.tagName,'A');
  assert.ok(!link.hidden && !link.inert && panel.hidden && panel.contains(e['autostart-toggle']));
  assert.equal(entry.textContent,'核心管理');
  entry.click();
  assert.ok(!panel.hidden && !panel.inert && e['settings-panel'].hidden && !e['settings-back'].hidden);
  assert.equal(doc.activeElement.id,'settings-back');
  assert.equal(doc.querySelector('nav [aria-pressed=true]').id,'settings-tab');
  assert.ok(!link.hidden && !link.inert && link.href===href);
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status']);
  assert.equal(doc.querySelectorAll('#autostart-toggle').length,1);
  e['settings-back'].click();
  assert.ok(panel.hidden && !e['settings-panel'].hidden && e['settings-back'].hidden);
  assert.equal(doc.activeElement,entry);
  assert.ok(!link.hidden && !link.inert && link.href===href);
  e['autostart-toggle'].checked=true;
  await e['autostart-toggle'].fire('change');
  assert.ok(!e['autostart-toggle'].checked);
  assert.deepEqual(f.autostartCalls.saves,[]);
  e['overview-tab'].click();
  e['autostart-toggle'].checked=true;
  await e['autostart-toggle'].fire('change');
  assert.deepEqual(f.autostartCalls.saves,[]);
});

test('the boot autostart toggle reads once on first entry and shows the state', async()=>{
  for (const enabled of [true,false]) {
    const f=fixture({autostart:enabled}); await loaded(f); const e=f.elements, box=e['autostart-toggle'];
    await e['overview-tab'].fire('click');
    assert.deepEqual(f.autostartCalls.reads,[]);
    assert.ok(!e['settings-panel'].contains(box) && box.disabled);
    e['settings-tab'].click();
    e['core-tab'].click();
    await drainMicrotasks();
    // First entry into the core management panel reads exactly once.
    assert.deepEqual(f.autostartCalls.reads,['autostart.status']);
    assert.equal(box.checked,enabled);
    assert.ok(!box.disabled);
    assert.equal(e['autostart-state'].textContent,enabled?'已开启':'未开启');
    assert.ok(e['autostart-hint'].hidden);
    // Later core management entries never re-read: the first entry alone owns it.
    e['settings-back'].click();
    e['apps-tab'].click();
    e['settings-tab'].click();
    e['core-tab'].click();
    assert.deepEqual(f.autostartCalls.reads,['autostart.status']);
  }
});

test('autostart flips save once each way and report fixed notices, never confirms', async()=>{
  const f=fixture(); await enterCore(f); const e=f.elements, box=e['autostart-toggle'];
  assert.equal(e['autostart-state'].textContent,'未开启');
  box.checked=true; await box.fire('change'); await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.saves,[true]);
  assert.ok(box.checked && !box.disabled);
  assert.equal(e['autostart-state'].textContent,'已开启');
  assert.equal(e['autostart-hint'].textContent,'开机自启动已开启。');
  assert.ok(!e['autostart-hint'].hidden && !e['autostart-hint'].classList.contains('error'));
  box.checked=false; await box.fire('change'); await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.saves,[true,false]);
  assert.ok(!box.checked && !box.disabled);
  assert.equal(e['autostart-state'].textContent,'未开启');
  assert.equal(e['autostart-hint'].textContent,'开机自启动已关闭。');
  assert.equal(f.confirmations.length,0);  // no confirm dialog on either flip
});

test('a failed autostart save rolls the box back and shows only the fixed message', async()=>{
  const f=fixture({failAutostartSave:true}); await enterCore(f); const e=f.elements, box=e['autostart-toggle'];
  box.checked=true; await box.fire('change'); await drainMicrotasks();
  // One request, no retry, and the box reverts to its pre-flip state.
  assert.deepEqual(f.autostartCalls.saves,[true]);
  assert.ok(!box.checked && !box.disabled);
  assert.equal(e['autostart-state'].textContent,'未开启');
  assert.equal(e['autostart-hint'].textContent,'开机自启动开关暂不可用。');
  assert.ok(e['autostart-hint'].classList.contains('error'));
  // Only err.message is shown: the rejection's other cargo never reaches the page.
  assert.ok(!f.window.document.body.textContent.includes('SENTINEL'));
  assert.ok(!f.window.document.body.textContent.includes('user:token'));
  assert.ok(!f.window.document.body.textContent.includes('autostart.unavailable'));
  assert.equal(f.confirmations.length,0);
});

test('autostart flips never overlap: a pending save ignores later clicks', async()=>{
  const f=fixture({hangAutostartSave:true}); await enterCore(f); const e=f.elements, box=e['autostart-toggle'];
  assert.equal(e['autostart-state'].textContent,'未开启');
  box.checked=true;
  const task=box.fire('change');
  // The single request went out synchronously and the box locked at once.
  assert.deepEqual(f.autostartCalls.saves,[true]);
  assert.ok(box.disabled);
  // A second flip while the save is still in flight is ignored outright.
  box.checked=false; box.dispatchEvent(new f.window.Event('change'));
  assert.deepEqual(f.autostartCalls.saves,[true]);
  assert.ok(box.checked);  // rolled back to the in-flight state
  f.releaseAutostart(true);
  await task; await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.saves,[true]);  // still exactly one request
  assert.ok(box.checked && !box.disabled);
  assert.equal(e['autostart-state'].textContent,'已开启');
  assert.equal(e['autostart-hint'].textContent,'开机自启动已开启。');
});

test('a failed autostart status read stays silent and keeps the toggle locked', async()=>{
  const f=fixture({failAutostartRead:true}); await enterCore(f); const e=f.elements;
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status']);
  assert.ok(e['autostart-toggle'].disabled);           // never unlocked without a state
  assert.ok(!e['autostart-toggle'].checked);
  assert.equal(e['autostart-state'].textContent,'未知'); // honest unknown, never guessed
  assert.ok(e['autostart-hint'].hidden);                // silent: nothing surfaced
  assert.ok(!f.window.document.body.textContent.includes('SENTINEL'));
  assert.ok(!f.window.document.body.textContent.includes('user:token'));
  assert.equal(f.autostartCalls.saves.length,0);
});

test('a failed first autostart read retries on the next core management entry', async()=>{
  const f=fixture({failAutostartRead:true}); await enterCore(f); const e=f.elements;
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status']);
  assert.ok(e['autostart-toggle'].disabled);
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(e['autostart-hint'].hidden);
  // The state stays unknown, so re-entering core management reads once more -
  // and this time the value lands and unlocks the box.
  f.calls.failAutostartRead=false;
  const reads=f.autostartCalls.reads.length;
  e['settings-back'].click();
  await drainMicrotasks();
  assert.equal(f.autostartCalls.reads.length,reads);
  e['apps-tab'].click();
  e['settings-tab'].click();
  e['core-tab'].click();
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status','autostart.status']);
  assert.equal(e['autostart-state'].textContent,'未开启');
  assert.ok(!e['autostart-toggle'].checked && !e['autostart-toggle'].disabled);
  assert.ok(e['autostart-hint'].hidden);
});

test('an in-flight autostart read is never duplicated by re-entering core management', async()=>{
  const f=fixture({hangAutostartRead:true}); await enterCore(f); const e=f.elements;
  assert.deepEqual(f.autostartCalls.reads,['autostart.status']);  // one read went out
  assert.ok(e['autostart-toggle'].disabled);
  assert.equal(e['autostart-state'].textContent,'未知');
  e['settings-back'].click();
  e['apps-tab'].click();
  e['settings-tab'].click();
  e['core-tab'].click();
  e['settings-back'].click();
  e['apps-tab'].click();
  e['settings-tab'].click();
  e['core-tab'].click();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status']);  // single flight
  f.releaseAutostartRead(true);
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status']);
  assert.equal(e['autostart-state'].textContent,'未开启');
  assert.ok(!e['autostart-toggle'].disabled);
});

test('an uncertain autostart save shows unknown, rechecks once and lands the new value', async()=>{
  const f=fixture({hangAutostartSave:true, hangAutostartRead:true}); await enterCore(f);
  const e=f.elements, box=e['autostart-toggle'];
  f.releaseAutostartRead(true); await drainMicrotasks();          // the first read lands
  assert.equal(e['autostart-state'].textContent,'未开启');
  box.checked=true; const task=box.fire('change');
  assert.deepEqual(f.autostartCalls.saves,[true]);
  f.autostart.enabled=true;                                       // the write actually landed
  f.releaseAutostart(false);                                      // ...but the receipt is uncertain
  await task; await drainMicrotasks();
  // Unknown at once, box locked, exactly one read-only recheck, no rewrite.
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(box.disabled && !box.checked);
  assert.equal(e['autostart-hint'].textContent,'开机自启动保存结果未知，请重新读取以确认。');
  assert.ok(!e['autostart-hint'].hidden && e['autostart-hint'].classList.contains('error'));
  assert.deepEqual(f.autostartCalls.reads,['autostart.status','autostart.status']);
  assert.deepEqual(f.autostartCalls.saves,[true]);
  // Re-entering while the recheck is in flight never duplicates it.
  e['settings-back'].click();
  e['apps-tab'].click();
  e['settings-tab'].click();
  e['core-tab'].click();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status','autostart.status']);
  assert.deepEqual(f.autostartCalls.saves,[true]);
  // The recheck shows the backend truth and clears the stale hint.
  f.releaseAutostartRead(true);
  await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'已开启');
  assert.ok(box.checked && !box.disabled);
  assert.ok(e['autostart-hint'].hidden);
  assert.deepEqual(f.autostartCalls.saves,[true]);                // still never rewrote
});

test('an uncertain autostart save that never landed rechecks back to the old value', async()=>{
  const f=fixture({hangAutostartSave:true, hangAutostartRead:true}); await enterCore(f);
  const e=f.elements, box=e['autostart-toggle'];
  f.releaseAutostartRead(true); await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未开启');
  box.checked=true; const task=box.fire('change');
  f.releaseAutostart(false);                                      // uncertain, backend untouched
  await task; await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(box.disabled && !box.checked);
  assert.equal(e['autostart-hint'].textContent,'开机自启动保存结果未知，请重新读取以确认。');
  // A flip while the state is unknown (recheck still in flight) never sends
  // anything: the box rolls back to the unknown display.
  box.checked=true; box.dispatchEvent(new f.window.Event('change'));
  assert.ok(!box.checked);
  assert.deepEqual(f.autostartCalls.saves,[true]);
  f.releaseAutostartRead(true);
  await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未开启');         // the old confirmed value
  assert.ok(!box.checked && !box.disabled);
  assert.ok(e['autostart-hint'].hidden);                          // the stale hint retired
  assert.deepEqual(f.autostartCalls.saves,[true]);                // never rewrote
});

test('a failed autostart recheck keeps the unknown and the next entry reads again', async()=>{
  const f=fixture({hangAutostartSave:true}); await enterCore(f); const e=f.elements, box=e['autostart-toggle'];
  assert.equal(e['autostart-state'].textContent,'未开启');
  box.checked=true; const task=box.fire('change');
  f.calls.failAutostartRead=true;                                 // the recheck will fail
  f.releaseAutostart(false);
  await task; await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(box.disabled && !box.checked);
  assert.equal(e['autostart-hint'].textContent,'开机自启动保存结果未知，请重新读取以确认。');
  assert.ok(!e['autostart-hint'].hidden);
  assert.deepEqual(f.autostartCalls.reads,['autostart.status','autostart.status']);
  assert.deepEqual(f.autostartCalls.saves,[true]);                // no automatic rewrite
  // Still unknown: re-entering core management reads once more, and this time
  // the value lands, retires the stale hint and unlocks the box.
  f.calls.failAutostartRead=false;
  const reads=f.autostartCalls.reads.length;
  e['settings-back'].click();
  await drainMicrotasks();
  assert.equal(f.autostartCalls.reads.length,reads);
  e['apps-tab'].click();
  e['settings-tab'].click();
  e['core-tab'].click();
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status','autostart.status','autostart.status']);
  assert.equal(e['autostart-state'].textContent,'未开启');
  assert.ok(!box.checked && !box.disabled);
  assert.ok(e['autostart-hint'].hidden);
  assert.deepEqual(f.autostartCalls.saves,[true]);
});

test('a malformed autostart status payload never counts as a known state', async()=>{
  const f=fixture({autostartReadData:{enabled:'on'}}); await enterCore(f); const e=f.elements;
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status']);
  assert.equal(e['autostart-state'].textContent,'未知');          // a string is not a state
  assert.ok(e['autostart-toggle'].disabled && !e['autostart-toggle'].checked);
  assert.ok(e['autostart-hint'].hidden);                          // silent, like any failed read
  assert.equal(f.autostartCalls.saves.length,0);
  // Re-entering reads again - a malformed value is never cached as known.
  e['settings-back'].click();
  e['apps-tab'].click();
  e['settings-tab'].click();
  e['core-tab'].click();
  await drainMicrotasks();
  assert.deepEqual(f.autostartCalls.reads,['autostart.status','autostart.status']);
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(e['autostart-toggle'].disabled);
  assert.equal(f.autostartCalls.saves.length,0);
});

test('an autostart save receipt that is not the requested boolean is a result unknown', async()=>{
  const f=fixture({hangAutostartSave:true, hangAutostartRead:true}); await enterCore(f);
  const e=f.elements, box=e['autostart-toggle'];
  f.releaseAutostartRead(true); await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未开启');
  // Truthy cargo instead of the requested boolean: never a success.
  box.checked=true; let task=box.fire('change');
  f.releaseAutostart(true,'on');
  await task; await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(box.disabled && !box.checked);
  assert.equal(e['autostart-hint'].textContent,'开机自启动保存结果未知，请重新读取以确认。');
  f.releaseAutostartRead(true);
  await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未开启');         // backend truth, hint retired
  assert.ok(!box.checked && !box.disabled);
  assert.ok(e['autostart-hint'].hidden);
  // A mismatched boolean receipt is just as unverifiable.
  box.checked=true; task=box.fire('change');
  f.releaseAutostart(true,false);
  await task; await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(box.disabled && !box.checked);
  assert.equal(e['autostart-hint'].textContent,'开机自启动保存结果未知，请重新读取以确认。');
  f.releaseAutostartRead(true,{enabled:true});
  await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'已开启');
  assert.ok(box.checked && !box.disabled);
  assert.ok(e['autostart-hint'].hidden);
  assert.deepEqual(f.autostartCalls.saves,[true,true]);            // exactly the two requests
});

test('without a usable bridge the autostart read stays silent, unknown and locked', async()=>{
  const f=fixture({bridge:'none'}); await enterCore(f); const e=f.elements;
  await drainMicrotasks();
  assert.ok(e['autostart-toggle'].disabled && !e['autostart-toggle'].checked);
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(e['autostart-hint'].hidden);                           // nothing surfaced
  assert.equal(f.autostartCalls.saves.length,0);                   // nothing was ever requested
  assert.ok(!f.window.document.body.textContent.includes('SENTINEL'));
  // Removing the bridge entirely keeps the same silent unknown on re-entry.
  delete f.window.StudioBridge;
  e['settings-back'].click();
  e['apps-tab'].click();
  e['settings-tab'].click();
  e['core-tab'].click();
  await drainMicrotasks();
  assert.equal(e['autostart-state'].textContent,'未知');
  assert.ok(e['autostart-toggle'].disabled);
  assert.ok(e['autostart-hint'].hidden);
  assert.equal(f.autostartCalls.saves.length,0);
});

test('package validation rejects non-array, duplicates and shell syntax', () => {
  assert.deepEqual(core.validatePackages(['com.example.A_app']), ['com.example.A_app']);
  for (const bad of [null, {}, ['android'], ['com.a', 'com.a'], ['com.a;id'], [1], ['com.a\n'], ['com.a/b']]) assert.throws(() => core.validatePackages(bad));
  assert.equal(core.shellQuote("a'b"), "'a'\\''b'");
});

test('one WebUI source list handles adding and removing spares without editing the manifest', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.mode='primary'; await e['subscriptions-tab'].fire('click');
  assert.equal(e['sub-items'].closest('.card'),e['sub-add'].closest('.card'));
  assert.ok(e['sub-editor'].open && !e['sub-manifest'].hidden);
  assert.equal(e['sub-add'].textContent,'保存为备用');
  assert.match(e['sub-primary'].textContent,/原订阅.*更新/);
  assert.doesNotMatch(e['sub-primary'].textContent,/删除/);
  e['sub-remote'].click(); e['sub-name'].value='备用节点'; e['sub-url'].value='https://test.invalid/private';
  await e['sub-add'].fire('click');
  assert.ok(!e['sub-editor'].open); assert.equal(e['sub-title'].textContent,'配置文件');
  assert.ok(!e['sub-part'].hidden); assert.equal(e['sub-count'].textContent,'1 个来源');
  assert.match(e['sub-message'].textContent,/备用节点.*仅作备用/);
  const more=e['sub-items'].querySelector('details'); assert.ok(!more.open);
  more.open=true; await more.querySelector('button.delete').fire('click');
  assert.ok(e['sub-editor'].open); assert.ok(e['sub-part'].hidden);
  f.calls.mode='invalid'; await e['sub-refresh'].fire('click');
  assert.ok(e['sub-manifest'].hidden); assert.match(e['sub-mode'].textContent,/格式异常/);
  f.calls.mode='web'; await e['sub-refresh'].fire('click');
  assert.ok(e['sub-manifest'].hidden); assert.equal(e['sub-add'].textContent,'保存配置');
});

test('subscription editor sends the chosen interval and exact group selection',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.sub={tag:'example',interval:'24h'};
  f.calls.bindings=[{tag:'🚀proxy',sources:'all'}];
  await e['subscriptions-tab'].fire('click');
  const more=e['sub-items'].querySelector('details');
  assert.match(e['sub-items'].textContent,/🚀proxy/);
  more.querySelector('select').value='6h';
  await more.querySelector('button.primary').fire('click');
  assert.equal(f.calls.edit.interval,'6h'); assert.equal(f.calls.edit.url,'');
  const group=e['sub-groups']; group.querySelector('select').selectedIndex=1;
  await group.querySelector('button').fire('click');
  assert.deepEqual(f.calls.bind.sources,['example']);
  assert.match(e['sub-message'].textContent,/重启核心/);
});

test('source rows show type, interval and status chips and never echo addresses',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.items=[{tag:'机场A',file:'a.json',update_interval:'24h',enabled:true,loaded:true},
    {tag:'机场B',file:'b.json',update_interval:'6h',enabled:false},
    {tag:'自选节点',file:'c.txt',enabled:true,loaded:false}];
  await e['subscriptions-tab'].fire('click');
  const rows=[...e['sub-items'].querySelectorAll('.sub-row')];
  assert.equal(rows.length,3);
  assert.ok(!e['sub-part'].hidden); assert.equal(e['sub-count'].textContent,'3 个来源');
  const chips=row=>[...row.querySelectorAll('.sub-chip')].map(c=>c.textContent);
  assert.deepEqual(chips(rows[0]),['远程订阅','24h','已加载']);
  assert.deepEqual(chips(rows[1]),['远程订阅','6h','已停用']);
  assert.deepEqual(chips(rows[2]),['本地文件','TXT','未加载']);
  const [run,pause,view]=rows.map(r=>r.querySelector('button'));
  assert.equal(run.textContent,'更新'); assert.equal(run.className,'primary');
  assert.ok(!run.disabled && !run.title);
  assert.ok(pause.disabled); assert.match(pause.title,/未启用或仅作备用/);
  assert.equal(view.textContent,'查看');
  assert.doesNotMatch(e['sub-items'].textContent,/https?:\/\/|:\/\/|url/i);
  await run.fire('click');
  assert.ok(f.commands.some(c=>c.includes("'update'")));
  await new Promise(resolve=>setTimeout(resolve,10)); // let the detached update settle
  assert.match(e['sub-message'].textContent,/核心已更新「机场A」/);
  assert.equal(run.textContent,'更新'); assert.ok(!run.disabled);
  f.calls.mode='primary'; await e['sub-refresh'].fire('click');
  assert.deepEqual(chips(e['sub-items'].querySelector('.sub-row')),['远程订阅','24h','仅作备用']);
  assert.ok(e['sub-items'].querySelector('.sub-row button').disabled);
});

test('provider updates run single-flight and never lock the whole UI',async()=>{
  const f=fixture({updateMode:'hang'}); await loaded(f); const e=f.elements;
  f.calls.items=[{tag:'机场A',file:'a.json',update_interval:'24h',enabled:true,loaded:true}];
  await e['subscriptions-tab'].fire('click');
  const run=e['sub-items'].querySelector('.sub-row button');
  await run.fire('click');
  assert.equal(run.textContent,'更新中…'); assert.ok(run.disabled);
  // The update owns no global busy lock: pages stay open for reading logs.
  assert.ok(!e['logs-tab'].disabled && !e['overview-tab'].disabled);
  assert.ok(!e['sub-refresh'].disabled);
  assert.match(e['sub-message'].textContent,/正在向核心请求更新/);
  run.onclick(); // a second click while in flight is ignored
  assert.equal(f.commands.filter(c=>c.includes("'update'")).length,1);
  f.flushUpdates();
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.match(e['sub-message'].textContent,/核心已更新「机场A」/);
  assert.equal(run.textContent,'更新'); assert.ok(!run.disabled);
});

test('provider update failures point at the log page',async()=>{
  const f=fixture({updateMode:'fail'}); await loaded(f); const e=f.elements;
  f.calls.items=[{tag:'机场B',file:'b.json',update_interval:'6h',enabled:true,loaded:true}];
  await e['subscriptions-tab'].fire('click');
  await e['sub-items'].querySelector('.sub-row button').fire('click');
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.match(e['sub-message'].textContent,/更新失败：控制器鉴权失败/);
  assert.match(e['sub-message'].textContent,/「日志」页/);
});

test('raw backend stderr is never shown on the update lane',async()=>{
  const f=fixture({updateMode:'raw'}); await loaded(f); const e=f.elements;
  f.calls.items=[{tag:'机场C',file:'c.json',update_interval:'12h',enabled:true,loaded:true}];
  await e['subscriptions-tab'].fire('click');
  await e['sub-items'].querySelector('.sub-row button').fire('click');
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.match(e['sub-message'].textContent,/更新失败，请重读配置/);
  assert.ok(!e['sub-message'].textContent.includes('curl'));
  assert.ok(!e['sub-message'].textContent.includes('127.0.0.1'));
});

test('a fake "更新失败：" prefix cannot smuggle a URL into the notice',async()=>{
  const f=fixture({updateMode:'leak'}); await loaded(f); const e=f.elements;
  f.calls.items=[{tag:'机场D',file:'d.json',update_interval:'24h',enabled:true,loaded:true}];
  await e['subscriptions-tab'].fire('click');
  await e['sub-items'].querySelector('.sub-row button').fire('click');
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.match(e['sub-message'].textContent,/更新失败，请重读配置/);
  assert.ok(!e['sub-message'].textContent.includes('https'));
  assert.ok(!e['sub-message'].textContent.includes('host.example'));
  assert.ok(!e['sub-message'].textContent.includes('user:token'));
});

test('a stale update reply never overwrites the next target page',async()=>{
  const f=fixture({updateMode:'hang'}); await loaded(f); const e=f.elements;
  f.calls.items=[{tag:'机场A',file:'a.json',update_interval:'24h',enabled:true,loaded:true}];
  await e['subscriptions-tab'].fire('click');
  await e['sub-items'].querySelector('.sub-row button').fire('click');
  assert.match(e['sub-message'].textContent,/正在向核心请求更新「机场A」/);
  e['target'].value='defaults'; await e['target'].fire('change');
  await new Promise(resolve=>setTimeout(resolve,15));
  f.flushUpdates(); // the old request finishes after the switch
  await new Promise(resolve=>setTimeout(resolve,15));
  assert.doesNotMatch(e['sub-message'].textContent,/核心已更新/);
});

// The parked-read scenarios share one body: the first custom-target
// subscriptions read hangs (the mock parks its reply), the page survives
// two target switches - each read really addressed its own target and
// rendered its own fresh list - and only then does the caller release the
// parked reply and observe the settled page.
async function parkedCustomReadScenario() {
  const first=[{tag:'机场A·旧custom',file:'a.json',update_interval:'24h',enabled:true,loaded:true}];
  const second=[{tag:'机场B·defaults',file:'b.json',update_interval:'12h',enabled:true,loaded:true}];
  const third=[{tag:'机场C·新custom',file:'c.json',update_interval:'6h',enabled:true,loaded:true}];
  const f=fixture({hangFirstSubRead:true}); await loaded(f); const e=f.elements;
  // A native click only: fire() bounded-waits for the entry read to settle,
  // but this read must stay pending - nothing rendered yet.
  f.calls.items=first; e['subscriptions-tab'].click();
  await waitFor(()=>f.firstSubRead.captured,'the first custom subscriptions read was never parked');
  assert.equal(e['sub-message'].textContent,'正在读取配置…');
  assert.equal(e['sub-items'].textContent,'');
  // The parked capture is the reply of that very moment: the first list.
  assert.deepEqual(JSON.parse(f.firstSubRead.captured.output).items.map(i=>i.tag),['机场A·旧custom']);
  f.calls.items=second;
  e.target.value='defaults'; await e.target.fire('change');
  await waitFor(()=>e['sub-items'].textContent.includes('机场B·defaults'),'the defaults list never rendered');
  assert.match(e['sub-mode-summary'].textContent,/编辑目标：默认模板订阅来源/);
  f.calls.items=third;
  e.target.value='custom'; await e.target.fire('change');
  await waitFor(()=>e['sub-items'].textContent.includes('机场C·新custom'),'the latest custom list never rendered');
  assert.match(e['sub-mode-summary'].textContent,/编辑目标：用户配置订阅来源/);
  const readTargets=()=>f.commands.filter(c=>c.includes("subscriptions.sh' 'read'"))
    .map(c=>c.match(/'read' '(custom|defaults)'/)[1]);
  assert.deepEqual(readTargets(),['custom','defaults','custom']);
  return { f, e, readTargets };
}

test('a parked early custom read released as an old success never disturbs the newest page',async()=>{
  const {f,e,readTargets}=await parkedCustomReadScenario();
  const notice=e['sub-message'].textContent;
  f.firstSubRead.release(true);
  await drainMicrotasks();
  // The stale old success repaints nothing: the newest list and the notice
  // survive untouched, the parked first list never backfills anywhere,
  // and the page never re-reads on its own.
  assert.ok(e['sub-items'].textContent.includes('机场C·新custom'));
  assert.ok(!e['sub-items'].textContent.includes('机场A·旧custom')&&!e['sub-items'].textContent.includes('机场B·defaults'));
  assert.equal(e['sub-message'].textContent,notice);
  assert.ok(!f.window.document.body.textContent.includes('机场A·旧custom'));
  assert.deepEqual(readTargets(),['custom','defaults','custom']);
});

test('a parked early custom read released as an old failure stays silent and never retries',async()=>{
  const {f,e,readTargets}=await parkedCustomReadScenario();
  const notice=e['sub-message'].textContent;
  f.firstSubRead.release(false);
  await drainMicrotasks();
  // The stale old failure keeps the newest list and never overwrites the
  // notice with the reading-failure text...
  assert.ok(e['sub-items'].textContent.includes('机场C·新custom'));
  assert.equal(e['sub-message'].textContent,notice);
  assert.doesNotMatch(e['sub-message'].textContent,/读取失败/);
  // ...it must not fall back to an extra complete request either, and the
  // sensitive sentinel never reaches the DOM.
  assert.equal(f.commands.filter(c=>c.includes("'complete'")).length,0,'a stale failure must not fall back to a complete read');
  assert.ok(!f.window.document.body.textContent.includes('SENTINEL'));
  assert.ok(!f.window.document.body.textContent.includes('user:token'));
  assert.deepEqual(readTargets(),['custom','defaults','custom']);
});

test('mode notices state manifest priority, corruption and the independent fallback',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.mode='primary'; await e['subscriptions-tab'].fire('click');
  await new Promise(r=>setTimeout(r,25)); // let the page-switch lazy read settle
  assert.match(e['sub-mode'].textContent,/providers\.json，清单只读/);
  assert.match(e['sub-mode'].textContent,/仅作备用.*默认模板仍独立保存/);
  f.calls.mode='invalid'; await e['sub-refresh'].fire('click');
  assert.match(e['sub-mode'].textContent,/格式异常/);
  assert.match(e['sub-mode'].textContent,/损坏不当作空清单/);
  assert.match(e['sub-mode'].textContent,/不会改用这里的配置文件/);
  f.calls.mode='web'; await e['sub-refresh'].fire('click');
  assert.match(e['sub-mode'].textContent,/默认模板独立保存/);
});

test('subscriptions title states the live providers tier, source and count',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  async function live(text) { f.calls.runtime=text; await e['refresh-status'].fire('click'); await loaded(f); return e['sub-live'].textContent; }
  // Mixed replies: the tier names the template/node mix, the parenthetical
  // the provider origin and count - both straight from the state fields.
  assert.equal(await live('on running 28 15 10 0 source=web:5\n'),'当前生效的 Providers：用户模板 · 用户节点（订阅页导入 5 个）');
  assert.equal(await live('on running 28 15 10 0 source=primary:3\n'),'当前生效的 Providers：用户模板 · 用户节点（providers.json 3 个）');
  assert.equal(await live('on fallback 20 15 10 0 source=web:2\n'),'当前生效的 Providers：默认模板 · 用户节点（订阅页导入 2 个）');
  assert.equal(await live('on running_default_providers 20 15 10 0\n'),'当前生效的 Providers：用户模板 · 默认节点兜底');
  assert.equal(await live('on default 20 15 10 0\n'),'当前生效的 Providers：默认模板 · 默认节点');
  // A running core that reported no source never gets an invented one.
  assert.equal(await live('on running 20 15 10 0\n'),'当前生效的 Providers：用户模板 · 用户节点');
  // The complete config is a source of its own and never stacks counts.
  assert.equal(await live('on running 20 15 10 0 source=complete\n'),'当前生效的 Providers：完整配置 · 不与散装配置和订阅叠加');
  assert.equal(await live('on setup 30 20 10 0\n'),'当前生效的 Providers：初始化模式 · 代理分组已阻断，无生效来源');
  // A stopped core simply has nothing effective.
  assert.equal(await live('off stopped 0 0 0 0\n'),'当前生效的 Providers：核心已停止，无生效来源');
});

test('a failed state read leaves the live providers unknown instead of guessed',async()=>{
  const f=fixture({failState:true}); await loaded(f); const e=f.elements;
  // The startup read already failed: the line states the unknown outright.
  assert.equal(e['sub-live'].textContent,'当前生效的 Providers：未知 · 状态读取失败，请刷新。');
  assert.match(e.runtime.textContent,/服务状态读取失败/);
  // A manual refresh keeps the honest unknown - never a guessed tier.
  await e['refresh-status'].fire('click'); await loaded(f);
  assert.match(e['sub-live'].textContent,/未知 · 状态读取失败/);
});

test('entering subscriptions refreshes the live line on demand, without polling or draft loss',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.runtime='on running 28 15 10 0 source=web:4\n';
  await e['subscriptions-tab'].fire('click'); await loaded(f);
  assert.match(e['sub-live'].textContent,/用户模板 · 用户节点（订阅页导入 4 个）/);
  e['sub-name'].value='草稿'; await e['sub-name'].fire('input');
  const states=()=>f.commands.filter(c=>c.endsWith("'state'")).length;
  // Going away and coming back refreshes exactly once per entry.
  await e['overview-tab'].fire('click'); await loaded(f);
  f.calls.runtime='on fallback 20 15 10 0 source=web:4\n';
  const before=states();
  await e['subscriptions-tab'].fire('click'); await loaded(f);
  assert.equal(states(),before+1);
  assert.match(e['sub-live'].textContent,/默认模板 · 用户节点/);
  // Idling on the page polls nothing: no further state reads arrive.
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(states(),before+1);
  // The manual overview refresh keeps the line fresh too, drafts intact.
  await e['overview-tab'].fire('click'); await loaded(f);
  f.calls.runtime='on default 20 15 10 0\n';
  await e['refresh-status'].fire('click'); await loaded(f);
  assert.match(e['sub-live'].textContent,/默认模板 · 默认节点/);
  await e['subscriptions-tab'].fire('click'); await loaded(f);
  assert.equal(e['sub-name'].value,'草稿');
  assert.ok(!e['subscriptions-dirty'].hidden);
});

test('mode rules fold behind the edit target; corruption stays open and loud',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.mode='primary'; await e['subscriptions-tab'].fire('click');
  await new Promise(r=>setTimeout(r,25)); // let the page-switch lazy read settle
  const box=e['sub-mode'];
  assert.equal(box.tagName,'DETAILS');
  assert.ok(!box.open);
  assert.match(e['sub-mode-summary'].textContent,/编辑目标：用户配置备用来源 · providers\.json 优先/);
  // The folded body still carries the full priority rules verbatim.
  assert.match(e['sub-mode-text'].textContent,/providers\.json，清单只读/);
  assert.match(e['sub-mode-text'].textContent,/默认模板仍独立保存，可单独兜底/);
  f.calls.mode='invalid'; await e['sub-refresh'].fire('click');
  // A corrupted manifest never folds away: it opens and stays a warning.
  assert.ok(e['sub-mode'].open);
  assert.match(e['sub-mode-summary'].textContent,/格式异常/);
  assert.match(e['sub-mode-text'].textContent,/损坏不当作空清单/);
  f.calls.mode='web'; await e['sub-refresh'].fire('click');
  assert.ok(!e['sub-mode'].open);
  assert.match(e['sub-mode-summary'].textContent,/providers\.json 为空时生效/);
  assert.ok(e['sub-mode'].classList.contains('warning')===false);
});

test('sub-refresh re-reads the running state itself; the mode line names the edited target',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const states=()=>f.commands.filter(c=>c.endsWith("'state'")).length;
  // On the custom target the folded goal names 用户配置, not a hard-coded 用户模板.
  await e['subscriptions-tab'].fire('click'); await loaded(f);
  assert.match(e['sub-mode-summary'].textContent,/编辑目标：用户配置订阅来源 · providers\.json 为空时生效/);
  // Switching to the default template renames the goal line.
  e.target.value='defaults'; await e.target.fire('change'); await loaded(f);
  await e['subscriptions-tab'].fire('click'); await loaded(f);
  assert.match(e['sub-mode-summary'].textContent,/编辑目标：默认模板订阅来源 · providers\.json 为空时生效/);
  // Pressing the page's own 重读配置 refreshes the live line in the same
  // round - no detour through the overview refresh button.
  f.calls.runtime='on running 28 15 10 0 source=web:4\n';
  const before=states();
  f.calls.mode='primary'; await e['sub-refresh'].fire('click'); await loaded(f);
  for (let i=0;i<100 && states()===before;i++) await new Promise(r=>setTimeout(r,2));
  assert.equal(states(),before+1);
  assert.match(e['sub-live'].textContent,/用户模板 · 用户节点（订阅页导入 4 个）/);
  assert.match(e['sub-mode-summary'].textContent,/编辑目标：默认模板备用来源 · providers\.json 优先/);
  // The draft-discard confirm on the refresh stays: rejecting it keeps the
  // draft and skips both re-read and state sync.
  f.calls.items=[{tag:'机场A',file:'a.json',update_interval:'24h',enabled:true,loaded:true}];
  f.calls.mode='web'; await e['sub-refresh'].fire('click'); await loaded(f);
  const more=e['sub-items'].querySelector('details.sub-more'); more.open=true;
  const toggle=more.querySelector('input[type=checkbox]');
  toggle.checked=false; toggle.dispatchEvent(new f.window.Event('change',{bubbles:true}));
  f.denyConfirm();
  const rejected=states(); f.calls.runtime='off stopped 0 0 0 0\n';
  await e['sub-refresh'].fire('click'); await loaded(f);
  assert.equal(f.confirmations.at(-1),'继续将放弃其他未保存的来源修改，是否继续？');
  assert.equal(states(),rejected);
  assert.match(e['sub-live'].textContent,/订阅页导入 4 个/);  // no state re-read happened
});

test('full and fragment import helps state the exact takeover rules',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  await e['subscriptions-tab'].fire('click');
  e['sub-full'].checked=true; await e['sub-full'].fire('change');
  assert.ok(!e['sub-full-help'].hidden);
  // Short notice: trusted JSON, the takeover path and the no-stacking rule stay on the page.
  assert.match(e['sub-full-help'].textContent,/仅导入可信的独立 JSON/);
  assert.match(e['sub-full-help'].textContent,/config\/config\.json/);
  assert.match(e['sub-full-help'].textContent,/不叠加/);
  assert.match(e['sub-full-help'].textContent,/完整配置生效时，页面设置的指定应用分流和回家路由不生效。$/);
  e['sub-full'].checked=false; e['sub-fragment'].checked=true; await e['sub-fragment'].fire('change');
  assert.ok(!e['sub-fragment-help'].hidden);
  assert.match(e['sub-fragment-help'].textContent,/^首次使用，先添加订阅或导入本地节点，再导入应用和回家路由设置。/);
  assert.match(e['sub-fragment-help'].textContent,/按原文件名替换同名文件/);
  assert.match(e['sub-fragment-help'].textContent,/providers\.json 非空时优先于订阅来源、不合并/);
  // The detailed rules, every filename and the relative-path note ride in the help chapter.
  assert.match(e['help-sub-full'].textContent,/优先于所有散装配置和订阅来源，不与任何设置叠加/);
  assert.match(e['help-sub-full'].textContent,/相对路径以模块数据目录为准/);
  assert.match(e['help-sub-fragment'].textContent,/base\.json、dns\.json、route\.json、groups\.json、include-packages\.json、home-network\.json 或 policy\.json/);
  assert.match(e['help-sub-fragment'].textContent,/非空时优先于订阅页来源，两者不合并/);
  assert.match(e['help-sub-fragment'].textContent,/默认模板不受影响/);
  // The remote tab carries a visible trusted-address reminder pointing at the remote chapter.
  e['sub-fragment'].checked=false; await e['sub-fragment'].fire('change');
  await e['sub-remote'].fire('click');
  assert.ok(!e['sub-remote-fields'].hidden);
  assert.match(e['sub-remote-fields'].textContent,/仅添加可信地址/);
  assert.ok(e['sub-remote-fields'].querySelector('button[data-help="help-sub-remote"]'));
  assert.match(e['help-sub-remote'].textContent,/远程订阅可设置更新周期/);
  assert.match(e['help-sub-remote'].textContent,/请确认新地址可信/);
});

test('local configuration opens a private read-only viewer; deletion is folded and confirmed',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.sub={tag:'本地测试'}; await e['subscriptions-tab'].fire('click');
  const row=e['sub-items'].querySelector('.sub-row');
  assert.equal(row.querySelector('button').textContent,'查看');
  assert.doesNotMatch(row.textContent,/删除/);
  const more=e['sub-items'].querySelector('details'); assert.ok(!more.open);
  await row.querySelector('button').fire('click');
  assert.equal(f.calls.view.file,'a.txt'); assert.equal(f.calls.view.revision,revision);
  assert.ok(e['sub-viewer'].open && e['sub-view-text'].readOnly);
  assert.equal(e['sub-view-title'].textContent,'本地测试');
  assert.equal(e['sub-view-text'].value,'中文节点\n</textarea><script>bad()</script>');
  assert.equal(e['sub-viewer'].querySelector('script'),null);
  await e['sub-view-close'].fire('click'); assert.ok(!e['sub-viewer'].open);
  assert.equal(e['sub-view-text'].value,'');
  f.denyConfirm(); more.open=true; await more.querySelector('button.delete').fire('click');
  assert.equal(f.confirmations.length,1);
  assert.ok(!f.commands.some(c=>c.includes("'delete'")));
});

test('custom configuration local files use inventory tags, not arbitrary paths',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.mode='primary'; f.calls.primary=[{tag:'已有配置',type:'local'}];
  await e['subscriptions-tab'].fire('click');
  assert.equal(e['sub-editor'].querySelector('summary').textContent,'新增配置');
  assert.equal(e['sub-manifest'].querySelector('h2').textContent,'自定义配置');
  assert.doesNotMatch(e['sub-primary'].textContent,/删除/);
  await e['sub-primary'].querySelector('button').fire('click');
  assert.equal(f.calls.view.primary,true); assert.equal(f.calls.view.tag,'已有配置');
  assert.equal(f.calls.view.path,undefined); assert.ok(e['sub-viewer'].open);
  await e['sub-view-close'].fire('click');
});

test('subscription uploads preserve independent drafts, chunk Unicode safely, and hide inactive updates', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  group(e); await e['home-tab'].fire('click'); e['home-add'].click();
  assert.equal(e['home-panel'].parentElement,e['rules-panel'].parentElement);
  assert.ok(!e['home-panel'].hidden && e['rules-panel'].hidden);
  await e['subscriptions-tab'].fire('click');
  assert.equal(e['subscriptions-tab'].parentElement.children.length,4);
  const body='# '+ '中文'.repeat(10000)+'\nproxies: []';
  e['sub-manual'].open=true; e['sub-name'].value='测试'; e['sub-text'].value=body;
  await e['sub-add'].fire('click');
  assert.equal(f.calls.chunks.length,2);
  assert.equal(Buffer.concat(f.calls.chunks).toString(),body);
  assert.equal(f.calls.sub.size,Buffer.byteLength(body));
  assert.ok(!e['groups-dirty'].hidden && !e['home-dirty'].hidden);
  e['sub-link'].click();e['sub-name'].value='节点';e['sub-uri'].value='vless://x\nvless://y';
  await e['sub-add'].fire('click');assert.match(e['sub-message'].textContent,/一条/);
  e['sub-uri'].value='vless://x';await e['sub-add'].fire('click');assert.equal(f.calls.sub.format,'txt');
  e['sub-remote'].click(); e['sub-name'].value='备用'; e['sub-url'].value='https://test.invalid/private';
  f.calls.mode='primary';await e['sub-add'].fire('click');
  assert.equal(f.calls.sub.interval,'24h');assert.equal(e['sub-url'].value,'');
  assert.match(e['sub-mode'].textContent,/优先使用.*providers.json/);
  assert.ok(e['sub-items'].querySelector('.sub-row button').disabled);
  assert.doesNotMatch(e['sub-items'].textContent,/private/);
  f.calls.mode='web';await e['sub-refresh'].fire('click');assert.match(e['sub-items'].textContent,/更新/);
  assert.ok(!e['sub-items'].querySelector('.sub-row button').disabled);
  await e['sub-items'].querySelector('button').fire('click');
  await new Promise(resolve=>setTimeout(resolve,10)); // let the detached update settle
  assert.match(e['sub-message'].textContent,/核心已更新/);
  assert.equal(f.saves.length,0);
});

test('merge keeps missing selections, merges multi-user apps and ignores invalid info', () => {
  const apps = core.mergeApps(['com.a', 'com.a', 'android'], [null, { packageName: 'com.a', appLabel: '中文', isSystem: false, userId: 0 }, { packageName: 'com.a', userId: 10 }, { packageName: 'com.a', error: 'not found' }], ['org.missing']);
  assert.equal(apps.length, 2);
  assert.deepEqual(apps.find(a => a.packageName === 'com.a').users, [0, 10]);
  assert.equal(apps.find(a => a.packageName === 'org.missing').installed, false);
});

test('search and selected/user/system filters', () => {
  const app = { packageName: 'com.example.app', label: '测试 APP', isSystem: false };
  assert.ok(core.matches(app, ' app ', 'user', new Set()));
  assert.ok(core.matches(app, '测试', 'all', new Set()));
  assert.ok(!core.matches(app, '', 'selected', new Set()));
  assert.ok(!core.matches(app, '', 'system', new Set()));
  assert.ok(core.matches(app, '', 'selected', new Set(['com.example.app'])));
});

test('modern KSU bridge renders labels safely and preserves missing packages on save', async () => {
  const f = fixture(); await loaded(f);
  const e = f.elements;
  assert.equal(e.apps.children.length, 3);
  const row = [...e.apps.children].find(r => r.querySelector('.app-pkg').textContent === 'com.example.keep');
  assert.equal(row.querySelector('.app-name').textContent, '<img src=x onerror=bad()>');
  assert.equal(row.children[1].children.length, 2);
  assert.equal(row.querySelector('small').children.length, 2);
  assert.match(row.title, /0、10/);
  assert.equal(row.children[2].src, 'ksu://icon/com.example.keep');
  assert.equal(row.children[2].loading, 'lazy');
  await row.children[2].fire('error');
  assert.equal(row.children[2].getAttribute('src'), 'app-placeholder.svg');
  assert.ok(e['apps-save'].disabled);
  e.search.value = 'com.example.system'; await e.search.fire('input');
  await e['select-visible'].fire('click');
  assert.ok(!e['apps-save'].disabled);
  await e['apps-save'].fire('click');
  assert.deepEqual(f.saves[0].packages, ['com.example.keep', 'com.example.system', 'org.missing.app']);
  assert.equal(f.saves[0].revision, revision);
  assert.deepEqual(JSON.parse(Buffer.from(f.commands.at(-1).split("'").at(-2),'base64').toString()),{revision,packages:f.saves[0].packages});
  assert.equal(f.checks.length,0);
  assert.match(e.message.textContent, /重启核心/);
  assert.ok(f.commands.every(c => !/restart|action\.sh|ksud.*grant/.test(c)));
});

test('selection count tracks checks, not search or filter size', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  // The selected count may carry a "匹配 N 项 ·" prefix while narrowed; only
  // the checked total matters here.
  const count=n=>assert.match(e['visible-count'].textContent,new RegExp(`已选 ${n} / 3$`));
  count(2);
  e.search.value='system'; await e.search.fire('input'); f.paint(); count(2);
  assert.match(e.count.textContent,/匹配 1 项/);
  e.apps.querySelector('input').click(); count(3);
  e['clear-visible'].click(); count(2);
  e['select-visible'].click(); count(3);
  e.search.value=''; e.filter.value='selected'; await e.filter.fire('change');
  e.apps.querySelector('input').click(); count(2);
  e['clear-visible'].click(); count(0);
});

test('matched count scopes bulk buttons to every filtered result; empty state resets locally', async () => {
  const packages = ['com.example.keep', ...Array.from({length: 120}, (_, i) => `org.bulk.p${String(i).padStart(3, '0')}`)];
  const f = fixture({packages}); await loaded(f); const e = f.elements;
  // android fails the package pattern, so the list is 2 installed + 120 kept
  // package names: every total below is 122.
  assert.equal(e['visible-count'].textContent, '已选 121 / 122');
  assert.ok(!e['apps-bulk'].classList.contains('filtered'));
  e.search.value = 'org.bulk.p'; await e.search.fire('input'); f.paint();
  assert.ok(e['apps-bulk'].classList.contains('filtered'));
  assert.equal(e['visible-count'].textContent, '匹配 120 项 · 已选 121 / 122');
  assert.ok(e.apps.children.length < 25);  // virtualized: the buttons act far beyond the painted rows
  await e['clear-visible'].fire('click');
  assert.equal(e['visible-count'].textContent, '匹配 120 项 · 已选 1 / 122');
  assert.match(e.count.textContent, /未保存 120 项/);
  await e['select-visible'].fire('click');
  // An offscreen result (only ~16 rows are painted) is covered too.
  e.search.value = 'org.bulk.p119'; await e.search.fire('input'); f.paint();
  assert.equal(e['visible-count'].textContent, '匹配 1 项 · 已选 121 / 122');
  // No match: the empty state explains and offers a local reset with no shell call.
  e.search.value = 'org.bulk.none'; await e.search.fire('input'); f.paint();
  assert.ok(!e.empty.hidden && e['reset-filters'].hidden === false);
  assert.equal(e['empty-title'].textContent, '没有匹配的应用');
  const calls = f.commands.length;
  await e['reset-filters'].fire('click');
  assert.equal(f.commands.length, calls);
  assert.equal(e.search.value, ''); assert.equal(e.filter.value, 'all');
  assert.ok(e.empty.hidden);
  assert.equal(e['visible-count'].textContent, '已选 121 / 122');
  assert.ok(!e['apps-bulk'].classList.contains('filtered'));
  // The category select narrows the same way and unchecks still reach all matches.
  e.filter.value = 'user'; await e.filter.fire('change');
  assert.equal(e['visible-count'].textContent, '匹配 1 项 · 已选 121 / 122');
  await e['clear-visible'].fire('click');
  assert.equal(e['visible-count'].textContent, '匹配 1 项 · 已选 120 / 122');
});

test('overview active policy and node source', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  async function state(reply, title) {
    f.calls.runtime=reply;
    await e['refresh-status'].fire('click'); await loaded(f);
    assert.equal(e.runtime.querySelector('.rt-main').textContent,title,reply);
  }
  for (const [policy,label] of [['builtin','内置策略规则'],['user','用户策略规则']]) {
    for (const [status,nodes] of [['running','用户节点'],['running_default_providers','兜底节点']]) {
      await state(`on ${status} 28 15 10 0 policy=${policy} source=web:4`,
        `运行中 · ${label} · ${nodes}`);
      assert.equal(e.runtime.children.length,3);
      assert.equal(e.runtime.querySelector('.rt-cost').textContent,'上次启动耗时 2.8 秒');
      assert.equal(e.runtime.children[1].textContent,'节点来源：订阅页 · 已加载 4 个');
      assert.equal(e.runtime.children[2].textContent,'构建与检查 1.5 秒 · 启动 1.0 秒');
      assert.equal(e['sub-live'].textContent,'当前生效的 Providers：用户模板 · '+
        (status==='running'?'用户节点':'默认节点兜底')+'（订阅页导入 4 个）');
    }
    await state(`on running 0 0 0 0 source=complete policy=${policy}`,'运行中 · 完整 Sing-box 配置');
    await state(`on setup 0 0 0 0 policy=${policy}`,'运行中 · 初始化模式 · 代理分组已阻断');
    assert.ok(!e['fallback-hint'].hidden);
    await state(`on fallback 0 0 0 0 policy=${policy}`,'运行中 · 默认配置 · 用户节点');
    await state(`on default 0 0 0 0 policy=${policy}`,'运行中 · 完整默认配置');
    await state(`off running 0 0 0 0 policy=${policy}`,'已停止');
    await state(`recovering running 0 0 0 0 policy=${policy}`,'守护进程运行中 · 用户配置');
  }
  for (const fields of ['', 'policy=', 'policy=unknown', 'policy=Builtin', 'policy=user:1',
    'policy=builtin=extra', 'xpolicy=builtin', 'policy=builtin policy=builtin',
    'policy=user policy=builtin', 'policy=builtin policy=', 'policy=invalid policy=user']) {
    await state(`on running 0 0 0 0 ${fields}`,'运行中 · 用户配置');
    await state(`on running_default_providers 0 0 0 0 ${fields}`,'运行中 · 用户配置 · 默认节点');
  }
});

test('setup shows fallback instructions and links to the active local panel', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  async function state(text) { f.calls.runtime=text; await e['refresh-status'].fire('click'); await loaded(f); }
  await state('on setup 30 20 10 0 panel=9090');
  assert.ok(e['service-enabled'].checked && !e['fallback-hint'].hidden);
  assert.match(e.runtime.textContent,/初始化模式/); assert.match(e['fallback-hint'].textContent,/默认模板.*订阅.*重启核心/);
  assert.equal(e['core-panel'].href,'http://127.0.0.1:9090/ui/');
  await state('on running 23 fallback=empty panel=65536');
  assert.match(e['fallback-hint'].textContent,/尚未配置兜底/);
  assert.equal(e['core-panel'].href,'http://127.0.0.1:9999/ui/');
  await state('on running_default_providers 20 panel=9999');
  assert.ok(e['fallback-hint'].hidden); assert.match(e.runtime.textContent,/默认节点/);
});

test('built overview traffic connects to the reported panel socket, never blindly', async () => {
  const f=fixture({traffic:true}); await loaded(f); const e=f.elements;
  try {
    await e['overview-tab'].fire('click');
    assert.equal(f.trafficSockets.length,0);  // the initial state carries no panel: no blind connection
    assert.equal(e['traffic-status'].textContent,'核心运行中，等待面板端口');
    f.calls.runtime='on running 28 15 10 0 panel=9090\n';
    await e['refresh-status'].fire('click'); await loaded(f);
    assert.equal(f.trafficSockets.length,1);
    assert.equal(f.trafficSockets[0].url,'ws://127.0.0.1:9090/traffic');
    assert.deepEqual(f.trafficSockets[0].sent,[]);  // no token is ever sent
    assert.ok(!f.commands.some(c=>c.includes('studio-traffic.sh')));  // WS mode never uses the root bridge
    f.trafficSockets[0].open();
    f.trafficSockets[0].message({up:409600,down:819200});
    assert.equal(e['traffic-up'].textContent,'400 KB/s');
    assert.equal(e['traffic-down'].textContent,'800 KB/s');
    assert.equal(e['traffic-scale'].textContent,'800 KB/s');
    assert.match(e['traffic-status'].textContent,/更新于 /);
  } finally { await new Promise(r => setTimeout(r, 40)); f.window.happyDOM.close(); }  // let in-flight page RPCs settle first
});

test('a reported secret keeps the authenticated differencing path, never a plain socket', async () => {
  const f=fixture({traffic:true}); await loaded(f); const e=f.elements;
  try {
    await e['overview-tab'].fire('click');
    f.calls.runtime='on running 28 15 10 0 panel=9090 secret=1\n';
    const seenTraffic=f.calls.traffic||0, stale=e['traffic-status'].textContent;
    await e['refresh-status'].fire('click'); await loaded(f);
    // loaded() only observes reload.disabled and returns immediately here, while the authenticated
    // poll resolves through a queueMicrotask chain in the mock bridge — wait for the real callback
    // condition (a fresh studio-traffic call whose result has replaced the stale status text).
    for (let i=0; i<100 && (!((f.calls.traffic||0)>seenTraffic) || e['traffic-status'].textContent===stale); i++)
      await new Promise(r=>setTimeout(r,2));
    assert.equal(f.trafficSockets.length,0);  // a secret never means a token-less WebSocket
    assert.ok(f.commands.some(c=>c.includes('studio-traffic.sh')));
    assert.ok((f.calls.traffic||0) >= 1);
    assert.equal(e['traffic-up'].textContent,'—');  // baseline only, no rate yet
    assert.equal(e['traffic-status'].textContent,'正在采样…');
  } finally { await new Promise(r => setTimeout(r, 40)); f.window.happyDOM.close(); }  // let in-flight page RPCs settle first
});

test('overview alone shows status and help; service changes leave policy and drafts intact', async () => {
  const f=fixture(); await loaded(f); const e=f.elements, sw=e['service-enabled'];
  e['select-visible'].click();
  for (const page of ['apps','rules','groups','subscriptions','overview']) {
    await e[page+'-tab'].fire('click');
    assert.equal(!!e.runtime.closest('[hidden]'),page!=='overview');
    assert.equal(e['overview-help'].hidden,page!=='overview');
    assert.equal(!!e['policy-enabled'].closest('[hidden]'),page!=='rules');
  }
  assert.ok(sw.checked && !sw.disabled && e['policy-enabled'].checked);
  sw.checked=false; const stop=sw.fire('change');
  assert.ok(sw.disabled && e['policy-enabled'].disabled);
  sw.dispatchEvent(new f.window.Event('change')); await stop;
  assert.equal(f.commands.filter(c=>c.endsWith("'stop'")).length,1);
  assert.ok(!sw.checked && !sw.disabled && e['policy-enabled'].checked);
  assert.match(e.runtime.textContent,/已停止/);
  assert.equal(f.saves.length,0);
  await e['rules-tab'].fire('click');
  e['policy-enabled'].checked=false; await e['policy-enabled'].fire('change');
  assert.equal(f.calls.service,'off');
  e['overview-tab'].click(); sw.checked=true; const starting=sw.fire('change');
  assert.ok(sw.disabled && !sw.checked);
  assert.equal(e.runtime.textContent,'sing box启动中');
  f.paint(); await starting;
  assert.match(e.runtime.textContent,/运行中/);
  assert.ok(sw.checked && !e['policy-enabled'].checked);
  assert.equal(f.saves.length,1); assert.equal(f.checks.length,0);
  e['apps-tab'].click(); assert.ok(!e['apps-save'].disabled);
  assert.equal(e['visible-count'].textContent,'已选 3 / 3');
});

test('restart locks controls, retains drafts and cannot start a stopped core',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements, restart=e['service-restart'];
  e['select-visible'].click(); await e['overview-tab'].fire('click');
  assert.ok(!restart.disabled);
  const task=restart.fire('click');
  assert.ok(restart.disabled && e['service-enabled'].disabled);
  assert.match(e.runtime.textContent,/正在重启/);
  restart.click(); f.paint(); await task;
  assert.equal(f.commands.filter(c=>c.endsWith("'restart'")).length,1);
  assert.ok(!restart.disabled && e['service-enabled'].checked && !e['apps-dirty'].hidden);
  assert.equal(f.saves.length,0);
  f.calls.service='off'; await e['refresh-status'].fire('click'); assert.ok(restart.disabled);
});

test('failed service control resyncs with watcher; refresh detects external state', async () => {
  const f=fixture(); await loaded(f); const e=f.elements, sw=e['service-enabled'];
  await e['overview-tab'].fire('click'); f.calls.failService=true;
  for (const state of ['on','off','unknown']) {
    f.calls.service=state; await e['refresh-status'].fire('click');
    if (state==='unknown') { assert.ok(sw.disabled); break; }
    sw.checked=state==='off'; await sw.fire('change');
    assert.equal(sw.checked,state==='on'); assert.match(e.message.textContent,/已有 Action/);
  }
});

test('legacy manager package API is supported', async () => {
  const f = fixture({ bridge: 'legacy' }); await loaded(f);
  assert.match(f.elements.source.textContent, /管理器包管理 API/);
  assert.ok(!f.commands.some(c => c.includes("'list'")));
});

test('missing and broken manager API use package-only Android fallback', async () => {
  for (const bridge of ['fallback', 'broken']) {
    const f = fixture({ bridge }); await loaded(f);
    assert.match(f.elements.source.textContent, /兼容模式/);
    assert.ok(f.commands.some(c => c.includes("'list'")));
    assert.ok(f.elements['filter-user'].disabled && f.elements['filter-system'].disabled);
    assert.match(f.elements.runtime.textContent, /用户配置.*2\.8 秒/s);
    assert.match(f.elements.runtime.textContent, /构建与检查 1\.5 秒.*启动 1\.0 秒/);
  }
});

test('the runtime status renders the regular reply as three safe DOM lines',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const row=()=>e.runtime.children[0];
  // The regular running reply: status and the last-start duration share one
  // flex row (duration pushed right), then the node source line, then the
  // build/start/repair timings - each its own block line.
  f.calls.runtime='on running 44 15 10 5 source=web:4\n';
  await e['refresh-status'].fire('click'); await loaded(f);
  assert.equal(e.runtime.children.length,3);
  assert.equal(row().className,'rt-row');
  assert.equal(row().children[0].className,'rt-main');
  assert.equal(row().children[0].textContent,'运行中 · 用户配置');
  assert.equal(row().children[1].className,'rt-cost');
  assert.equal(row().children[1].textContent,'上次启动耗时 4.4 秒');
  assert.equal(e.runtime.children[1].className,'rt-source');
  assert.equal(e.runtime.children[1].textContent,'节点来源：订阅页 · 已加载 4 个');
  assert.equal(e.runtime.children[2].className,'rt-build');
  assert.equal(e.runtime.children[2].textContent,'构建与检查 1.5 秒 · 启动 1.0 秒 · 修复 0.5 秒');
  assert.equal(e.runtime.textContent,'运行中 · 用户配置 上次启动耗时 4.4 秒\n节点来源：订阅页 · 已加载 4 个\n构建与检查 1.5 秒 · 启动 1.0 秒 · 修复 0.5 秒');
  // Exactly the built nodes - no markup from the reply is ever parsed in.
  assert.equal(e.runtime.querySelectorAll('*').length,5);
  // A zero cost and a zero repair keep their original absence.
  f.calls.runtime='on running 0 15 10 0 source=primary:3\n';
  await e['refresh-status'].fire('click'); await loaded(f);
  assert.equal(e.runtime.children.length,3);
  assert.ok(!row().querySelector('.rt-cost'));
  assert.equal(row().children[0].textContent,'运行中 · 用户配置');
  assert.equal(e.runtime.children[1].textContent,'节点来源：自定义清单 · 已加载 3 个');
  assert.equal(e.runtime.children[2].textContent,'构建与检查 1.5 秒 · 启动 1.0 秒');
  // The complete-config warning keeps its condition as its own line.
  f.calls.runtime='on running 28 15 10 0 selected=complete\n';
  await e['refresh-status'].fire('click'); await loaded(f);
  assert.equal(e.runtime.children.length,3);
  assert.equal(e.runtime.children[1].className,'rt-warn');
  assert.equal(e.runtime.children[1].textContent,'完整配置未在运行，若已重启请查看日志。');
  assert.equal(e.runtime.children[2].className,'rt-build');
  // A stopped-with-error reply stays a plain row without the duration; the
  // timing line keeps its own numeric condition even for stopped states.
  f.calls.runtime='off error 0 0 0 0\n';
  await e['refresh-status'].fire('click'); await loaded(f);
  assert.equal(e.runtime.children.length,2);
  assert.equal(row().className,'rt-row');
  assert.equal(row().children[0].textContent,'已停止 · 上次启动失败');
  assert.ok(!row().querySelector('.rt-cost'));
  assert.equal(e.runtime.children[1].className,'rt-build');
  assert.equal(e.runtime.children[1].textContent,'构建与检查 0.0 秒 · 启动 0.0 秒');
  assert.equal(e.runtime.textContent,'已停止 · 上次启动失败\n构建与检查 0.0 秒 · 启动 0.0 秒');
});

test('ordinary browser fails closed without leaving target selector disabled', async () => {
  const f = fixture({ bridge: 'none' }); await loaded(f);
  assert.match(f.elements.message.textContent, /管理器 root 桥接/);
  assert.ok(f.elements['apps-save'].disabled);
  assert.ok(!f.elements.target.disabled);
});

test('read failure clears list and allows reload/target selection', async () => {
  const f = fixture({ failRead: true }); await loaded(f);
  assert.equal(f.elements.apps.children.length, 0);
  assert.ok(f.elements['apps-save'].disabled);
  assert.ok(!f.elements.target.disabled);
  assert.match(f.elements.message.textContent, /Synthetic/);
});

test('target switch confirmation preserves unsaved selection when cancelled', async () => {
  const f = fixture(); await loaded(f);
  await f.elements['select-visible'].fire('click');
  f.denyConfirm(); f.elements.target.value = 'defaults';
  await f.elements.target.fire('change');
  assert.equal(f.elements.target.value, 'custom');
  assert.ok(!f.elements['apps-save'].disabled);
});

test('defaults saves are routed independently and empty save requires confirmation', async () => {
  const f = fixture(); await loaded(f);
  f.elements.target.value = 'defaults'; await f.elements.target.fire('change');
  await f.elements['clear-visible'].fire('click');
  await f.elements['apps-save'].fire('click');
  assert.deepEqual(f.saves[0].packages, []);
  assert.ok(f.confirmations.some(t => t.includes('共享网络')));
  assert.ok(f.commands.some(c => c.includes("'save-apps' 'defaults'")));
});

test('save conflict reports error and keeps dirty selection', async () => {
  const f = fixture({ failSave: true }); await loaded(f);
  await f.elements['select-visible'].fire('click');
  await f.elements['apps-save'].fire('click');
  assert.match(f.elements.message.textContent, /changed/);
  assert.ok(!f.elements['apps-save'].disabled);
  assert.match(f.elements.count.textContent, /未保存/);
});

test('large lists preserve offscreen choices and apply bulk changes to the full latest search', async () => {
  const packages = Array.from({length: 2000}, (_, i) => `org.synthetic.p${String(i).padStart(4, '0')}`);
  const f = fixture({packages}); await loaded(f);
  const e = f.elements;
  const first = e.apps.children[0];
  assert.ok(e.apps.children.length < 25);
  first.children[0].checked = !first.children[0].checked;
  await first.children[0].fire('change');
  assert.equal(e['apps-save'].disabled, false);
  e['app-scroll'].scrollTop = 58000; await e['app-scroll'].fire('scroll'); f.paint();
  assert.ok(e.apps.children.length < 25 && !e.apps.contains(first));
  e['app-scroll'].scrollTop = 0; await e['app-scroll'].fire('scroll'); f.paint();
  const checkbox = e.apps.children[0].children[0];
  assert.equal(checkbox.checked, first.children[0].checked);
  checkbox.checked = !checkbox.checked; await checkbox.fire('change');
  assert.equal(e['apps-save'].disabled, true);
  e.search.value = 'org.synthetic'; await e.search.fire('input');
  e.search.value = 'org.synthetic.p1'; await e.search.fire('input');
  await e['clear-visible'].fire('click'); f.paint();
  await e['apps-save'].fire('click');
  assert.deepEqual(f.saves[0].packages, packages.slice(0, 1000));
  assert.equal(e.apps.children.length, 0);
});

test('switching templates re-reads the whitelist but reuses the package inventory until refresh', async () => {
  const f = fixture(); await loaded(f);
  f.elements.target.value = 'defaults'; await f.elements.target.fire('change');
  assert.equal(f.calls.list, 1);
  assert.ok(f.commands.some(c => c.includes("'read' 'defaults'")));
  await f.elements.reload.fire('click');
  assert.equal(f.calls.list, 2);
});

function action(parent, name) {
  const btn = [...parent.querySelectorAll('button')].find(b => b.textContent === name);
  assert.ok(btn, `Missing ${name}`); btn.click();
}
test('manual Home presets are editable drafts and require a source before activation', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  e['groups-tab'].click(); action(e['group-presets'],'＋ Home LAN');
  action(e.groups,'编辑'); assert.equal(e['entry-enabled'].checked,false);
  e['entry-enabled'].checked=true; e.accept.click(); assert.match(e['editor-error'].textContent,/来源/);
  e.fields.querySelector('.chips input').checked=true; e.accept.click();
  await e['groups-save'].fire('click'); assert.equal(f.saves[0].policy.groups[0].enabled,true);
  await e['home-tab'].fire('click'); action(e['home-presets'],'＋ 家庭局域网');
  assert.equal(e['home-routes'].querySelector('select').value,'Home LAN');
  assert.equal(e['home-routes'].querySelector('input').checked,false);
});
function group(e) {
  e['groups-tab'].click(); e['add-group'].click();
  e['entry-name'].value = '新组 🌐'; e.include.value = '东京\nHK.+'; e.exclude.value = '测试';
  e.accept.click(); assert.match(e['editor-error'].textContent,/来源/);
  e.fields.querySelector('.chips input').checked = true; e.accept.click();
  assert.ok(!e.editor.open,e['editor-error'].textContent);
}
function rule(e) {
  e['rules-tab'].click(); e['add-rule'].click(); e['entry-name'].value = '测试域名';
  e['rule-values'].value = 'example.org\nexample.com\nexample.org';
  e['target-choice'].value = e['target-choice'].querySelector('option[value^="c:"]').value;
  e.accept.click(); assert.ok(!e.editor.open,e['editor-error'].textContent);
}
// A rule draft onto a builtin outbound needs no committed group first, so a
// test can drive the real rules save without any groups save in the way.
function directRule(e) {
  e['rules-tab'].click(); e['add-rule'].click(); e['entry-name'].value = '直连域名';
  e['rule-values'].value = 'example.org';
  e['target-choice'].value = 'b:direct'; e.accept.click();
  assert.ok(!e.editor.open,e['editor-error'].textContent);
}
test('app picker alone compares first pure package policy, template and runtime, preserving selections across filters', async () => {
  const packages=['com.example.keep','com.example.system','org.missing.app'];
  const template={rules:[{packages:packages.slice(0,2),outbound:'AI'}]};
  const rules=[{id:'custom',name:'币安',enabled:true,priority:'high',type:'package_name',values:[packages[0]],target:{kind:'builtin',tag:'主组'}}];
  const routes={template,state:'running',runtime:{included:packages,rules:[{packages:[packages[0]],outbound:'主组'},...template.rules]}};
  const f=fixture({packages,rules,routes}); await loaded(f); const e=f.elements;
  // The app page prefetches the template projection once per revision for
  // the FakeIP markers; the rule editor itself still reads nothing until a
  // package rule type is chosen.
  const seen=f.commands.length;
  e['rules-tab'].click(); assert.doesNotMatch(e.rules.textContent,/AI|com.example.keep/);
  e['add-rule'].click(); assert.ok(f.commands.slice(seen).every(c => !c.includes('app-routes.sh')));
  e['rule-type'].value='package_name'; await e['rule-type'].fire('change'); await new Promise(resolve=>setTimeout(resolve,0));
  const list=e['rule-app-list'], scope=e['rule-app-filter'];
  assert.match(e['rule-app-info'].textContent,/已对照/);
  assert.match(scope.textContent,/已指定 2未指定 1/); assert.equal(list.querySelectorAll(':checked').length,0);
  const box=list.querySelector('input[value="com.example.keep"]');
  assert.match(box.parentElement.textContent,/主组 · 自定义「币安」原模板 → AI与运行配置一致/);
  box.click(); assert.match(e['rule-app-picker'].textContent,/更靠前/);
  scope.value='other'; await scope.fire('change'); assert.equal(list.querySelectorAll('input').length,1);
  assert.match(list.textContent,/跟随分流/);
  action(e['rule-app-picker'],'只看已选'); assert.equal(list.querySelector('input:checked').value,packages[0]);
  e.cancel.click(); action(e.rules,'编辑'); await new Promise(resolve=>setTimeout(resolve,0));
  assert.doesNotMatch(e['rule-app-picker'].textContent,/更靠前/);
  e['target-choice'].value='b:direct'; e.accept.click(); action(e.rules,'编辑'); await new Promise(resolve=>setTimeout(resolve,0));
  assert.match(e['rule-app-list'].textContent,/未保存草稿 → direct/); e.cancel.click();
  await e['rules-save'].fire('click'); action(e.rules,'编辑'); await new Promise(resolve=>setTimeout(resolve,0));
  assert.match(e['rule-app-list'].textContent,/运行配置 → 主组 · 与保存值不同/);
  assert.equal(f.saves.length,1); assert.equal(f.saves[0].policy.rules.length,1);
});
test('picker ignores inactive template runtime and gracefully handles missing route info', async () => {
  for (const routes of [null,{template:{rules:[]},state:'other',runtime:{included:[],rules:[]}}]) {
    const f=fixture({routes}); await loaded(f);const e=f.elements;
    e['rules-tab'].click(); e['add-rule'].click(); e['rule-type'].value='package_name'; await e['rule-type'].fire('change'); await new Promise(resolve=>setTimeout(resolve,0));
    assert.match(e['rule-app-info'].textContent,routes ? /另一模板/ : /读取失败/);
    assert.doesNotMatch(e['rule-app-list'].textContent,/运行配置/);
    e['rule-app-list'].querySelector('input').click(); e['target-choice'].value='b:direct'; e.accept.click(); assert.ok(!e.editor.open);
  }
});
test('app rule searches labels and packages, selects across searches and saves only the rule', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  e['select-visible'].click();
  e['rules-tab'].click(); e['add-rule'].click();
  e['rule-type'].value='package_name'; await e['rule-type'].fire('change');
  assert.equal(e['rule-app-list'].querySelector('input[value="com.example.system"]'),null);
  e.cancel.click(); e['apps-tab'].click(); await e['apps-save'].fire('click');
  e['clear-visible'].click(); group(e); await e['groups-save'].fire('click');
  e['rules-tab'].click(); e['add-rule'].click();
  e['rule-type'].value='package_name'; await e['rule-type'].fire('change');
  e.accept.click(); assert.match(e['editor-error'].textContent,/至少选择/);
  const search=e['rule-app-search'], list=e['rule-app-list'];
  search.value='系统测试'; await search.fire('input'); list.querySelector('input').click();
  search.value='com.example.keep'; await search.fire('input'); list.querySelector('input').click();
  const icon = list.querySelector('img.app-icon');
  assert.equal(icon.src,'ksu://icon/com.example.keep');
  assert.equal(icon.alt,'');
  assert.equal(icon.width,32); assert.equal(icon.height,32);
  assert.equal(icon.loading,'lazy'); assert.equal(icon.decoding,'async');
  await icon.fire('error');
  assert.equal(icon.getAttribute('src'),'app-placeholder.svg');
  search.value='org.missing.app'; await search.fire('input');
  assert.equal(list.querySelector('img.app-icon').getAttribute('src'),'app-placeholder.svg');
  search.value=''; await search.fire('input');
  for (const row of list.querySelectorAll('label')) {
    assert.equal(row.querySelectorAll('img').length,1);
    assert.ok(row.querySelector('img.app-icon'));
  }
  action(e['rule-app-picker'],'只看已选'); assert.equal(list.querySelectorAll('input:checked').length,2);
  e['target-choice'].value=e['target-choice'].querySelector('option[value^="c:"]').value;
  e.accept.click(); assert.ok(!e.editor.open,e['editor-error'].textContent);
  assert.match(e.rules.textContent,/指定 App → 新组/); assert.doesNotMatch(e.rules.textContent,/未接管/);
  await e['rules-save'].fire('click'); const result=f.saves.at(-1), rule=result.policy.rules[0];
  assert.equal(rule.type,'package_name'); assert.equal(rule.priority,'high'); assert.equal(rule.name,'系统测试 等 2 个 App');
  assert.deepEqual(rule.values,['com.example.system','com.example.keep']);
  assert.equal(rule.target.id,result.policy.groups[0].id); assert.deepEqual(result.policy.apps,[]);
  assert.deepEqual(result.packages,['com.example.keep','com.example.system','org.missing.app']); assert.ok(!e['apps-dirty'].hidden);
  assert.ok(!('packages' in f.checks.at(-1)));
  const lastPolicySave = f.commands.filter(c => c.includes("policy-settings.sh' 'save'")).at(-1);
  assert.ok(!('packages' in JSON.parse(Buffer.from(lastPolicySave.split("'").at(-2),'base64').toString())));
  await e.reload.fire('click'); e['rules-tab'].click(); action(e.rules,'编辑');
  assert.equal(e['rule-app-list'].querySelectorAll('input:checked').length,2);
  e['rule-app-list'].querySelector('input[value="com.example.keep"]').click();
  e['target-choice'].value='b:主组'; e.accept.click(); await e['rules-save'].fire('click');
  assert.deepEqual(f.saves.at(-1).policy.rules[0].values,['com.example.system']);
  assert.equal(f.saves.at(-1).policy.rules[0].target.tag,'主组');
  e['apps-tab'].click(); e['clear-visible'].click(); await e['apps-save'].fire('click');
  assert.match(e.rules.textContent,/未接管/); assert.equal(f.saves.at(-1).policy.rules.length,1);
  e['rules-tab'].click(); action(e.rules,'编辑'); assert.match(e['rule-app-list'].textContent,/已移出白名单/);
  e.cancel.click(); e['add-rule'].click(); e['rule-type'].value='package_name'; await e['rule-type'].fire('change');
  assert.match(e['rule-app-list'].textContent,/白名单为空/); assert.equal(e['rule-app-list'].querySelector('input'),null);
});
test('rule validation preserves field order and keeps invalid edits out of the draft', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  e['rules-tab'].click(); e['add-rule'].click();
  for (const [type,value,name,message] of [
    ['domain','','','至少填写一个匹配值'],
    ['rule_set','missing','','存在未知规则集'],
    ['domain_suffix','https://example.org','','请仅填写域名，不带协议、路径或通配符'],
    ['domain','example.org',' '.repeat(2),'请填写 1–100 字名称'],
    ['domain','example.org','测试','请重新选择有效出站']
  ]) {
    e['rule-type'].value=type; await e['rule-type'].fire('change');
    e['rule-values'].value=value; e['entry-name'].value=name; e.accept.click();
    assert.equal(e['editor-error'].textContent,message);
    assert.equal(e.rules.querySelectorAll('.rule-card').length,0);
  }
  e['target-choice'].value='reject'; e.accept.click();
  assert.equal(e.rules.querySelectorAll('.rule-card').length,1);
});
test('app rule type does not leak hidden domain values and detects duplicate packages', async () => {
  const f=fixture({bridge:'fallback'}); await loaded(f); const e=f.elements;
  e['rules-tab'].click(); e['add-rule'].click(); e['rule-values'].value='example.org';
  e['rule-type'].value='package_name'; await e['rule-type'].fire('change');
  e['rule-app-list'].querySelector('input[value="org.missing.app"]').click();
  e['target-choice'].value='b:direct'; e.accept.click(); action(e.rules,'复制'); e.accept.click();
  assert.match(e.rules.textContent,/先命中/); await e['rules-check'].fire('click');
  assert.deepEqual(f.checks[0].policy.rules[0].values,['org.missing.app']); assert.equal(f.saves.length,0);
});
test('UTF-8 group and ordered rules commit separately, requiring the referenced group first', async () => {
  const f = fixture(); await loaded(f); const e = f.elements;
  group(e); await e.preview.fire('click');
  assert.match(e.matches.textContent,/东京 <b>/); assert.equal(e.matches.querySelector('b'),null);
  assert.match(e.matches.textContent,/尚未初始化/);
  rule(e); await loaded(f); action(e.rules,'复制'); e.accept.click();
  assert.match(e.rules.textContent,/先命中/); action(e.rules,'下移');
  await e['rules-check'].fire('click'); assert.match(e.message.textContent,/先到分组页/);
  await e['rules-save'].fire('click'); assert.equal(f.checks.length,0);
  e['groups-tab'].click(); action(e.groups,'编辑'); e['entry-name'].value = '🌐 新名字'; e.accept.click();
  assert.match(e.rules.textContent,/新名字/); assert.equal(e.matches.childElementCount,0);
  await e['groups-check'].fire('click'); assert.equal(f.saves.length,0);
  assert.deepEqual(f.checks[0].policy.rules,[]);
  await e['groups-save'].fire('click'); assert.deepEqual(f.saves[0].policy,f.checks[0].policy);
  assert.ok(e['groups-dirty'].hidden && !e['rules-dirty'].hidden);
  e['rules-tab'].click(); await e['rules-check'].fire('click');
  assert.equal(f.checks.at(-1).revision,nextRevision);
  await e['rules-save'].fire('click'); const p = f.saves[1].policy;
  assert.equal(p.groups[0].name,'🌐 新名字'); assert.deepEqual(p.groups[0].filter.include,['东京','HK.+']);
  assert.equal(p.rules[0].name,'测试域名 副本'); assert.notEqual(p.rules[0].id,p.rules[1].id);
  assert.deepEqual(p.rules[0].values,['example.org','example.com']);
  assert.equal(p.groups[0].id,p.rules[0].target.id); assert.equal(p.rules[0].type,'domain_suffix');
  assert.ok(e['rules-save'].disabled); assert.match(e.message.textContent,/待应用/);
});
test('a hung rules check keeps the save busy and collapses repeat taps', async () => {
  const f=fixture({hangCheck:true}); await loaded(f); const e=f.elements;
  directRule(e);
  const save=e['rules-save'];
  const task=save.fire('click');
  assert.equal(save.textContent,'检查中…');
  assert.ok(save.disabled && save.getAttribute('aria-busy')==='true');
  // The busy state is synchronous, but the check itself waits for a frame.
  assert.equal(f.checks.length,0);
  // Repeat clicks while the real check hangs: still exactly one request.
  save.click();
  save.click();
  f.paint(); await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.checks.length,1);
  assert.equal(f.saves.length,0);
  f.flushUpdates(); await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(save.textContent,'保存中…');  // the write phase is painted too
  f.paint(); await new Promise(resolve=>setTimeout(resolve,0));
  f.flushUpdates(); await task;
  // The write went through once; the committed page has no draft left.
  assert.equal(f.checks.length,1); assert.equal(f.saves.length,1);
  assert.equal(save.textContent,'保存规则');
  assert.ok(save.disabled && save.getAttribute('aria-busy')===null);
});
test('a failed rules check keeps the draft and restores the save button', async () => {
  const f=fixture({failCheck:true}); await loaded(f); const e=f.elements;
  directRule(e);
  const save=e['rules-save'];
  await save.fire('click');
  assert.match(e.message.textContent,/检查失败/);
  assert.equal(save.textContent,'保存规则');
  assert.ok(!save.disabled, 'the surviving draft keeps the save button enabled');
  assert.equal(save.getAttribute('aria-busy'),null);
  assert.ok(!e['rules-dirty'].hidden);
  // Retrying issues the real check again, still one request per attempt.
  const checksBefore=f.checks.length;
  await save.fire('click');
  assert.equal(f.checks.length,checksBefore+1);
  assert.equal(f.saves.length,0);
});
test('a hung rules save writes only once and recovers disabled by dirty', async () => {
  const f=fixture({hangSave:true}); await loaded(f); const e=f.elements;
  directRule(e);
  const save=e['rules-save'];
  const task=save.fire('click');
  // Advance the check phase by hand: its frame lands, the reply is a
  // microtask, so one paint plus one tick reaches the write phase.
  f.paint(); await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(save.textContent,'保存中…');
  assert.ok(save.disabled && save.getAttribute('aria-busy')==='true');
  // The check before the write already completed: exactly one each.
  assert.equal(f.checks.length,1);
  assert.equal(f.saves.length,0);  // the write still waits for its own frame
  save.click(); save.click();
  f.paint(); await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.saves.length,1);
  f.flushUpdates(); await task;
  assert.equal(f.saves.length,1);
  assert.equal(save.textContent,'保存规则');
  assert.ok(save.disabled && save.getAttribute('aria-busy')===null);
  assert.ok(e['rules-dirty'].hidden);
});
test('the rules save paints the busy relabel before each bridge call', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  directRule(e);
  const save=e['rules-save'];
  const task=save.fire('click');
  // Synchronously busy - relabelled, disabled, aria-busy - while the check
  // itself still waits for the first paint.
  assert.equal(save.textContent,'检查中…');
  assert.ok(save.disabled && save.getAttribute('aria-busy')==='true');
  assert.equal(f.checks.length,0); assert.equal(f.saves.length,0);
  f.paint(); await new Promise(resolve=>setTimeout(resolve,0));
  // The check settled in microtasks, so the write phase relabelled already -
  // but the save command still holds for its own paint.
  assert.equal(f.checks.length,1);
  assert.equal(save.textContent,'保存中…');
  assert.equal(f.saves.length,0);
  f.paint(); await task;
  assert.equal(f.saves.length,1);
  assert.equal(save.textContent,'保存规则');
  assert.ok(save.getAttribute('aria-busy')===null);
});
test('no frame at all falls back to the 64ms timeout, and a failed check writes nothing', async () => {
  // No f.paint() anywhere: the 64ms fallback drives both phases, so a
  // WebView that never reports a frame still saves.
  const f=fixture(); await loaded(f); const e=f.elements;
  directRule(e);
  const save=e['rules-save'];
  const task=save.fire('click');
  assert.equal(f.checks.length,0);  // no frame arrived, nothing was sent
  await task;
  assert.equal(f.checks.length,1); assert.equal(f.saves.length,1);
  assert.equal(save.textContent,'保存规则');
  // A failed check is a zero-write outcome: draft and button both survive.
  const failed=fixture({failCheck:true}); await loaded(failed);
  directRule(failed.elements);
  await failed.elements['rules-save'].fire('click');
  assert.equal(failed.checks.length,1);
  assert.equal(failed.saves.length,0);
  assert.match(failed.elements.message.textContent,/检查失败/);
  assert.equal(failed.elements['rules-save'].textContent,'保存规则');
  assert.ok(!failed.elements['rules-save'].disabled);
  assert.ok(!failed.elements['rules-dirty'].hidden);
});
test('a failed rules save restores the save button and keeps the draft', async () => {
  const f=fixture({failSave:true}); await loaded(f); const e=f.elements;
  directRule(e);
  const save=e['rules-save'];
  await save.fire('click');
  assert.match(e.message.textContent,/changed/);
  assert.equal(save.textContent,'保存规则');
  assert.ok(!save.disabled, 'the surviving draft keeps the save button enabled');
  assert.equal(save.getAttribute('aria-busy'),null);
  assert.ok(!e['rules-dirty'].hidden);
  assert.equal(f.checks.length,1); assert.equal(f.saves.length,1);
});
test('a rejected warning confirm restores the save button and keeps the draft', async () => {
  const f=fixture({checkWarning:true}); await loaded(f); const e=f.elements;
  directRule(e);
  f.denyConfirm();
  const save=e['rules-save'];
  await save.fire('click');
  assert.equal(f.confirmations.at(-1),'候选配置通过检查，但有来源或回退警告。仍要保存？');
  assert.equal(save.textContent,'保存规则');
  assert.ok(!save.disabled && save.getAttribute('aria-busy')===null);
  assert.ok(!e['rules-dirty'].hidden);
  assert.equal(f.checks.length,1); assert.equal(f.saves.length,0);
});
function policyDraft(f, scope) {
  (scope === 'rules' ? directRule : group)(f.elements);
}
function assertPolicyDraftUnlocked(f, scope) {
  const e=f.elements;
  assert.equal(f.window.policyBusy,false);
  for (const id of ['target','reload','settings-tab','settings-back',scope+'-save',scope+'-check']) assert.equal(e[id].disabled,false,id);
  assert.ok(!e[scope+'-dirty'].hidden);
  if (scope === 'rules') {
    assert.equal(e['rules-save'].textContent,'保存规则');
    assert.equal(e['rules-save'].getAttribute('aria-busy'),null);
  }
}
test('rules and groups reject external hidden or inert editors before checking or writing', async () => {
  for (const scope of ['rules','groups']) {
    const f=fixture(); await loaded(f); const e=f.elements; policyDraft(f,scope);
    for (const state of ['hidden','inert']) {
      e[scope+'-panel'][state]=true;
      await e[scope+'-save'].fire('click');
      assert.equal(f.checks.length,0); assert.equal(f.saves.length,0);
      assert.match(e.message.textContent,/未写入配置/);
      e[scope+'-panel'][state]=false;
      assertPolicyDraftUnlocked(f,scope);
    }
  }
});
test('a late complete-config status cancels only custom policy saves and preserves retryable drafts', async () => {
  for (const scope of ['rules','groups']) for (const warning of [false,true]) for (const target of ['custom','defaults']) {
    const options={hangCheck:true,checkWarning:warning}, f=fixture(options); await loaded(f); const e=f.elements;
    if (target === 'defaults') { e.target.value=target; await e.target.fire('change'); }
    f.calls.parkStatus=true; e['overview-tab'].click();
    policyDraft(f,scope);
    e[scope+'-save'].click(); f.paint();
    await waitFor(()=>f.checks.length===1,'policy check parked');
    const checked=structuredClone(f.checks[0]);
    f.calls.replyStatus('on running 28 15 10 0 selected=complete');
    await drainMicrotasks();
    assert.equal(e[scope+'-panel'].hidden,target==='custom');
    f.flushUpdates(); await loaded(f);
    if (target === 'custom') {
      assert.equal(f.saves.length,0); assert.equal(f.confirmations.length,0);
      assert.match(e.message.textContent,/未写入配置/);
      assertPolicyDraftUnlocked(f,scope);
      options.hangCheck=false; f.calls.parkStatus=false;
      f.calls.runtime='on running 28 15 10 0';
      e['overview-tab'].click(); await drainMicrotasks(); e[scope+'-tab'].click();
      await e[scope+'-save'].fire('click');
      assert.equal(f.checks.length,2);
    }
    assert.equal(f.saves.length,1);
    assert.equal(f.confirmations.length,warning?1:0);
    assert.deepEqual(f.saves[0].policy,checked.policy);
    assert.equal(f.saves[0].revision,checked.revision);
    assert.ok(f.commands.some(c=>c.includes("'save' '"+target+"'")));
    assert.ok(e[scope+'-dirty'].hidden && e[scope+'-save'].disabled);
  }
});
test('rules and groups recheck visibility and target after accepting a warning and can retry', async () => {
  for (const scope of ['rules','groups']) for (const change of ['hidden','target']) {
    const f=fixture({checkWarning:true}); await loaded(f); const e=f.elements; policyDraft(f,scope);
    let confirmations=0;
    f.window.confirm=()=>{
      confirmations++;
      if (change === 'hidden') e[scope+'-panel'].hidden=true;
      else e.target.value='defaults';
      return true;
    };
    await e[scope+'-save'].fire('click');
    assert.equal(confirmations,1); assert.equal(f.checks.length,1); assert.equal(f.saves.length,0);
    assert.match(e.message.textContent,/未写入配置/);
    assertPolicyDraftUnlocked(f,scope);
    e.target.value='custom'; e[scope+'-panel'].hidden=false;
    f.window.confirm=()=>{confirmations++; return true;};
    await e[scope+'-save'].fire('click');
    assert.equal(confirmations,2); assert.equal(f.checks.length,2); assert.equal(f.saves.length,1);
    assert.deepEqual(f.saves[0].policy,f.checks[0].policy);
    assert.ok(!f.commands.some(c=>c.includes("'save' 'defaults'")));
  }
});
test('rules recheck before the first check and again after the write-phase paint', async () => {
  for (const phase of ['check','save']) for (const change of ['hidden','target']) {
    const f=fixture(); await loaded(f); const e=f.elements; directRule(e);
    e['rules-save'].click();
    if (phase === 'save') {
      f.paint(); await waitFor(()=>e['rules-save'].textContent==='保存中…','write-phase paint queued');
    }
    if (change === 'hidden') e['rules-panel'].hidden=true;
    else e.target.value='defaults';
    f.paint(); await loaded(f);
    assert.equal(f.checks.length,phase==='save'?1:0); assert.equal(f.saves.length,0);
    assert.match(e.message.textContent,/未写入配置/);
    assertPolicyDraftUnlocked(f,'rules');
    e.target.value='custom'; e['rules-panel'].hidden=false;
    await e['rules-save'].fire('click');
    assert.equal(f.saves.length,1);
  }
});
test('policy checks keep their warning read-only and group previews still issue one request', async () => {
  for (const scope of ['rules','groups']) {
    const f=fixture({checkWarning:true}); await loaded(f); const e=f.elements; policyDraft(f,scope);
    await e[scope+'-check'].fire('click');
    assert.equal(f.checks.length,1); assert.equal(f.saves.length,0); assert.equal(f.confirmations.length,0);
    assert.match(e.message.textContent,/未写入配置/);
    assertPolicyDraftUnlocked(f,scope);
    if (scope === 'groups') {
      await e.preview.fire('click');
      assert.equal(f.commands.filter(c=>c.includes("'preview'")).length,1);
      assert.equal(f.checks.length,1); assert.equal(f.saves.length,0);
    }
  }
});
test('replace referenced selector for domain and package rules without changing interception', async () => {
  const f = fixture(); await loaded(f); const e = f.elements;
  group(e); rule(e); e['add-rule'].click(); e['rule-type'].value='package_name'; await e['rule-type'].fire('change');
  for (const box of e['rule-app-list'].querySelectorAll('input')) box.click();
  e['target-choice'].value = e['target-choice'].querySelector('option[value^="c:"]').value;
  e.accept.click(); await e['rules-save'].fire('click'); assert.match(e.message.textContent,/先到分组页/);
  e['groups-tab'].click(); action(e.groups,'删除');
  assert.match(e.fields.textContent,/2 处引用/); e.accept.click(); assert.ok(e.editor.open);
  e['target-choice'].value = 'b:direct'; e.accept.click(); assert.ok(e['groups-save'].disabled);
  assert.ok(e['apps-save'].disabled);
  e['rules-tab'].click(); await e['rules-save'].fire('click');
  const {packages,policy} = f.saves[0]; assert.deepEqual(packages,['com.example.keep','org.missing.app']);
  assert.equal(policy.groups.length,0); assert.equal(policy.rules[0].target.tag,'direct');
  assert.equal(policy.apps.length,0); assert.equal(policy.rules[1].target.tag,'direct');
});
test('old overrides are managed in Rules and survive independent whitelist saves', async () => {
  const legacyApps=[{package:'com.example.keep',mode:'follow'}];
  const f=fixture({legacyApps}); await loaded(f); const e=f.elements;
  // A selection-only save keeps using save-apps, so the legacy override
  // never rides or drops out of that request.
  e['select-visible'].click(); await e['apps-save'].fire('click');
  assert.ok(f.commands.some(c => c.includes("'save-apps' 'custom'")));
  assert.deepEqual(f.saves[0].policy.apps,legacyApps);
  // Deleting the legacy override is a rules draft: it lights the rules
  // save only, and the apps save neither carries nor reverts it.
  await e['rules-tab'].fire('click'); action(e.rules,'删除'); assert.ok(!e['rules-dirty'].hidden);
  e['apps-tab'].click(); assert.ok(e['apps-save'].disabled);
  // A LAN draft lights the apps save; committing it keeps the deletion
  // draft at home and sends the committed record untouched.
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  const lan=row('org.missing.app').querySelector('.app-lan input');
  lan.checked=true; await lan.fire('change');
  assert.ok(!e['apps-save'].disabled);
  await e['apps-save'].fire('click');
  assert.deepEqual(f.saves[1].policy.apps,legacyApps);
  assert.deepEqual(f.saves[1].policy.network,{lan_packages:['org.missing.app']});
  assert.ok(!e['rules-dirty'].hidden, 'the deletion draft survives the apps save');
  // The rules save then commits the deletion without touching the LAN.
  await e['rules-tab'].fire('click'); await e['rules-save'].fire('click');
  assert.deepEqual(f.saves[2].policy.apps,[]);
  assert.deepEqual(f.saves[2].policy.network,{lan_packages:['org.missing.app']});
  assert.ok(e['rules-dirty'].hidden && e['apps-save'].disabled);
});
test('rules page partitions, counts, status chips and stowed actions', async () => {
  const legacyApps=[{package:'com.example.keep',mode:'follow'},{package:'android',mode:'custom',target:{kind:'builtin',tag:'主组'}}];
  const rules=[
    {id:'r1',name:'高域名',enabled:true,priority:'high',type:'domain_suffix',values:['a.test'],target:{kind:'builtin',tag:'direct'}},
    {id:'r2',name:'停用域名',enabled:false,priority:'high',type:'domain',values:['b.test'],target:{kind:'reject'}},
    {id:'r3',name:'普通域名',enabled:true,priority:'normal',type:'domain_suffix',values:['c.test','a.test'],target:{kind:'custom',id:'gone'}}];
  const f=fixture({legacyApps,rules}); await loaded(f); const e=f.elements;
  await e['rules-tab'].fire('click');
  const parts=[...e.rules.querySelectorAll('.rule-part')];
  assert.equal(parts.length,3);
  assert.match(parts[0].textContent,/高优先级 · 含指定 App/); assert.match(parts[0].textContent,/共 2 条/);
  assert.match(parts[1].textContent,/普通自定义规则/); assert.match(parts[1].textContent,/共 1 条/);
  assert.match(parts[2].textContent,/旧版应用出站/); assert.match(parts[2].textContent,/共 2 条/);
  assert.ok(parts.every(p => p.querySelector('.rule-part strong') && p.querySelector('.rule-count')));
  // The priority chain explains the actual order and the first-match rule.
  assert.match(e['rules-priority'].textContent,/必要前置及内网路由 → 高优先级（含指定 App）→ 旧版应用出站 → 模板应用 → 普通自定义 → 原有分流/);
  assert.match(e['rules-priority'].textContent,/首条命中/);
  assert.equal(e['network-panel'].lastElementChild,e['rule-mirror']);
  assert.ok(!e['rules-panel'].contains(e['rule-mirror']));
  assert.ok(e['home-panel'].hidden && !e['home-panel'].contains(e['rule-mirror']));
  // Cards render in partition order: high rules, then normal, then legacy.
  const cards=[...e.rules.querySelectorAll('article')];
  assert.equal(cards.length,5);
  assert.deepEqual(cards.map(c => c.querySelector('.rule-name').textContent),
    ['高域名','停用域名 · 已停用','普通域名','<img src=x onerror=bad()>','android']);
  // Type and outbound render as status chips: reject paints danger, a gone
  // custom group paints broken, disabled rules dim the card.
  const chip=(card,cls) => card.querySelector('.rule-out'+cls)?.textContent;
  assert.equal(cards[0].querySelector('.rule-type').textContent,'域名后缀');
  assert.equal(chip(cards[0],''),'direct');
  assert.equal(chip(cards[1],'.reject'),'拒绝连接');
  assert.equal(chip(cards[2],'.broken'),'失效分组');
  assert.ok(cards[1].classList.contains('rule-off') && cards[0].querySelector('.rule-line .rule-arrow'));
  // Duplicate values across tiers still warn; the first hit wins.
  assert.match(cards[2].textContent,/先命中「高域名」/);
  // Edit and the enable toggle stay visible; copy/move/delete are stowed.
  const bar=cards[0].querySelector('.rule-actions');
  assert.deepEqual([...bar.querySelectorAll('button')].map(b=>b.textContent),['编辑','停用','更多']);
  const extra=cards[0].querySelector('.rule-extra');
  assert.ok(extra.hidden === true);
  assert.deepEqual([...extra.querySelectorAll('button')].map(b=>b.textContent),['复制','下移','删除']);
  // 更多 expands and collapses the stowed actions.
  bar.querySelector('button:last-child').click();
  assert.ok(extra.hidden === false && bar.querySelector('button:last-child').textContent==='收起');
  bar.querySelector('button:last-child').click();
  assert.ok(extra.hidden === true);
  // The toggle button flips the enabled state and marks the draft dirty.
  assert.deepEqual([...cards[1].querySelector('.rule-actions').querySelectorAll('button')].map(b=>b.textContent),['编辑','启用','更多']);
  cards[1].querySelector('.rule-actions').querySelectorAll('button')[1].click();
  assert.ok(!e['rules-dirty'].hidden);
  assert.ok(![...e.rules.querySelectorAll('article')][1].classList.contains('rule-off'));
  // Legacy cards keep package → outbound text and stow only delete.
  const legacy=[...e.rules.querySelectorAll('.rule-legacy')];
  assert.equal(legacy[0].querySelector('.rule-line').textContent,'com.example.keep → 跟随普通分流');
  assert.deepEqual([...legacy[0].querySelector('.rule-extra').querySelectorAll('button')].map(b=>b.textContent),['删除']);
  assert.ok(legacy[0].querySelector('.rule-extra').hidden === true);
  // An empty policy still explains the template fallback.
  const g=fixture(); await loaded(g); await g.elements['rules-tab'].fire('click');
  assert.match(g.elements.rules.textContent,/尚无自定义规则，当前沿用模板分流。/);
});
test('built-in filters share the groups draft and restore template defaults', async () => {
  const f=fixture({studio:true}); await loaded(f); const e=f.elements;
  e['groups-tab'].click(); assert.ok(!e.preview.disabled); action(e.builtins,'编辑');
  assert.equal(e.exclude.value,'HK'); assert.equal(e['entry-name'],null);
  e.exclude.value=''; e['all-sources'].click(); e.interrupt.click(); e.accept.click();
  assert.ok(!e['groups-save'].disabled);
  e['apps-tab'].click(); e['select-visible'].click(); await e['apps-save'].fire('click');
  assert.equal(f.saves[0].policy.builtins,undefined);
  e['groups-tab'].click(); await e['groups-save'].fire('click');
  const [ai]=f.saves[1].policy.builtins;
  assert.deepEqual(ai.sources,['self']); assert.deepEqual(ai.exclude,[]); assert.equal(ai.interrupt_exist_connections,false);
  action(e.builtins,'恢复默认'); await e['groups-save'].fire('click');
  assert.deepEqual(f.saves[2].policy.builtins,[]); assert.match(e.builtins.textContent,/HK/);
});
test('apps save directly when core check is unavailable; groups still require it', async () => {
  const f = fixture({failCheck:true}); await loaded(f); const e=f.elements;
  e['groups-tab'].click(); action(e.builtins,'复制筛选条件');
  assert.equal(e.include.value,'东京'); assert.equal(e['filter-mode'].value,'regex'); e.cancel.click();
  assert.ok(e['groups-save'].disabled); e['apps-tab'].click();
  assert.equal(e.apps.querySelector('button'),null); assert.equal(e.batch,null);
  e['select-visible'].click(); await e['apps-save'].fire('click');
  assert.equal(f.checks.length,0); assert.deepEqual(f.saves[0].policy.apps,[]); assert.ok(e['apps-save'].disabled);
  group(e); await e['groups-save'].fire('click'); assert.match(e.message.textContent,/检查失败/);
  assert.equal(f.saves.length,1); assert.ok(!e['groups-save'].disabled);
});
test('switch failure restores saved value without losing other drafts', async () => {
  const f=fixture({failSave:true}); await loaded(f); const e=f.elements;
  e['select-visible'].click(); await e['rules-tab'].fire('click'); e['policy-enabled'].click();
  assert.ok(e['policy-enabled'].disabled); await loaded(f);
  assert.ok(e['policy-enabled'].checked && !e['policy-enabled'].disabled);
  assert.match(e.message.textContent,/开关保存未确认/); assert.ok(!e['apps-dirty'].hidden);
  assert.equal(f.saves.length,1); assert.equal(f.checks.length,0);
});
test('switch persists both directions on selected template only', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  await e['rules-tab'].fire('click'); e.target.value='defaults'; await e.target.fire('change');
  e['policy-enabled'].click(); await loaded(f);
  const toggles = f.commands.filter(c => c.includes("policy-settings.sh' 'toggle'"));
  assert.match(toggles.at(-1),/'toggle' 'defaults'/);
  assert.deepEqual(JSON.parse(Buffer.from(toggles.at(-1).split("'").at(-2),'base64').toString()),{revision,enabled:false});
  e.target.value='custom'; await e.target.fire('change'); assert.ok(e['policy-enabled'].checked);
  e.target.value='defaults'; await e.target.fire('change'); assert.ok(!e['policy-enabled'].checked);
  e['policy-enabled'].click(); await loaded(f); assert.ok(f.saves.at(-1).policy.enabled);
  assert.equal(f.saves.length,2); assert.equal(f.checks.length,0);
});
test('switch autosaves without committing the four other drafts', async () => {
  const f = fixture(); await loaded(f); const e=f.elements;
  e['select-visible'].click();
  group(e); rule(e);
  e['home-tab'].click(); await loaded(f); e['home-add'].click();
  await e['rules-tab'].fire('click'); e['policy-enabled'].click(); await loaded(f);
  assert.equal(e['overview-panel'].querySelector('.savebar'),null);
  assert.equal(e['apps-save'].textContent,'保存');
  for (const id of ['apps','rules','groups','home']) {
    assert.ok(!e[id+'-dirty'].hidden && !e[id+'-save'].disabled);
    assert.equal(e[id+'-panel'].querySelectorAll('.savebar button').length,id==='apps'?1:2);
  }
  assert.deepEqual(f.saves[0].policy,{version:1,enabled:false,apps:[],rules:[],groups:[]});
  assert.deepEqual(f.saves[0].packages,['com.example.keep','org.missing.app']);
  e['apps-tab'].click();
  await e['apps-save'].fire('click'); const app = f.saves[1];
  assert.equal(f.checks.length,0);
  assert.equal(app.revision,nextRevision); assert.equal(app.packages.length,3);
  assert.deepEqual(app.policy.apps,[]); assert.equal(app.policy.enabled,false);
  assert.deepEqual(app.policy.groups,[]); assert.deepEqual(app.policy.rules,[]);
  e['home-tab'].click(); await e['home-check'].fire('click'); assert.ok(!e['home-dirty'].hidden);
  await e['home-save'].fire('click'); assert.equal(f.saves.length,2);
  assert.ok(e['home-dirty'].hidden && !e['groups-dirty'].hidden && !e['rules-dirty'].hidden);
  e['groups-tab'].click(); await e['groups-save'].fire('click');
  assert.match(e.message.textContent,/总开关已关闭/);
  assert.deepEqual(f.saves[2].packages,app.packages); assert.deepEqual(f.saves[2].policy.apps,app.policy.apps);
  assert.deepEqual(f.saves[2].policy.rules,[]); assert.ok(!e['rules-dirty'].hidden);
  e['rules-tab'].click(); await e['rules-save'].fire('click');
  assert.equal(f.saves[3].policy.rules.length,1); assert.ok(e['rules-dirty'].hidden);
  await e.reload.fire('click'); assert.ok(!f.confirmations.length); assert.equal(e['policy-enabled'].checked,false);
});
test('saved group stays available until its stored references are replaced and saved', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  group(e); await e['groups-save'].fire('click'); rule(e); await loaded(f); await e['rules-save'].fire('click');
  e['groups-tab'].click(); action(e.groups,'删除'); assert.match(e.fields.textContent,/先保存规则/);
  e['target-choice'].value='b:direct'; e.accept.click(); action(e.groups,'删除');
  assert.match(e.message.textContent,/先保存规则/); assert.ok(e['groups-save'].disabled);
  e['rules-tab'].click(); await e['rules-save'].fire('click');
  assert.equal(f.saves.at(-1).policy.groups.length,1);
  e['groups-tab'].click(); action(e.groups,'删除'); await e['groups-save'].fire('click');
  assert.deepEqual(f.saves.at(-1).policy.groups,[]); assert.equal(f.saves.at(-1).policy.rules[0].target.tag,'direct');
});
test('Home owns its entry, drafts, visibility and back focus independently of rules', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements, doc=f.window.document;
  e['settings-tab'].click();
  const entry=e['home-tab'], panel=doc.getElementById(entry.getAttribute('aria-controls'));
  assert.ok(panel.hidden && e['settings-menu'].contains(entry));
  assert.equal(doc.querySelectorAll('#home-panel').length,1);
  assert.equal(doc.querySelectorAll('#home-dirty').length,1);
  assert.ok(entry.contains(e['home-dirty']) && !e['rules-tab'].contains(e['home-dirty']));
  entry.click();
  assert.ok(!panel.hidden && !panel.inert && e['rules-panel'].hidden && e['settings-panel'].hidden);
  assert.equal(doc.querySelector('nav [aria-pressed=true]').id,'settings-tab');
  assert.equal(doc.activeElement,e['settings-back']);
  e['home-add'].click();
  await waitFor(()=>!e['settings-dirty'].hidden,'Home draft should light settings');
  assert.ok(!e['home-dirty'].hidden && e['rules-dirty'].hidden);
  e['settings-back'].click();
  assert.equal(doc.activeElement,entry);
  assert.ok(panel.hidden && !e['settings-panel'].hidden);
  e['rules-tab'].click();
  assert.ok(!e['rules-panel'].hidden && panel.hidden && e['home-help'].hidden);
  const before=f.commands.length;
  for (const id of ['home-check','home-save','home-reload']) e[id].click();
  await drainMicrotasks();
  assert.equal(f.commands.length,before);
  assert.equal(f.confirmations.length,0);
  e['settings-back'].click(); entry.click();
  assert.equal(e['home-routes'].childElementCount,1);
  await e['home-save'].fire('click');
  await waitFor(()=>e['settings-dirty'].hidden,'Home save clears the last pending dot');
  assert.ok(e['home-dirty'].hidden && e['rules-dirty'].hidden);
});
test('only opening Home retries an unknown Home state', async()=>{
  const f=fixture({failHomeRead:true}); await loaded(f); const e=f.elements;
  const reads=()=>f.commands.filter(c=>c.includes("home-settings.sh' 'read'")).length;
  const initial=reads(); assert.ok(initial>0);
  e['settings-tab'].click(); e['rules-tab'].click(); e['settings-back'].click();
  assert.equal(reads(),initial);
  e['home-tab'].click(); await loaded(f);
  assert.equal(reads(),initial+1);
  assert.ok(e['home-check'].disabled && e['home-save'].disabled);
  e['settings-back'].click(); e['rules-tab'].click(); e['settings-back'].click();
  assert.equal(reads(),initial+1);
  e['home-tab'].click(); await loaded(f);
  assert.equal(reads(),initial+2);
});
test('mixed group references offer both rules and Home destinations without deleting the group', async()=>{
  const homeRoutes=[{name:'回家',enabled:true,outbound:'新组 🌐',ip_cidr:['192.168.1.0/24'],direct_wifi_ssid:[]}];
  const f=fixture({homeRoutes}); await loaded(f); const e=f.elements;
  group(e); rule(e);
  for (const [label,id] of [['前往规则页','rules'],['前往回家与内网','home']]) {
    e['groups-tab'].click(); action(e.groups,'删除');
    assert.ok(e.editor.open);
    action(e.fields,label);
    assert.ok(!e.editor.open && !e[id+'-panel'].hidden);
    assert.equal(e.groups.querySelectorAll('article').length,1);
    assert.ok(!e['rules-dirty'].hidden && !e['groups-dirty'].hidden);
  }
});
test('home routes count as selector references and block deletion until removed', async () => {
  const homeRoutes=[{name:'CA 回家',enabled:true,outbound:'新组 🌐',ip_cidr:['192.168.1.0/24'],direct_wifi_ssid:[]}];
  const f=fixture({homeRoutes}); await loaded(f); const e=f.elements;
  group(e); e['groups-tab'].click();
  assert.match(e.groups.textContent,/1 处引用/);
  action(e.groups,'编辑'); e['entry-name'].value='改名组'; e.accept.click();
  assert.ok(e.editor.open); assert.match(e['editor-error'].textContent,/回家路由/);
  e['entry-name'].value='新组 🌐'; e['entry-enabled'].checked=false; e.accept.click();
  assert.ok(e.editor.open); assert.match(e['editor-error'].textContent,/分组仍被规则、应用或回家路由引用/);
  e.cancel.click();
  action(e.groups,'删除');
  assert.ok(e.editor.open); assert.match(e.editor.querySelector('#editor-title').textContent,/回家路由/);
  assert.match(e.fields.textContent,/CA 回家/); assert.match(e.fields.textContent,/删除对应路由/);
  e.cancel.click(); assert.equal(e.groups.querySelectorAll('article').length,1);
  action(e.groups,'删除');
  assert.doesNotMatch(e.fields.textContent,/前往规则页/);
  action(e.fields,'前往回家与内网');
  assert.ok(!e['home-panel'].hidden && e['rules-panel'].hidden);
  action(e['home-routes'],'删除路由');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/1 处引用/);
  e['home-tab'].click(); await e['home-save'].fire('click');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
  action(e.groups,'删除');
  assert.equal(e.groups.querySelectorAll('article').length,0);
});
test('unknown home state fails closed for rename and disable while keeping rule references visible', async () => {
  const f=fixture({failHomeRead:true}); await loaded(f); const e=f.elements;
  group(e); await e['groups-save'].fire('click'); rule(e);
  e['groups-tab'].click();
  assert.match(e.groups.textContent,/1 处规则\/应用引用 · 回家引用待确认/);
  action(e.groups,'编辑'); e['entry-name'].value='改名组'; e.accept.click();
  assert.ok(e.editor.open); assert.match(e['editor-error'].textContent,/回家路由尚未载入/);
  e['entry-name'].value='新组 🌐'; e['entry-enabled'].checked=false; e.accept.click();
  assert.ok(e.editor.open); assert.match(e['editor-error'].textContent,/回家路由尚未载入/);
  e['entry-name'].value='新组 🌐'; e['entry-enabled'].checked=true; e.include.value='东京'; e.accept.click();
  assert.ok(!e.editor.open,e['editor-error'].textContent);
  action(e.groups,'删除');
  assert.ok(!e.editor.open); assert.match(e.message.textContent,/回家路由尚未载入/);
  assert.equal(e.groups.querySelectorAll('article').length,1);
});
test('unknown Home allows filter edits on a disabled preset but still blocks renaming', async () => {
  const f=fixture({failHomeRead:true}); await loaded(f); const e=f.elements;
  e['groups-tab'].click(); action(e['group-presets'],'＋ Home LAN');
  action(e.groups,'编辑'); e.include.value='updated'; e.accept.click();
  assert.ok(!e.editor.open,e['editor-error'].textContent);
  action(e.groups,'编辑'); assert.equal(e.include.value,'updated');
  assert.equal(e['entry-enabled'].checked,false);
  e['entry-name'].value='改名组'; e.accept.click();
  assert.ok(e.editor.open); assert.match(e['editor-error'].textContent,/回家路由尚未载入/);
});
test('disabled home route does not block renaming, disabling or deletion', async () => {
  const homeRoutes=[{name:'旧回家',enabled:false,outbound:'新组 🌐',ip_cidr:['192.168.1.0/24'],direct_wifi_ssid:[]}];
  const f=fixture({homeRoutes}); await loaded(f); const e=f.elements;
  group(e); e['groups-tab'].click();
  assert.match(e.groups.textContent,/0 处引用/);
  action(e.groups,'编辑'); e['entry-enabled'].checked=false; e.accept.click();
  assert.ok(!e.editor.open,e['editor-error'].textContent);
  action(e.groups,'编辑'); e['entry-name'].value='改名组'; e.accept.click();
  assert.ok(!e.editor.open,e['editor-error'].textContent);
  action(e.groups,'删除');
  assert.equal(e.groups.querySelectorAll('article').length,0);
});
test('home switch off frees references until the draft re-enables Home', async () => {
  const homeRoutes=[{name:'CA 回家',enabled:true,outbound:'新组 🌐',ip_cidr:['192.168.1.0/24'],direct_wifi_ssid:[]}];
  const f=fixture({homeRoutes,homeEnabled:false}); await loaded(f); const e=f.elements;
  group(e); e['groups-tab'].click();
  assert.match(e.groups.textContent,/0 处引用/);
  e['home-tab'].click(); e['home-enabled'].checked = true; await e['home-enabled'].fire('change');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/1 处引用/);
  action(e.groups,'删除');
  assert.ok(e.editor.open); assert.match(e.editor.querySelector('#editor-title').textContent,/回家路由/);
  e.cancel.click(); assert.equal(e.groups.querySelectorAll('article').length,1);
  e['home-tab'].click(); e['home-enabled'].checked = false; await e['home-enabled'].fire('change');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
  action(e.groups,'删除');
  assert.equal(e.groups.querySelectorAll('article').length,0);
});
test('unsaved enabled draft route blocks deletion until disabled', async () => {
  const f=fixture({homeOutbounds:['direct','新组 🌐']}); await loaded(f); const e=f.elements;
  group(e); e['groups-tab'].click();
  assert.match(e.groups.textContent,/0 处引用/);
  e['home-tab'].click(); e['home-add'].click();
  const enabled = e['home-routes'].querySelector('.home-route input');
  enabled.checked = true; await enabled.fire('change');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/1 处引用/);
  action(e.groups,'删除');
  assert.ok(e.editor.open); assert.match(e.editor.querySelector('#editor-title').textContent,/回家路由/);
  assert.match(e.fields.textContent,/新路由/);
  e.cancel.click(); assert.equal(e.groups.querySelectorAll('article').length,1);
  e['home-tab'].click();
  const draft = e['home-routes'].querySelector('.home-route input');
  draft.checked = false; await draft.fire('change');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
  action(e.groups,'删除');
  assert.equal(e.groups.querySelectorAll('article').length,0);
});
test('home route field validation delegates to StudioHomeRoutes with the page hints', async () => {
  const homeRoutes = [
    {name:'大网',enabled:true,outbound:'direct',ip_cidr:['10.0.0.0/16'],direct_wifi_ssid:[]},
    {name:'被覆盖',enabled:true,outbound:'direct',ip_cidr:['10.0.1.0/24'],direct_wifi_ssid:[]},
    {name:'重复',enabled:true,outbound:'direct',ip_cidr:['192.168.1.0/24','192.168.1.5/24'],direct_wifi_ssid:[]},
    {name:'',enabled:true,outbound:'direct',ip_cidr:['172.16.0.0/12'],direct_wifi_ssid:['a'.repeat(33)]},
    {name:'草稿',enabled:false,outbound:'direct',ip_cidr:[],direct_wifi_ssid:[]},
    {name:'停用错段',enabled:false,outbound:'direct',ip_cidr:['abc'],direct_wifi_ssid:[]}
  ];
  const f=fixture({homeRoutes}); await loaded(f); const e=f.elements;
  await e['home-tab'].fire('click');
  const hints=[...e['home-routes'].querySelectorAll('.route-hint')];
  assert.equal(hints.length,6);
  assert.equal(hints[0].textContent,''); assert.equal(hints[0].className,'route-hint');
  // A route inside an earlier route's /16 is a cover notice, never an error.
  assert.equal(hints[1].textContent,'10.0.1.0/24 已被路由 1 覆盖，优先匹配时请上移');
  assert.equal(hints[1].className,'route-hint');
  // Within-route duplicates stay errors after the delegation.
  assert.equal(hints[2].textContent,'网段重复：192.168.1.5/24');
  assert.ok(hints[2].className.includes('error'));
  // One error per route: the module's last message, because the original
  // field checks overwrote earlier ones (name + SSID bytes here).
  assert.equal(hints[3].textContent,'Wi-Fi 名称超过 32 字节');
  assert.ok(hints[3].className.includes('error'));
  // A disabled empty route stays a draft, syntax is still checked disabled.
  assert.equal(hints[4].textContent,'草稿 · 填写网段后可启用');
  assert.equal(hints[4].className,'route-hint');
  assert.equal(hints[5].textContent,'无效 IPv4 网段：abc');
  assert.ok(hints[5].className.includes('error'));
  // The check button surfaces the first error and never reaches the backend.
  await e['home-check'].fire('click');
  assert.equal(e['home-message'].textContent,'路由 3：网段重复：192.168.1.5/24');
  assert.ok(!f.commands.some(c=>c.includes("home-settings.sh' 'check'")));
});
test('an invalid CIDR stays the shown error even when a duplicate follows it', async () => {
  const homeRoutes = [
    {name:'',enabled:true,outbound:'direct',ip_cidr:['10.0.0.0/24','abc','10.0.0.0/24'],direct_wifi_ssid:['a'.repeat(33)]}
  ];
  const f=fixture({homeRoutes}); await loaded(f); const e=f.elements;
  await e['home-tab'].fire('click');
  // The module collects every fired check (name, SSID bytes, invalid CIDR,
  // then the later duplicate), but the page's original field loop broke at
  // the first invalid CIDR: that message is the route's single error.
  const hint=e['home-routes'].querySelector('.route-hint');
  assert.equal(hint.textContent,'无效 IPv4 网段：abc');
  await e['home-check'].fire('click');
  assert.equal(e['home-message'].textContent,'路由 1：无效 IPv4 网段：abc');
});
test('an invalid CIDR takes priority over an earlier duplicate in the row and summary', async () => {
  const homeRoutes = [{name:'测试',enabled:true,outbound:'direct',ip_cidr:['10.0.0.0/8','10.0.0.0/8','abc'],direct_wifi_ssid:[]}];
  const f=fixture({homeRoutes}); await loaded(f); const e=f.elements;
  await e['home-tab'].fire('click');
  assert.equal(e['home-routes'].querySelector('.route-hint').textContent,'无效 IPv4 网段：abc');
  await e['home-check'].fire('click');
  assert.equal(e['home-message'].textContent,'路由 1：无效 IPv4 网段：abc');
});
test('the home master switch gates the outbound catalog, empty sources skip the check', async () => {
  const homeRoutes = [
    {name:'失效组',enabled:true,outbound:'消失的组',ip_cidr:['10.5.0.0/24'],direct_wifi_ssid:[]},
    {name:'空来源',enabled:true,outbound:'消失的组',ip_cidr:['10.6.0.0/24'],direct_wifi_ssid:[],sources:[]}
  ];
  const f=fixture({homeRoutes,homeOutbounds:['direct']}); await loaded(f); const e=f.elements;
  await e['home-tab'].fire('click');
  const hints=[...e['home-routes'].querySelectorAll('.route-hint')];
  assert.equal(hints[0].textContent,'分组已失效，请重新选择或关闭');
  // An empty sources array is truthy: the page's !r.sources gate reads it as
  // a generated route, so the stale-group error never fires for it.
  assert.equal(hints[1].textContent,'');
  await e['home-check'].fire('click');
  assert.equal(e['home-message'].textContent,'路由 1：分组已失效，请重新选择或关闭');
  // Turning the master switch off passes no catalog at all: the error clears
  // without touching the route, and the check finally reaches the backend.
  e['home-enabled'].checked=false; await e['home-enabled'].fire('change');
  assert.equal([...e['home-routes'].querySelectorAll('.route-hint')][0].textContent,'');
  await e['home-check'].fire('click');
  await waitFor(()=>e['home-message'].textContent.includes('回家路由通过核心检查'),'the delegated check never settled');
  assert.ok(f.commands.some(c=>c.includes("home-settings.sh' 'check'")));
});
test('a saved home reference survives its draft deletion with the 已保存 suffix', async () => {
  const homeRoutes=[{name:'CA 回家',enabled:true,outbound:'新组 🌐',ip_cidr:['192.168.1.0/24'],direct_wifi_ssid:[]}];
  const f=fixture({homeRoutes}); await loaded(f); const e=f.elements;
  group(e);
  e['home-tab'].click(); action(e['home-routes'],'删除路由');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/1 处引用/);
  action(e.groups,'删除');
  assert.match(e.fields.textContent,/CA 回家（已保存）/);
  e.cancel.click();
});
test('generated home routes never block group deletion by their source tags', async () => {
  const homeRoutes=[{name:'生成',enabled:true,outbound:'home-network',sources:['新组 🌐'],node_include:'n',ip_cidr:['192.168.5.0/24'],direct_wifi_ssid:[]}];
  const f=fixture({homeRoutes}); await loaded(f); const e=f.elements;
  group(e);
  e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
  action(e.groups,'删除');
  assert.equal(e.groups.querySelectorAll('article').length,0);
});
test('re-reading home settings locks the tabs until the read finishes', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  group(e); e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
  e['home-tab'].click(); e['home-reload'].click();
  assert.ok(e['groups-tab'].disabled && e['overview-tab'].disabled && e['subscriptions-tab'].disabled);
  assert.ok(e['settings-back'].disabled && e['settings-tab'].disabled && e['home-tab'].disabled && e['core-tab'].disabled);
  await loaded(f);
  assert.ok(!e['groups-tab'].disabled && !e['overview-tab'].disabled);
  e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
});
test('failed home re-read unlocks tabs and fails closed for renames', async () => {
  // Startup performs two home reads (reset + outbound catalog refresh); the manual reload is the third.
  const f=fixture({failHomeReadAfter:2}); await loaded(f); const e=f.elements;
  group(e);
  e['home-tab'].click(); e['home-reload'].click();
  assert.ok(e['groups-tab'].disabled);
  await loaded(f);
  assert.ok(!e['groups-tab'].disabled);
  e['groups-tab'].click();
  assert.match(e.groups.textContent,/回家引用待确认/);
  action(e.groups,'编辑'); e['entry-name'].value='改名组'; e.accept.click();
  assert.ok(e.editor.open); assert.match(e['editor-error'].textContent,/回家路由尚未载入/);
  e.cancel.click(); assert.equal(e.groups.querySelectorAll('article').length,1);
});
test('restoring policy replaces the IP strategy draft and keeps Home and mirror drafts', async () => {
  const f=fixture({network:{ip_strategy:'ipv4_only'}}); await loaded(f); const e=f.elements;
  e['select-visible'].click(); group(e); await e['groups-save'].fire('click'); rule(e);
  e['home-tab'].click(); await loaded(f); e['home-add'].click();
  await openNetworkDrafts(f);
  assert.equal(e['network-strategy'].value,'prefer_ipv6');
  assert.ok(!e['network-save'].disabled && !e['mirror-save'].disabled);
  await enterHistory(f); await e.history.fire('click'); e.backups.querySelector('button').click(); await loaded(f);
  assert.match(f.confirmations.at(-1),/分组和全局 IP 策略/);
  assert.match(f.confirmations.at(-1),/服务状态、回家路由和规则集下载加速地址不受影响/);
  assert.ok(e['apps-dirty'].hidden && e['rules-dirty'].hidden && !e['home-dirty'].hidden);
  assert.equal(e['home-routes'].childElementCount,1); assert.equal(e.groups.querySelectorAll('article').length,0);
  e['settings-tab'].click(); e['network-tab'].click();
  assert.equal(e['network-strategy'].value,'ipv4_only');
  assert.ok(e['network-save'].disabled);
  assert.equal(e['mirror-prefix'].value,'https://mirror.example.org');
  assert.ok(!e['mirror-save'].disabled && !e['network-dirty'].hidden);
  assert.equal(f.calls.mirror,undefined);
});
test('shared template follows Home and rejects discarding its unsaved edits', async () => {
  const f = fixture(); await loaded(f); const e=f.elements;
  e.target.value='defaults'; await e.target.fire('change'); e['home-tab'].click(); await loaded(f);
  assert.ok(f.commands.some(c => c.includes("home-settings.sh' 'read' 'defaults'")));
  e['home-add'].click(); e['overview-tab'].click(); f.denyConfirm();
  e.target.value='custom'; await e.target.fire('change'); assert.equal(e.target.value,'defaults');
  assert.equal(e['home-routes'].childElementCount,1);
});
test('history lives in its settings subpage and survives the built help replacement once', async () => {
  const f=fixture(); await loaded(f); const e=f.elements, doc=f.window.document;
  await enterHistory(f);
  assert.equal(doc.querySelector('nav [aria-pressed=true]').id,'settings-tab');
  assert.equal(doc.activeElement,e['settings-back']);
  assert.ok(!e['history-panel'].hidden && !e['history-panel'].inert && e['settings-panel'].hidden);
  assert.ok(e['history-panel'].contains(e.history) && e['history-panel'].contains(e.backups));
  assert.ok(!e['overview-help'].contains(e.history));
  assert.match(e['history-panel'].textContent,/策略开关、白名单、规则、分组和全局 IP 策略/);
  assert.match(e['history-panel'].textContent,/服务状态、回家路由和规则集下载加速地址不受影响/);
  assert.match(e['history-panel'].textContent,/回家路由单独备份/);
  assert.equal(f.commands.filter(c=>c.includes("'history'")).length,0);
  e['settings-back'].click();
  assert.ok(e['history-panel'].hidden && !e['settings-panel'].hidden);
  assert.equal(doc.activeElement,e['history-tab']);
  const source=fs.readFileSync(path.join(webroot,'index.html'),'utf8');
  const help=fs.readFileSync(path.join(__dirname,'../studio-help.html'),'utf8');
  const start=source.indexOf('    <details class="help" id="overview-help">');
  const built=source.slice(0,start)+help+source.slice(source.indexOf('  </main>',start));
  const container=doc.createElement('div'); container.innerHTML=built;
  for (const id of ['history-tab','history-panel','history','backups']) assert.equal(container.querySelectorAll('#'+id).length,1,id);
  assert.equal(container.querySelector('#history').closest('section').id,'history-panel');
  assert.doesNotMatch(help,/id="(?:history|backups)"/);
  assert.match(help,/设置 → 历史恢复/);
});

test('history hidden or inert controls issue no reads or restores and leaving retires old buttons', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  await e.history.onclick();
  assert.equal(f.commands.filter(c=>c.includes("'history'")).length,0);
  await enterHistory(f); await e.history.fire('click');
  const old=e.backups.querySelector('button');
  for (const state of ['hidden','inert']) {
    e['history-panel'][state]=true;
    await e.history.onclick(); await old.onclick();
    e['history-panel'][state]=false;
  }
  assert.equal(f.commands.filter(c=>c.includes("'history'")).length,1);
  assert.equal(f.confirmations.length,0);
  e['settings-back'].click();
  assert.equal(e.backups.childElementCount,0);
  assert.ok(old.disabled);
  await old.onclick(); await e.history.onclick();
  await enterHistory(f); await old.onclick();
  assert.equal(e.backups.childElementCount,0);
  assert.equal(f.confirmations.length,0);
  assert.ok(!f.commands.some(c=>c.includes("'restore'")));
  await e.history.fire('click');
  e.backups.querySelector('button').click(); await loaded(f);
  assert.equal(f.commands.filter(c=>c.includes("'restore'")).length,1);
});

test('a late history list cannot refill a hidden page and its own busy inert permits a visible reply', async () => {
  const options={hangHistory:true}, f=fixture(options); await enterHistory(f); const e=f.elements;
  e.history.click();
  assert.ok(e['history-panel'].inert && e.reload.disabled);
  e['history-panel'].hidden=true;
  f.flushUpdates(); await loaded(f);
  assert.equal(e.backups.childElementCount,0);
  e['settings-tab'].click(); await enterHistory(f);
  options.hangHistory=false; await e.history.fire('click');
  assert.equal(e.backups.querySelectorAll('button').length,1);
  assert.ok(!e['history-panel'].inert && !e.history.disabled && !e['settings-back'].disabled);
});

test('history restore rechecks page visibility, inert and list generation after confirmation', async () => {
  const mutations=[
    e=>e['settings-back'].click(),
    e=>e['overview-tab'].click(),
    e=>{e['history-panel'].hidden=true;},
    e=>{e['history-panel'].inert=true;},
    e=>{e['settings-tab'].click(); e['history-tab'].click();},
    e=>e.history.click(),
    e=>e.reload.click(),
  ];
  for (const mutate of mutations) {
    const f=fixture(); await enterHistory(f); const e=f.elements;
    await e.history.fire('click'); const button=e.backups.querySelector('button');
    let confirmations=0;
    f.window.confirm=text=>{
      confirmations++;
      assert.equal(text,'恢复此模板的自定义策略开关、应用、规则、分组和全局 IP 策略？相关草稿将被替换，服务状态、回家路由和规则集下载加速地址不受影响。恢复前会备份现有文件。');
      mutate(e); return true;
    };
    await button.onclick(); await loaded(f);
    assert.equal(confirmations,1);
    assert.ok(!f.commands.some(c=>c.includes("'restore'")));
    assert.ok(!e.history.disabled && !e['settings-back'].disabled);
  }
});

test('history buttons expire across template changes even on return to the same revision', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  await enterHistory(f);
  await e.history.fire('click'); const old=e.backups.querySelector('button');
  assert.equal(old.textContent,'恢复 20261213-130000 · aaaaaa');
  for (const target of ['defaults','custom']) {
    e.target.value=target; await e.target.fire('change'); await loaded(f);
    assert.equal(e.backups.childElementCount,0);
    old.click(); await loaded(f);
  }
  assert.equal(f.confirmations.length,0);
  assert.ok(!f.commands.some(c=>c.includes("'restore'")));
});

test('history refresh retires detached buttons even on a stale or malformed reply', async () => {
  const options={}, f=fixture(options); await loaded(f); const e=f.elements;
  await enterHistory(f);
  await e.history.fire('click'); const first=e.backups.querySelector('button');
  await e.history.fire('click'); const second=e.backups.querySelector('button');
  first.click(); await loaded(f);
  options.historyReply=JSON.stringify({revision:nextRevision,backups:[]});
  await e.history.fire('click');
  assert.equal(e.message.textContent,'配置已变化，请重新读取后查看历史');
  assert.equal(e.backups.childElementCount,0);
  second.click(); await loaded(f);
  options.historyReply='private-sentinel'; await e.history.fire('click');
  assert.equal(e.message.textContent,'历史回执无效，请重试。');
  assert.equal(f.confirmations.length,0);
  assert.ok(!f.commands.some(c=>c.includes("'restore'")));
});

test('history rechecks the selected template after confirmation and expires on restore', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  await enterHistory(f);
  await e.history.fire('click'); const button=e.backups.querySelector('button');
  f.window.confirm=()=>{e.target.value='defaults';return true;};
  button.click(); await loaded(f);
  assert.ok(!f.commands.some(c=>c.includes("'restore'")));
  e.target.value='custom'; f.window.confirm=()=>true;
  await e.history.fire('click'); const current=e.backups.querySelector('button');
  current.click(); await loaded(f); current.click(); await loaded(f);
  assert.equal(e.backups.childElementCount,0);
  assert.equal(f.commands.filter(c=>c.includes("'restore' 'custom'")).length,1);
});

test('backup recovery is available even when policy parsing fails', async () => {
  const f = fixture({failRead:true}); await loaded(f); const e=f.elements;
  await enterHistory(f); e.history.click(); await loaded(f);
  e.backups.querySelector('button').click(); await loaded(f);
  assert.match(e.message.textContent,/已恢复/); assert.equal(e['visible-count'].textContent,'已选 2 / 3');
  assert.ok(f.commands.some(c => c.includes("'restore' 'custom'")));
});

test('horizontal swipe changes one tab, ignores vertical movement and preserves drafts',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  function swipe(dx,dy=0,target=e['apps-panel']) {
    for (const type of ['touchstart','touchmove','touchend']) {
      const event=new f.window.Event(type,{bubbles:true});
      const point={clientX:210+(type==='touchstart'?0:dx),clientY:150+dy*(type==='touchstart'?0:1)};
      event.touches=type==='touchend'?[]:[point]; event.changedTouches=[point]; target.dispatchEvent(event);
    }
  }
  swipe(-110,160); swipe(-20); assert.ok(!e['apps-panel'].hidden);
  swipe(-110); assert.ok(!e['apps-panel'].hidden);
  swipe(110); assert.ok(!e['subscriptions-panel'].hidden);
  swipe(110,0,e['subscriptions-panel']); assert.ok(!e['groups-panel'].hidden);
  await e['subscriptions-tab'].fire('click'); e['sub-name'].value='draft';
  swipe(-120,0,e['sub-name']); assert.ok(!e['subscriptions-panel'].hidden);
  swipe(-120,0,e['subscriptions-panel']); assert.ok(!e['settings-panel'].hidden);
  swipe(-120,0,e['settings-panel']); assert.ok(!e['settings-panel'].hidden);
  swipe(120,0,e['settings-panel']); assert.equal(e['sub-name'].value,'draft');
});

test('logs show fallback, diagnostics and refreshed empty state',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.logs='2026-12-19 10:00:00 try_fallback\n2026-12-19 10:00:01 fallback\nbuild.log · WARN · missing imported node file  ↳ 解释：缺少本地节点文件\ncore.log · ERROR · address already in use  ↳ 解释：端口已被占用';
  await e['logs-tab'].fire('click');
  assert.ok(!e['logs-events-heading'].hidden && !e['logs-events-note'].hidden);
  assert.match(e['logs-events'].textContent,/启动成功.*用户节点/);
  assert.doesNotMatch(e['logs-errors'].textContent,/端口已被占用/);
  assert.match(e['logs-errors'].textContent,/missing imported node file\n  ↳ 解释：缺少本地节点文件/);
  assert.ok(e['logs-errors'].querySelector('.log-warn'));
  e['logs-kind'].value='core'; await e['logs-kind'].fire('change');
  assert.ok(e['logs-events'].hidden);
  assert.match(e['logs-errors'].textContent,/address already in use\n  ↳ 解释：端口已被占用/);
  e['logs-kind'].value='module'; await e['logs-kind'].fire('change');
  assert.ok(!e['logs-events'].hidden);
  f.calls.logs=''; await e['logs-refresh'].fire('click');
  assert.match(e['logs-events'].textContent,/暂无/);
  assert.match(e['logs-errors'].textContent,/暂无可识别的错误或警告/);
});

test('logs mark startup outcomes, advise on failures and never echo unknown text',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.logs=['2026-12-19 09:59:00 try_user',
    '2026-12-19 09:59:02 build_failed_user',
    '2026-12-19 09:59:03 supervisor_cgroup_failed',
    '2026-12-19 09:59:04 future_event',
    '2026-12-19 09:59:05 https://raw.secret.example/path',
    'unrecognized raw line https://raw.secret.example',
    '2026-12-19 09:59:06 running',
    'core.log · ERROR · address already in use  ↳ 解释：端口已被占用'].join('\n');
  await e['logs-tab'].fire('click');
  const events=e['logs-events'];
  // Failures carry a marker, a mapped reason and a safe-operation tip.
  assert.match(events.textContent,/2026-12-19 09:59:03 ✕ 守护进程无法进入独立 cgroup\n  ↳ 建议：.*重启设备/);
  assert.match(events.textContent,/2026-12-19 09:59:02 ✕ 用户模板构建失败/);
  assert.ok(events.querySelector('.log-bad') && events.querySelector('.log-ok'));
  // The status line states counts and the newest record time.
  assert.match(e['logs-status'].textContent,/启动 4 条 · 诊断 0 条 · 最近记录 2026-12-19 09:59:06 · 更新于 /);
  // Unknown watcher keys and foreign line shapes are dropped, never echoed.
  assert.doesNotMatch(events.textContent,/future_event|raw\.secret\.example|supervisor_cgroup_failed/);
  assert.match(e['logs-errors'].textContent,/暂无可识别的错误或警告/);
  assert.doesNotMatch(e['logs-errors'].textContent,/raw\.secret\.example/);
  e['logs-kind'].value='core'; await e['logs-kind'].fire('change');
  assert.ok(e['logs-events'].hidden && e['logs-events-heading'].hidden && e['logs-events-note'].hidden);
  assert.equal(e['logs-heading'].textContent,'内核错误与警告');
  assert.match(e['logs-errors'].textContent,/端口已被占用/);
  assert.ok(e['logs-errors'].querySelector('.log-bad'));
  assert.match(e['logs-status'].textContent,/已载入内核记录 1 条 · 更新于 /);
});

test('logs keep whitelisted CONFIG_DIAG lines, stamped WARN stays amber, and prototype keys never resolve',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.logs=['config/base.json 第2行第3列 · 键名后缺少冒号',
    '生成配置（非原文件） · 字段类型错误',
    'defaults/config/subscriptions/template/providers.json 第7行第2列 · 键名必须使用双引号',
    'config/evil.json 第1行第1列 · 键名后缺少冒号',
    'config/base.json 第2行第3列 · 完全未知的诊断原因',
    '2026-12-19 09:59:59 constructor',
    '2026-12-19 10:00:00 running',
    'core.log · 2026-12-19 10:00:00 WARN · connection reset by peer  ↳ 解释：对端重置了连接，频繁出现时请检查节点及网络。',
    'error.log · ERROR · launch aborted  ↳ 解释：启动中止'].join('\n');
  await e['logs-tab'].fire('click');
  const errors=e['logs-errors'].textContent;
  // Backend-whitelisted paths and reasons are all kept verbatim.
  assert.match(errors,/config\/base\.json 第2行第3列 · 键名后缺少冒号/);
  assert.match(errors,/生成配置（非原文件） · 字段类型错误/);
  assert.match(errors,/defaults\/config\/subscriptions\/template\/providers\.json 第7行第2列 · 键名必须使用双引号/);
  // Off-whitelist paths or reasons are dropped, as is the prototype key event.
  assert.doesNotMatch(errors,/config\/evil\.json|完全未知的诊断原因/);
  assert.doesNotMatch(e['logs-events'].textContent,/constructor/);
  assert.match(e['logs-events'].textContent,/2026-12-19 10:00:00 ✓ 启动成功/);
  assert.match(e['logs-status'].textContent,/启动 1 条 · 诊断 4 条/);
  // Module diagnostics: three CONFIG_DIAG plus one ERROR, all red, no WARN.
  const spans=[...e['logs-errors'].querySelectorAll('span')];
  assert.equal(spans.filter(s=>s.classList.contains('log-bad')).length,4);
  assert.ok(!spans.some(s=>s.classList.contains('log-warn')));
  // The time-stamped core WARN stays amber and only appears in core view.
  e['logs-kind'].value='core'; await e['logs-kind'].fire('change');
  assert.match(e['logs-errors'].textContent,/对端重置了连接/);
  assert.ok(e['logs-errors'].querySelector('.log-warn'));
  assert.ok(!e['logs-errors'].querySelector('.log-bad'));
});
// Raw on-device log view (log plan A step 2): plain textContent, per-kind
// loading, synchronized refresh, and cleared on leave/background with a late
// reply that can never backfill the cleared view. Mock data is synthetic only.
test('raw logs load per kind, refresh in sync, and render as plain text only',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.raw={'logs-raw-module':'=== watcher.log ===\n2026-12-29 10:00:00 running\n<script>bad()</script> <img src=x onerror=bad()> raw module line\n',
    'logs-raw-core':'INFO raw core line\n'};
  await e['logs-tab'].fire('click');
  assert.equal(e['logs-raw-heading'].textContent,'服务日志原文');
  assert.ok(e['logs-summary'].open,'the sanitized summary stays and folds');
  assert.ok(e['logs-raw'].textContent.includes('=== watcher.log ==='));
  assert.ok(e['logs-raw'].textContent.includes('raw module line'));
  // textContent rendering: injected markup stays literal text, and the raw
  // block itself never becomes copyable (no spans, no .copyable class).
  assert.equal(e['logs-raw'].querySelectorAll('img,script,span').length,0);
  assert.ok(!e['logs-raw'].classList.contains('copyable'));
  e['logs-kind'].value='core'; await e['logs-kind'].fire('change');
  assert.equal(e['logs-raw-heading'].textContent,'内核日志原文');
  assert.ok(e['logs-raw'].textContent.includes('INFO raw core line'));
  assert.ok(!e['logs-raw'].textContent.includes('raw module line'));
  assert.deepEqual(f.calls.rawOps.slice(-1),['logs-raw-core'],'the kind switch re-reads with the core operation');
  await e['logs-refresh'].fire('click');
  assert.ok(e['logs-raw'].textContent.includes('INFO raw core line'));
  assert.deepEqual(f.calls.rawOps.slice(-1),['logs-raw-core'],'refresh reloads the raw text too');
  e['logs-kind'].value='module'; await e['logs-kind'].fire('change');
  f.calls.raw={'logs-raw-module':''};
  await e['logs-refresh'].fire('click');
  assert.match(e['logs-raw'].textContent,/暂无日志原文/,'an empty raw reply explains itself');
});
test('a raw log failure never disturbs the sanitized summary',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.logs='2026-12-19 10:00:00 running\n';
  f.calls.raw={'logs-raw-module':'irrelevant'}; f.calls.rawFail=true;
  await e['logs-tab'].fire('click');
  assert.match(e['logs-raw'].textContent,/原文读取失败/);
  assert.match(e['logs-events'].textContent,/启动成功/);
  assert.match(e['logs-status'].textContent,/启动 1 条/);
});
test('leaving the logs page clears the raw text and late replies never backfill',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.raw={'logs-raw-module':'raw pending line\n'};
  f.calls.rawHang=true;
  await e['logs-tab'].fire('click');
  assert.match(e['logs-raw'].textContent,/正在读取原文/);
  // Switching the kind while a reply is in flight re-reads the other kind.
  f.calls.raw={'logs-raw-core':'raw core line\n'};
  e['logs-kind'].value='core'; await e['logs-kind'].fire('change');
  assert.match(e['logs-raw'].textContent,/正在读取原文/);
  // Leave the page: the raw text is dropped even though no reply landed.
  await e['overview-tab'].fire('click');
  assert.equal(e['logs-raw'].textContent,'');
  // The late replies land after the leave: they must not backfill anything.
  f.flushUpdates();
  assert.equal(e['logs-raw'].textContent,'');
  // Returning re-reads; the fresh reply may land now.
  await e['logs-tab'].fire('click');
  assert.match(e['logs-raw'].textContent,/正在读取原文|raw core line/);
  f.flushUpdates();
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(e['logs-raw'].textContent.includes('raw core line'));
});
test('backgrounding drops the raw text and the foreground re-reads it',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.raw={'logs-raw-module':'raw module line\n'};
  const document=f.window.document;
  await e['logs-tab'].fire('click');
  assert.ok(e['logs-raw'].textContent.includes('raw module line'));
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});
  document.dispatchEvent(new f.window.Event('visibilitychange'));
  assert.equal(e['logs-raw'].textContent,'');
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});
  document.dispatchEvent(new f.window.Event('visibilitychange'));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(e['logs-raw'].textContent.includes('raw module line'),'the visible foreground re-reads');
});
// Summary sharing (log plan A step 3): only recognized entries of the
// current kind, never raw text, never stale data from a running or failed
// read. Everything below runs on synthetic mock data only.
test('summary copy and export share only the current kind, never raw or stale text',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  const created=[],revoked=[],downloads=[];
  Object.defineProperty(f.window.URL,'createObjectURL',{configurable:true,value:blob=>{created.push(blob);return 'blob:stub';}});
  Object.defineProperty(f.window.URL,'revokeObjectURL',{configurable:true,value:u=>revoked.push(u)});
  f.window.HTMLAnchorElement.prototype.click=function(){downloads.push(this.download);};
  f.calls.logs='2026-12-19 10:00:00 running\n2026-12-19 10:00:01 try_user\nbuild.log · WARN · missing imported node file  ↳ 解释：缺少本地节点文件\ncore.log · ERROR · address already in use  ↳ 解释：端口已被占用\nunrecognized secret-raw-line\n';
  f.calls.raw={'logs-raw-module':'=== watcher.log ===\nsensitive raw secret\n'};
  await e['logs-tab'].fire('click');
  await e['logs-copy-summary'].fire('click');
  assert.equal(copied.length,1);
  assert.ok(copied[0].includes('【服务启动记录】')&&copied[0].includes('missing imported node file'));
  assert.ok(!copied[0].includes('sensitive raw secret')&&!copied[0].includes('unrecognized secret-raw-line'));
  // The core kind shares only kernel diagnostics, never service events.
  e['logs-kind'].value='core'; await e['logs-kind'].fire('change');
  await e['logs-copy-summary'].fire('click');
  assert.equal(copied.length,2);
  assert.ok(copied[1].includes('端口已被占用')&&!copied[1].includes('【服务启动记录】'));
  // Export is a local txt download and the page never claims it was saved.
  await e['logs-export-summary'].fire('click');
  assert.equal(created.length,1);
  assert.match(e['logs-status'].textContent,/已发起摘要导出/);
  assert.ok(!e['logs-status'].textContent.includes('已保存'));
  assert.equal(downloads.length,1);
  assert.match(downloads[0],/^singbox-logs-summary-\d{8}-\d{6}\.txt$/);
  assert.equal(await created[0].text(),'\ufeff'+copied[1]);
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(revoked,['blob:stub'],'the object URL is released');
  // Unrecognized-only logs never fall back to the raw text.
  f.calls.logs='unrecognized secret-raw-line\n';
  await e['logs-refresh'].fire('click');
  await e['logs-copy-summary'].fire('click');
  assert.equal(copied.length,2);
  assert.match(e['logs-status'].textContent,/没有可复制的脱敏摘要/);
  // A failed read refuses to share the stale summary.
  f.calls.failLogs=true;
  await e['logs-refresh'].fire('click');
  await e['logs-copy-summary'].fire('click');
  assert.equal(copied.length,2);
  assert.match(e['logs-status'].textContent,/暂不提供摘要/);
});
test('failed same-kind refresh retires both earlier logs and allows independent recovery',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements, copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  f.calls.logs='2026-12-19 10:00:00 running'; f.calls.raw={'logs-raw-module':'old raw'};
  await e['logs-tab'].fire('click');
  assert.match(e['logs-events'].textContent,/启动成功/);
  assert.equal(e['logs-raw'].textContent,'old raw');
  f.calls.failLogs=f.calls.rawFail=true; await e['logs-refresh'].fire('click');
  assert.equal(e['logs-events'].childElementCount,0);
  for (const id of ['logs-copy-raw','logs-export-raw','logs-copy-summary']) await e[id].fire('click');
  assert.deepEqual(copied,[]); assert.equal(f.confirmations.length,0);
  f.calls.rawFail=false; f.calls.raw['logs-raw-module']='fresh raw';
  await e['logs-refresh'].fire('click'); await e['logs-copy-summary'].fire('click'); await e['logs-copy-raw'].fire('click');
  assert.deepEqual(copied,['fresh raw']);
});

test('a kind switch during confirmation cancels raw sharing',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements, copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  f.calls.raw={'logs-raw-module':'old raw','logs-raw-core':'new raw'};
  await e['logs-tab'].fire('click');
  f.window.confirm=()=>{ e['logs-kind'].value='core'; e['logs-kind'].dispatchEvent(new f.window.Event('change')); return true; };
  await e['logs-copy-raw'].fire('click'); await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(copied,[]); assert.equal(e['logs-raw'].textContent,'new raw');
});

test('raw sharing confirms the specific risk first and cancelling stays silent',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  const created=[];
  Object.defineProperty(f.window.URL,'createObjectURL',{configurable:true,value:blob=>{created.push(blob);return 'blob:stub';}});
  f.calls.raw={'logs-raw-module':'sensitive raw secret\n'};
  await e['logs-tab'].fire('click');
  assert.ok(e['logs-raw'].textContent.includes('sensitive raw secret'));
  f.denyConfirm();
  await e['logs-copy-raw'].fire('click');
  assert.equal(copied.length,0);
  assert.ok(f.confirmations.length>=1&&f.confirmations.some(t=>t.includes('未经脱敏')&&t.includes('复制')),'the copy risk is spelled out');
  await e['logs-export-raw'].fire('click');
  assert.ok(f.confirmations.some(t=>t.includes('未脱敏')&&t.includes('导出')&&t.includes('删除')),'the export risk is spelled out');
  assert.equal(created.length,0,'a cancelled export never starts a download');
  assert.equal(copied.length,0);
});
test('confirmed raw operations copy the current text and start a local txt download',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  const created=[],revoked=[],downloads=[];
  Object.defineProperty(f.window.URL,'createObjectURL',{configurable:true,value:blob=>{created.push(blob);return 'blob:raw';}});
  Object.defineProperty(f.window.URL,'revokeObjectURL',{configurable:true,value:u=>revoked.push(u)});
  f.window.HTMLAnchorElement.prototype.click=function(){downloads.push(this.download);};
  f.calls.raw={'logs-raw-module':'sensitive raw secret\n'};
  await e['logs-tab'].fire('click');
  await e['logs-copy-raw'].fire('click');
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(copied,['sensitive raw secret\n']);
  assert.ok(e['logs-copy-raw'].classList.contains('copy-ok'));
  await e['logs-export-raw'].fire('click');
  assert.equal(created.length,1);
  assert.equal(downloads.length,1);
  assert.match(downloads[0],/^singbox-logs-raw-\d{8}-\d{6}\.txt$/);
  assert.match(e['logs-status'].textContent,/已发起原文导出/);
  assert.ok(!e['logs-status'].textContent.includes('已保存'));
  assert.equal(await created[0].text(),'\ufeffsensitive raw secret\n');
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(revoked.includes('blob:raw'),'the object URL is released');
});
test('raw sharing refuses during reads, after failures or kind switches, and never falls back in the background',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  // A failed raw read leaves nothing to share and never opens the risk dialog.
  f.calls.rawFail=true; f.calls.raw={'logs-raw-module':'sensitive\n'};
  await e['logs-tab'].fire('click');
  await e['logs-copy-raw'].fire('click');
  assert.equal(copied.length,0);
  assert.equal(f.confirmations.length,0,'refusal happens before the risk dialog');
  assert.match(e['logs-status'].textContent,/原文暂不可用/);
  // A kind switch invalidates the in-flight raw text the same way.
  f.calls.rawFail=false; f.calls.rawHang=true; f.calls.raw={'logs-raw-core':'core secret\n'};
  e['logs-kind'].value='core'; await e['logs-kind'].fire('change');
  await e['logs-copy-raw'].fire('click');
  assert.equal(copied.length,0); assert.equal(f.confirmations.length,0);
  assert.match(e['logs-status'].textContent,/原文暂不可用/);
  // A clipboard denial that lands while backgrounded must not paste the raw
  // text through the textarea fallback.
  f.calls.rawHang=false;
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,
    value:{writeText:()=>new Promise((_,rej)=>setTimeout(()=>rej(new Error('denied')),5))}});
  const commands=[];
  Object.defineProperty(f.window.document,'execCommand',{configurable:true,value:cmd=>{commands.push(cmd);return false;}});
  await e['logs-refresh'].fire('click');
  assert.ok(e['logs-raw'].textContent.includes('core secret'));
  const textareas=f.window.document.querySelectorAll('textarea').length;
  await e['logs-copy-raw'].fire('click');
  Object.defineProperty(f.window.document,'hidden',{configurable:true,get:()=>true});
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(commands.length,0,'no textarea fallback while backgrounded');
  assert.equal(f.window.document.querySelectorAll('textarea').length,textareas);
  assert.ok(e['logs-copy-raw'].classList.contains('copy-fail'));
});
test('a delayed clipboard denial after a kind switch never falls back to the old raw text',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.raw={'logs-raw-module':'module raw secret\n','logs-raw-core':'core raw secret\n'};
  // The async clipboard write rejects only after a delay, so the copy is
  // still in flight when the kind switches and the new kind loads fine.
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,
    value:{writeText:()=>new Promise((_,rej)=>setTimeout(()=>rej(new Error('denied')),8))}});
  const commands=[];
  Object.defineProperty(f.window.document,'execCommand',{configurable:true,value:cmd=>{commands.push(cmd);return false;}});
  await e['logs-tab'].fire('click');
  assert.ok(e['logs-raw'].textContent.includes('module raw secret'));
  e['logs-raw-tools'].open=true;
  await e['logs-copy-raw'].fire('click');
  e['logs-kind'].value='core'; await e['logs-kind'].fire('change');
  // The kind switch folds the raw tools away.
  assert.ok(!e['logs-raw-tools'].open,'the kind switch folds the raw tools');
  await new Promise(resolve=>setTimeout(resolve,25));
  // The new kind loaded successfully, so the view is "usable" again - but the
  // stale operation must not paste the old text through the textarea path.
  assert.ok(e['logs-raw'].textContent.includes('core raw secret'));
  assert.equal(commands.length,0,'no textarea fallback for the stale copy');
  assert.ok(e['logs-copy-raw'].classList.contains('copy-fail'));
  // Leaving the page and backgrounding fold the raw tools as well.
  e['logs-raw-tools'].open=true;
  await e['overview-tab'].fire('click');
  assert.ok(!e['logs-raw-tools'].open,'leaving the page folds the raw tools');
  await e['logs-tab'].fire('click');
  e['logs-raw-tools'].open=true;
  Object.defineProperty(f.window.document,'hidden',{configurable:true,get:()=>true});
  f.window.document.dispatchEvent(new f.window.Event('visibilitychange'));
  assert.ok(!e['logs-raw-tools'].open,'backgrounding folds the raw tools');
});

test('rule mirror saves only its own settings and clears independently',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  await e['network-tab'].fire('click'); e['rule-mirror'].open=true;
  await e['rule-mirror'].fire('toggle');
  e['mirror-prefix'].value='https://mirror.example.org'; await e['mirror-prefix'].fire('input');
  assert.ok(!e['network-dirty'].hidden && e['rules-dirty'].hidden);
  await e['mirror-save'].fire('click'); assert.equal(f.calls.mirror.prefix,'https://mirror.example.org/');
  assert.ok(e['network-dirty'].hidden && e['rules-dirty'].hidden); assert.equal(f.saves.length,0);
  e['mirror-clear'].click(); await e['mirror-save'].fire('click'); assert.equal(f.calls.mirror.prefix,'');
});

test('complete profile upload, pause and restore never submit providers or restart', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  e['settings-tab'].click(); e['home-tab'].click(); e['home-add'].click();
  assert.ok(!e['home-dirty'].hidden);
  await e['subscriptions-tab'].fire('click');
  e['sub-full'].checked=true; await e['sub-full'].fire('change');
  assert.ok(e['sub-name-field'].hidden); assert.equal(e['sub-format'].value,'json');
  e['sub-manual'].open=true; e['sub-text'].value='{"inbounds":[],"outbounds":[]}';
  await e['sub-add'].fire('click'); assert.equal(f.calls.full,'active');
  assert.ok(e['sub-remote'].disabled); assert.equal(e['sub-text'].value,'');
  await e['apps-tab'].fire('click'); assert.ok(e['apps-panel'].hidden && !e['complete-hint'].hidden);
  e['settings-back'].click(); e['home-tab'].click();
  assert.ok(e['home-panel'].hidden && e['home-panel'].inert && !e['complete-hint'].hidden);
  const homeCalls=()=>f.commands.filter(c=>c.includes('home-settings.sh')).length;
  const before=homeCalls();
  for (const id of ['home-check','home-save','home-reload']) e[id].click();
  await drainMicrotasks();
  assert.equal(homeCalls(),before);
  assert.ok(!e['home-dirty'].hidden);
  await e['subscriptions-tab'].fire('click');
  await e['sub-toggle-full'].fire('click'); assert.equal(f.calls.full,'paused');
  assert.ok(!e['sub-remote'].disabled);
  e['settings-tab'].click(); e['home-tab'].click();
  assert.ok(!e['home-panel'].hidden && !e['home-panel'].inert && e['complete-hint'].hidden);
  assert.equal(e['home-routes'].childElementCount,1);
  await e['subscriptions-tab'].fire('click'); await e['sub-toggle-full'].fire('click');
  assert.equal(f.calls.full,'active');assert.ok(!f.commands.some(c=>/'(restart|start|add)'/.test(c)));
});

test('standard fragment filenames select template import and confirm before upload',async()=>{
  const f=fixture();await loaded(f);const e=f.elements;
  await e['subscriptions-tab'].fire('click');
  const file=new f.window.File(['{"rules":[]}'],'route.json',{type:'application/json'});
  Object.defineProperty(e['sub-file'],'files',{value:[file]});
  await e['sub-file'].fire('change');assert.ok(e['sub-fragment'].checked);
  assert.ok(e['sub-name-field'].hidden && !e['sub-full'].checked);
  await e['sub-add'].fire('click');assert.equal(f.calls.fragment.name,'route.json');
  assert.ok(f.confirmations.some(t=>t.includes('route.json')));
  assert.ok(!f.calls.sub && !f.calls.full);
});

// The two post-fragment failure lanes share one body: the upload itself
// lands (exactly one begin/chunk/fragment), then the re-read fails. The
// complete fallback decides the branch - a success keeps the old
// complete-mode notice, a failure leaves the page stateless - and both
// must end on the fixed import-done error, never the raw read failure,
// never a repeated write.
async function postFragmentFailureScenario(fallback) {
  const f=fixture({failSubReadAfterFragment:true});await loaded(f);const e=f.elements;
  await e['subscriptions-tab'].fire('click');
  const file=new f.window.File(['{"rules":[]}'],'route.json',{type:'application/json'});
  Object.defineProperty(e['sub-file'],'files',{value:[file]});
  await e['sub-file'].fire('change');assert.ok(e['sub-fragment'].checked);
  // The fallback reply is armed before the save: the read inside save()
  // already fails, the complete probe settles the branch.
  if (fallback==='fail') f.calls.failComplete=true;
  await e['sub-add'].fire('click');
  // Exactly one full upload: one begin, one chunk, one fragment commit.
  assert.equal(f.commands.filter(c=>c.includes("'begin'")).length,1);
  assert.equal(f.commands.filter(c=>c.includes("'chunk'")).length,1);
  assert.equal(f.commands.filter(c=>c.includes("'fragment'")).length,1);
  assert.equal(f.calls.fragment.name,'route.json');
  // The fixed notice, as an error, with nothing raw leaked.
  assert.equal(e['sub-message'].textContent,'散件已导入，但页面读取失败，请重新读取配置，无需重复导入。');
  assert.ok(e['sub-message'].classList.contains('error'));
  assert.ok(!f.window.document.body.textContent.includes('SENTINEL'));
  assert.ok(!f.window.document.body.textContent.includes('user:token'));
  assert.ok(!f.window.document.body.textContent.includes('Synthetic post-fragment'));
  // No cancel, no duplicate write of any kind after the committed fragment.
  assert.ok(!f.commands.some(c=>c.includes("'cancel'")));
  assert.ok(!f.commands.some(c=>/'(add|delete|edit|bind|install-full|restore-builtin)'/.test(c)));
  // One fallback probe exactly, never retried.
  assert.equal(f.commands.filter(c=>c.includes("'complete'")).length,1);
  // The recovery lane stays open: the manual re-read clears the pinned
  // error and re-enables the page.
  f.calls.fragment=null;
  await e['sub-refresh'].fire('click');
  assert.ok(!e['sub-message'].classList.contains('error'),'the manual re-read clears the pinned error');
  assert.ok(!e['sub-add'].disabled,'the page is writable again after the recovery read');
  return {f,e};
}

test('a failed re-read after a committed fragment pins the import-done error (complete fallback succeeds)',async()=>{
  const {f,e}=await postFragmentFailureScenario('ok');
  // The fallback reply landed, so the page knows the complete state and
  // the restore lane works again after the recovery read.
  await e['sub-toggle-full'].fire('click');
  assert.equal(f.calls.full,'active');
});

test('a failed re-read after a committed fragment pins the import-done error (complete fallback fails too)',async()=>{
  const {f,e}=await postFragmentFailureScenario('fail');
  // The failed complete probe never leaks its own sentinel either, and
  // the bare read-failure text never becomes the final notice.
  assert.ok(!f.window.document.body.textContent.includes('Synthetic complete read failure'));
  assert.doesNotMatch(e['sub-message'].textContent,/读取失败，请重读配置/);
});

test('Clash YAML and YML files import with no accept filter and kept restrictions',async()=>{
  const f=fixture();await loaded(f);const e=f.elements;
  await e['subscriptions-tab'].fire('click');
  // No accept attribute: Android file choosers must not grey out .yml files
  // by MIME; the JS extension whitelist below still bounds the selection.
  assert.ok(!e['sub-file'].hasAttribute('accept'));
  // The page notice keeps only the short line; the full local-format detail rides in help-sub-clash.
  assert.match(e['sub-node-help'].textContent,/YAML\/YML、JSON、TXT · 仅导入节点/);
  assert.match(e['help-sub-clash'].textContent,/Clash 配置的 proxies/);
  assert.match(e['help-sub-clash'].textContent,/每项含 type、name、server、port/);
  assert.match(e['help-sub-clash'].textContent,/JSON 支持单节点、数组或 outbounds/);
  const clash='# Clash 导出\nproxies:\n  - {name: us, type: socks5, server: 192.0.2.1, port: 8388}\n';
  const pick=(name)=>{const file=new f.window.File([clash],name,{type:''});
    Object.defineProperty(e['sub-file'],'files',{value:[file],configurable:true,writable:true});
    return e['sub-file'].fire('change');};
  for (const ext of ['yaml','yml']) {
    e['sub-name'].value='Clash '+ext;
    await pick('clash.'+ext);
    await e['sub-add'].fire('click');
    assert.equal(f.calls.sub.format,ext,'uploads the '+ext+' file as-is');
    assert.equal(f.calls.sub.tag,'Clash '+ext);
    assert.equal(f.calls.sub.size,Buffer.byteLength(clash));
    assert.equal(Buffer.concat(f.calls.chunks).toString('utf8'),clash,'file bytes ride the chunks verbatim');
    f.calls.chunks.length=0;
  }
  // Unrestricted picker, but the extension whitelist still rejects the rest.
  e['sub-name'].value='bad';
  await pick('nodes.exe');
  await e['sub-add'].fire('click');
  assert.match(e['sub-message'].textContent,/请选择 YAML、YML、TXT 或 JSON 文件。/);
  assert.equal(f.calls.sub.tag,'Clash yml','no add request left for the rejected file');
  // Complete-profile mode keeps its JSON-only restriction.
  e['sub-full'].checked=true;await e['sub-full'].fire('change');
  await pick('clash.yaml');
  await e['sub-add'].fire('click');
  assert.match(e['sub-message'].textContent,/完整配置请选择 JSON 文件。/);
  e['sub-full'].checked=false;await e['sub-full'].fire('change');
  // Fragment import keeps its fixed JSON filename whitelist.
  e['sub-fragment'].checked=true;await e['sub-fragment'].fire('change');
  await e['sub-add'].fire('click');
  assert.match(e['sub-message'].textContent,/请选择支持的散装 JSON，保留原文件名。/);
});

test('built-in restore updates the template indicator without starting the core',async()=>{
  const f=fixture();await loaded(f);const e=f.elements;
  await e['subscriptions-tab'].fire('click');assert.ok(!e['sub-template'].hidden);
  assert.match(e['sub-template-title'].textContent,/自定义/);
  await e['sub-restore-template'].fire('click');
  assert.equal(f.calls.templateType,'builtin');assert.match(e['sub-template-title'].textContent,/内置/);
  assert.ok(!f.commands.some(c=>/'(restart|start)'/.test(c)));
});

test('home groups bind trusted sources with editable default filters',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  f.calls.sub={tag:'example',interval:'24h'};
  f.calls.bindings=[{tag:'🇨🇦cahome',sources:['example'],include:'(?i)^[^/]+/.*(ca[-_ ]?home|回家)',exclude:''}];
  await e['subscriptions-tab'].fire('click');
  const box=[...e['sub-groups'].querySelectorAll('details')].find(d=>d.textContent.includes('cahome'));
  const areas=box.querySelectorAll('textarea');
  assert.equal(areas.length,2);
  assert.match(areas[0].value,/ca\[-_ \]\?home/);
  assert.equal(box.querySelector('select').disabled,true);
  areas[1].value='test';
  await box.querySelector('button.primary').fire('click');
  assert.deepEqual(f.calls.bind.sources,['example']);
  assert.match(f.calls.bind.include,/回家/);
  assert.equal(f.calls.bind.exclude,'test');
});

test('top status notices copy on tap and keypress without touching textContent or hidden',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  // A saved whitelist leaves a non-empty top notice.
  await e['select-visible'].fire('click');
  await e['apps-save'].fire('click');
  const before=e.message.textContent;
  assert.ok(before);
  for (const id of ['message','sub-message','home-message','logs-status'])
    assert.equal(e[id].getAttribute('tabindex'),'0',id+' stays keyboard reachable');
  const commands=f.commands.length, boxes=f.window.document.querySelectorAll('textarea').length;
  e.message.dispatchEvent(new f.window.Event('click',{bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  // Only the on-screen notice text is copied - no shell call, no draft text.
  assert.deepEqual(copied,[before]);
  assert.ok(e.message.classList.contains('copy-ok'));
  assert.equal(e.message.textContent,before);
  assert.equal(e.message.hidden,false);
  // The keyboard path copies the same notice.
  e.message.focus();
  e.message.dispatchEvent(new f.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(copied,[before,before]);
  // An emptied notice is not copyable and nothing else is disturbed.
  e['clear-visible'].click();
  assert.equal(e.message.textContent,'');
  e.message.dispatchEvent(new f.window.Event('click',{bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(copied.length,2);
  assert.equal(f.commands.length,commands);
  assert.equal(f.window.document.querySelectorAll('textarea').length,boxes);
});

test('copy failures fall back to a textarea, clean up, restore focus and report',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  await e['select-visible'].fire('click');
  await e['apps-save'].fire('click');
  const before=e.message.textContent, boxes=f.window.document.querySelectorAll('textarea').length;
  // The WebView denies the async clipboard and offers no execCommand either.
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,
    value:{writeText:async()=>{throw new Error('denied');}}});
  e.message.dispatchEvent(new f.window.Event('click',{bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(e.message.classList.contains('copy-fail'));
  assert.equal(e.message.textContent,before);
  assert.equal(f.window.document.querySelectorAll('textarea').length,boxes);  // the fallback textarea is gone
  // An older WebView without the clipboard API but a working execCommand:
  // the temporary textarea copies, is removed and focus returns to the field.
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:undefined});
  let legacyText='';
  Object.defineProperty(f.window.document,'execCommand',{configurable:true,value:command=>{
    assert.equal(command,'copy');
    legacyText=f.window.document.querySelector('textarea[aria-hidden="true"]').value;
    return true;
  }});
  e.search.focus();
  e.message.dispatchEvent(new f.window.Event('click',{bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(legacyText,before);
  assert.ok(e.message.classList.contains('copy-ok'));
  assert.equal(f.window.document.querySelectorAll('textarea').length,boxes);
  assert.equal(f.window.document.querySelector('textarea[aria-hidden="true"]'),null);
  assert.equal(f.window.document.activeElement,e.search);
});

test('log entries copy segment by segment, each carrying its explanation',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  f.calls.logs='2026-12-19 10:00:00 try_fallback\n2026-12-19 10:00:01 fallback\nbuild.log · WARN · missing imported node file  ↳ 解释：缺少本地节点文件\ncore.log · ERROR · address already in use  ↳ 解释：端口已被占用';
  await e['logs-tab'].fire('click');
  const events=[...e['logs-events'].querySelectorAll('span')];
  const errors=[...e['logs-errors'].querySelectorAll('span')];
  assert.equal(events.length,2); assert.equal(errors.length,1);
  // Tapping one startup entry copies just that entry, newest first.
  events[0].dispatchEvent(new f.window.Event('click',{bubbles:true}));
  // Tapping a diagnostic entry copies it together with its explanation.
  errors[0].dispatchEvent(new f.window.Event('click',{bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(copied,[events[0].textContent,errors[0].textContent]);
  assert.match(copied[0],/启动成功 · 默认模板 \+ 用户节点/);
  assert.match(copied[1],/missing imported node file\n  ↳ 解释：缺少本地节点文件/);
  // Feedback flags only the tapped entry, never the whole log.
  assert.ok(events[0].classList.contains('copy-ok') && errors[0].classList.contains('copy-ok'));
  assert.ok(!events[1].classList.contains('copy-ok'));
  // The status line on top copies as its own segment too.
  const status=e['logs-status'].textContent;
  e['logs-status'].dispatchEvent(new f.window.Event('click',{bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(copied.at(-1),status);
});

test('consecutive copy feedback clears on every entry; log entries copy by keyboard',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  const copied=[];
  Object.defineProperty(f.window.navigator,'clipboard',{configurable:true,value:{writeText:async text=>copied.push(text)}});
  f.calls.logs='2026-12-19 10:00:00 try_fallback\n2026-12-19 10:00:01 fallback\nbuild.log · WARN · missing imported node file  ↳ 解释：缺少本地节点文件';
  await e['logs-tab'].fire('click');
  const events=[...e['logs-events'].querySelectorAll('span')];
  const errors=[...e['logs-errors'].querySelectorAll('span')];
  assert.equal(events.length,2); assert.equal(errors.length,1);
  // Two different entries tapped within the 1.6s window: both get flagged
  // (each element owns its timer; the first tap never cancels the other's
  // cleanup) and re-tapping the same element resets its own countdown.
  events[0].dispatchEvent(new f.window.Event('click',{bubbles:true}));
  events[1].dispatchEvent(new f.window.Event('click',{bubbles:true}));
  events[0].dispatchEvent(new f.window.Event('click',{bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(events[0].classList.contains('copy-ok') && events[1].classList.contains('copy-ok'));
  assert.deepEqual(copied,[events[0].textContent,events[1].textContent,events[0].textContent]);
  // Every rendered log entry is keyboard reachable and copies on Enter/Space.
  assert.ok([...events,...errors].every(span => span.getAttribute('tabindex')==='0'));
  events[0].focus();
  events[0].dispatchEvent(new f.window.KeyboardEvent('keydown',{key:' ',bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(copied.at(-1),events[0].textContent);
  // After the window passes, no flag survives on any entry.
  await new Promise(resolve=>setTimeout(resolve,1750));
  for (const span of [...events,...errors])
    assert.ok(!span.classList.contains('copy-ok') && !span.classList.contains('copy-fail'));
  // The feedback CSS stays on theme variables that both themes define.
  const css=fs.readFileSync(path.join(webroot,'style.css'),'utf8');
  const [light,dark]=css.split('@media (prefers-color-scheme: dark)');
  for (const block of [light,dark]) {
    assert.ok(block.includes('--accent:') && block.includes('--danger:'));
  }
  for (const [selector,variable] of [['.copy-ok','--accent'],['.copy-fail','--danger']]) {
    const at=css.indexOf(selector+'::after');
    const rule=css.slice(at,css.indexOf('}',at));
    assert.match(rule,new RegExp(`color: var\\(${variable}\\)`),selector+' uses the theme variable');
  }
});

async function openNetworkDrafts(f) {
  const e=f.elements;
  e['settings-tab'].click(); e['network-tab'].click();
  e['network-strategy'].value='prefer_ipv6'; await e['network-strategy'].fire('change');
  e['rule-mirror'].open=true; await e['rule-mirror'].fire('toggle');
  e['mirror-prefix'].value='https://mirror.example.org'; await e['mirror-prefix'].fire('input');
}

test('Network owns both drafts, saves independently and ignores writes on other pages', async()=>{
  for (const first of ['network','mirror']) {
    const f=fixture(); await loaded(f); const e=f.elements, doc=f.window.document;
    assert.equal(doc.querySelectorAll('#network-strategy').length,1);
    assert.equal(doc.querySelectorAll('#rule-mirror').length,1);
    assert.ok(!e['overview-panel'].contains(e['network-strategy']) && !e['rules-panel'].contains(e['rule-mirror']));
    await openNetworkDrafts(f);
    assert.ok(!e['network-panel'].hidden && !e['network-help'].hidden && e['settings-panel'].hidden);
    assert.equal(doc.querySelector('nav [aria-pressed=true]').id,'settings-tab');
    assert.ok(!e['network-dirty'].hidden && e['rules-dirty'].hidden && !e['settings-dirty'].hidden);
    e['settings-back'].click();
    assert.equal(doc.activeElement,e['network-tab']);
    for (const page of ['rules','overview']) {
      e[page+'-tab'].click();
      for (const id of ['network-save','mirror-save','mirror-clear']) await e[id].fire('click');
      assert.equal(f.checks.length,0); assert.equal(f.saves.length,0); assert.equal(f.calls.mirror,undefined);
      assert.equal(e['mirror-prefix'].value,'https://mirror.example.org');
    }
    e['settings-tab'].click(); e['network-tab'].click();
    await e[first+'-save'].fire('click');
    assert.ok(!e['network-dirty'].hidden && e['rules-dirty'].hidden);
    assert.equal(f.saves.length,first==='network'?1:0);
    assert.equal(!!f.calls.mirror,first==='mirror');
    await e[first==='network'?'mirror-save':'network-save'].fire('click');
    await waitFor(()=>e['settings-dirty'].hidden,'both network drafts saved');
    assert.ok(e['network-dirty'].hidden && e['rules-dirty'].hidden);
    assert.equal(f.saves.length,1); assert.equal(f.checks.length,1);
    assert.equal(f.saves[0].policy.network.ip_strategy,'prefer_ipv6');
    assert.equal(f.calls.mirror.prefix,'https://mirror.example.org/');
  }
});

test('complete mode pauses both network writes while preserving the explanation and drafts', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  await openNetworkDrafts(f);
  f.calls.runtime='on running 28 15 10 0 selected=complete';
  e['overview-tab'].click(); await drainMicrotasks();
  e['settings-tab'].click(); e['network-tab'].click();
  assert.ok(!e['network-panel'].hidden && !e['complete-hint'].hidden && e['rule-mirror'].hidden);
  assert.match(e['network-hint'].textContent,/完整配置/);
  for (const id of ['network-save','mirror-save','mirror-clear']) {
    assert.ok(e[id].disabled); await e[id].fire('click');
  }
  assert.equal(f.checks.length,0); assert.equal(f.saves.length,0); assert.equal(f.calls.mirror,undefined);
  assert.ok(e['network-strategy'].disabled && e['mirror-prefix'].disabled && !e['network-dirty'].hidden);
  f.calls.runtime='on running 28 15 10 0';
  e['overview-tab'].click(); await drainMicrotasks();
  e['settings-tab'].click(); e['network-tab'].click();
  assert.ok(!e['network-save'].disabled && !e['mirror-save'].disabled && !e['rule-mirror'].hidden);
  assert.equal(e['mirror-prefix'].value,'https://mirror.example.org');
  assert.equal(e['network-strategy'].value,'prefer_ipv6');
});

test('network strategy rechecks the template and complete mode before writing', async()=>{
  for (const complete of [true,false]) {
    const f=fixture({hangCheck:true}); await loaded(f); const e=f.elements;
    if (complete) { f.calls.parkStatus=true; e['overview-tab'].click(); }
    await openNetworkDrafts(f);
    e['network-save'].click();
    assert.equal(f.checks.length,1);
    if (complete) {
      f.calls.replyStatus('on running 28 15 10 0 selected=complete');
      await waitFor(()=>e['network-hint'].textContent.includes('完整配置'),'pause pending network check');
    } else e.target.value='defaults';
    f.flushUpdates(); await loaded(f);
    assert.equal(f.saves.length,0); assert.ok(!e['network-dirty'].hidden);
    assert.match(e.message.textContent,/未写入/);
  }
});

test('stale custom mirror reads cannot replace defaults, where only acceleration can save', async()=>{
  const f=fixture({hangMirror:true}); await loaded(f); const e=f.elements;
  e['settings-tab'].click(); e['network-tab'].click();
  e['rule-mirror'].open=true; await e['rule-mirror'].fire('toggle');
  assert.ok(e['mirror-prefix'].disabled);
  assert.equal(f.commands.filter(c=>c.includes("'mirror' 'custom'")).length,1);
  e.target.value='defaults'; await e.target.fire('change');
  assert.ok(e['network-strategy'].disabled && !e['rule-mirror'].open);
  e['rule-mirror'].open=true; await e['rule-mirror'].fire('toggle');
  e['mirror-prefix'].value='https://default.example.org'; await e['mirror-prefix'].fire('input');
  f.flushUpdates(); await drainMicrotasks();
  assert.equal(e['mirror-prefix'].value,'https://default.example.org');
  await e['network-save'].fire('click'); await e['mirror-save'].fire('click');
  assert.equal(f.checks.length,0); assert.equal(f.saves.length,0);
  assert.equal(f.commands.filter(c=>c.includes("'set-mirror' 'defaults'")).length,1);
  assert.equal(f.calls.mirror.prefix,'https://default.example.org/');
  assert.ok(e['network-dirty'].hidden);
});

test('mismatched network receipts never retire the drafts', async()=>{
  const f=fixture({badStrategyReceipt:true,badMirrorReceipt:true}); await loaded(f); const e=f.elements;
  await openNetworkDrafts(f);
  await e['network-save'].fire('click'); await e['mirror-save'].fire('click');
  assert.ok(!e['network-dirty'].hidden && !e['network-save'].disabled && !e['mirror-save'].disabled);
  assert.equal(e['network-strategy'].value,'prefer_ipv6');
  assert.equal(e['mirror-prefix'].value,'https://mirror.example.org');
  assert.match(e.message.textContent,/保存结果不一致/);
  assert.match(e['mirror-status'].textContent,/保存失败/);
});

test('network strategy drafts save, clear back to inheritance and reload', async () => {
  const f=fixture({network:{ip_strategy:'ipv4_only'}});
  await loaded(f); const e=f.elements;
  e['settings-tab'].click(); await e['network-tab'].fire('click');
  const select=e['network-strategy'], save=e['network-save'];
  assert.ok(!select.disabled && select.value==='ipv4_only');
  assert.ok(save.disabled, 'a committed draft must not be saveable again');
  // The hint keeps only the short texts: a non-inherited choice carries
  // the custom-template risk plus the restart note - every other limit
  // and risk rides in help-network-ip instead.
  assert.match(e['network-hint'].textContent,/定制 DNS 或路由模板时构建会被拒绝/);
  assert.match(e['network-hint'].textContent,/保存后需重启核心/);
  assert.doesNotMatch(e['network-hint'].textContent,/不叠加/, 'the full limits moved into help');
  assert.ok(f.commands.every(c => !c.includes("'check' 'custom'")), 'reading state never sends drafts');
  // Draft through check + save, exactly like the rules/groups editors.
  select.value='prefer_ipv6'; await select.fire('change');
  assert.ok(!save.disabled);
  assert.match(e['network-hint'].textContent,/定制 DNS 或路由模板时构建会被拒绝/, 'a non-inherited draft keeps the custom-template risk');
  await save.fire('click');
  assert.equal(f.saves.at(-1).policy.network.ip_strategy,'prefer_ipv6');
  assert.equal(f.checks.at(-1).policy.network.ip_strategy,'prefer_ipv6');
  assert.deepEqual(f.checks.at(-1).policy.apps,[]);
  assert.ok(save.disabled, 'the save commits the draft');
  assert.equal(select.value,'prefer_ipv6');
  // Restoring inheritance deletes the field instead of writing prefer_ipv4
  // and must not overwrite any other section. The inherited state keeps
  // the bare restart note only.
  select.value=''; await select.fire('change');
  assert.ok(!save.disabled);
  assert.equal(e['network-hint'].textContent,'保存后需重启核心。');
  // A fresh non-inherited choice puts the custom-template risk right back.
  select.value='ipv4_only'; await select.fire('change');
  assert.match(e['network-hint'].textContent,/定制 DNS 或路由模板时构建会被拒绝/);
  select.value=''; await select.fire('change');
  assert.ok(!save.disabled);
  await save.fire('click');
  assert.ok(!('network' in f.saves.at(-1).policy));
  // Reload after the clear keeps the strategy field absent.
  await e.reload.fire('click'); await loaded(f);
  e['settings-tab'].click(); await e['network-tab'].fire('click');
  assert.equal(e['network-strategy'].value,'');
  assert.ok(e['network-save'].disabled);
});

test('network strategy locks on a complete config and the defaults template', async () => {
  const f=fixture({network:{ip_strategy:'ipv4_only'}});
  await loaded(f); const e=f.elements;
  await e['overview-tab'].fire('click');
  // Complete-config profile: paused like every other policy editor.
  f.calls.runtime='on running 28 15 10 0 selected=complete\n';
  await e['refresh-status'].fire('click'); await loaded(f);
  assert.ok(e['network-strategy'].disabled && e['network-save'].disabled);
  assert.match(e['network-hint'].textContent,/完整配置/);
  f.calls.runtime='on running 28 15 10 0\n';
  await e['refresh-status'].fire('click'); await loaded(f);
  assert.ok(!e['network-strategy'].disabled);
  // The defaults template never stacks the strategy: readable but locked.
  e.target.value='defaults'; await e.target.fire('change'); await loaded(f);
  await e['network-tab'].fire('click');
  assert.equal(e['network-strategy'].value,'ipv4_only');
  assert.ok(e['network-strategy'].disabled && e['network-save'].disabled);
  assert.match(e['network-hint'].textContent,/兜底/);
  assert.ok(f.commands.every(c => !c.includes("'check' 'defaults'")), 'locked targets never check drafts');
});

test('managed app rows mark automatic FakeIP and save LAN drafts with the policy', async () => {
  const f=fixture({packages:['com.example.keep','com.example.system','org.missing.app'],
    legacyApps:[
    {package:'com.example.keep',mode:'override',target:{kind:'builtin',tag:'主组'}},
    {package:'com.example.system',mode:'follow'},
    {package:'org.missing.app',mode:'override',target:{kind:'builtin',tag:'direct'}}]});
  await loaded(f); const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  // Only an override onto a live selector group is forced onto FakeIP.
  // The visible marker is just 'FakeIP' now - the full wording stays on
  // the row's title tooltip.
  assert.equal(row('com.example.keep').querySelector('.app-fakeip').textContent,'FakeIP');
  assert.match(row('com.example.keep').title,/按当前配置预期自动经 FakeIP 解析，非运行时证明/);
  assert.ok(!row('com.example.system').querySelector('.app-fakeip'));
  assert.ok(!row('org.missing.app').querySelector('.app-fakeip'));
  // The name lives in its own span; the status badge moved to the package
  // line, never inside the title row nor clipped by its ellipsis.
  assert.equal(row('com.example.keep').querySelector('.app-name').textContent,'<img src=x onerror=bad()>');
  assert.ok(!row('com.example.system').querySelector('strong .app-badge'));
  assert.ok(!row('com.example.system').querySelector('strong .app-fakeip'));
  assert.equal(row('com.example.system').querySelector('small .app-badge').textContent,'系统');
  assert.equal(row('com.example.keep').querySelector('small .app-badge').textContent,'用户');
  assert.equal(row('org.missing.app').querySelector('small .app-badge').textContent,'未找到');
  assert.equal(row('com.example.system').querySelector('small .app-pkg').textContent,'com.example.system');
  // The LAN switch exists for taken-over follow apps and proxy overrides
  // only; the direct override and any unmanaged package never get one.
  assert.ok(row('com.example.keep').querySelector('.app-lan input'));
  assert.ok(row('com.example.system').querySelector('.app-lan input'));
  assert.ok(!row('org.missing.app').querySelector('.app-lan input'));
  // Toggling LAN only stages a draft; the selection checkbox stays untouched.
  const before=e.count.textContent;
  const box=row('com.example.system').querySelector('.app-lan input');
  box.checked=true; await box.fire('change');
  assert.ok(!e['apps-save'].disabled);
  assert.match(e.count.textContent,/内网限制未保存/);
  await e['apps-save'].fire('click');
  const sent=f.saves.at(-1);
  assert.deepEqual(sent.policy.apps,[
    {package:'com.example.keep',mode:'override',target:{kind:'builtin',tag:'主组'}},
    {package:'com.example.system',mode:'follow',lan:true},
    {package:'org.missing.app',mode:'override',target:{kind:'builtin',tag:'direct'}}]);
  assert.ok(sent.packages.includes('com.example.keep'));
  assert.ok(f.commands.some(c => c.includes("'save' 'custom'")), 'LAN drafts go through the validated save op');
  assert.ok(e['apps-save'].disabled);
  // Undo cleanup: a fresh LAN draft is discarded on reload.
  const again=row('com.example.system').querySelector('.app-lan input');
  again.checked=false; await again.fire('change');
  assert.ok(!e['apps-save'].disabled);
  await e.reload.fire('click'); await loaded(f);
  assert.ok(f.confirmations.some(t => t.includes('放弃')));
  assert.ok(e['apps-save'].disabled);
  assert.ok(row('com.example.system').querySelector('.app-lan input').checked);
  assert.equal(before,'已选 3 / 3','the selection never moved while toggling LAN');
});

test('the app header shares the row grid and the LAN cell toggles on its own', async () => {
  const f=fixture({packages:['com.example.keep','com.example.system','org.missing.app'],
    legacyApps:[
    {package:'com.example.keep',mode:'override',target:{kind:'builtin',tag:'主组'}},
    {package:'com.example.system',mode:'follow'},
    {package:'org.missing.app',mode:'override',target:{kind:'builtin',tag:'direct'}}]});
  await loaded(f); const e=f.elements;
  // The header sits directly above the scroller, labelling the three columns.
  const head=e['app-scroll'].previousElementSibling;
  assert.ok(head && head.classList.contains('app-head'), 'the header is the scroller\'s previous sibling');
  assert.equal(head.children.length,3);
  assert.equal(head.children[0].textContent,'应用信息');
  assert.equal(head.children[1].textContent,'禁内网');
  assert.equal(head.children[2].textContent,'接管');
  // happy-dom loads no CSS: the alignment guarantee is the shared template
  // every cell places itself into, read straight from the stylesheet.
  const css=fs.readFileSync(path.join(webroot,'style.css'),'utf8');
  // Both action columns share ONE fixed expression: a minmax(42px, auto)
  // would let a bigger font widen a header label alone and shift the rows.
  assert.match(css,/\.app-head, \.app \{\s*display: grid;\s*grid-template-columns: 34px minmax\(0, 1fr\) max\(42px, 2\.4rem\) max\(42px, 2\.4rem\);/,
    'header and rows share one grid template with fixed action columns');
  assert.match(css,/\.app-head \{[^}]*white-space: nowrap;[^}]*\}/, 'the header labels never wrap');
  assert.match(css,/column-gap: 5px; align-items: center;/, 'the shared gaps slim down for 320px screens');
  assert.match(css,/\.app \{ position: absolute; left: 0; right: 0; border-bottom:/, 'the row carries no second gap of its own');
  assert.match(css,/\.app-head-info \{ grid-column: 1 \/ span 2; grid-row: 1; \}/, 'the info label spans icon + name');
  assert.match(css,/\.app-head-lan \{ grid-column: 3; grid-row: 1;/, 'the LAN header claims column 3');
  assert.match(css,/\.app input\[type=checkbox\] \{ grid-column: 4; grid-row: 1;/, 'the takeover checkbox claims column 4');
  assert.match(css,/\.app-lan \{[^}]*min-height: min\(42px, 100%\);/, 'the LAN tap target is at least 42px, never taller than its row');
  // The LAN cell carries no text of its own; the box keeps its aria-label.
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  const cell=row('com.example.system').querySelector('.app-lan');
  assert.equal(cell.textContent,'');
  const aria=cell.querySelector('input').getAttribute('aria-label');
  assert.ok(aria.startsWith('限制 ') && aria.endsWith(' 访问局域网'), 'the box keeps its own label: ' + aria);
  // One tap anywhere in the cell toggles only the restriction: the row's
  // takeover checkbox never moves and no save command goes out.
  const take=row('com.example.system').querySelector('input[type=checkbox]');
  const taken=take.checked;
  const commandsBefore=f.commands.length;
  cell.click();
  assert.ok(cell.classList.contains('on'));
  assert.ok(cell.querySelector('input').checked);
  assert.equal(take.checked, taken, 'the takeover checkbox is untouched');
  assert.equal(f.commands.length, commandsBefore, 'a LAN draft sends no command');
});

test('FakeIP markers follow the first pure package rule, not the legacy apps alone', async () => {
  const f=fixture({
    packages:['com.example.keep','com.example.system','com.missing.late','org.missing.app'],
    rules:[
      {id:'r1',name:'指定',enabled:true,priority:'high',type:'package_name',values:['com.example.keep'],target:{kind:'builtin',tag:'主组'}},
      {id:'r2',name:'直连',enabled:true,priority:'high',type:'package_name',values:['com.example.system'],target:{kind:'builtin',tag:'direct'}}],
    routes:{template:{rules:[
      {packages:['com.example.system'],outbound:'主组'},
      {packages:['com.missing.late'],outbound:null},{packages:['com.missing.late'],outbound:'主组'},
      {packages:['org.missing.app'],outbound:'主组'}]},state:'unavailable'}});
  await loaded(f); await new Promise(r=>setTimeout(r,0));
  const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  // A real package rule onto a live selector marks the app with empty
  // legacy apps; no app record is created anywhere.
  assert.ok(row('com.example.keep').querySelector('.app-fakeip'));
  assert.match(row('com.example.keep').title,/非运行时证明/);
  // The stock template projection counts for managed packages without
  // rules or app records, uninstalled rows included.
  assert.ok(row('org.missing.app').querySelector('.app-fakeip'));
  // An earlier direct hit preempts the template selector: never marked.
  assert.ok(!row('com.example.system').querySelector('.app-fakeip'));
  // A reject first hit does not fall through to the later selector.
  assert.ok(!row('com.missing.late').querySelector('.app-fakeip'));
  assert.equal([...e.apps.children].filter(r=>r.querySelector('.app-fakeip')).length,2);
  assert.deepEqual(f.saves.map(s=>s.policy.apps),[]);
  assert.ok(!f.commands.some(c=>c.includes("'save'")), 'markers are read-only, never saved');
});

test('FakeIP markers need the package actually taken over', async () => {
  const f=fixture({rules:[
    {id:'r1',name:'未接管',enabled:true,priority:'high',type:'package_name',values:['com.example.system'],target:{kind:'builtin',tag:'主组'}},
    {id:'r2',name:'已接管',enabled:true,priority:'high',type:'package_name',values:['org.missing.app'],target:{kind:'builtin',tag:'主组'}}]});
  await loaded(f); await new Promise(r=>setTimeout(r,0));
  const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  // com.example.system is installed but not in the include list: never marked.
  assert.ok(!row('com.example.system').querySelector('.app-fakeip'));
  // A taken-over package still in the config is marked even uninstalled.
  assert.ok(row('org.missing.app').querySelector('.app-fakeip'));
  // Selecting it right away keeps it unmarked: the marker follows the
  // saved include list until the save commits.
  const box=row('com.example.system').children[0];
  box.checked=true; await box.fire('change');
  assert.ok(!row('com.example.system').querySelector('.app-fakeip'));
});

test('FakeIP markers stay off for a disabled policy, the fallback target and complete configs', async () => {
  const rules=[{id:'r1',name:'指定',enabled:true,priority:'high',type:'package_name',values:['com.example.keep'],target:{kind:'builtin',tag:'主组'}}];
  const row=e => pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  {
    const f=fixture({rules}); await loaded(f); const e=f.elements;
    assert.ok(row(e)('com.example.keep').querySelector('.app-fakeip'));
    e['rules-tab'].click();
    const master=e['policy-enabled'];
    master.checked=false; await master.fire('change');
    assert.equal(f.saves.at(-1).policy.enabled,false);
    await e['apps-tab'].fire('click');
    assert.ok(!row(e)('com.example.keep').querySelector('.app-fakeip'));
  }
  {
    const f=fixture({rules}); await loaded(f); const e=f.elements;
    assert.ok(row(e)('com.example.keep').querySelector('.app-fakeip'));
    e.target.value='defaults'; await e.target.fire('change'); await loaded(f);
    // The same rule exists in the fallback snapshot but never stacks there.
    assert.ok(!row(e)('com.example.keep').querySelector('.app-fakeip'));
  }
  {
    const f=fixture({rules}); await loaded(f); const e=f.elements;
    assert.ok(row(e)('com.example.keep').querySelector('.app-fakeip'));
    f.calls.runtime='on running 28 15 10 0 selected=complete\n';
    await e['refresh-status'].fire('click'); await loaded(f);
    await e['apps-tab'].fire('click');
    assert.ok(e['apps-panel'].hidden && !e['complete-hint'].hidden);
    await e.reload.fire('click'); await loaded(f);
    assert.ok(e['apps-panel'].hidden);
    assert.ok(![...e.apps.children].some(r => r.querySelector('.app-fakeip')));
  }
});

test('independent LAN switches cover plain managed packages and commit only the list', async () => {
  const rule={id:'r1',name:'指定',enabled:true,priority:'high',type:'package_name',values:['com.example.keep'],target:{kind:'builtin',tag:'主组'}};
  const f=fixture({rules:[rule],
    routes:{template:{rules:[{packages:['org.missing.app'],outbound:'主组'}]},state:'unavailable'}});
  await loaded(f); await new Promise(r=>setTimeout(r,0));
  const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  // Plain managed packages (rule-targeted and template-routed alike) get
  // the switch with no legacy app record; the unmanaged row never does.
  assert.ok(row('com.example.keep').querySelector('.app-lan input'));
  assert.ok(row('org.missing.app').querySelector('.app-lan input'));
  assert.ok(!row('com.example.system').querySelector('.app-lan input'));
  // Draft a rule and an unsaved strategy: neither may ride the app save.
  e['rules-tab'].click(); e['add-rule'].click();
  e['entry-name'].value='草稿'; e['rule-values'].value='example.org';
  e['target-choice'].value='b:主组'; e.accept.click();
  await e['network-tab'].fire('click');
  e['network-strategy'].value='prefer_ipv6'; await e['network-strategy'].fire('change');
  await e['apps-tab'].fire('click');
  const box=row('com.example.keep').querySelector('.app-lan input');
  box.checked=true; await box.fire('change');
  assert.match(e.count.textContent,/内网限制未保存/);
  await e['apps-save'].fire('click');
  const sent=f.saves.at(-1);
  // Only the list and the LAN entry: no follow record, no rule draft and
  // no unsaved strategy travel with the app save.
  assert.deepEqual(sent.policy.apps,[]);
  assert.deepEqual(sent.policy.rules,[rule]);
  assert.deepEqual(sent.policy.network,{lan_packages:['com.example.keep']});
  assert.ok(sent.packages.includes('com.example.keep'));
  // Undo on reload: the saved restriction stays, the drafts are discarded.
  await e.reload.fire('click'); await loaded(f);
  assert.ok(f.confirmations.some(t => t.includes('放弃')));
  assert.ok(row('com.example.keep').querySelector('.app-lan input').checked);
  assert.ok(!row('org.missing.app').querySelector('.app-lan input').checked);
  assert.equal(e['network-strategy'].value,'');
});

test('LAN and strategy coexist in one network field across saves and reloads', async () => {
  const f=fixture({
    packages:['com.example.keep','com.example.system','org.missing.app'],
    network:{ip_strategy:'ipv4_only',lan_packages:['com.example.keep']},
    legacyApps:[{package:'com.example.system',mode:'follow'}],
    rules:[{id:'r1',name:'指定',enabled:true,priority:'high',type:'package_name',values:['com.example.keep'],target:{kind:'builtin',tag:'主组'}}]});
  await loaded(f); await new Promise(r=>setTimeout(r,0));
  const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  assert.equal(e['network-strategy'].value,'ipv4_only');
  assert.ok(row('com.example.keep').querySelector('.app-lan input').checked);
  assert.ok(!row('com.example.system').querySelector('.app-lan input').checked);
  // Turning the stored entry off keeps the strategy; the legacy follow
  // flag stays in apps[].lan, not in the independent store.
  const keep=row('com.example.keep').querySelector('.app-lan input');
  keep.checked=false; await keep.fire('change');
  const system=row('com.example.system').querySelector('.app-lan input');
  system.checked=true; await system.fire('change');
  await e['apps-save'].fire('click');
  const sent=f.saves.at(-1);
  assert.deepEqual(sent.policy.network,{ip_strategy:'ipv4_only'});
  assert.deepEqual(sent.policy.apps,[{package:'com.example.system',mode:'follow',lan:true}]);
  // Clearing inheritance (strategy save) commits the strategy field alone:
  // the fresh LAN draft never rides that request and stays unsaved.
  await e['apps-tab'].fire('click');
  const reKeep=row('com.example.keep').querySelector('.app-lan input');
  reKeep.checked=true; await reKeep.fire('change');
  await e['network-tab'].fire('click');
  e['network-strategy'].value=''; await e['network-strategy'].fire('change');
  await e['network-save'].fire('click');
  assert.equal(f.saves.at(-1).policy.network,undefined);
  assert.ok(e['network-save'].disabled,'the strategy committed and nothing else is pending');
  // The LAN draft survived the strategy save, still staged.
  await e['apps-tab'].fire('click');
  assert.ok(row('com.example.keep').querySelector('.app-lan input').checked);
  assert.ok(!e['apps-save'].disabled);
  // Reload discards it: the committed state reloads verbatim.
  await e.reload.fire('click'); await loaded(f);
  assert.ok(f.confirmations.some(t => t.includes('放弃')));
  await e['network-tab'].fire('click');
  assert.equal(e['network-strategy'].value,'');
  await e['apps-tab'].fire('click');
  assert.ok(!row('com.example.keep').querySelector('.app-lan input').checked);
  assert.ok(row('com.example.system').querySelector('.app-lan input').checked);
});

test('the rules save neither carries nor overwrites LAN drafts', async () => {
  const f=fixture({packages:['com.example.keep','com.example.system','org.missing.app'],
    legacyApps:[{package:'com.example.system',mode:'follow'}],
    network:{ip_strategy:'ipv4_only',lan_packages:['com.example.keep']}});
  await loaded(f); await new Promise(r=>setTimeout(r,0));
  const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  // Drafts on both stores at once: a flag on the legacy record and a new
  // independent entry, plus a rule draft on the rules page.
  const system=row('com.example.system').querySelector('.app-lan input');
  system.checked=true; await system.fire('change');
  const plain=row('org.missing.app').querySelector('.app-lan input');
  plain.checked=true; await plain.fire('change');
  await e['rules-tab'].fire('click');
  e['add-rule'].click();
  e['entry-name'].value='草稿'; e['rule-values'].value='example.org';
  e['target-choice'].value='b:主组'; e.accept.click();
  await e['rules-save'].fire('click');
  const sent=f.saves.at(-1);
  assert.ok(sent.policy.rules.some(r => r.name==='草稿'));
  assert.deepEqual(sent.policy.apps,[{package:'com.example.system',mode:'follow'}]);
  assert.deepEqual(sent.policy.network,{ip_strategy:'ipv4_only',lan_packages:['com.example.keep']});
  // The LAN drafts survived the rules save, still staged and unsaved.
  await e['apps-tab'].fire('click');
  assert.ok(row('com.example.system').querySelector('.app-lan input').checked);
  assert.ok(row('org.missing.app').querySelector('.app-lan input').checked);
  assert.ok(!e['apps-save'].disabled);
  await e['apps-save'].fire('click');
  assert.deepEqual(f.saves.at(-1).policy.apps,[{package:'com.example.system',mode:'follow',lan:true}]);
  assert.deepEqual(f.saves.at(-1).policy.network,{ip_strategy:'ipv4_only',lan_packages:['com.example.keep','org.missing.app']});
});

test('tapping the LAN control never toggles the row takeover checkbox', async () => {
  const f=fixture();
  await loaded(f); await new Promise(r=>setTimeout(r,0));
  const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  // Empty apps, empty rules and no template hit: a plain taken-over
  // package riding the default outbound still gets the switch, while the
  // installed unmanaged package never does.
  const takeover=row('com.example.keep').children[0];
  const lan=row('com.example.keep').querySelector('.app-lan'), box=lan.querySelector('input');
  assert.ok(takeover.checked && !box.checked);
  assert.ok(!row('com.example.system').querySelector('.app-lan'));
  assert.ok(row('org.missing.app').querySelector('.app-lan'));
  // The cell itself carries no text any more (the header's 禁内网 column
  // names it): the box's aria-label is the only wording left.
  assert.equal(lan.textContent,'');
  assert.match(box.getAttribute('aria-label'),/访问局域网$/);
  // A real tap on the checkbox itself: one native toggle and one change,
  // with no second flip from the wrapper and no takeover flip.
  box.click();
  assert.ok(box.checked && takeover.checked);
  assert.ok(!e['apps-save'].disabled);
  assert.match(e.message.textContent,/内网限制草稿/);
  assert.equal(row('com.example.keep').querySelector('.app-lan').className,'app-lan on');
  // A tap on the text: exactly one flip, still no takeover flip, and the
  // reverted draft leaves the page clean again.
  lan.click();
  assert.ok(!box.checked && takeover.checked && e['apps-save'].disabled);
  assert.equal(lan.className,'app-lan');
});

test('the network strategy survives selection-only and LAN saves without being rewritten', async () => {
  const f=fixture({packages:['com.example.keep','com.example.system'],
    network:{ip_strategy:'ipv4_only'},legacyApps:[{package:'com.example.system',mode:'follow'}]});
  await loaded(f); const e=f.elements;
  // A selection-only save keeps using save-apps, so policy.json and its
  // network field are never part of that request.
  const keep=[...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent==='com.example.keep');
  const box=keep.children[0];
  box.checked=false; await box.fire('change');
  await e['apps-save'].fire('click');
  assert.ok(f.commands.some(c => c.includes("'save-apps' 'custom'")));
  assert.ok(!f.commands.some(c => c.includes("'save' 'custom'")), 'a selection-only save must not rewrite the policy');
  assert.equal(f.saves.at(-1).policy.network.ip_strategy,'ipv4_only');
  assert.equal(e['network-strategy'].value,'ipv4_only');
  // A LAN save rides the whole policy: the committed strategy stays.
  const lan=[...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent==='com.example.system').querySelector('.app-lan input');
  lan.checked=true; await lan.fire('change');
  await e['apps-save'].fire('click');
  assert.equal(f.saves.at(-1).policy.network.ip_strategy,'ipv4_only');
  assert.deepEqual(f.saves.at(-1).policy.apps,[{package:'com.example.system',mode:'follow',lan:true}]);
  // The LAN draft also drives the pending marker while staged.
  const re=[...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent==='com.example.system').querySelector('.app-lan input');
  re.checked=false; await re.fire('change');
  assert.ok(!e['apps-save'].disabled);
  re.checked=true; await re.fire('change');
  assert.ok(e['apps-save'].disabled);
});

test('rules, LAN restrictions and the strategy coexist through the whole save chain', async () => {
  const f=fixture({packages:['com.example.keep','com.example.system','org.missing.app']});
  await loaded(f); await new Promise(r=>setTimeout(r,0));
  const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text .app-pkg').textContent===pkg);
  // 1. Rules page: create a real package rule onto the live selector group.
  await e['rules-tab'].fire('click');
  e['add-rule'].click();
  e['rule-type'].value='package_name'; await e['rule-type'].fire('change'); await new Promise(r=>setTimeout(r,0));
  e['rule-app-list'].querySelector('input[value="com.example.keep"]').click();
  e['target-choice'].value='b:主组'; e.accept.click();
  await e['rules-save'].fire('click');
  const ruleSave=f.saves.at(-1).policy;
  assert.equal(ruleSave.rules.length,1);
  assert.equal(ruleSave.rules[0].type,'package_name');
  assert.deepEqual(ruleSave.rules[0].values,['com.example.keep']);
  assert.equal(ruleSave.rules[0].priority,'high');
  assert.equal(ruleSave.rules[0].target.tag,'主组');
  assert.deepEqual(ruleSave.apps,[]);
  assert.equal(ruleSave.network,undefined);
  // 2. Apps page: restrict the LAN of that now rule-proxied package.
  await e['apps-tab'].fire('click');
  const lan=row('com.example.keep').querySelector('.app-lan input');
  lan.click();
  assert.ok(lan.checked && row('com.example.keep').querySelector('.app-fakeip'));
  await e['apps-save'].fire('click');
  const lanSave=f.saves.at(-1).policy;
  assert.deepEqual(lanSave.network,{lan_packages:['com.example.keep']});
  assert.equal(lanSave.rules.length,1);
  assert.deepEqual(lanSave.apps,[]);
  // 3. Network settings: the IPv4-only strategy save carries the committed LAN.
  await e['network-tab'].fire('click');
  e['network-strategy'].value='ipv4_only'; await e['network-strategy'].fire('change');
  await e['network-save'].fire('click');
  const finalPolicy=f.saves.at(-1).policy;
  assert.deepEqual(finalPolicy.network,{ip_strategy:'ipv4_only',lan_packages:['com.example.keep']});
  assert.equal(finalPolicy.rules.length,1);
  assert.deepEqual(finalPolicy.apps,[]);
  // 4. Reload: all three stores come back verbatim and the page is clean.
  await e.reload.fire('click'); await loaded(f);
  assert.ok(f.confirmations.length===0,'a clean reload never asks to discard');
  assert.ok(e['network-save'].disabled && e['rules-save'].disabled && e['apps-save'].disabled);
  assert.equal(e['network-strategy'].value,'ipv4_only');
  await e['rules-tab'].fire('click');
  assert.match(e.rules.textContent,/指定 App → 主组/);
  await e['apps-tab'].fire('click');
  assert.ok(row('com.example.keep').querySelector('.app-lan input').checked);
  // 5. The final saved policy passes the repository's real schema
  // validator through the shipped yq binary - no core involved.
  const {spawnSync}=require('node:child_process');
  const os=require('node:os');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'studio-lan-'));
  try {
    const file=path.join(tmp,'policy.json');
    fs.writeFileSync(file,JSON.stringify(finalPolicy));
    const check=spawnSync('/system/bin/sh',[
      path.join(__dirname,'../test-module-src/scripts/validate-policy.sh'),
      file, path.join(__dirname,'../assets/bin/yq')],{encoding:'utf8'});
    assert.equal(check.status,0,`validate-policy.sh rejected the policy: ${check.stderr}`);
  } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
});

test('a help jump opens the in-page section and the back button restores the apps page', async () => {
  const packages = Array.from({length: 2000}, (_, i) => `org.synthetic.p${String(i).padStart(4, '0')}`);
  const f = fixture({packages}); await loaded(f);
  const e = f.elements;
  const first = e.apps.children[0];
  first.children[0].checked = !first.children[0].checked;
  await first.children[0].fire('change');
  assert.equal(e['apps-save'].disabled, false);
  e.search.value = 'org.synthetic.p1'; await e.search.fire('input');
  e['app-scroll'].scrollTop = 4200; await e['app-scroll'].fire('scroll'); f.paint();
  f.window.scrollTo(0, 300);
  const filtered = e.apps.children.length;
  assert.ok(filtered > 0 && filtered < 25);
  const root = e['apps-help'], chapter = e['help-apps'], back = e['help-back'];
  const mainEl = root.closest('main');
  const trigger = e['apps-panel'].querySelector('button[data-help="help-apps"]');
  assert.ok(trigger && trigger.type === 'button');
  const commandsBefore = f.commands.length;
  assert.ok(back.hidden && !root.open && !chapter.open && !root.hidden);
  trigger.click();
  assert.ok(!back.hidden);
  assert.ok(parseFloat(mainEl.style.paddingBottom) >= 60);  // scroll room so the fixed back button cannot cover the last lines
  assert.ok(root.open && chapter.open && !root.hidden);  // the apps root stays visible in place
  const summary = [...chapter.children].find(el => el.tagName === 'SUMMARY');
  assert.ok(summary && summary.classList.contains('help-flash'));
  assert.equal(f.commands.length, commandsBefore);
  back.click();
  assert.ok(back.hidden);
  assert.ok(!root.open && !chapter.open && !root.hidden);
  assert.equal(mainEl.style.paddingBottom, '');  // the extra scroll room is removed on cleanup
  assert.equal(e.search.value, 'org.synthetic.p1');
  assert.equal(e.apps.children.length, filtered);
  assert.ok(!e['apps-save'].disabled);
  assert.equal(e['app-scroll'].scrollTop, 4200);
  assert.equal(f.window.scrollY, 300);
  assert.equal(f.window.document.activeElement, trigger);
  assert.equal(f.commands.length, commandsBefore);
  assert.equal(f.saves.length, 0);
  // manual pre-expansion rides in the snapshot; switching pages restores the open states and the offset
  root.open = true;
  trigger.click();
  assert.ok(!back.hidden);
  assert.ok(parseFloat(mainEl.style.paddingBottom) >= 60);
  await e['overview-tab'].fire('click');
  assert.ok(back.hidden && !e['overview-help'].hidden && e['apps-help'].hidden);
  assert.equal(mainEl.style.paddingBottom, '');  // the page switch cleans up too
  await e['apps-tab'].fire('click');
  assert.equal(f.window.scrollY, 300);
  assert.ok(back.hidden);
  assert.ok(root.open && !chapter.open);  // the manual pre-expansion is restored, the jump's expansion undone
  assert.ok(!e['apps-save'].disabled);  // switching pages never reads or drops the draft
  assert.equal(f.saves.length, 0);
});

test('every help entry points at a unique anchor and the IP button round-trips', async () => {
  const f = fixture(); await loaded(f);
  const e = f.elements;
  const entries = [...f.window.document.querySelectorAll('button[data-help]')];
  for (const need of ['help-network-ip', 'help-apps', 'help-groups', 'help-rules', 'help-home', 'help-network-mirror', 'help-sub', 'help-sub-full', 'help-sub-fragment', 'help-sub-remote', 'help-logs'])
    assert.ok(entries.some(b => b.getAttribute('data-help') === need), `the ${need} entry is required`);
  assert.equal(new Set(entries.map(b => b.getAttribute('data-help'))).size, entries.length, 'every entry keeps its own anchor');
  const dev = fs.readFileSync(path.join(webroot, 'index.html'), 'utf8');
  const studio = fs.readFileSync(path.join(__dirname, '../studio-help.html'), 'utf8');
  const start = dev.indexOf('    <details class="help" id="overview-help">');
  const block = dev.slice(start, dev.indexOf('  </main>', start));
  const ids = source => [...source.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
  const devIds = ids(block), studioIds = ids(studio);
  for (const button of entries) {
    const target = button.getAttribute('data-help');
    assert.ok(button.type === 'button' && button.getAttribute('aria-label'), `${target} needs type=button and an aria-label`);
    assert.equal(devIds.filter(id => id === target).length, 1, `${target} must be unique in the dev help block`);
    assert.equal(studioIds.filter(id => id === target).length, 1, `${target} must be unique in studio-help.html`);
  }
  await e['network-tab'].fire('click');
  e['rule-mirror'].open=true; await e['rule-mirror'].fire('toggle');
  const ip = entries.find(b => b.getAttribute('data-help') === 'help-network-ip');
  const root = e['network-help'], chapter = e['help-network'], paragraph = e['help-network-ip'], back = e['help-back'];
  assert.ok(back.hidden && !root.open && !chapter.open && !root.hidden && root.closest('main'));
  ip.click();
  assert.ok(!back.hidden);
  assert.ok(root.open && chapter.open && !root.hidden && root.closest('main'));
  assert.ok(paragraph.classList.contains('help-flash'));
  // a second legal jump relocates and re-highlights while the first snapshot survives
  const mirror = entries.find(b => b.getAttribute('data-help') === 'help-network-mirror');
  const mirrorParagraph = e['help-network-mirror'];
  mirror.click();
  assert.ok(mirrorParagraph.classList.contains('help-flash'));  // the new target is highlighted
  assert.ok(!paragraph.classList.contains('help-flash'));  // the old highlight is cleared
  assert.ok(!back.hidden && root.open && chapter.open);
  back.click();
  assert.ok(back.hidden);
  assert.ok(!root.open && !chapter.open && !root.hidden);
  assert.equal(f.window.document.activeElement, ip);  // the first snapshot still owns the round trip
  const commandsBefore = f.commands.length;
  for (const bad of ['help-missing-never', 'bad id', 'help-apps']) {  // help-apps lives on another page's root
    const trigger = f.window.document.createElement('button');
    trigger.type = 'button';
    trigger.setAttribute('data-help', bad);
    e['network-panel'].appendChild(trigger);
    trigger.click();
    trigger.remove();
    assert.ok(back.hidden && root.closest('main') && !root.open, `${bad} must have no side effects`);
  }
  assert.equal(f.commands.length, commandsBefore);
  e['overview-tab'].click();
  const runtime = entries.find(b => b.getAttribute('data-help') === 'help-overview-runtime');
  runtime.click();
  assert.ok(e['overview-help'].open && e['help-overview'].open && e['help-overview-runtime'].classList.contains('help-flash'));
  back.click();
  assert.equal(f.window.document.activeElement,runtime);
});

test('every page shows only its own help root; icon-less pages still jump, return and stay read-only', async () => {
  const f = fixture(); await loaded(f);
  const e = f.elements, back = e['help-back'];
  const order = ['groups', 'rules', 'home', 'network', 'apps', 'subscriptions', 'logs', 'overview'];
  for (const p of order) {
    await e[p+'-tab'].fire('click');
    for (const q of order) assert.equal(e[q+'-help'].hidden, q !== p, `${q}-help visibility on the ${p} page`);
    assert.ok(back.hidden, 'switching pages alone never shows the back button');
  }
  // manual expansion is not a jump: no back button appears
  e['overview-help'].open = true;
  assert.ok(back.hidden);
  e['overview-help'].open = false;
  const flashed = el => el.classList.contains('help-flash') ||
    [...el.children].some(c => c.tagName === 'SUMMARY' && c.classList.contains('help-flash'));
  // the rules toolbar carries a real icon: it jumps with its own button, and the
  // priority paragraph rides inside the rules root — moved off the page top, no duplicates
  await e['rules-tab'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 10));  // let the page's own async loads settle first: no flaky command counts
  const rulesTrigger = e['rules-panel'].querySelector('button[data-help="help-rules"]');
  assert.ok(rulesTrigger && rulesTrigger.type === 'button', 'the rules toolbar icon exists');
  assert.equal(f.window.document.querySelectorAll('[id="rules-priority"]').length, 1, 'rules-priority exists exactly once');
  assert.ok(e['rules-help'].contains(e['rules-priority']), 'the priority paragraph belongs to the rules help root');
  const rulesBefore = f.commands.length;
  rulesTrigger.click();
  assert.ok(e['rules-help'].open && !e['rules-help'].hidden && !back.hidden, 'rules: the jump locates the chapter in place');
  assert.ok(e['help-rules'].open && flashed(e['help-rules']), 'rules: the chapter opens and is highlighted');
  back.click();
  assert.ok(back.hidden && !e['rules-help'].open && !e['help-rules'].open, 'rules: the back button restores the fold');
  assert.equal(f.commands.length, rulesBefore, 'rules: jumping and returning read and write nothing');
  e['settings-back'].click(); e['home-tab'].click();
  const homeTrigger=e['home-panel'].querySelector('button[data-help="help-home"]');
  const homeBefore=f.commands.length;
  homeTrigger.click();
  assert.ok(!back.hidden && e['home-help'].open && e['help-home'].open && flashed(e['help-home']));
  assert.ok(e['rules-help'].hidden && !e['rules-help'].open);
  back.click();
  assert.ok(back.hidden && !e['home-help'].open && !e['help-home'].open);
  assert.equal(f.window.document.activeElement,homeTrigger);
  assert.equal(f.commands.length,homeBefore);
  // the subscriptions toolbar carries a real icon too: jump, return, no shell traffic
  await e['subscriptions-tab'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 10));  // let the page's own async loads settle first: no flaky command counts
  const subTrigger = e['subscriptions-panel'].querySelector('button[data-help="help-sub"]');
  assert.ok(subTrigger && subTrigger.type === 'button', 'the subscriptions toolbar icon exists');
  const nodeHelpTrigger = e['sub-node-help'].querySelector('button[data-help="help-sub-clash"]');
  assert.ok(nodeHelpTrigger && nodeHelpTrigger.type === 'button', 'the local-format icon rides in the notice');
  const subBefore = f.commands.length;
  subTrigger.click();
  assert.ok(e['subscriptions-help'].open && !e['subscriptions-help'].hidden && !back.hidden, 'subscriptions: the jump locates the chapter in place');
  assert.ok(e['help-sub'].open && flashed(e['help-sub']), 'subscriptions: the chapter opens and is highlighted');
  back.click();
  assert.ok(back.hidden && !e['subscriptions-help'].open && !e['help-sub'].open, 'subscriptions: the back button restores the fold');
  assert.equal(f.commands.length, subBefore, 'subscriptions: jumping and returning read and write nothing');
  // logs: the real icon rides in the group-notice wrapper beside the status
  // line — never inside it, because showLogs rewrites logs-status textContent
  await e['logs-tab'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 10));  // let showLogs' async log read settle first: no flaky command counts
  const logsTrigger = e['logs-panel'].querySelector('button[data-help="help-logs"]');
  assert.ok(logsTrigger && logsTrigger.type === 'button', 'the logs icon exists');
  assert.ok(!e['logs-status'].contains(logsTrigger), 'the logs icon survives the status-line rewrite');
  const logsBefore = f.commands.length;
  logsTrigger.click();
  assert.ok(e['logs-help'].open && !e['logs-help'].hidden && !back.hidden, 'logs: the jump locates the chapter in place');
  assert.ok(e['help-logs'].open && flashed(e['help-logs']), 'logs: the chapter opens and is highlighted');
  back.click();
  assert.ok(back.hidden && !e['logs-help'].open && !e['help-logs'].open, 'logs: the back button restores the fold');
  assert.equal(f.commands.length, logsBefore, 'logs: jumping and returning read and write nothing');
  assert.equal(f.saves.length, 0);
});

test('a synthetic device load end to end: 446 apps, 87 taken over, 16 LAN-restricted, saved to 89', async () => {
  // One synthetic device: 446 installed apps; the first 87 are already
  // taken over, 16 of them LAN-restricted, and app.pkg.0 is pinned onto
  // the live selector group by a real package rule (its override record
  // rides the legacy apps list: one package explicitly proxied).
  const TOTAL = 446, CHOSEN = 87, LAN = 16;
  const pkg = i => 'app.pkg.p' + i;  // packagePattern needs letter-led segments
  const lanPacks = Array.from({length: LAN}, (_, i) => pkg(i + 1));
  const f = fixture({
    packages: Array.from({length: CHOSEN}, (_, i) => pkg(i)),
    legacyApps: [{package: pkg(0), mode: 'override', target: {kind: 'builtin', tag: '主组'}}],
    rules: [{id: 'r1', name: '指定代理', enabled: true, priority: 'high', type: 'package_name',
      values: [pkg(0)], target: {kind: 'builtin', tag: '主组'}}],
    network: {lan_packages: lanPacks},
    installed: Array.from({length: TOTAL}, (_, i) =>
      ({packageName: pkg(i), appLabel: '应用 ' + String(i).padStart(3, '0'), isSystem: i % 4 === 0, userId: 0})),  // zero-padded labels keep the collator order numeric

  });
  await loaded(f); await new Promise(r => setTimeout(r, 0));
  const e = f.elements;
  const row = name => [...e.apps.children].find(r => r.querySelector('.app-pkg').textContent === name);
  const names = () => [...e.apps.children].map(r => r.querySelector('.app-pkg').textContent);
  // Virtualized viewport: the list box is 446 rows tall but only a window
  // of rows exists, never duplicated, and the count line states the load.
  assert.equal(e.apps.style.height, TOTAL * 58 + 'px');
  assert.ok(e.apps.children.length > 0 && e.apps.children.length < 20,
    'only the painted window exists: ' + e.apps.children.length);
  assert.equal(new Set(names()).size, names().length, 'no row is painted twice');
  assert.equal(e.count.textContent, '已选 87 / 446');
  // The first window: pkg.0 is FakeIP-forced (the explicitly proxied
  // override), and the ten visible restricted apps carry lit switches.
  assert.equal(row(pkg(0)).querySelector('.app-fakeip').textContent, 'FakeIP');
  assert.ok(row(pkg(0)).querySelector('.app-lan'), 'the override stays managed');
  assert.equal([...e.apps.children].filter(r => r.querySelector('.app-lan.on')).length, 10);
  // Deep scroll repaints the same small window around row 300.
  e['app-scroll'].scrollTop = 300 * 58; await e['app-scroll'].fire('scroll'); f.paint();
  assert.ok(e.apps.children.length < 20);
  assert.equal(names()[0], pkg(295));
  assert.ok(!row(pkg(295)).querySelector('.app-lan'), 'an untaken row carries no switch');
  // Selection-only filter narrows to the 87, still virtualized.
  e.filter.value = 'selected'; await e.filter.fire('change');
  assert.equal(e.apps.style.height, CHOSEN * 58 + 'px');
  assert.ok(e.apps.children.length < 20);
  assert.equal(e.count.textContent, '匹配 87 项 · 已选 87');
  assert.equal(e['visible-count'].textContent, '匹配 87 项 · 已选 87 / 446');
  assert.equal(names()[0], pkg(0));
  // Back to all, deep scroll again, and really check two fresh apps on.
  e.filter.value = 'all'; await e.filter.fire('change');
  e['app-scroll'].scrollTop = 300 * 58; await e['app-scroll'].fire('scroll'); f.paint();
  for (const name of [pkg(295), pkg(296)]) {
    const box = row(name).children[0];
    assert.ok(!box.checked);
    box.checked = true; await box.fire('change');
  }
  assert.equal(e.count.textContent, '已选 89 / 446 · 未保存 2 项');
  assert.ok(!e['apps-save'].disabled);
  // One save commits exactly 89 packages - never a duplicate request.
  const savesBefore = f.saves.length;
  await e['apps-save'].fire('click');
  assert.equal(f.saves.length, savesBefore + 1);
  assert.equal(f.saves.at(-1).packages.length, 89);
  for (const name of [pkg(295), pkg(296)]) assert.ok(f.saves.at(-1).packages.includes(name));
  assert.equal(f.commands.filter(c => c.includes("'save-apps'")).length, 1, 'exactly one save request');
  assert.equal(f.calls.list, 1, 'saving never re-lists the device apps');
  assert.equal(e.count.textContent, '已选 89 / 446');
  assert.ok(e['apps-save'].disabled);
  // Leaving and coming back keeps the committed state.
  await e['rules-tab'].fire('click');
  await e['apps-tab'].fire('click');
  assert.equal(e.count.textContent, '已选 89 / 446');
  assert.equal(f.saves.length, savesBefore + 1);
  assert.ok(e['apps-save'].disabled);
  // Re-read: the mock separates the two backend paths - a save only sent
  // save-apps, while re-reading re-enumerates the device (one more
  // listPackages pass) and reads the saved 89-package snapshot back.
  const readsBefore = f.commands.filter(c => c.includes("policy-settings.sh' 'read' 'custom'")).length;
  await e.reload.fire('click'); await loaded(f);
  assert.equal(f.calls.list, 2, 'a re-read re-enumerates the installed apps');
  assert.equal(f.commands.filter(c => c.includes("policy-settings.sh' 'read' 'custom'")).length, readsBefore + 1);
  assert.equal(f.commands.filter(c => c.includes("'save-apps'")).length, 1, 'the re-read never saves again');
  assert.equal(f.saves.length, savesBefore + 1);
  assert.ok(!f.confirmations.some(t => t.includes('放弃')), 'a clean re-read asks nothing');
  assert.equal(e.count.textContent, '已选 89 / 446');
  assert.ok(e['apps-save'].disabled);
  // Selection-only view, walked one virtual window at a time: the union
  // of every painted row is exactly the saved 89 (the first screen alone
  // only ever showed 10 of the 16 restrictions), every taken-over row
  // keeps its managed LAN switch, the lit ones are exactly the original
  // 16 with the two fresh additions left unrestricted, and FakeIP still
  // marks exactly the proxied override.
  e.filter.value = 'selected'; await e.filter.fire('change');
  assert.equal(e.apps.style.height, 89 * 58 + 'px');
  const seen = new Map();  // pkg -> {lan, checked, on, fakeip}
  const walk = () => {
    for (const r of e.apps.children) {
      const lan = r.querySelector('.app-lan');
      seen.set(r.querySelector('.app-pkg').textContent, {
        lan: !!lan,
        checked: !!lan?.querySelector('input')?.checked,
        on: !!lan && lan.classList.contains('on'),
        fakeip: r.querySelector('.app-fakeip')?.textContent || '',
      });
    }
  };
  const maxTop = 89 * 58 - 348;
  for (let top = 0; ; top += 290) {
    e['app-scroll'].scrollTop = Math.min(top, maxTop);
    await e['app-scroll'].fire('scroll'); f.paint(); walk();
    if (Math.min(top, maxTop) >= maxTop) break;
  }
  assert.equal(seen.size, 89, 'every saved package shows up exactly once: ' + seen.size);
  const expected = Array.from({length: CHOSEN}, (_, i) => pkg(i)).concat([pkg(295), pkg(296)]).sort();
  assert.deepEqual([...seen.keys()].sort(), expected, 'the walked rows are exactly the saved 89');
  for (const [name, info] of seen) {
    assert.ok(info.lan, `${name} keeps its managed LAN switch`);
    assert.equal(info.checked, info.on, `${name}: checked matches the lit state`);
  }
  assert.deepEqual([...seen].filter(([, i]) => i.on).map(([n]) => n).sort(), [...lanPacks].sort(),
    'exactly the original 16 packages stay restricted');
  assert.ok(!seen.get(pkg(295)).on && !seen.get(pkg(296)).on, 'the two fresh additions stay unrestricted');
  assert.deepEqual([...seen].filter(([, i]) => i.fakeip).map(([n]) => n), [pkg(0)],
    'FakeIP still marks exactly the proxied override');
  assert.equal(seen.get(pkg(0)).fakeip, 'FakeIP');
});

test('the module version probe is three-state, read-only and needs the build meta', async () => {
  const status = f => f.window.document.documentElement.dataset.studioVersionStatus;
  const meta = {version: '0.11.18', code: '1121'};
  const run = async (versionProp) => {
    const f = fixture({versionMeta: meta, versionProp});
    await loaded(f);
    return f;
  };
  // matching meta and module.prop -> match
  assert.equal(status(await run('version=0.11.18\nversionCode=1121\n')), 'match');
  // differing numbers -> mismatch
  assert.equal(status(await run('version=0.11.19\nversionCode=1122\n')), 'mismatch');
  // missing a line, duplicated lines, malformed values, bridge failure -> unknown
  assert.equal(status(await run('versionCode=1121\n')), 'unknown', 'missing version line');
  assert.equal(status(await run('version=0.11.18\nversionCode=1121\nversionCode=1121\n')), 'unknown', 'duplicated line');
  assert.equal(status(await run('version=0.11\nversionCode=1121\n')), 'unknown', 'not a three-segment version');
  assert.equal(status(await run('version=0.11.18\nversionCode=1121a\n')), 'unknown', 'code is not a positive integer');
  assert.equal(status(await run('fail')), 'unknown', 'bridge failure');
  // only the three-state status reaches the DOM, and nothing was written
  const f = await run('version=0.11.18\nversionCode=1121\n');
  assert.deepEqual(Object.keys(f.window.document.documentElement.dataset), ['studioVersionStatus']);
  assert.equal(f.calls.versionReads, 1, 'exactly one probe at startup');
  assert.equal(f.saves.length, 0, 'the probe never writes');
  assert.ok(f.elements.reload.disabled === false, 'the probe does not block loading');
  // no build meta -> the probe never runs at all
  const plain = fixture(); await loaded(plain);
  assert.equal(status(plain), undefined, 'no dataset output without the meta');
  assert.ok(plain.commands.every(c => !c.includes('module.prop')), 'no probe command without the meta');
});

test('the module version probe re-reads on foreground without overlapping', async () => {
  const meta = {version: '0.11.18', code: '1121'};
  const f = fixture({versionMeta: meta, versionProp: 'version=0.11.18\nversionCode=1121\n', versionDelay: 12});
  const document = f.window.document;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  await loaded(f);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.calls.versionReads, 1, 'startup probe settled');
  assert.equal(document.documentElement.dataset.studioVersionStatus, 'match');
  // two foreground transitions while the first re-read is still in flight:
  // the pending guard must collapse them into a single command
  f.calls.versionProp = 'version=0.11.19\nversionCode=1121\n';
  document.dispatchEvent(new f.window.Event('visibilitychange'));
  document.dispatchEvent(new f.window.Event('visibilitychange'));
  assert.equal(f.calls.versionReads, 2, 'one re-read despite two events');
  await new Promise(resolve => setTimeout(resolve, 30));
  // the settled re-read reports the changed module version
  assert.equal(document.documentElement.dataset.studioVersionStatus, 'mismatch');
  // a later foreground transition re-reads again once nothing is pending
  f.calls.versionProp = 'version=0.11.18\nversionCode=1121\n';
  document.dispatchEvent(new f.window.Event('visibilitychange'));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.calls.versionReads, 3);
  assert.equal(document.documentElement.dataset.studioVersionStatus, 'match');
});

test('duplicated metas and unsafe codes collapse to unknown', async () => {
  const status = f => f.window.document.documentElement.dataset.studioVersionStatus;
  const meta = {version: '0.11.18', code: '1121'};
  // a duplicated head meta must never pick a first match - unknown, and the
  // probe stops before issuing any command
  const dup = fixture({
    versionHead: '<meta name="studio-version" content="0.11.18"><meta name="studio-version" content="0.11.18">' +
      '<meta name="studio-version-code" content="1121">',
    versionProp: 'version=0.11.18\nversionCode=1121\n'});
  await loaded(dup);
  assert.equal(status(dup), 'unknown', 'duplicated studio-version meta');
  assert.ok(dup.commands.every(c => !c.includes('module.prop')), 'no probe command for a duplicated meta');
  const dupCode = fixture({
    versionHead: '<meta name="studio-version" content="0.11.18">' +
      '<meta name="studio-version-code" content="1121"><meta name="studio-version-code" content="1121">',
    versionProp: 'version=0.11.18\nversionCode=1121\n'});
  await loaded(dupCode);
  assert.equal(status(dupCode), 'unknown', 'duplicated studio-version-code meta');
  // meta codes 0 or beyond the safe integer range -> unknown, no probe
  for (const code of ['0', '9007199254740993', '99999999999999999999']) {
    const f = fixture({versionMeta: {version: '0.11.18', code}, versionProp: 'version=0.11.18\nversionCode=1121\n'});
    await loaded(f);
    assert.equal(status(f), 'unknown', `meta code ${code}`);
    assert.ok(f.commands.every(c => !c.includes('module.prop')), 'no probe command for an unsafe meta code');
  }
  // module codes 0 or beyond the safe integer range -> unknown, not mismatch
  for (const code of ['0', '9007199254740993']) {
    const f = fixture({versionMeta: meta, versionProp: `version=0.11.18\nversionCode=${code}\n`});
    await loaded(f);
    assert.equal(status(f), 'unknown', `module code ${code}`);
  }
});

test('the version banner shows only on a confirmed mismatch and never acts on its own', async () => {
  const meta = {version: '0.11.18', code: '1121'};
  const stub = f => {
    const loc = f.window.location, replaces = [];
    let href = 'http://studio.local/index.html?x=1#top';
    Object.defineProperty(loc, 'href', { configurable: true, get: () => href });
    loc.replace = url => { replaces.push(url); href = url; };
    return { replaces, href: () => href };
  };
  // match and unknown keep the banner hidden
  for (const [versionProp, why] of [['version=0.11.18\nversionCode=1121\n', 'match'], ['fail', 'unknown']]) {
    const f = fixture({versionMeta: meta, versionProp}); stub(f);
    await loaded(f);
    assert.ok(f.elements['version-alert'].hidden, `${why} keeps the banner hidden`);
  }
  // a confirmed mismatch shows the banner on every page, with no auto reload
  const f = fixture({versionMeta: meta, versionProp: 'version=0.11.19\nversionCode=1121\n'});
  const nav = stub(f);
  await loaded(f);
  const alert = f.elements['version-alert'];
  assert.ok(!alert.hidden, 'a mismatch shows the banner');
  assert.match(alert.textContent, /WebUI 与模块版本不一致，请勿保存/);
  assert.match(alert.textContent, /若重载后仍不一致，请退出管理器再打开/);
  assert.equal(f.elements['version-reload'].type, 'button');
  assert.equal(nav.replaces.length, 0, 'nothing reloads on its own');
  for (const tab of ['groups-tab', 'rules-tab', 'home-tab', 'network-tab', 'apps-tab', 'subscriptions-tab', 'logs-tab']) {
    f.elements[tab].click();
    assert.ok(!alert.hidden, `the banner stays visible on ${tab}`);
  }
  assert.ok(nav.replaces.every(url => url.startsWith('http://studio.local/')), 'no external navigation');
});

test('a risky state blocks the manual reload and keeps drafts intact', async () => {
  const f = fixture({versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.19\nversionCode=1121\n'});
  const loc = f.window.location, replaces = [];
  let href = 'http://studio.local/index.html?x=1#top';
  Object.defineProperty(loc, 'href', { configurable: true, get: () => href });
  loc.replace = url => { replaces.push(url); href = url; };
  await loaded(f);
  const e = f.elements;
  // an app draft blocks navigation without touching the draft
  e['apps-tab'].click();
  const checkbox = e.apps.children[0].children[0];
  const initial = checkbox.checked;
  checkbox.checked = !initial; await checkbox.fire('change');
  await e['version-reload'].fire('click');
  assert.ok(!e['version-warn'].hidden, 'a draft blocks the reload');
  assert.match(e['version-warn'].textContent, /另行记录草稿/);
  assert.doesNotMatch(e['version-warn'].textContent, /先保存|保存草稿|保存白名单/, 'never suggests saving');
  assert.equal(replaces.length, 0);
  assert.equal(checkbox.checked, !initial, 'the draft survives the blocked click');
  // an open editor dialog blocks too, with the same record-first wording
  e.editor.open = true;
  await e['version-reload'].fire('click');
  assert.ok(!e['version-warn'].hidden, 'an open dialog blocks the reload');
  assert.match(e['version-warn'].textContent, /另行记录草稿|完成操作/);
  assert.equal(replaces.length, 0, 'still no navigation');
  e.editor.open = false;
});

test('a pending probe blocks the click and a repeated reload never loops', async () => {
  const f = fixture({versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.19\nversionCode=1121\n', versionDelay: 12});
  const loc = f.window.location, replaces = [];
  let href = 'http://studio.local/index.html?x=1#top';
  Object.defineProperty(loc, 'href', { configurable: true, get: () => href });
  loc.replace = url => { replaces.push(url); href = url; };
  await loaded(f);
  const e = f.elements;
  // the first read settles: mismatch confirmed, banner up
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(!e['version-alert'].hidden);
  // a re-read in flight blocks the click
  f.window.document.dispatchEvent(new f.window.Event('visibilitychange'));
  await e['version-reload'].fire('click');
  assert.match(e['version-warn'].textContent, /正在核对版本/);
  assert.equal(replaces.length, 0);
  await new Promise(resolve => setTimeout(resolve, 30));
  // safe now: exactly one reload, keeping the query and the hash
  await e['version-reload'].fire('click');
  assert.equal(replaces.length, 1);
  assert.equal(replaces[0], 'http://studio.local/index.html?x=1&studioReload=1121#top');
  // a second click with the marker already current never reloads again
  await e['version-reload'].fire('click');
  assert.equal(replaces.length, 1, 'the marker stops the reload loop');
  assert.match(e['version-warn'].textContent, /退出管理器/);
  // a failing replace must not break the banner - it recovers on the next click
  loc.replace = () => { loc.replace = url => { replaces.push(url); href = url; }; throw new Error('navigation blocked'); };
  href = 'http://studio.local/index.html?x=1#top';
  await e['version-reload'].fire('click');
  assert.match(e['version-warn'].textContent, /重载失败/);
  assert.ok(!e['version-alert'].hidden, 'the banner survives a failed navigation');
  await e['version-reload'].fire('click');
  assert.equal(replaces.length, 2, 'the next click recovers');
  assert.ok(replaces.every(url => url.startsWith('http://studio.local/')), 'no external navigation');
});

test('a confirmed mismatch freezes every configuration write, reads and checks keep working', async () => {
  const f = fixture({versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.19\nversionCode=1121\n'});
  await loaded(f); const e = f.elements;
  assert.equal(f.window.document.documentElement.dataset.studioVersionStatus, 'mismatch');
  const WRITES = /'(save|save-apps|toggle|set-shared|set-mirror|restore|add|delete|edit|bind|begin|chunk|update|fragment|install-full|toggle-full|restore-builtin)'/;
  const writes = () => f.commands.filter(c => WRITES.test(c));
  const blocked = /版本不一致.*已阻止.*另行记录/;
  // rules save (whitelist rpc save)
  e['rules-tab'].click(); e['add-rule'].click();
  e['rule-type'].value = 'package_name'; await e['rule-type'].fire('change');
  e['rule-app-list'].querySelector('input').click();
  e['target-choice'].value = 'b:direct'; e.accept.click();
  await e['rules-save'].fire('click');
  assert.match(e.message.textContent, blocked);
  // apps save (whitelist rpc)
  e['apps-tab'].click();
  const checkbox = e.apps.children[0].children[0]; const initial = checkbox.checked;
  checkbox.checked = !initial; await checkbox.fire('change');
  await e['apps-save'].fire('click');
  assert.match(e.message.textContent, blocked);
  assert.equal(checkbox.checked, !initial, 'the app draft survives');
  // shared networking toggle (whitelist rpc set-shared)
  await e['overview-tab'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 5));
  const shared = e['shared-enabled']; shared.checked = true; await shared.fire('change');
  assert.match(e.message.textContent, blocked);
  // home routes save (home.exec save - after the allowed check)
  e['home-tab'].click(); await loaded(f);
  e['home-enabled'].checked = !e['home-enabled'].checked; await e['home-enabled'].fire('change');
  await e['home-save'].fire('click');
  assert.match(e['home-message'].textContent, blocked);
  assert.ok(f.commands.some(c => c.includes("home-settings.sh' 'check'")), 'validation still runs');
  // subscription add (subscriptions rpc/request)
  f.calls.mode = 'primary'; await e['subscriptions-tab'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 5));
  e['sub-remote'].click(); e['sub-name'].value = '备用节点'; e['sub-url'].value = 'https://test.invalid/private';
  await e['sub-add'].fire('click');
  assert.match(e['sub-message'].textContent, blocked);
  // provider update - the timeout direct-exec path
  f.calls.mode = 'web'; f.calls.items = [{tag: '机场A', file: 'a.json', update_interval: '24h', enabled: true, loaded: true}];
  await e['sub-refresh'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 5));
  await e['sub-items'].querySelector('.sub-row button').fire('click');
  assert.match(e['sub-message'].textContent, blocked);
  assert.doesNotMatch(e['sub-message'].textContent, /日志/, 'the guard block adds no log-page hint');
  // policy restore via history (whitelist rpc restore)
  await enterHistory(f); await e.history.fire('click');
  e.backups.querySelector('button').click(); await loaded(f);
  assert.match(e.message.textContent, blocked);
  // not one configuration write was issued; reads, checks and service keep running
  assert.equal(writes().length, 0, 'no configuration write was ever issued');
  assert.ok(f.commands.some(c => c.includes("'catalog'")), 'reads still work');
  assert.ok(f.commands.some(c => c.includes("'state'")), 'service state still works');
  assert.equal(f.saves.length, 0);
});

test('a matching version never blocks the same write channels', async () => {
  const f = fixture({versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.18\nversionCode=1121\n'});
  await loaded(f); const e = f.elements;
  assert.equal(f.window.document.documentElement.dataset.studioVersionStatus, 'match');
  await e['overview-tab'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 5));
  const shared = e['shared-enabled']; shared.checked = true; await shared.fire('change');
  assert.equal(f.calls.shared, true, 'the shared toggle still saves');
  assert.ok(f.commands.some(c => c.includes("shared-settings.sh' 'save'")), 'the write command went out');
  assert.ok(!e.message.textContent.includes('版本不一致'));
});

test('a forged version-mismatch stderr prefix never leaks through the update lane', async () => {
  const f = fixture({versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.18\nversionCode=1121\n', updateMode: 'forge'});
  await loaded(f); const e = f.elements;
  assert.equal(f.window.document.documentElement.dataset.studioVersionStatus, 'match');
  f.calls.items = [{tag: '机场C', file: 'c.json', update_interval: '24h', enabled: true, loaded: true}];
  await e['subscriptions-tab'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 5));
  await e['sub-items'].querySelector('.sub-row button').fire('click');
  await new Promise(resolve => setTimeout(resolve, 10));
  // The strict enumeration collapses the forged text: only the generic
  // failure plus the log-page hint show, never the forged prefix itself.
  assert.match(e['sub-message'].textContent, /更新失败，请重读配置。/);
  assert.match(e['sub-message'].textContent, /日志/);
  assert.doesNotMatch(e['sub-message'].textContent, /另行记录|退出管理器|伪造/, 'no forged prefix leaks');
});

test('About is the eighth settings entry, survives help replacement and returns focus without reads', async () => {
  const f=fixture(); await loaded(f); const e=f.elements, doc=f.window.document;
  e['settings-tab'].click();
  const entries=['apps','rules','home','network','core','logs','history','about'];
  assert.deepEqual([...e['settings-menu'].children].map(b=>b.id),entries.map(id=>id+'-tab'));
  for (const id of entries) {
    const entry=e[id+'-tab'], panel=doc.getElementById(entry.getAttribute('aria-controls'));
    assert.equal(doc.querySelectorAll('#'+entry.id).length,1);
    assert.equal(doc.querySelectorAll('#'+panel.id).length,1);
  }
  assert.equal(e['about-title'].textContent,'Sing Box Studio');
  const link=e['about-panel'].querySelector('a');
  assert.equal(link.getAttribute('href'),'https://github.com/fsyllkn/sing-box-studio');
  assert.equal(link.textContent,'项目主页');
  assert.equal(link.getAttribute('onclick'),null);
  const before=f.commands.length;
  for (let i=0;i<3;i++) {
    e['about-tab'].click();
    assert.ok(!e['about-panel'].hidden && !e['about-panel'].inert && e['settings-panel'].hidden);
    assert.equal(doc.activeElement,e['settings-back']);
    assert.equal(doc.querySelector('nav [aria-pressed=true]').id,'settings-tab');
    assert.ok(e['profile-toolbar'].hidden && e.message.hidden);
    e['settings-back'].click();
    assert.equal(doc.activeElement,e['about-tab']);
    assert.ok(e['about-panel'].hidden && !e['settings-panel'].hidden);
    assert.ok(!e['profile-toolbar'].hidden && !e.message.hidden);
  }
  await drainMicrotasks();
  assert.equal(f.commands.length,before);
  assert.deepEqual(f.autostartCalls.reads,[]);
  const source=fs.readFileSync(path.join(webroot,'index.html'),'utf8');
  const start=source.indexOf('    <details class="help" id="overview-help">');
  assert.ok(start>source.indexOf('id="about-panel"'));
  const built=source.slice(0,start)+fs.readFileSync(path.join(__dirname,'../studio-help.html'),'utf8')+source.slice(source.indexOf('  </main>',start));
  const container=doc.createElement('div'); container.innerHTML=built;
  for (const id of ['about-tab','about-panel','about-version'])
    assert.equal(container.querySelectorAll('#'+id).length,1,id);
});

test('About shares truthful version projection with optional diagnostics and never reads on entry', async () => {
  const versionMeta={version:'0.11.18',code:'1121'};
  const states=[
    [{versionMeta,versionProp:'version=0.11.18\nversionCode=1121\n'},'match','WebUI 0.11.18（1121）· 模块 0.11.18（1121）· 一致'],
    [{versionMeta,versionProp:'version=0.11.19\nversionCode=1122\n'},'mismatch','WebUI 0.11.18（1121）· 模块 0.11.19（1122）· 不一致'],
    [{versionMeta,versionProp:'fail'},'unknown','WebUI 0.11.18（1121）· 模块未确认'],
    [{versionMeta,versionProp:'version=0.11.18\nversionCode=1121\nversionCode=1121\n'},'unknown','WebUI 0.11.18（1121）· 模块未确认'],
    [{},undefined,'版本未确认']
  ];
  for (const diag of [false,true]) for (const [options,status,text] of states) {
    const f=fixture({...options,diag}); await loaded(f); const e=f.elements;
    assert.equal(f.window.document.documentElement.dataset.studioVersionStatus,status);
    assert.equal(e['about-version'].textContent,text);
    if (diag) assert.equal(e['diag-version'].textContent,text);
    else assert.equal(e['diag-version'],null);
    const before=f.commands.length, reads=f.calls.versionReads;
    for (let i=0;i<3;i++) {
      e['settings-tab'].click(); e['about-tab'].click();
      assert.equal(e['about-version'].textContent,text);
      assert.equal(e['version-alert'].hidden,status!=='mismatch');
      e['settings-back'].click();
    }
    await drainMicrotasks();
    assert.equal(f.commands.length,before);
    assert.equal(f.calls.versionReads,reads);
    assert.equal(f.calls.hotInstalls,undefined);
  }
});

test('About preserves all editor drafts and restores page-specific toolbar and notices', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  e['clear-visible'].click();
  group(e); directRule(e);
  e['home-tab'].click(); e['home-add'].click();
  await openNetworkDrafts(f);
  await e['subscriptions-tab'].fire('click');
  e['sub-name'].value='未保存订阅'; e['sub-text'].value='未保存内容';
  const ids=['apps','groups','rules','home','network'];
  const nodes=ids.map(id=>e[id+'-panel']);
  const drafts=[e['visible-count'].textContent,e.groups.innerHTML,e.rules.innerHTML,e['home-routes'].innerHTML];
  for (const destination of ['settings','apps','groups','rules','home','network','subscriptions','logs']) {
    e['settings-tab'].click(); e['about-tab'].click();
    assert.ok(e['profile-toolbar'].hidden && e.message.hidden);
    await e[destination+'-tab'].fire('click');
    assert.ok(!e['profile-toolbar'].hidden);
    assert.equal(e.message.hidden,['subscriptions','logs'].includes(destination));
    assert.equal(e.reload.hidden,destination==='logs');
    assert.equal(e['target'].parentElement.hidden,destination==='logs');
    assert.equal(e['logs-title'].hidden,destination!=='logs');
    assert.equal(e['logs-refresh'].hidden,destination!=='logs');
  }
  assert.deepEqual(ids.map(id=>e[id+'-panel']),nodes);
  assert.deepEqual([e['visible-count'].textContent,e.groups.innerHTML,e.rules.innerHTML,e['home-routes'].innerHTML],drafts);
  for (const id of ids) assert.ok(!e[id+'-dirty'].hidden,id+' draft');
  assert.ok(!e['settings-dirty'].hidden);
  assert.equal(e['network-strategy'].value,'prefer_ipv6');
  assert.equal(e['mirror-prefix'].value,'https://mirror.example.org');
  assert.equal(e['sub-name'].value,'未保存订阅');
  assert.equal(e['sub-text'].value,'未保存内容');
  assert.equal(f.saves.length,0);
});

test('runtime diagnostics header shows the version trio and reads the hot-install record once per open', async () => {
  const f = fixture({diag: true, hotInstall: 'ready: no reboot required; core not started\n',
    versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.18\nversionCode=1121\n'});
  await loaded(f); const e = f.elements;
  assert.equal(e['diag-version'].textContent, 'WebUI 0.11.18（1121）· 模块 0.11.18（1121）· 一致');
  assert.equal(e['diag-install'].textContent, '上次安装记录：未确认。');
  assert.equal(f.calls.hotInstalls, undefined, 'a closed panel reads nothing');
  // Expanding the panel reads the record exactly once.
  e['studio-diag'].open = true; await e['studio-diag'].fire('toggle');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(e['diag-install'].textContent, '上次热安装完成：无需重启，安装时未启动核心。');
  assert.equal(f.calls.hotInstalls, 1);
  // Manual refresh: exactly one more read, never a poll.
  await e['diag-refresh'].fire('click');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.calls.hotInstalls, 2);
  assert.equal(e['diag-install'].textContent, '上次热安装完成：无需重启，安装时未启动核心。');
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(f.calls.hotInstalls, 2, 'no polling');
  // Collapse keeps the record; re-expanding is the only other read.
  e['studio-diag'].open = false; await e['studio-diag'].fire('toggle');
  assert.equal(e['diag-install'].textContent, '上次热安装完成：无需重启，安装时未启动核心。');
  e['studio-diag'].open = true; await e['studio-diag'].fire('toggle');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.calls.hotInstalls, 3);
  // A page without the injected panel (the dev source) never reads the file.
  const plain = fixture({versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.18\nversionCode=1121\n'});
  await loaded(plain);
  assert.ok(!plain.commands.some(c => c.includes('hot-install.status')), 'no panel, no read');
});

test('the diagnostics header renders mismatch and unknown states and maps only the three fixed texts', async () => {
  const f = fixture({diag: true, hotInstall: 'bogus: unexpected raw text\n',
    versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.19\nversionCode=1122\n'});
  await loaded(f); const e = f.elements;
  assert.equal(f.window.document.documentElement.dataset.studioVersionStatus, 'mismatch');
  assert.equal(e['diag-version'].textContent, 'WebUI 0.11.18（1121）· 模块 0.11.19（1122）· 不一致');
  // Unexpected status content collapses to 未确认 without exposing the raw text.
  e['studio-diag'].open = true; await e['studio-diag'].fire('toggle');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(e['diag-install'].textContent, '上次安装记录：未确认。');
  assert.ok(!e['diag-install'].textContent.includes('bogus'), 'no raw text leaks');
  // A failing read keeps the unconfirmed record and leaks no error output.
  const g = fixture({diag: true, hotInstall: 'fail',
    versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'version=0.11.18\nversionCode=1121\n'});
  await loaded(g); const e2 = g.elements;
  e2['studio-diag'].open = true; await e2['studio-diag'].fire('toggle');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(e2['diag-install'].textContent, '上次安装记录：未确认。');
  // A failing module probe keeps the WebUI version, the module stays unconfirmed.
  const h = fixture({diag: true, hotInstall: 'failed: previous version restored\n',
    versionMeta: {version: '0.11.18', code: '1121'}, versionProp: 'fail'});
  await loaded(h); const e3 = h.elements;
  assert.equal(e3['diag-version'].textContent, 'WebUI 0.11.18（1121）· 模块未确认');
  e3['studio-diag'].open = true; await e3['studio-diag'].fire('toggle');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(e3['diag-install'].textContent, '上次热安装失败：已回退到先前版本。');
  // Without version metas the line stays fully unconfirmed; pending maps.
  const k = fixture({diag: true, hotInstall: 'pending: awaiting module activation\n'});
  await loaded(k); const e4 = k.elements;
  assert.equal(e4['diag-version'].textContent, '版本未确认');
  e4['studio-diag'].open = true; await e4['studio-diag'].fire('toggle');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(e4['diag-install'].textContent, '上次热安装记录：等待激活。');
});


test('core identity reads on entry and refresh without touching drafts or autostart', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  e['clear-visible'].click(); await drainMicrotasks();
  assert.ok(!e['apps-dirty'].hidden);
  const appDraft=e.count.textContent;
  e['settings-tab'].click(); e['network-tab'].click();
  e['network-strategy'].value='prefer_ipv6'; await e['network-strategy'].fire('change');
  e['rule-mirror'].value='https://draft.example'; await e['rule-mirror'].fire('input');
  assert.ok(!e['network-dirty'].hidden);
  const unchangedDrafts=()=>{
    assert.equal(e.count.textContent,appDraft);assert.ok(!e['apps-dirty'].hidden);
    assert.equal(e['network-strategy'].value,'prefer_ipv6');assert.equal(e['rule-mirror'].value,'https://draft.example');
    assert.ok(!e['network-dirty'].hidden);
  };
  unchangedDrafts();
  assert.deepEqual(f.coreCalls,[]);
  e['settings-tab'].click(); await drainMicrotasks();
  assert.deepEqual(f.coreCalls,[]);
  e['core-tab'].click(); await drainMicrotasks();
  assert.deepEqual(f.coreCalls,['core.status']);
  assert.equal(e['core-identity-current'].textContent,'未安装');
  assert.equal(e['core-identity-builtin'].textContent,'1.2.3');
  unchangedDrafts();
  assert.equal(f.window.document.querySelectorAll('#core-identity').length,1);
  const saves=f.saves.length, checks=f.checks.length;
  e['core-identity-refresh'].click(); await drainMicrotasks();
  assert.deepEqual(f.coreCalls,['core.status','core.status']);
  unchangedDrafts();
  assert.equal(f.saves.length,saves); assert.equal(f.checks.length,checks);
  assert.deepEqual(f.autostartCalls.saves,[]);
  assert.deepEqual(f.autostartCalls.reads,['autostart.status']);
  e['settings-back'].click(); await drainMicrotasks();
  assert.equal(e['core-identity-current'].textContent,'未确认，请刷新。');
  unchangedDrafts();
});

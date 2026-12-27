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
    // Mirrors the build: both widget sections land in front of the
    // shared-networking section, after runtime status and the fallback hint.
    const widgets = fs.readFileSync(path.join(__dirname, '../studio-traffic.html'), 'utf8').trimEnd() + '\n' +
      fs.readFileSync(path.join(__dirname, '../studio-link.html'), 'utf8').trimEnd() + '\n';
    html = html.replace('      <div class="ovs"><label class="master">热点与 USB 共享代理',
      widgets + '      <div class="ovs"><label class="master">热点与 USB 共享代理');
    assert.notEqual(html, before);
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
  const elements = new Proxy({}, {get:(_,id) => document.getElementById(id)});
  Object.defineProperty(elements['app-scroll'],'clientHeight',{value:348});
  window.HTMLElement.prototype.fire = async function (event) {
    this.dispatchEvent(new window.Event(event));
    await loaded({elements});
  };
  const commands = [], saves = [], checks = [], confirmations = [];
  const f0 = arguments[0] || {};
  const pendingUpdates = [];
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
  window.requestAnimationFrame = fn => frames.push(fn);
  const pm = {
    listPackages(type) { calls.list++; assert.equal(type, 'all'); return JSON.stringify(['com.example.keep', 'com.example.system', 'android']); },
    getPackagesInfo(names) {
      assert.ok(JSON.parse(names).length <= 80);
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
        const script = command.includes('shared-settings.sh') ? 'shared-settings' : command.includes('subscriptions.sh') ? 'subscriptions' : command.includes('service-control.sh') ? 'service-control' : command.includes('studio-link.sh') ? 'studio-link' : command.includes('studio-traffic.sh') ? 'studio-traffic' : command.includes("'list'") ? 'app-whitelist' : command.includes('home-settings.sh') ? 'home-settings' : command.includes('app-routes.sh') ? 'app-routes' : 'policy-settings';
        if (script === 'studio-link') {
          assert.equal(command, '/system/bin/sh /data/adb/modules/A_sh_singbox_copy_test/scripts/studio-link.sh read');
          calls.link = (calls.link || 0) + 1;
        } else if (script === 'studio-traffic') {
          assert.equal(command, '/system/bin/sh /data/adb/modules/A_sh_singbox_copy_test/scripts/studio-traffic.sh');
          calls.traffic = (calls.traffic || 0) + 1;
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
            if (command.includes("'set-mirror'")) calls.mirror=JSON.parse(Buffer.from(arg,'base64').toString());
            output=JSON.stringify({revision,prefix:calls.mirror?.prefix || ''});
          }
          else if (/'(complete|install-full|toggle-full)'/.test(command)) {
            if (command.includes("'install-full'")) calls.full='active';
            if (command.includes("'toggle-full'")) calls.full=calls.full==='active'?'paused':'active';
            output=JSON.stringify({revision,status:calls.full || 'none'});
          }
          else if (command.includes("'begin'")) output='f'.repeat(32);
          else if (command.includes("'chunk'")) (calls.chunks ||= []).push(Buffer.from(arg,'base64'));
          else if (command.includes("'update'")) {
            calls.update=JSON.parse(Buffer.from(arg,'base64').toString());
            if (f0.updateMode === 'hang') { pendingUpdates.push(() => window[callback](0,'{}','')); return; }
            if (f0.updateMode === 'fail') { errno = 1; error = '更新失败：控制器鉴权失败。\n'; }
            if (f0.updateMode === 'raw') { errno = 1; error = 'curl: (7) Failed to connect to 127.0.0.1 port 9090: Connection refused\n'; }
            if (f0.updateMode === 'leak') { errno = 1; error = '更新失败：https://user:token@host.example/subscription。\n'; }
            else output = '{}';
          }
          else if (command.includes("'view'")) {
            calls.view=JSON.parse(Buffer.from(arg,'base64').toString());
            output=JSON.stringify({content:Buffer.from('中文节点\n</textarea><script>bad()</script>').toString('base64')});
          }
          else {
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
        else if (command.includes("'check'")) { checks.push(request); output = '{"warning":false}'; if (failCheck || request.revision !== snapshot.revision) {errno=1;error='检查失败';} }
        else if (command.includes("'preview'")) output = JSON.stringify([{tag:'新组',sources:[{source:'self',state:'ready',count:1,names:['东京 <b>']},{source:'other',state:'pending',count:0,names:[]}]}]);
        else if (command.includes("'history'")) output = JSON.stringify({revision:snapshot.revision,backups:['20261213-130000-1-'+revision]});
        else if (command.includes("'restore'")) { saved.delete(target); output = JSON.stringify({revision,packages,policy}); }
        else if (command.includes("'read'")) {
          if (failRead) { errno = 1; error = 'Synthetic read failure'; }
          else output = JSON.stringify(snapshot);
        } else if (script === 'service-control') {
          const op = command.split("'").at(-2);
          assert.ok(['start','restart','stop','state','logs'].includes(op));
          if (op === 'logs') output=calls.logs || '';
          else if (op === 'state') {
            if (f0.failState) { errno = 1; error = 'Synthetic state failure'; }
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
            output = JSON.stringify(saved.get(target));
          }
        } else throw new Error('Unexpected RPC');
        queueMicrotask(() => window[callback](errno, output, error));
      },
    };
    if (bridge === 'modern') window.ksu.pm = () => pm;
    if (bridge === 'legacy') Object.assign(window.ksu, pm);
    if (bridge === 'broken') window.ksu.pm = () => ({ listPackages() { throw new Error('Unsupported'); } });
  }
  window.confirm = text => { confirmations.push(text); return allowConfirm; };
  for (const [,src] of html.matchAll(/<script defer src="([^"]+)"/g)) {
    const source = traffic && src === 'whitelist.js' ? trafficWiring(fs.readFileSync(path.join(webroot,src),'utf8'))
      : fs.readFileSync(path.join(webroot,src),'utf8');
    window.eval(source);
  }
  return { initial:true, window, elements, commands, saves, checks, confirmations, calls, trafficSockets, paint() { frames.splice(0).forEach(fn => fn()); }, denyConfirm() { allowConfirm = false; }, flushUpdates() { pendingUpdates.splice(0).forEach(flush => flush()); } };
}

async function loaded(f) {
  for (let i = 0; i < 50; i++) {
    if (!f.elements.reload.disabled) {
      if (f.initial) { f.initial=false; f.elements['apps-tab'].click(); }
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('UI did not finish loading');
}

test('overview reads and saves shared settings via the shell bridge', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  await e['overview-tab'].fire('click');
  const toggle=e['shared-enabled'];
  assert.ok(!toggle.disabled && !toggle.checked);
  toggle.checked=true; await toggle.fire('change');
  assert.equal(f.calls.shared,true);
  assert.ok(toggle.checked && !toggle.disabled);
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
  assert.match(e['sub-full-help'].textContent,/优先于所有散装配置和订阅来源，不与任何设置叠加/);
  assert.match(e['sub-full-help'].textContent,/config\/config\.json/);
  e['sub-full'].checked=false; e['sub-fragment'].checked=true; await e['sub-fragment'].fire('change');
  assert.ok(!e['sub-fragment-help'].hidden);
  assert.match(e['sub-fragment-help'].textContent,/providers\.json/);
  assert.match(e['sub-fragment-help'].textContent,/非空时优先于订阅页来源，两者不合并/);
  assert.match(e['sub-fragment-help'].textContent,/默认模板不受影响/);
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
  group(e); await e['rules-tab'].fire('click'); e['home-add'].click();
  assert.equal(e['home-panel'].closest('#rules-panel'),e['rules-panel']);
  await e['subscriptions-tab'].fire('click');
  assert.equal(e['subscriptions-tab'].parentElement.children.length,6);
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
  const row = [...e.apps.children].find(r => r.children[1].children[1].textContent === 'com.example.keep');
  assert.equal(row.children[1].children[0].firstChild.textContent, '<img src=x onerror=bad()>');
  assert.equal(row.children[1].children.length, 2);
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
  await e['rules-tab'].fire('click'); action(e['home-presets'],'＋ 家庭局域网');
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
  assert.equal(list.querySelector('img'),null);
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
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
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
  // rule-mirror now follows the home panel.
  assert.equal(e['home-panel'].nextElementSibling,e['rule-mirror']);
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
  e['rules-tab'].click(); await loaded(f); e['home-add'].click();
  await e['rules-tab'].fire('click'); e['policy-enabled'].click(); await loaded(f);
  assert.equal(e['overview-panel'].querySelector('.savebar'),null);
  assert.equal(e['apps-save'].textContent,'保存');
  for (const id of ['apps','rules','groups','home']) {
    assert.ok(!e[id+'-dirty'].hidden && !e[id+'-save'].disabled);
    assert.equal(e[id+'-panel'].querySelectorAll('.savebar button').length,id==='apps'?1:id==='rules'?4:2);
  }
  assert.deepEqual(f.saves[0].policy,{version:1,enabled:false,apps:[],rules:[],groups:[]});
  assert.deepEqual(f.saves[0].packages,['com.example.keep','org.missing.app']);
  e['apps-tab'].click();
  await e['apps-save'].fire('click'); const app = f.saves[1];
  assert.equal(f.checks.length,0);
  assert.equal(app.revision,nextRevision); assert.equal(app.packages.length,3);
  assert.deepEqual(app.policy.apps,[]); assert.equal(app.policy.enabled,false);
  assert.deepEqual(app.policy.groups,[]); assert.deepEqual(app.policy.rules,[]);
  e['rules-tab'].click(); await e['home-check'].fire('click'); assert.ok(!e['home-dirty'].hidden);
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
  e['rules-tab'].click(); action(e['home-routes'],'删除路由');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/1 处引用/);
  e['rules-tab'].click(); await e['home-save'].fire('click');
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
  e['rules-tab'].click(); e['home-enabled'].checked = true; await e['home-enabled'].fire('change');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/1 处引用/);
  action(e.groups,'删除');
  assert.ok(e.editor.open); assert.match(e.editor.querySelector('#editor-title').textContent,/回家路由/);
  e.cancel.click(); assert.equal(e.groups.querySelectorAll('article').length,1);
  e['rules-tab'].click(); e['home-enabled'].checked = false; await e['home-enabled'].fire('change');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
  action(e.groups,'删除');
  assert.equal(e.groups.querySelectorAll('article').length,0);
});
test('unsaved enabled draft route blocks deletion until disabled', async () => {
  const f=fixture({homeOutbounds:['direct','新组 🌐']}); await loaded(f); const e=f.elements;
  group(e); e['groups-tab'].click();
  assert.match(e.groups.textContent,/0 处引用/);
  e['rules-tab'].click(); e['home-add'].click();
  const enabled = e['home-routes'].querySelector('.home-route input');
  enabled.checked = true; await enabled.fire('change');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/1 处引用/);
  action(e.groups,'删除');
  assert.ok(e.editor.open); assert.match(e.editor.querySelector('#editor-title').textContent,/回家路由/);
  assert.match(e.fields.textContent,/新路由/);
  e.cancel.click(); assert.equal(e.groups.querySelectorAll('article').length,1);
  e['rules-tab'].click();
  const draft = e['home-routes'].querySelector('.home-route input');
  draft.checked = false; await draft.fire('change');
  e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
  action(e.groups,'删除');
  assert.equal(e.groups.querySelectorAll('article').length,0);
});
test('re-reading home settings locks the tabs until the read finishes', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  group(e); e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
  e['rules-tab'].click(); e['home-reload'].click();
  assert.ok(e['groups-tab'].disabled && e['overview-tab'].disabled && e['subscriptions-tab'].disabled);
  await loaded(f);
  assert.ok(!e['groups-tab'].disabled && !e['overview-tab'].disabled);
  e['groups-tab'].click(); assert.match(e.groups.textContent,/0 处引用/);
});
test('failed home re-read unlocks tabs and fails closed for renames', async () => {
  // Startup performs two home reads (reset + outbound catalog refresh); the manual reload is the third.
  const f=fixture({failHomeReadAfter:2}); await loaded(f); const e=f.elements;
  group(e);
  e['rules-tab'].click(); e['home-reload'].click();
  assert.ok(e['groups-tab'].disabled);
  await loaded(f);
  assert.ok(!e['groups-tab'].disabled);
  e['groups-tab'].click();
  assert.match(e.groups.textContent,/回家引用待确认/);
  action(e.groups,'编辑'); e['entry-name'].value='改名组'; e.accept.click();
  assert.ok(e.editor.open); assert.match(e['editor-error'].textContent,/回家路由尚未载入/);
  e.cancel.click(); assert.equal(e.groups.querySelectorAll('article').length,1);
});
test('restoring the four policy pages leaves Home draft untouched', async () => {
  const f=fixture(); await loaded(f); const e=f.elements;
  e['select-visible'].click(); group(e); await e['groups-save'].fire('click'); rule(e);
  e['rules-tab'].click(); await loaded(f); e['home-add'].click();
  e['overview-tab'].click(); await e.history.fire('click'); e.backups.querySelector('button').click(); await loaded(f);
  assert.ok(e['apps-dirty'].hidden && e['rules-dirty'].hidden && !e['home-dirty'].hidden);
  assert.equal(e['home-routes'].childElementCount,1); assert.equal(e.groups.querySelectorAll('article').length,0);
});
test('shared template follows Home and rejects discarding its unsaved edits', async () => {
  const f = fixture(); await loaded(f); const e=f.elements;
  e.target.value='defaults'; await e.target.fire('change'); e['rules-tab'].click(); await loaded(f);
  assert.ok(f.commands.some(c => c.includes("home-settings.sh' 'read' 'defaults'")));
  e['home-add'].click(); e['overview-tab'].click(); f.denyConfirm();
  e.target.value='custom'; await e.target.fire('change'); assert.equal(e.target.value,'defaults');
  assert.equal(e['home-routes'].childElementCount,1);
});
test('backup recovery is available even when policy parsing fails', async () => {
  const f = fixture({failRead:true}); await loaded(f); const e=f.elements;
  e['overview-tab'].click(); e.history.click(); await loaded(f);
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
  swipe(-110); assert.ok(!e['subscriptions-panel'].hidden);
  swipe(110,0,e['subscriptions-panel']); assert.ok(!e['apps-panel'].hidden);
  swipe(110,0,e['apps-panel']); assert.ok(!e['rules-panel'].hidden);
  swipe(110,0,e['rules-panel']); assert.ok(!e['groups-panel'].hidden);
  await e['subscriptions-tab'].fire('click'); e['sub-name'].value='draft';
  swipe(-120,0,e['sub-name']); assert.ok(!e['subscriptions-panel'].hidden);
  swipe(-120,0,e['subscriptions-panel']); assert.ok(!e['logs-panel'].hidden);
  swipe(-120,0,e['logs-panel']); assert.ok(!e['logs-panel'].hidden);
  swipe(120,0,e['logs-panel']); assert.equal(e['sub-name'].value,'draft');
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

test('rule mirror saves only its own settings and clears independently',async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  await e['rules-tab'].fire('click'); e['rule-mirror'].open=true;
  await e['rule-mirror'].fire('toggle');
  e['mirror-prefix'].value='https://mirror.example.org'; await e['mirror-prefix'].fire('input');
  assert.ok(!e['rules-dirty'].hidden);
  await e['mirror-save'].fire('click'); assert.equal(f.calls.mirror.prefix,'https://mirror.example.org/');
  assert.ok(e['rules-dirty'].hidden); assert.equal(f.saves.length,0);
  e['mirror-clear'].click(); await e['mirror-save'].fire('click'); assert.equal(f.calls.mirror.prefix,'');
});

test('complete profile upload, pause and restore never submit providers or restart', async()=>{
  const f=fixture(); await loaded(f); const e=f.elements;
  await e['subscriptions-tab'].fire('click');
  e['sub-full'].checked=true; await e['sub-full'].fire('change');
  assert.ok(e['sub-name-field'].hidden); assert.equal(e['sub-format'].value,'json');
  e['sub-manual'].open=true; e['sub-text'].value='{"inbounds":[],"outbounds":[]}';
  await e['sub-add'].fire('click'); assert.equal(f.calls.full,'active');
  assert.ok(e['sub-remote'].disabled); assert.equal(e['sub-text'].value,'');
  await e['apps-tab'].fire('click'); assert.ok(e['apps-panel'].hidden && !e['complete-hint'].hidden);
  await e['subscriptions-tab'].fire('click');
  await e['sub-toggle-full'].fire('click'); assert.equal(f.calls.full,'paused');
  assert.ok(!e['sub-remote'].disabled); await e['sub-toggle-full'].fire('click');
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

test('Clash YAML and YML files import with no accept filter and kept restrictions',async()=>{
  const f=fixture();await loaded(f);const e=f.elements;
  await e['subscriptions-tab'].fire('click');
  // No accept attribute: Android file choosers must not grey out .yml files
  // by MIME; the JS extension whitelist below still bounds the selection.
  assert.ok(!e['sub-file'].hasAttribute('accept'));
  assert.match(e['sub-node-help'].textContent,/Clash 配置的 proxies/);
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

test('overview network strategy drafts save, clear back to inheritance and reload', async () => {
  const f=fixture({network:{ip_strategy:'ipv4_only'}});
  await loaded(f); const e=f.elements;
  await e['overview-tab'].fire('click');
  const select=e['network-strategy'], save=e['network-save'];
  assert.ok(!select.disabled && select.value==='ipv4_only');
  assert.ok(save.disabled, 'a committed draft must not be saveable again');
  assert.match(e['network-hint'].textContent,/不叠加/);
  assert.ok(f.commands.every(c => !c.includes("'check' 'custom'")), 'reading state never sends drafts');
  // Draft through check + save, exactly like the rules/groups editors.
  select.value='prefer_ipv6'; await select.fire('change');
  assert.ok(!save.disabled);
  await save.fire('click');
  assert.equal(f.saves.at(-1).policy.network.ip_strategy,'prefer_ipv6');
  assert.equal(f.checks.at(-1).policy.network.ip_strategy,'prefer_ipv6');
  assert.deepEqual(f.checks.at(-1).policy.apps,[]);
  assert.ok(save.disabled, 'the save commits the draft');
  assert.equal(select.value,'prefer_ipv6');
  // Restoring inheritance deletes the field instead of writing prefer_ipv4
  // and must not overwrite any other section.
  select.value=''; await select.fire('change');
  assert.ok(!save.disabled);
  await save.fire('click');
  assert.ok(!('network' in f.saves.at(-1).policy));
  // Reload after the clear keeps the strategy field absent.
  await e.reload.fire('click'); await loaded(f);
  await e['overview-tab'].fire('click');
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
  await e['overview-tab'].fire('click');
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
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
  // Only an override onto a live selector group is forced onto FakeIP.
  assert.equal(row('com.example.keep').querySelector('.app-fakeip').textContent,'自动 FakeIP');
  assert.ok(!row('com.example.system').querySelector('.app-fakeip'));
  assert.ok(!row('org.missing.app').querySelector('.app-fakeip'));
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
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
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
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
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
  const row=e => pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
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
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
  // Plain managed packages (rule-targeted and template-routed alike) get
  // the switch with no legacy app record; the unmanaged row never does.
  assert.ok(row('com.example.keep').querySelector('.app-lan input'));
  assert.ok(row('org.missing.app').querySelector('.app-lan input'));
  assert.ok(!row('com.example.system').querySelector('.app-lan input'));
  // Draft a rule and an unsaved strategy: neither may ride the app save.
  e['rules-tab'].click(); e['add-rule'].click();
  e['entry-name'].value='草稿'; e['rule-values'].value='example.org';
  e['target-choice'].value='b:主组'; e.accept.click();
  await e['overview-tab'].fire('click');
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
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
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
  await e['overview-tab'].fire('click');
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
  await e['overview-tab'].fire('click');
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
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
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
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
  // Empty apps, empty rules and no template hit: a plain taken-over
  // package riding the default outbound still gets the switch, while the
  // installed unmanaged package never does.
  const takeover=row('com.example.keep').children[0];
  const lan=row('com.example.keep').querySelector('.app-lan'), box=lan.querySelector('input');
  assert.ok(takeover.checked && !box.checked);
  assert.ok(!row('com.example.system').querySelector('.app-lan'));
  assert.ok(row('org.missing.app').querySelector('.app-lan'));
  assert.equal(lan.textContent,'限制内网');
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
  const keep=[...e.apps.children].find(r => r.querySelector('.app-text small').textContent==='com.example.keep');
  const box=keep.children[0];
  box.checked=false; await box.fire('change');
  await e['apps-save'].fire('click');
  assert.ok(f.commands.some(c => c.includes("'save-apps' 'custom'")));
  assert.ok(!f.commands.some(c => c.includes("'save' 'custom'")), 'a selection-only save must not rewrite the policy');
  assert.equal(f.saves.at(-1).policy.network.ip_strategy,'ipv4_only');
  assert.equal(e['network-strategy'].value,'ipv4_only');
  // A LAN save rides the whole policy: the committed strategy stays.
  const lan=[...e.apps.children].find(r => r.querySelector('.app-text small').textContent==='com.example.system').querySelector('.app-lan input');
  lan.checked=true; await lan.fire('change');
  await e['apps-save'].fire('click');
  assert.equal(f.saves.at(-1).policy.network.ip_strategy,'ipv4_only');
  assert.deepEqual(f.saves.at(-1).policy.apps,[{package:'com.example.system',mode:'follow',lan:true}]);
  // The LAN draft also drives the pending marker while staged.
  const re=[...e.apps.children].find(r => r.querySelector('.app-text small').textContent==='com.example.system').querySelector('.app-lan input');
  re.checked=false; await re.fire('change');
  assert.ok(!e['apps-save'].disabled);
  re.checked=true; await re.fire('change');
  assert.ok(e['apps-save'].disabled);
});

test('rules, LAN restrictions and the strategy coexist through the whole save chain', async () => {
  const f=fixture({packages:['com.example.keep','com.example.system','org.missing.app']});
  await loaded(f); await new Promise(r=>setTimeout(r,0));
  const e=f.elements;
  const row=pkg => [...e.apps.children].find(r => r.querySelector('.app-text small').textContent===pkg);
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
  // 3. Overview: the IPv4-only strategy save carries the committed LAN.
  await e['overview-tab'].fire('click');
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

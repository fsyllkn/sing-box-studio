// Real-build integration check for the groups-page runtime picker, launched
// by tests/test_studio_group_page.py. The webroot comes from the release
// archive (the actual build output, not a source re-concat): the built
// whitelist.js carries the wiring, the built studio.js carries the shared
// group gate plus the proxies layer and the picker, index.html carries the
// proxy bar. A mocked ksu bridge answers the gate's exact studio service
// status read (a schema1 envelope) and the legacy service-control state,
// and a mocked fetch serves the panel
// API - the page must read on entering groups, keep its compact cards and
// editor working, switch via PUT + readback only, never PUT for delay tests,
// and drop stale callbacks after leaving the page.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const webroot = process.argv[2];
if (!webroot || !fs.existsSync(path.join(webroot, 'whitelist.js'))) {
  console.error('usage: studio_group_page.js <extracted-webroot>');
  process.exit(2);
}
const { Window } = require('happy-dom');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) pass++; else fail++;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' :: ' + detail : ''}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(condition, label, timeout = 8000) {
  for (let i = 0; i < timeout / 50 && !condition(); i++) await sleep(50);
  const ok = condition();
  check(label, ok, ok ? '' : 'timed out');
  return ok;
}

// The mocked panel core: a fixed loopback controller on port 9099.
const PANEL = 9099;
const dict = {
  '🚀主组': {type: 'Selector', now: 'old*', all: ['old*', 'AI "x" / 新', '🈯斜杠/名称 🎉', 'Policy Studio · 阻断', 'Compatible']},
  'old*': {name: 'old*', type: 'Shadowsocks', history: [{time: 1, delay: 400}]},
  'AI "x" / 新': {name: 'AI "x" / 新', type: 'WireGuard', history: [{time: 1, delay: 99}]},
  '🈯斜杠/名称 🎉': {name: '🈯斜杠/名称 🎉', history: []},
  'Policy Studio · 阻断': {name: 'Policy Studio · 阻断', history: []},
  'Compatible': {type: 'Direct', name: 'Compatible', history: []},
  '无匹配组': {type: 'Selector', now: 'Compatible', all: ['Compatible']},
  '🤖AI': {type: 'URLTest', now: 'old*', all: ['old*', 'AI "x" / 新']},
  'direct': {type: 'Direct'},
};
// Two extra selector groups pin the preview cap: 边界组 has exactly
// 10 members (a row of dots, still in order), 大组 has 60 - 48 dots plus
// a remaining count. 大组: its current node 节点03 sits inside the cap, and
// nodes 节点01..04 carry one delay per tier pair (fast/mid/slow/high).
// 超大组 has 60 members with its current node 节点59 beyond the cap: the
// ringed current node must still be on screen.
const bigNames = [], edgeNames = [], hugeNames = [];
for (let i = 1; i <= 60; i++) {
  const name = `节点${String(i).padStart(2, '0')}`;
  const delay = i <= 2 ? 100 : i <= 4 ? 300 : i <= 6 ? 500 : i <= 8 ? 900 : 0;
  dict[name] = delay ? {name, type: i % 2 ? 'Shadowsocks' : 'Hysteria2', history: [{time: 1, delay}]}
    : {name, type: 'Hysteria2', history: []};
  bigNames.push(name);
}
for (let i = 1; i <= 10; i++) {
  const name = `边界${i}`;
  dict[name] = {name, type: 'WireGuard', history: []};
  edgeNames.push(name);
}
for (let i = 1; i <= 60; i++) {
  const name = `超大${String(i).padStart(2, '0')}`;
  dict[name] = {name, type: 'WireGuard', history: []};
  hugeNames.push(name);
}
dict['大组'] = {type: 'Selector', now: '节点03', all: bigNames};
dict['边界组'] = {type: 'Selector', now: '边界5', all: edgeNames};
dict['超大组'] = {type: 'Selector', now: '超大59', all: hugeNames};
const revision = 'a'.repeat(64);
const requests = [];   // [method, url, body] - every panel call, for the PUT audit
const puts = () => requests.filter(r => r[0] === 'PUT');
const dels = () => requests.filter(r => r[0] === 'DELETE');
const reads = () => requests.filter(r => r[1] === `http://127.0.0.1:${PANEL}/proxies`);
const spans = [];      // [method, url, startedAt, finishedAt] - the serial-pass audit
// The gate reads the service snapshot through the read-only StudioBridge:
// stateAnswer is the schema1 single-line envelope its exact
// "studio service status" command must answer, carrying every snapshot
// field the CLI reports (the scenarios below retarget only what the gate
// checks). stateDelay holds that read's callback - for the stale-callback
// cases - and gateCalls records the exact commands the gate branch answered.
const STATUS_CMD = '/data/adb/modules/A_sh_singbox_studio/scripts/studio service status';
const statusEnvelope = overrides => JSON.stringify({schema: 1, ok: true, code: 'service.status',
  message: '状态获取成功',
  data: Object.assign({service: 'on', status: 'running', elapsedMs: 280, selectedComplete: false,
    fallbackEmpty: false, source: 'web', providerCount: 3, panelPort: PANEL, hasSecret: false}, overrides || {})});
let stateAnswer = statusEnvelope();
let stateDelay = 0;    // >0 delays the gate's status read callback - for the stale-callback case
let autostartReads = 0;
let coreReads = 0;
const CORE_CMD = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh ';
const coreCalls = [], coreReceipts = [], coreServiceCalls = [];
let stagedBeta = false, appliedBeta = false, reconcileService = false;
// studio-core.sh's raw, single-line protocol (not the CLI schema envelope).
// Pin identities come from the actual packaged StudioCorePins at call time.
function coreCatalogReply() {
  const pins = window.StudioCorePins;
  const identity = channel => ({channel, version: pins[channel].version, sha256: pins[channel].sha256});
  return {module: '/data/adb/modules/A_sh_singbox_studio',
    catalog: {fixed: true, online: false, order: ['stable', 'builtin', 'beta']},
    current: identity(appliedBeta ? 'beta' : 'builtin'),
    candidate: stagedBeta ? {...identity('beta'), relation: appliedBeta ? 'same' : 'upgrade'} : null,
    previous: appliedBeta ? identity('builtin') : null,
    builtin: {catalog: identity('builtin'), saved: identity('builtin')},
    available: ['beta', 'stable'].map(channel => ({channel, version: pins[channel].version,
      tarSize: pins[channel].tarSize, relation: channel === 'stable' ? 'downgrade' : appliedBeta ? 'same' : 'upgrade'}))};
}
const gateCalls = [];  // every command the gate branch answered - exact match only
let mockDelay = 193;   // the fresh single-node delay answer - boundary sweeps retune it
let batchDelay = 0;    // >0 holds the whole-group delay answer - the mid-run button state

// The mocked diagnostics snapshot: a full answer set for the six allowlisted
// inspect endpoints, plus a DELETE that closes exactly one connection. The
// diagnostics fetches resolve a tick later so the serial pass is measurable.
const connId = i => 'aaaaaaaa-aaaa-4aaa-8aaa-' + i.toString(16).padStart(12, '0');
const conn = (i, host, chains, rule, payload, extra = {}) => ({
  id: connId(i), chains, rule, rulePayload: payload,
  start: new Date(Date.now() - 65000).toISOString(), upload: 1024 + i, download: 4096 * i,
  metadata: {network: 'tcp', type: 'HTTPS', host, sniffHost: '', destinationIP: '', destinationPort: '443',
    sourceIP: '192.168.1.5', sourcePort: String(50000 + i), ...extra}});
let connList = [
  conn(1, 'a.example.com', ['🚀主组', 'old*'], 'domain', 'a.example.com', {destinationIP: '1.2.3.4'}),
  conn(2, 'b.example.net', ['🤖AI', 'AI "x" / 新'], 'ip_cidr', '1.2.3.4/32', {destinationIP: '1.2.3.4'}),
  conn(3, 'sub.example.io', ['旧🚀主组'], 'geosite', 'cn'),   // a substring trap for the exact group filter
];
const noMeta = conn(4, '', [], 'rule_set', 'private');
noMeta.metadata = null;                      // a null metadata must degrade, never crash
connList.push(noMeta);
for (let i = 5; i <= 24; i++)
  connList.push(conn(i, `host${i}.example.com`, ['🚀主组', 'old*'], 'domain', `host${i}.example.com`, {destinationIP: `10.0.0.${i}`}));
const rulesAnswer = {rules: [
  {type: 'domain', payload: 'a.example.com', proxy: '🚀主组'},
  {type: 'ip_cidr', payload: '1.2.3.4/32', proxy: 'direct'},
]};
const ruleSetsAnswer = {providers: {geoip: {name: 'geoip', type: 'http', behavior: 'ipcidr', vehicleType: 'HTTP', updatedAt: '2026-12-01T00:00:00Z', ruleCount: 100}}};
const provsAnswer = {providers: {p1: {name: 'p1', type: 'http', vehicleType: 'HTTP', updatedAt: '2026-12-02T00:00:00Z', proxies: [{}, {}, {}, {}]}}};
const versionAnswer = {version: '1.11.0', meta: true, premium: false};
const configsAnswer = {mode: 'rule'};
let connMemory = 12345678;      // 0/absent hides the memory line
let failNextDelete = false;     // one-shot: the next single DELETE fails with 503
let failNextRules = false;      // one-shot: the next rules read fails with 503
// R16f: the fake directory's providers start at exactly p1 and grow at the
// end of the run (a duplicate tag pair, a disabled tag, a slash tag, an
// empty tag and the new available p2). The mutable array is re-serialized
// on every policy-settings 'catalog' read, so the captured refresh
// callback below observes the mutation through the page's own path.
let catalogProviders = [{tag: 'p1', enabled: true}];
// R16j: the fake policy-settings check/save lanes record the exact target
// plus the decoded base64 request; the shared policyOps log pins the call
// order - a save could never pass the audit by arriving ahead of its check.
const policyChecks = [], policySaves = [], policyOps = [];
// R16y: the fake web-mode subscription page. subscriptions.sh answers only
// read/bind on custom, by argument: read serves the two-source web
// directory whose plain group 普通组 stays visible while the built page's
// studioSelectors pass keeps 🚀proxy/🤖AI on the groups page, and bind
// decodes the exact payload, applies it, and - like a backend whose
// directory just grew - appends the new available p3 to catalogProviders
// before answering. subBinds and policyCatalogs record every payload and
// catalog target with one shared monotonic counter, so the audit below can
// pin the call order without any timer.
const subItems = [{tag: 'p1', file: 'a.cache', loaded: true}, {tag: 'p2', file: 'b.cache', loaded: true}];
const subGroups = [{tag: '🚀proxy', sources: 'all'}, {tag: '🤖AI', sources: 'all'}, {tag: '普通组', sources: 'all'}];
const subReply = () => JSON.stringify({revision, templateType: 'builtin', mode: 'web',
  complete: {status: 'none', revision: ''}, primary: [], items: subItems, groups: subGroups});
const subBinds = [];        // every decoded bind payload plus its lane counter
const policyCatalogs = [];  // every policy-settings catalog read plus its lane counter
let laneSeq = 0;            // the shared monotonic counter across the recorded lanes

const window = new Window({ url: 'http://127.0.0.1:1/', settings: {
  disableJavaScriptFileLoading: true, disableCSSFileLoading: true,
  enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
const document = window.document;
const html = fs.readFileSync(path.join(webroot, 'index.html'), 'utf8');
document.body.innerHTML = html.split('<body>')[1].split('</body>')[0];
// The build stamps the version metas into the head; the observational probe
// reads them at startup, so plant them exactly as the release carries them.
const head = html.split('<body>')[0];
for (const name of ['studio-version', 'studio-version-code', 'studio-build-id']) {
  const stamped = head.match(new RegExp(`<meta name="${name}" content="([^"]*)">`));
  if (stamped) document.head.insertAdjacentHTML('beforeend', `<meta name="${name}" content="${stamped[1]}">`);
}
// A10: the version probe echoes the built metas (a match), and the one-shot
// hot-install record read lands here with the studio data path.
const versionProbes = [], hotCats = [];
const pm = {
  listPackages() { return JSON.stringify(['com.example.keep']); },
  getPackagesInfo(names) { return JSON.stringify(JSON.parse(names).map(n => ({packageName: n, appLabel: n, isSystem: false, userId: 0}))); },
};
window.ksu = {
  exec(command, options, callback) {
    let errno = 0, output = '', error = '';
    if (command === '/data/adb/modules/A_sh_singbox_studio/scripts/studio core status') {
      coreReads++;
      output = JSON.stringify({schema:1,ok:true,code:'core.status',message:'OK',data:{builtin:{version:'1.2.3',sha256:'a'.repeat(64)},current:{state:'builtin',version:'1.2.3',sha256:'a'.repeat(64)}}});
    } else if (command === CORE_CMD + 'status') {
      coreCalls.push(command);
      const receipt = coreCatalogReply();
      coreReceipts.push(receipt);
      output = JSON.stringify(receipt) + '\n';
    } else if (command === CORE_CMD + 'download beta') {
      coreCalls.push(command);
      stagedBeta = true;
      output = 'Staged beta core candidate: ' + window.StudioCorePins.beta.version + '\n';
    } else if (command === CORE_CMD + 'check') {
      coreCalls.push(command);
      if (!stagedBeta) { errno = 1; error = 'No staged core candidate.'; }
      else output = JSON.stringify({check: 'ok', mode: 'built', channel: 'beta', version: window.StudioCorePins.beta.version}) + '\n';
    } else if (command === CORE_CMD + 'apply ' + window.StudioCorePins.beta.sha256) {
      coreCalls.push(command);
      if (!stagedBeta) { errno = 1; error = 'No staged core candidate.'; }
      else {
        appliedBeta = true;
        stagedBeta = false; // txn_commit consumes .studio-candidate.
        reconcileService = true;
        output = JSON.stringify({apply: 'ok', sha256: window.StudioCorePins.beta.sha256, was: 'on'}) + '\n';
      }
    } else if (command === '/data/adb/modules/A_sh_singbox_studio/scripts/studio autostart status') {
      autostartReads++;
      output = JSON.stringify({schema:1, ok:true, code:'autostart.status', message:'开机自启动状态获取成功', data:{enabled:true}});
    } else if (command === STATUS_CMD) {
      // The new gate: only this exact read-only-bridge command lands here.
      if (reconcileService) {
        coreServiceCalls.push({command, after: coreCalls.length});
        reconcileService = false;
        output = statusEnvelope({service: 'on', status: 'running'});
        queueMicrotask(() => window[callback](0, output, ''));
        return;
      }
      gateCalls.push(command);
      if (stateDelay) { setTimeout(() => window[callback](0, stateAnswer, ''), stateDelay); return; }
      output = stateAnswer;
    } else if (command.includes('service-control.sh')) {
      const op = command.split("'").at(-2);
      if (op === 'state') {
        // The overview runtime status keeps the legacy text reply.
        output = `on running 28 15 10 0 panel=${PANEL}\n`;
      } else { errno = 1; error = 'service op not mocked'; }
    } else if (command.includes('shared-settings.sh')) output = JSON.stringify({revision, enabled: false});
    else if (command.includes('home-settings.sh')) output = JSON.stringify({revision, settings: {version: 2, enabled: false, routes: []}, outbounds: ['direct']});
    else if (command.includes('subscriptions.sh')) {
      // R16y: only read/bind on custom answer by argument - the page's own
      // lanes; anything else is an unexpected command and fails loudly.
      const argv = command.split("'");
      if (argv[3] === 'read' && argv[5] === 'custom') output = subReply();
      else if (argv[3] === 'bind' && argv[5] === 'custom') {
        // Record the exact decoded payload, apply it to the group, and grow
        // the directory with the new available p3 before answering: the
        // page's own changed() then re-reads the catalog right behind the
        // bind and hands the fresh directory to the groups editor.
        const request = JSON.parse(Buffer.from(argv[7], 'base64').toString('utf8'));
        subBinds.push(Object.assign({}, request, {at: ++laneSeq}));
        const group = subGroups.find(g => g.tag === request.tag);
        if (!group || !Array.isArray(request.sources)) { errno = 1; error = 'bind target not mocked'; }
        else {
          group.sources = request.sources;
          if (!catalogProviders.some(p => p.tag === 'p3')) catalogProviders.push({tag: 'p3', enabled: true});
          output = subReply();
        }
      } else { errno = 1; error = 'subscriptions op not mocked'; }
    }
    else if (command.includes('studio-link.sh')) output = JSON.stringify({revision: 'c'.repeat(64), main: '🚀主代理', ai: '🤖AI', canSync: true, canRestore: false, linked: false});
    else if (command.includes('studio-traffic.sh')) { errno = 1; error = 'no secret is set: the bridge must stay unused'; }
    else if (command.includes('app-routes.sh')) output = JSON.stringify({template: {rules: []}, state: 'unavailable'});
    else if (command.includes('app-whitelist.sh')) output = 'com.example.keep\n';
    else if (command.includes('module.prop')) {
      // The observational version probe: echo the built metas back - a match.
      versionProbes.push(command);
      const meta = name => document.querySelector(`meta[name="${name}"]`)?.content || '';
      output = `version=${meta('studio-version')}\nversionCode=${meta('studio-version-code')}\n`;
      if (command.includes(';/^studioBuildId=/p')) output += `studioBuildId=${meta('studio-build-id')}\n`;
    }
    else if (command.includes('hot-install.status')) {
      // The one-shot last-install record: a plain read-only cat.
      hotCats.push(command);
      output = 'ready: no reboot required; core not started\n';
    }
    else if (command.includes('policy-settings.sh')) {
      const argv = command.split("'");
      if (argv[3] === 'check' || argv[3] === 'save') {
        // R16j: the exact write lanes: record the target plus the decoded
        // request; check passes clean, save echoes the candidate policy
        // back with packages:[] and the next revision.
        const request = JSON.parse(Buffer.from(argv[7], 'base64').toString('utf8'));
        (argv[3] === 'check' ? policyChecks : policySaves).push({target: argv[5], request});
        policyOps.push(argv[3]);
        output = argv[3] === 'check' ? JSON.stringify({warning: false})
          : JSON.stringify({revision: 'b'.repeat(64), packages: [], policy: request.policy});
      } else if (command.includes("'catalog'")) {
        // R16y: every catalog read records its target with the shared
        // counter, so the audit can pin it right behind the bind.
        policyCatalogs.push({target: argv[5], at: ++laneSeq});
        output = JSON.stringify({providers: catalogProviders,
          groups: [{tag: '🤖AI', type: 'selector', sources: 'all'}, {tag: 'direct', type: 'direct', sources: []}],
          builtins: [{tag: '🤖AI', mode: 'keyword', sources: 'all', include: [], exclude: ['HK'], ignore_case: true, interrupt_exist_connections: true}],
          ruleSets: []});
      } else output = JSON.stringify({revision, packages: [], policy: {version: 1, enabled: true, apps: [], rules: [], groups: [
          {id: 'g1', type: 'selector', name: '🚀主组', enabled: true, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['东京'], exclude: []}},
          {id: 'g2', type: 'selector', name: '备份组', enabled: false, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['备用'], exclude: []}},
          {id: 'g3', type: 'selector', name: '无匹配组', enabled: true, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['不存在的关键词'], exclude: []}},
          {id: 'g4', type: 'selector', name: '边界组', enabled: true, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['边界'], exclude: []}},
          {id: 'g5', type: 'selector', name: '大组', enabled: true, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['节点'], exclude: []}},
          {id: 'g6', type: 'selector', name: '超大组', enabled: true, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['超大'], exclude: []}}]}});
    } else { errno = 1; error = 'unexpected: ' + command; }
    queueMicrotask(() => window[callback](errno, output, error));
  },
  pm: () => pm,
};
window.fetch = (url, init = {}) => {
  const method = (init.method || 'GET').toUpperCase();
  const urlText = String(url);
  requests.push([method, urlText, init.body || null]);
  const span = [method, urlText, Date.now()];
  spans.push(span);
  const answer = () => {
    if (method === 'DELETE') {  // one confirmed 204 closes exactly this connection
      if (failNextDelete) { failNextDelete = false; return {ok: false, status: 503, json: async () => ({message: '{"raw":"bridge error"}'})}; }
      const at = connList.findIndex(c => c.id === (urlText.split('/connections/')[1] || ''));
      if (at >= 0) connList.splice(at, 1);
      return {ok: true, status: 204, json: async () => null};
    }
    if (method === 'PUT') {
      const tag = decodeURIComponent(urlText.split('/proxies/')[1] || '');
      dict[tag].now = JSON.parse(init.body).name;   // the core applies the switch
      return {ok: true, status: 204, json: async () => null};
    }
    if (urlText.endsWith('/providers/proxies')) return {ok: true, status: 200, json: async () => provsAnswer};
    if (urlText.endsWith('/providers/rules')) return {ok: true, status: 200, json: async () => ruleSetsAnswer};
    if (urlText.endsWith('/connections')) return {ok: true, status: 200, json: async () => ({connections: connList, downloadTotal: 999999, uploadTotal: 111111, memory: connMemory})};
    if (urlText.endsWith('/rules')) {
      if (failNextRules) { failNextRules = false; return {ok: false, status: 503, json: async () => ({message: 'Unexpected token in JSON: {"raw":"bridge"}'})}; }
      return {ok: true, status: 200, json: async () => rulesAnswer};
    }
    if (urlText.endsWith('/version')) return {ok: true, status: 200, json: async () => versionAnswer};
    if (urlText.endsWith('/configs')) return {ok: true, status: 200, json: async () => configsAnswer};
    if (urlText.endsWith('/proxies')) return {ok: true, status: 200, json: async () => ({proxies: dict})};
    if (urlText.includes('/group/'))
      return (batchDelay ? sleep(batchDelay) : Promise.resolve()).then(() =>
        ({ok: true, status: 200, json: async () => ({'old*': 111, '🈯斜杠/名称 🎉': 222})}));
    if (urlText.includes('/delay?')) {
      const name = decodeURIComponent(urlText.split('/proxies/')[1].split('/delay')[0]);
      return name === 'old*' ? {ok: true, status: 200, json: async () => ({delay: mockDelay})}
        : {ok: false, status: 503, json: async () => ({message: 'delay test failed'})};
    }
    return {ok: false, status: 404, json: async () => ({})};
  };
  const done = answer();
  // Diagnostics reads take a tick, so overlapping (non-serial) requests would
  // be visible in the span log.
  const slow = /\/connections|\/rules$|\/providers\/|\/version$|\/configs$/.test(urlText) && method !== 'PUT';
  return (slow ? sleep(2) : Promise.resolve()).then(() => { span.push(Date.now()); return done; });
};
window.WebSocket = class {  // no live core: the traffic widget fails fast, bounded
  constructor() { setTimeout(() => { this.onerror?.({}); this.onclose?.({code: 1006}); }, 5); }
  send() {} close() { this.onclose?.({code: 1000}); }
};
window.studioPresets = [];
window.confirm = () => true;
// happy-dom has a native ResizeObserver but no layout engine, so it never
// fires: the page gets a recording stand-in the test can drive by hand - the
// picker must keep a single observer instance over the live previews.
const roInstances = [];
window.ResizeObserver = class {
  constructor(callback) { this.callback = callback; this.targets = new Set(); roInstances.push(this); }
  observe(target) { this.targets.add(target); }
  unobserve(target) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
};

// R16f: transparently intercept window.createSubscriptions before
// whitelist.js loads. subscriptions.js assigns the real factory at eval
// time - the accessor stores it - and whitelist.js later reads the
// property to call it: the getter hands back a wrapper that records the
// 4th argument, whitelist.js's real directory refresh callback (a
// policy-settings 'catalog' read plus studio.directoryChanged), and
// forwards the call untouched with the same receiver and arguments, so
// the page itself runs exactly as shipped.
const realCreateSubscriptions = {factory: null};
let capturedCatalogRefresh = null;
Object.defineProperty(window, 'createSubscriptions', {
  configurable: true,
  set(factory) { realCreateSubscriptions.factory = factory; },
  get() {
    return function (...args) {
      if (typeof args[3] === 'function') capturedCatalogRefresh = args[3];
      return realCreateSubscriptions.factory.apply(this, args);
    };
  },
});

(async () => {
  // The build stamps every local head reference with a ?v= cache key, so
  // each src is parsed as a URL against the page origin and the file is
  // loaded by pathname. Only relative, same-origin references inside the
  // extracted webroot are accepted - schemes, hosts and path traversal
  // never reach the filesystem.
  const base = new URL(window.location.href);
  for (const [, src] of html.matchAll(/<script defer src="([^"]+)"/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('/') || /(^|\/)\.\.?(\/|$)/.test(src.split('?')[0]))
      throw new Error(`non-local script reference: ${src}`);
    const url = new URL(src, base);
    if (url.origin !== base.origin) throw new Error(`cross-origin script reference: ${src}`);
    window.eval(fs.readFileSync(path.join(webroot, url.pathname.replace(/^\//, '')), 'utf8'));
  }
  // --- the new gate: the build must ship it, the wiring must drive it ---
  const builtStudio = fs.readFileSync(path.join(webroot, 'studio.js'), 'utf8');
  check('the built studio.js rides the shared gate ahead of the proxies layer',
    builtStudio.includes('global.StudioGroupGate = Object.freeze({ create: create })')
      && builtStudio.indexOf('StudioGroupGate') < builtStudio.indexOf('window.createStudioProxies = function'));
  const wiredWhitelist = fs.readFileSync(path.join(webroot, 'whitelist.js'), 'utf8');
  check('the wiring hands the gate the read-only bridge instead of the state text',
    wiredWhitelist.includes('window.StudioGroupGate.create(window.StudioBridge')
      && wiredWhitelist.includes('groupTick'));
  const el = id => document.getElementById(id);
  const cardOf = tag => [...document.querySelectorAll('article')].find(c => c.dataset.tag === tag) || null;
  const summary = tag => cardOf(tag)?.querySelector('.studio-group-summary')?.textContent;
  const holder = tag => cardOf(tag)?.querySelector('.studio-group-nodes');
  const rows = () => [...cardOf('🚀主组')?.querySelectorAll('.studio-node') || []].map(r => r.dataset.name);
  const sgParts = tag => [...cardOf(tag).querySelectorAll('.studio-group-summary > span')];

  check('build injected the proxy bar into the groups panel', !!el('proxy-refresh') && !!el('proxy-status'));
  await waitFor(() => el('groups-count').textContent.includes('6 个自定义分组'), 'page booted and the policy loaded');

  // --- package DOM order: settings owns the secondary entries; builtins sit above the custom list ---
  const navOrder = [...document.querySelectorAll('nav button')].map(b => b.id).join(',');
  check('the nav order is overview, groups, subscriptions, settings',
    navOrder === 'overview-tab,groups-tab,subscriptions-tab,settings-tab', navOrder);
  const panel = el('groups-panel');
  const before = (a, b) => !!(a.compareDocumentPosition(b) & 4) && !(b.compareDocumentPosition(a) & 4);
  const seq = ['proxy-refresh', 'builtins', 'add-group', 'groups', 'preview', 'groups-save'].map(el);
  check('the groups page runs notice, builtins, custom toolbar, groups, preview, then savebar',
    seq.every(node => panel.contains(node)) && seq.every((node, i) => i === 0 || before(seq[i - 1], node)),
    seq.map(node => node.id).join(','));
  const builtinTitle = [...panel.querySelectorAll('h2')].find(h => h.textContent.includes('内置策略组'));
  check('the read-only built-in title heads the builtins block',
    !!builtinTitle && before(builtinTitle, el('builtins')) && before(builtinTitle, el('add-group')));

  // --- built overview layout: runtime status, live rate, AI egress, then sharing ---
  // (the first and last titles carry the Studio copy pass: 核心服务 / 网络共享代理)
  const ovsTitles = [...document.querySelectorAll('#overview-panel .ovs')].map(s =>
    (s.querySelector('h2') || s.querySelector('.master')).textContent.trim());
  check('the built overview runs runtime status, live rate, AI egress, then sharing',
    ovsTitles.join(',') === '核心服务,运行状态,实时速率,AI 出口联动,热点与 USB 网络共享代理',
    ovsTitles.join(','));
  await waitFor(() => el('runtime').children.length === 2 && el('runtime').children[1].className === 'rt-build',
    'the runtime status renders the status/duration row plus the timing line');
  const rtRow = el('runtime').children[0];
  check('runtime line one: status left, last-start duration right on the same flex row',
    rtRow.className === 'rt-row' && rtRow.children[0].className === 'rt-main'
      && rtRow.children[0].textContent === '运行中 · 用户配置'
      && rtRow.children[1].className === 'rt-cost' && rtRow.children[1].textContent === '上次启动耗时 2.8 秒',
    [...el('runtime').children].map(n => n.className).join(','));
  check('runtime line three: build and start timings, no repair when the reply carries none',
    el('runtime').children[1].textContent === '构建与检查 1.5 秒 · 启动 1.0 秒',
    el('runtime').children[1].textContent);
  const builtCss = fs.readFileSync(path.join(webroot, 'style.css'), 'utf8');
  check('the built stylesheet pins the duration to the right edge of the wrapping flex row',
    /\.rt-row\s*\{[^}]*display:\s*flex/.test(builtCss) && /\.rt-cost\s*\{[^}]*margin-inline-start:\s*auto/.test(builtCss)
      && /\.rt-row\s*\{[^}]*flex-wrap:\s*wrap/.test(builtCss) && /\.rt-cost\s*\{[^}]*overflow-wrap:\s*anywhere/.test(builtCss));

  const corePage = el(el('core-tab').getAttribute('aria-controls'));
  check('the built page mounts one boot toggle under core management and defers its read',
    autostartReads === 0 && document.querySelectorAll('#autostart-toggle').length === 1
      && !el('settings-panel').contains(el('autostart-toggle')) && el('core-panel').tagName === 'A'
      && corePage.hidden && corePage.contains(el('autostart-toggle')));
  check('overview shortcuts route to the existing app and log panels',
    [...el('overview-shortcuts').children].map(b => b.getAttribute('aria-controls')).join(',') === 'apps-panel,logs-panel');
  el('settings-tab').click();
  check('settings lists the eight available pages in layout order',
    [...el('settings-menu').children].map(b => b.id).join(',') === 'apps-tab,rules-tab,home-tab,network-tab,core-tab,logs-tab,history-tab,about-tab');
  check('settings alone skips the boot toggle read', coreReads === 0 && autostartReads === 0 && corePage.hidden);
  const aboutReads = versionProbes.length, aboutHotCats = hotCats.length;
  el('about-tab').click();
  check('the built About page has one entry and panel and uses the shared version projection',
    document.querySelectorAll('#about-tab').length === 1 && document.querySelectorAll('#about-panel').length === 1
      && document.querySelectorAll('#about-version').length === 1 && !el('about-panel').hidden
      && el('about-version').textContent === el('diag-version').textContent
      && el('about-version').textContent.includes('· 一致') && el('about-title').textContent === 'Sing Box Studio'
      && el('about-panel').querySelector('a').getAttribute('href') === 'https://github.com/fsyllkn/sing-box-studio');
  check('About hides the profile toolbar and generic notice and retains settings selection',
    el('profile-toolbar').hidden && el('message').hidden && document.activeElement === el('settings-back')
      && el('settings-tab').getAttribute('aria-pressed') === 'true');
  el('settings-back').click();
  check('back from About restores the entry focus and toolbar without version or install reads',
    el('about-panel').hidden && !el('settings-panel').hidden && document.activeElement === el('about-tab')
      && !el('profile-toolbar').hidden && !el('message').hidden
      && versionProbes.length === aboutReads && hotCats.length === aboutHotCats && autostartReads === 0);
  el('home-tab').click();
  check('Home opens separately with its own help and dirty indicator',
    !el('home-panel').hidden && el('rules-panel').hidden && !el('home-help').hidden && el('rules-help').hidden
      && el('home-tab').contains(el('home-dirty')) && !el('rules-panel').contains(el('rule-mirror')));
  el('settings-back').click();
  check('back from Home restores the entry without reading autostart',
    el('home-panel').hidden && document.activeElement === el('home-tab') && autostartReads === 0);
  el('network-tab').click();
  check('network settings owns IP strategy, download acceleration and both help topics',
    !el('network-panel').hidden && el('network-panel').contains(el('network-strategy'))
      && el('network-panel').contains(el('rule-mirror')) && !el('network-help').hidden
      && el('network-help').contains(el('help-network-ip')) && el('network-help').contains(el('help-network-mirror'))
      && el('settings-tab').getAttribute('aria-pressed') === 'true');
  el('settings-back').click();
  check('back from network restores its entry without reading autostart',
    el('network-panel').hidden && document.activeElement === el('network-tab') && autostartReads === 0);
  check('core identity stays lazy through startup and other settings', coreReads === 0 && document.querySelectorAll('#core-identity').length === 1);
  check('startup and other settings issue no core catalog or write commands', coreCalls.length === 0 && coreServiceCalls.length === 0);
  el('core-tab').click();
  await waitFor(() => el('autostart-toggle').checked, 'core management reads the boot toggle via the bridge');
  await waitFor(() => el('core-identity-current').textContent === '已识别内置版本：1.2.3', 'core identity reads via bridge on entry');
  check('core identity shows the builtin manifest', coreReads === 1 && el('core-identity-builtin').textContent === '1.2.3');
  check('core management leaves the dashboard link intact and settings selected',
    !corePage.hidden && el('settings-panel').hidden && !el('core-panel').hidden
       && el('settings-tab').getAttribute('aria-pressed') === 'true' && autostartReads === 1);
  await waitFor(() => !el('core-stage').disabled, 'core entry reads the offline catalog once');
  check('core actions are visible with builtin current and no candidate',
    !el('core-actions').hidden && corePage.contains(el('core-actions')) && coreCalls.join('|') === CORE_CMD + 'status'
      && el('core-current').textContent === '内置版 ' + window.StudioCorePins.builtin.version
      && el('core-candidate').textContent === '缺失' && el('core-check').disabled && el('core-apply').disabled);
  el('core-source').value = 'beta';
  el('core-source').dispatchEvent(new window.Event('change'));
  el('core-stage').click();
  await waitFor(() => el('core-feedback').textContent === '核心候选准备成功。', 'beta preparation is reconciled with the catalog');
  const betaHash = window.StudioCorePins.beta.sha256;
  check('prepared beta shows the full trusted hash and upgrade, but cannot apply before checking',
    el('core-candidate-hash').textContent === betaHash && /^[a-f0-9]{64}$/.test(betaHash)
      && el('core-candidate').textContent === '测试版 ' + window.StudioCorePins.beta.version + '（升级）'
      && !el('core-check').disabled && el('core-apply').disabled);
  el('core-apply').click();
  check('disabled apply sends no command', coreCalls.length === 3);
  const realConfirm = window.confirm, confirmations = [];
  try {
    window.confirm = text => { confirmations.push(text); return confirmations.length > 1; };
    el('core-check').click();
    await waitFor(() => !el('core-apply').disabled, 'candidate check enables apply');
    check('check reports success', el('core-feedback').textContent === '核心候选检查通过。');
    el('core-apply').click();
    await waitFor(() => el('core-feedback').textContent === '已取消核心切换，请重新检查。', 'first confirmation explicitly cancels');
    check('cancel consumes the check without any apply or service reconciliation',
      confirmations.length === 1 && el('core-apply').disabled && coreServiceCalls.length === 0
        && !coreCalls.some(c => c.startsWith(CORE_CMD + 'apply ')) && coreCalls.length === 6);
    el('core-apply').click();
    check('cancelled apply remains disabled until another check', coreCalls.length === 6 && confirmations.length === 1);
    el('core-check').click();
    await waitFor(() => !el('core-apply').disabled, 'explicit recheck enables the second confirmation');
    el('core-apply').click();
    await waitFor(() => el('core-feedback').textContent === '核心切换成功。', 'confirmed apply reconciles directory and running service');
  } finally { window.confirm = realConfirm; }
  check('both confirmations include full target hash, versions and interruption warning',
    confirmations.length === 2 && confirmations.every(text => text.includes('目标 SHA256：' + betaHash)
      && text.includes(window.StudioCorePins.builtin.version) && text.includes(window.StudioCorePins.beta.version)
      && text.includes('运行服务会短暂停止')) && window.confirm === realConfirm);
  const expectedCoreOps = ['status', 'download beta', 'status', 'check', 'status', 'status',
    'check', 'status', 'status', 'apply ' + betaHash, 'status'];
  check('core commands have the exact order and counts, including cancellation preflight and both reconciliations',
    JSON.stringify(coreCalls) === JSON.stringify(expectedCoreOps.map(op => CORE_CMD + op)), coreCalls.join(' | '));
  const finalCore = coreReceipts.at(-1);
  check('successful transaction consumes candidate and retains builtin as previous',
    coreReceipts.length === 7 && coreReceipts[0].candidate === null
      && finalCore.current.channel === 'beta' && finalCore.current.sha256 === betaHash
      && finalCore.previous.channel === 'builtin' && finalCore.previous.sha256 === window.StudioCorePins.builtin.sha256
      && finalCore.candidate === null && finalCore.available.map(v => v.relation).join(',') === 'same,downgrade'
      && el('core-current').textContent === '测试版 ' + window.StudioCorePins.beta.version
      && el('core-candidate-hash').textContent === '缺失' && el('core-apply').disabled);
  check('apply independently rechecks service only after the final directory and leaves group gate counts untouched',
    coreServiceCalls.length === 1 && coreServiceCalls[0].command === STATUS_CMD
      && coreServiceCalls[0].after === expectedCoreOps.length && gateCalls.length === 0);
  check('apply invalidates the old identity without rereading it or autostart',
    coreReads === 1 && el('core-identity-current').textContent === '未确认，请刷新。'
      && el('core-identity-builtin').textContent === '尚未读取' && autostartReads === 1 && el('autostart-toggle').checked);
  el('settings-back').click();
  check('back hides core management and restores focus', corePage.hidden && document.activeElement === el('core-tab'));
  el('apps-tab').click();
  check('a child keeps settings selected', !el('apps-panel').hidden && el('settings-tab').getAttribute('aria-pressed') === 'true');
  el('settings-back').click();
  check('back returns to settings without a second read', !el('settings-panel').hidden && autostartReads === 1);

  // --- entering groups auto-reads once; the edit collapse still works ---
  el('groups-tab').click();
  await waitFor(() => summary('🚀主组') === '3 个节点 · 当前 old* 400ms', 'page entry auto-reads the panel once');
  check('only one proxies read so far (no timer)', reads().length === 1, reads().length + ' reads');
  check('the root bridge stayed unused without a secret', !requests.some(r => r[1].includes('studio-proxies.sh')));
  check('the entry read went through the exact new gate command',
    gateCalls.length === 1 && gateCalls[0] === STATUS_CMD, gateCalls.join(' | '));

  // --- title chrome: explicit arrow, runtime type chip, independent preview ---
  const titleOf = tag => cardOf(tag)?.querySelector('.studio-group-title');
  const previewOf = tag => cardOf(tag)?.querySelector('.studio-group-preview');
  const dotsOf = tag => [...(previewOf(tag)?.querySelectorAll('.studio-group-dot') || [])];
  const restOf = tag => previewOf(tag)?.querySelector('.studio-group-rest') || null;
  check('every title carries exactly one explicit expand arrow, aria-hidden from readers',
    cardOf('🚀主组').querySelectorAll('.studio-group-arrow').length === 1
      && cardOf('🚀主组').querySelector('.studio-group-arrow').getAttribute('aria-hidden') === 'true');
  check('the runtime type chip labels a Selector as 手动 with the full type as title',
    cardOf('🚀主组').querySelector('.studio-group-type')?.textContent === '手动'
      && cardOf('🚀主组').querySelector('.studio-group-type').title === 'Selector'
      && cardOf('🚀主组').querySelector('.studio-group-type').hidden === false);
  check('the URLTest chip labels 自动', cardOf('🤖AI').querySelector('.studio-group-type')?.textContent === '自动');
  check('every group previews one ordered dot per node, never a proportional bar',
    dotsOf('🚀主组').length === 3 && dotsOf('边界组').length === 10
      && !previewOf('大组').querySelector('.studio-group-bar')
      && !previewOf('大组').querySelector('.studio-group-seg'),
    dotsOf('🚀主组').length + ' + ' + dotsOf('边界组').length + ' dots');
  check('dot tiers follow the same thresholds and only the current node is ringed',
    dotsOf('🚀主组')[0].classList.contains('t-slow') && dotsOf('🚀主组')[0].classList.contains('current')
      && dotsOf('🚀主组')[1].classList.contains('t-fast') && !dotsOf('🚀主组')[1].classList.contains('current')
      && dotsOf('🚀主组')[2].classList.contains('t-none')
      && dotsOf('🤖AI')[0].classList.contains('current'),
    dotsOf('🚀主组').map(d => d.className).join('|'));
  check('a dot carries its node name and value as the title',
    dotsOf('🚀主组')[0].title === 'old* · 400ms' && dotsOf('🚀主组')[2].title === '🈯斜杠/名称 🎉 · 未测');
  check('untested nodes stay neutral gray dots', dotsOf('边界组').every(d => d.classList.contains('t-none')));
  check('a large group caps at 48 dots in original order plus a remaining count',
    dotsOf('大组').length === 48 && dotsOf('大组')[0].title.startsWith('节点01 · ')
      && dotsOf('大组')[47].title.startsWith('节点48 · ') && !!restOf('大组') && !restOf('边界组')
      && restOf('大组').textContent === '+12' && restOf('大组').title === '其余 12 个节点',
    dotsOf('大组').length + ' dots, rest: ' + (restOf('大组')?.textContent || 'none'));
  check('over the cap the ringed current node still stays on screen',
    dotsOf('大组').some(d => d.classList.contains('current') && d.title.startsWith('节点03 · '))
      && dotsOf('超大组').length === 48 && restOf('超大组').textContent === '+12'
      && dotsOf('超大组')[47].classList.contains('current') && dotsOf('超大组')[47].title === '超大59 · 未测',
    dotsOf('超大组').map(d => d.className + '@' + d.title).slice(-2).join(' '));
  check('the preview carries an accessible tier-count description of every member',
    previewOf('大组').getAttribute('aria-label') === '延迟分布：快 2、中 2、慢 2、高 2、未测 52、失败 0'
      && previewOf('大组').title === '延迟分布：快 2、中 2、慢 2、高 2、未测 52、失败 0'
      && previewOf('超大组').getAttribute('aria-label') === '延迟分布：快 0、中 0、慢 0、高 0、未测 60、失败 0');
  check('disabled, zero-match and unread cards show no preview at all',
    previewOf('备份组').childElementCount === 0 && previewOf('无匹配组').childElementCount === 0
      && !previewOf('备份组').hasAttribute('aria-label'),
    previewOf('备份组').childElementCount + '/' + previewOf('无匹配组').childElementCount);

  // --- width-aware truncation: the row fits the measured box, stats stay ---
  // A title click re-renders the card synchronously, so the mocked layout
  // widths are picked up without another panel read; the mocks are restored
  // and the cards re-rendered before the next section continues.
  const realRect = window.Element.prototype.getBoundingClientRect;
  const realClient = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'clientWidth');
  let previewWidth = 0, restRect = 0;
  window.Element.prototype.getBoundingClientRect = function () {
    return this.classList && this.classList.contains('studio-group-rest')
      ? {width: restRect} : realRect.call(this);
  };
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', {configurable: true,
    get() { return this.classList && this.classList.contains('studio-group-preview') ? previewWidth : realClient.get.call(this); }});
  try {
    previewWidth = 60; restRect = 14;               // content 54: three 11px dots beside a 14px counter
    cardOf('大组').querySelector('.studio-group-title').click();
    check('a narrow preview truncates to the dots that fit plus a remaining count',
      dotsOf('大组').length === 3 && dotsOf('大组')[0].title.startsWith('节点01 · ')
        && restOf('大组').textContent === '+57' && restOf('大组').title === '其余 57 个节点',
      dotsOf('大组').length + ' dots, rest: ' + (restOf('大组')?.textContent || 'none'));
    check('the accessible tier-count description still counts every member',
      previewOf('大组').getAttribute('aria-label') === '延迟分布：快 2、中 2、慢 2、高 2、未测 52、失败 0',
      previewOf('大组').getAttribute('aria-label'));
    cardOf('超大组').querySelector('.studio-group-title').click();
    check('over the narrow cap the ringed current node still replaces the last dot',
      dotsOf('超大组').length === 3 && dotsOf('超大组')[2].classList.contains('current')
        && dotsOf('超大组')[2].title === '超大59 · 未测' && restOf('超大组').textContent === '+57',
      dotsOf('超大组').map(d => d.className + '@' + d.title).join(' '));
    previewWidth = 113;                             // content 107: exactly 10 dots with the last gap dropped
    cardOf('边界组').querySelector('.studio-group-title').click();
    check('a box that just fits shows every dot with no remaining counter',
      dotsOf('边界组').length === 10 && !restOf('边界组')
        && dotsOf('边界组')[4].classList.contains('current') && dotsOf('边界组')[9].title.startsWith('边界10 · '),
      dotsOf('边界组').length + ' dots, rest: ' + (restOf('边界组')?.textContent || 'none'));
    cardOf('边界组').querySelector('.studio-group-title').click();
    previewWidth = 20;                              // content 14: not even one dot fits beside the counter
    cardOf('超大组').querySelector('.studio-group-title').click();
    check('a preview with room for no dot shows only the remaining count',
      dotsOf('超大组').length === 0 && previewOf('超大组').childElementCount === 1
        && restOf('超大组').textContent === '+60' && restOf('超大组').title === '其余 60 个节点',
      previewOf('超大组').childElementCount + ' children');

    // --- resize: the single observer repaints the dots without a title click ---
    const requestsBeforeResize = requests.length;
    cardOf('大组').querySelector('.studio-group-title').click();   // open the group for its node list
    const bigSearch = cardOf('大组').querySelector('.studio-node-search');
    bigSearch.value = '节点05';
    bigSearch.dispatchEvent(new window.Event('input'));
    const bigRows = () => [...cardOf('大组').querySelectorAll('.studio-node')].map(r => r.dataset.name);
    check('the open group narrowed its node list', bigRows().length === 1 && bigRows()[0] === '节点05',
      bigRows().length + ' rows');
    check('the page runs a single resize observer over the live previews',
      roInstances.length === 1 && roInstances[0].targets.has(previewOf('大组')) && roInstances[0].targets.size >= 3,
      roInstances.length + ' observers, ' + roInstances[0].targets.size + ' observed');
    previewWidth = 60;                              // the box shrinks: no title click, no re-render elsewhere
    roInstances[0].callback([{target: previewOf('大组')}]);
    check('a resize repaints the preview dots on its own',
      dotsOf('大组').length === 3 && restOf('大组').textContent === '+57',
      dotsOf('大组').length + ' dots, rest: ' + (restOf('大组')?.textContent || 'none'));
    check('the resize never touched the node list, the search or the requests',
      bigRows().length === 1 && cardOf('大组').querySelector('.studio-node-search') === bigSearch
        && bigSearch.value === '节点05' && requests.length === requestsBeforeResize,
      (requests.length - requestsBeforeResize) + ' extra requests');
    cardOf('大组').querySelector('.studio-group-title').click();   // close the accordion again
  } finally {
    window.Element.prototype.getBoundingClientRect = realRect;
    Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', realClient);
    previewWidth = 0;
    cardOf('超大组').querySelector('.studio-group-title').click();   // re-render on the unmocked DOM
  }
  check('with no measurable layout the preview falls back to the fixed 48-dot cap',
    dotsOf('超大组').length === 48 && restOf('超大组').textContent === '+12'
      && dotsOf('超大组')[47].classList.contains('current'),
    dotsOf('超大组').length + ' dots');
  cardOf('超大组').querySelector('.studio-group-title').click();   // leave the accordion closed again
  // --- the built stylesheet: tier colors, wrapping dots, no bar or legend left ---
  const css = fs.readFileSync(path.join(webroot, 'style.css'), 'utf8');
  const darkAt = css.indexOf('@media (prefers-color-scheme: dark)');
  check('the built css keeps the second tier light #B99400 and dark #FFD43B, slow #f5a742 unchanged',
    /--delay-mid:\s*#B99400/i.test(css.slice(0, darkAt))
      && /--delay-mid:\s*#FFD43B/i.test(css.slice(darkAt))
      && /--delay-slow:\s*#f5a742/i.test(css.slice(0, darkAt))
      && /--delay-slow:\s*#f5a742/i.test(css.slice(darkAt)),
    (css.match(/--delay-(mid|slow):[^;]+;/g) || []).join(' '));
  check('the built css keeps the preview a single no-wrap row and carries no bar or legend rules',
    /\.studio-group-preview\s*\{[^}]*flex-wrap:\s*nowrap/.test(css)
      && /\.studio-group-dot\s*\{[^}]*width:\s*8px;[^}]*height:\s*8px/.test(css)
      && /\.studio-group-preview\s*\{[^}]*gap:\s*3px/.test(css)
      && !css.includes('.studio-group-bar') && !css.includes('.studio-group-seg')
      && !css.includes('.studio-node-legend') && /\.studio-group-rest\s*\{[^}]*white-space:\s*nowrap/.test(css));
  const g1 = cardOf('🚀主组');
  g1.querySelector('.studio-group-toggle').click();
  await waitFor(() => !g1.querySelector('.studio-group-body').hidden, 'the edit collapse entry still expands the detail');
  check('detail and actions render inside', g1.querySelector('.studio-group-body').textContent.includes('东京')
    && [...g1.querySelectorAll('.studio-group-body .actions button')].map(b => b.textContent).join(',') === '编辑配置,复制,删除');
  [...g1.querySelectorAll('.studio-group-body .actions button')].find(b => b.textContent === '编辑配置').click();
  check('the group editor still opens from the compact card', el('editor').open && el('entry-name').value === '🚀主组',
    el('entry-name')?.value);
  el('cancel').click();
  check('closing the editor keeps the draft clean', !el('editor').open && el('groups-dirty').hidden);

  // --- accordion: one open group, disabled groups never expand ---
  cardOf('🤖AI').querySelector('.studio-group-title').click();
  await waitFor(() => !holder('🤖AI').hidden, 'the builtin group opens');
  check('opening the second group closed the first (real accordion)', holder('🚀主组').hidden
    && g1.querySelector('.studio-group-title').getAttribute('aria-expanded') === 'false');
  check('URLTest members render read-only spans', [...cardOf('🤖AI').querySelectorAll('.studio-node-pick')].every(x => x.tagName === 'SPAN'));
  cardOf('🤖AI').querySelector('.studio-group-title').click();
  check('the builtin closes again', holder('🤖AI').hidden);
  cardOf('备份组').querySelector('.studio-group-title').click();
  check('a disabled group never expands', holder('备份组').hidden && summary('备份组') === '已停用');

  // --- compatible direct: no match is recognized, never shown unmatched ---
  cardOf('无匹配组').querySelector('.studio-group-title').click();
  await waitFor(() => !holder('无匹配组').hidden, 'the no-match group opens');
  check('compatible fallback is not a node and is not counted',
    summary('无匹配组') === '0 个节点 · 无匹配 · 兼容直连（不走代理）', summary('无匹配组'));
  check('the compatible warning keeps its full text in a span that may wrap',
    sgParts('无匹配组').some(s => s.classList.contains('sg-now') && s.classList.contains('sg-wrap')
      && s.textContent === '无匹配 · 兼容直连（不走代理）'));
  check('the no-match group explains compatible direct instead of claiming unmatched',
    holder('无匹配组').textContent.includes('兼容直连')
    && !holder('无匹配组').textContent.includes('该分组没有可列出的节点，仅查看。'));
  cardOf('无匹配组').querySelector('.studio-group-title').click();
  check('the no-match group closes again', holder('无匹配组').hidden);

  // --- switching: exactly one PUT, confirmed by the readback, draft untouched ---
  cardOf('🚀主组').querySelector('.studio-group-title').click();
  await waitFor(() => rows().length === 3, 'the selector group lists its three members');
  check('the blocking placeholder is never a node', !rows().includes('Policy Studio · 阻断'));
  check('the compatible fallback is never a node', !rows().includes('Compatible'));
  cardOf('🚀主组').querySelectorAll('.studio-node-pick');
  [...cardOf('🚀主组').querySelectorAll('.studio-node-pick')].find(b => b.textContent === 'AI "x" / 新').click();
  await waitFor(() => summary('🚀主组') === '3 个节点 · 当前 AI "x" / 新 99ms', 'the switch is confirmed by the readback');
  check('switching used exactly one PUT to the encoded group', puts().length === 1
    && puts()[0][1] === `http://127.0.0.1:${PANEL}/proxies/` + encodeURIComponent('🚀主组')
    && puts()[0][2] === JSON.stringify({name: 'AI "x" / 新'}), JSON.stringify(puts()));
  check('the draft stayed clean after switching', el('groups-dirty').hidden);
  check('the preview ring followed the switched current node',
    dotsOf('🚀主组')[1].classList.contains('current') && !dotsOf('🚀主组')[0].classList.contains('current'));

  // --- delay tests never write ---
  const nodeCardOf = name => [...cardOf('🚀主组').querySelectorAll('.studio-node')].find(r => r.dataset.name === name);
  const testBtnOf = name => nodeCardOf(name)?.querySelector('.studio-node-test');
  check('an untested node offers 测延迟 on its single control with an aria-label',
    testBtnOf('🈯斜杠/名称 🎉').textContent === '测延迟'
      && testBtnOf('🈯斜杠/名称 🎉').getAttribute('aria-label') === '测试延迟'
      && testBtnOf('🈯斜杠/名称 🎉').disabled === false);
  check('a node with history shows the colored delay that re-tests on click',
    testBtnOf('old*').textContent === '400ms' && testBtnOf('old*').classList.contains('slow')
      && testBtnOf('old*').getAttribute('aria-label') === '重新测试延迟');
  check('no node card carries a separate meta readout anymore',
    !cardOf('🚀主组').querySelector('.studio-node-meta'));
  stateDelay = 25;                       // the state callback stays pending for a while
  testBtnOf('old*').click();
  await sleep(5);
  check('the click disables the same control in place as 测试中…',
    testBtnOf('old*').disabled === true && testBtnOf('old*').textContent === '测试中…');
  stateDelay = 0;
  await waitFor(() => testBtnOf('old*').textContent === '193ms', 'a single-node test shows its delay');
  check('the fresh 193ms paints green in the fast tier',
    testBtnOf('old*').classList.contains('fast'), testBtnOf('old*').className);
  check('a single-node test repaints its preview dot in place',
    dotsOf('🚀主组')[0].classList.contains('t-fast') && !dotsOf('🚀主组')[0].classList.contains('t-slow'),
    dotsOf('🚀主组')[0].className);
  cardOf('🚀主组').querySelector('.studio-group-test').click();
  await waitFor(() => el('proxy-status').textContent.includes('本组延迟测试完成'), 'the whole-group test reports');
  check('delay tests issued zero PUTs', puts().length === 1,
    requests.filter(r => r[0] !== 'PUT' && r[1].includes('delay')).length + ' delay calls');
  check('the batch repainted every dot tier without a single new read',
    dotsOf('🚀主组')[0].classList.contains('t-fast') && dotsOf('🚀主组')[1].classList.contains('t-fail')
      && dotsOf('🚀主组')[2].classList.contains('t-mid') && reads().length === 2,
    dotsOf('🚀主组').map(d => d.className).join('|') + ' | ' + reads().length + ' reads');
  check('the accessible tier counts follow the batch results',
    previewOf('🚀主组').getAttribute('aria-label') === '延迟分布：快 1、中 1、慢 0、高 0、未测 0、失败 1',
    previewOf('🚀主组').getAttribute('aria-label'));
  check('a node missing from the batch keeps a clickable 重试 on the same control',
    testBtnOf('AI "x" / 新').textContent === '重试'
      && testBtnOf('AI "x" / 新').classList.contains('fail')
      && testBtnOf('AI "x" / 新').disabled === false
      && testBtnOf('AI "x" / 新').getAttribute('aria-label') === '重试延迟测试');
  check('the failed current delay keeps its fail color in the split summary',
    sgParts('🚀主组').some(s => s.classList.contains('sg-delay') && s.classList.contains('fail')
      && s.textContent === '延迟测试失败'), summary('🚀主组'));

  // --- clicking the value re-tests: one GET per click, never a PUT ---
  const delayGets = () => requests.filter(r => r[0] === 'GET' && r[1].includes('/proxies/') && r[1].includes('/delay'));
  const beforeRetest = delayGets().length;
  testBtnOf('old*').click();             // the colored value itself re-tests
  await waitFor(() => testBtnOf('old*').textContent === '193ms', 'clicking the colored value re-tests the node');
  check('the re-test was exactly one GET and still zero PUTs',
    delayGets().length === beforeRetest + 1 && puts().length === 1,
    delayGets().length + ' single delay GETs, ' + puts().length + ' puts');
  testBtnOf('AI "x" / 新').click();      // 重试 after the failed batch
  await waitFor(() => el('proxy-status').textContent.includes('延迟测试失败或超时'), 'the failed retry reports');
  check('a failed retry stays a clickable 重试 and still never PUTs',
    testBtnOf('AI "x" / 新').textContent === '重试' && !testBtnOf('AI "x" / 新').disabled
      && delayGets().length === beforeRetest + 2 && puts().length === 1,
    delayGets().length + ' delay GETs, ' + testBtnOf('AI "x" / 新').textContent);

  // --- the four-tier fresh-delay coloring: every boundary on the real page ---
  // Each sweep click re-tests in place; the current node of 🚀主组 is not
  // old*, so the colored summary is asserted on 🤖AI whose current is old*.
  for (const [ms, cls] of [[200, 'fast'], [201, 'mid'], [399, 'mid'], [400, 'slow'], [799, 'slow'], [800, 'high']]) {
    mockDelay = ms;
    testBtnOf('old*').click();
    await waitFor(() => testBtnOf('old*').textContent === ms + 'ms', `the ${ms}ms boundary re-tests in place`);
    check(`the ${ms}ms boundary paints ${cls} on the control and the summary`,
      testBtnOf('old*').classList.contains(cls)
        && sgParts('🤖AI').some(s => s.classList.contains('sg-delay') && s.textContent === ms + 'ms' && s.classList.contains(cls)),
      testBtnOf('old*').className + ' | ' + sgParts('🤖AI').map(s => s.textContent).join('|'));
  }
  mockDelay = 193;                       // back to the default for the checks below
  testBtnOf('old*').click();
  await waitFor(() => testBtnOf('old*').textContent === '193ms', 'the boundary sweep restores the 193ms readout');

  // --- search and sort: no duplicated count, filtered count, no legend ---
  const search = cardOf('🚀主组').querySelector('.studio-node-search');
  const toolsCount = cardOf('🚀主组').querySelector('.studio-node-count');
  check('the expanded tools no longer duplicate the title count', toolsCount.textContent === '',
    JSON.stringify(toolsCount.textContent));
  check('the expanded group carries no delay legend at all',
    !cardOf('🚀主组').querySelector('.studio-node-legend')
      && !holder('🚀主组').textContent.includes('≤200ms'),
    [...holder('🚀主组').children].map(c => c.className).join('|'));
  search.value = '斜杠';
  search.dispatchEvent(new window.Event('input'));
  await waitFor(() => rows().length === 1 && rows()[0] === '🈯斜杠/名称 🎉', 'search filters the node list');
  check('an active search shows the filtered count', toolsCount.textContent === '筛选 1/3',
    toolsCount.textContent);
  search.value = '';
  search.dispatchEvent(new window.Event('input'));
  await waitFor(() => rows().length === 3, 'clearing the search restores the list');
  check('clearing the search clears the filtered count', toolsCount.textContent === '',
    JSON.stringify(toolsCount.textContent));
  cardOf('🚀主组').querySelector('.studio-node-sort').click();
  await waitFor(() => rows().join(',') === 'old*,🈯斜杠/名称 🎉,AI "x" / 新', 'sorting by delay ranks tested, then failed nodes');

  // --- R17j: the search box rides the shared StudioNodeFilter compiler ---
  // (plain keyword, pipe-separated alternatives, emoji, anchored regex and
  // the literal fallback for invalid regex patterns - on the real built page)
  const setQuery = text => { search.value = text; search.dispatchEvent(new window.Event('input')); };
  check('the built page exposes the shared node filter library',
    typeof window.StudioNodeFilter?.compile === 'function', typeof window.StudioNodeFilter);
  setQuery('斜杠');
  check('a plain keyword still narrows the list with the filtered count',
    rows().length === 1 && rows()[0] === '🈯斜杠/名称 🎉' && toolsCount.textContent === '筛选 1/3',
    rows().join(',') + ' / ' + toolsCount.textContent);
  setQuery('OLD');
  check('a plain keyword matches case-insensitively',
    rows().length === 1 && rows()[0] === 'old*' && toolsCount.textContent === '筛选 1/3',
    rows().join(',') + ' / ' + toolsCount.textContent);
  setQuery('old|新');
  check('pipe-separated alternatives match whichever side hits',
    rows().length === 2 && rows().includes('old*') && rows().includes('AI "x" / 新')
      && toolsCount.textContent === '筛选 2/3',
    rows().join(',') + ' / ' + toolsCount.textContent);
  setQuery('zzz|斜杠');
  check('pipe alternatives need only one side to hit',
    rows().length === 1 && rows()[0] === '🈯斜杠/名称 🎉' && toolsCount.textContent === '筛选 1/3',
    rows().join(',') + ' / ' + toolsCount.textContent);
  setQuery('🎉');
  check('an emoji keyword matches the node carrying it',
    rows().length === 1 && rows()[0] === '🈯斜杠/名称 🎉' && toolsCount.textContent === '筛选 1/3',
    rows().join(',') + ' / ' + toolsCount.textContent);
  setQuery('^old');
  check('a start-anchored regex matches the name it opens',
    rows().length === 1 && rows()[0] === 'old*' && toolsCount.textContent === '筛选 1/3',
    rows().join(',') + ' / ' + toolsCount.textContent);
  setQuery('新$');
  check('an end-anchored regex matches the name it closes',
    rows().length === 1 && rows()[0] === 'AI "x" / 新' && toolsCount.textContent === '筛选 1/3',
    rows().join(',') + ' / ' + toolsCount.textContent);
  setQuery('^名称');
  check('an anchored regex never matches a mid-name substring',
    rows().length === 0 && toolsCount.textContent === '筛选 0/3'
      && holder('🚀主组').textContent.includes('没有匹配的节点'),
    rows().join(',') + ' / ' + toolsCount.textContent);
  let invalidThrew = false;
  try { setQuery('['); } catch (error) { invalidThrew = true; }
  check('an invalid regex query never throws and reports zero hits',
    !invalidThrew && rows().length === 0 && toolsCount.textContent === '筛选 0/3'
      && holder('🚀主组').textContent.includes('没有匹配的节点'),
    (invalidThrew ? 'threw' : rows().join(',')) + ' / ' + toolsCount.textContent);
  setQuery('*');
  check('an invalid regex metachar still matches literally where it occurs',
    rows().length === 1 && rows()[0] === 'old*' && toolsCount.textContent === '筛选 1/3',
    rows().join(',') + ' / ' + toolsCount.textContent);
  setQuery('');
  check('clearing the query restores the full list and clears the count',
    rows().length === 3 && toolsCount.textContent === '',
    rows().join(',') + ' / ' + JSON.stringify(toolsCount.textContent));

  // --- wrong running target and complete mode are friendly errors, no calls ---
  const gateBeforeRefusals = gateCalls.length;
  stateAnswer = statusEnvelope({status: 'fallback'});
  el('proxy-refresh').click();
  await waitFor(() => el('proxy-status').textContent.includes('默认模板'), 'a template mismatch explains itself');
  stateAnswer = statusEnvelope({selectedComplete: true});
  el('proxy-refresh').click();
  await waitFor(() => el('proxy-status').textContent.includes('完整配置'), 'complete mode refuses the picker');
  // A full config still running while the next selection is already a template.
  stateAnswer = statusEnvelope({source: 'complete'});
  el('proxy-refresh').click();
  await waitFor(() => el('proxy-status').textContent.includes('完整配置'), 'a running complete config also refuses the picker');
  check('the refused refreshes issued no panel calls', reads().length === 2, reads().length + ' reads');
  check('every refused refresh still read the gate before rejecting',
    gateCalls.length === gateBeforeRefusals + 3 && gateCalls.every(c => c === STATUS_CMD),
    (gateCalls.length - gateBeforeRefusals) + ' gate reads for the refusals');

  // --- R16c: a gate read failure (broken JSON, a bad data schema, a bad
  // envelope schema) recovers safely: the fixed notice never leaks the raw
  // answer or the secret it carried, no panel request is issued, and the
  // group edit config, its editor and the dirty flag survive the failure.
  // Each case waits on its own fixed text (never equal to the previous
  // status), so a missed repaint cannot pass on a stale message. ---
  const SENTINEL = 'R16C-SECRET-3f9a-panel-token';
  const requestsBeforeReadFail = requests.length;
  const gateBeforeReadFail = gateCalls.length;
  stateAnswer = '{"schema":1,"ok":true,"code":"service.status","data":{"service":"on","hasSecret":true,"secret":"'
    + SENTINEL + '"';
  el('proxy-refresh').click();                    // truncated JSON carrying a secret
  await waitFor(() => el('proxy-status').textContent === '服务状态读取失败，请稍后重试。',
    'a broken status JSON answers with the fixed notice');
  check('the broken-JSON notice leaks neither the sentinel nor any raw text',
    !el('proxy-status').textContent.includes(SENTINEL) && !el('proxy-status').textContent.includes('{')
      && !el('proxy-status').textContent.includes('schema'),
    el('proxy-status').textContent);
  stateAnswer = statusEnvelope({hasSecret: 'yes', note: SENTINEL});
  el('proxy-refresh').click();                    // a data field violates the gate schema
  await waitFor(() => el('proxy-status').textContent === '服务状态数据无效。',
    'a bad data schema reports the fixed invalid notice');
  check('the data-schema notice stays fixed and leak-free',
    !el('proxy-status').textContent.includes(SENTINEL) && !el('proxy-status').textContent.includes('{'),
    el('proxy-status').textContent);
  stateAnswer = JSON.stringify({schema: 2, ok: true, code: 'service.status', message: SENTINEL,
    data: {service: 'on', status: 'running', selectedComplete: false, source: 'web', panelPort: PANEL, hasSecret: false}});
  el('proxy-refresh').click();                    // the envelope itself violates the bridge schema
  await waitFor(() => el('proxy-status').textContent === '服务状态读取失败，请稍后重试。',
    'a wrong envelope schema answers with the fixed notice');
  check('the envelope-schema notice leaks neither the sentinel in the message nor any raw text',
    !el('proxy-status').textContent.includes(SENTINEL) && !el('proxy-status').textContent.includes('{')
      && !el('proxy-status').textContent.includes('schema'),
    el('proxy-status').textContent);
  check('the failed gate reads issued no panel requests at all',
    requests.length === requestsBeforeReadFail && reads().length === 2,
    (requests.length - requestsBeforeReadFail) + ' requests, ' + reads().length + ' reads');
  check('every failed refresh still went through the gate command first',
    gateCalls.length === gateBeforeReadFail + 3 && gateCalls.every(c => c === STATUS_CMD),
    (gateCalls.length - gateBeforeReadFail) + ' gate reads for the failures');
  check('the runtime failure never cleared the group edit config from the card',
    cardOf('🚀主组').querySelector('.studio-group-body').textContent.includes('东京')
      && [...cardOf('🚀主组').querySelectorAll('.studio-group-body .actions button')].map(b => b.textContent).join(',')
        === '编辑配置,复制,删除',
    cardOf('🚀主组').querySelector('.studio-group-body').textContent.slice(0, 40));
  [...cardOf('🚀主组').querySelectorAll('.studio-group-body .actions button')].find(b => b.textContent === '编辑配置').click();
  check('the editor still opens with the untouched draft after the failures',
    el('editor').open && el('entry-name').value === '🚀主组' && el('include').value === '东京',
    el('entry-name')?.value + ' / ' + el('include')?.value);
  el('cancel').click();
  check('the failed reads never dirtied the groups draft', !el('editor').open && el('groups-dirty').hidden);

  // --- leaving the page invalidates in-flight operations ---
  stateAnswer = statusEnvelope();
  el('proxy-refresh').click();   // a good refresh restores the node list first
  await waitFor(() => reads().length === 3 && el('proxy-status').textContent.includes('已更新'),
    'the first good refresh reads the panel again');
  el('proxy-refresh').click();   // a repeated refresh reads once more, never a timer
  await waitFor(() => reads().length === 4 && rows().length === 3, 'a repeated refresh reads exactly once more');
  check('repeated refreshes never stack the title chrome or the preview dots',
    cardOf('🚀主组').querySelectorAll('.studio-group-arrow').length === 1
      && cardOf('🚀主组').querySelectorAll('.studio-group-type').length === 1
      && cardOf('🚀主组').querySelectorAll('.studio-group-preview').length === 1
      && dotsOf('🚀主组').length === 3 && titleOf('🚀主组').children.length === 5,
    cardOf('🚀主组').querySelectorAll('.studio-group-arrow').length + ' arrows, '
      + dotsOf('🚀主组').length + ' dots');
  check('the refreshed preview follows the fresh dictionary',
    dotsOf('🚀主组')[0].classList.contains('t-fast') && dotsOf('🚀主组')[1].classList.contains('t-fast')
      && dotsOf('🚀主组')[2].classList.contains('t-mid') && dotsOf('大组').length === 48
      && restOf('大组').textContent === '+12',
    dotsOf('🚀主组').map(d => d.className).join('|'));
  stateDelay = 25;
  [...cardOf('🚀主组').querySelectorAll('.studio-node-pick')].find(b => b.textContent === 'old*').click();
  await sleep(5);                       // the state check is still pending
  el('apps-tab').click();               // leave groups: gen++ invalidates the switch
  await sleep(60);
  check('the stale switch never PUT', puts().length === 1 && dict['🚀主组'].now === 'AI "x" / 新',
    puts().length + ' puts, now=' + dict['🚀主组'].now);
  check('leaving the page cleared every preview', dotsOf('🚀主组').length === 0
    && dotsOf('大组').length === 0 && dotsOf('超大组').length === 0 && !previewOf('🚀主组').hasAttribute('aria-label'),
    dotsOf('🚀主组').length + ' dots, ' + dotsOf('大组').length + ' dots');
  stateDelay = 0;
  el('groups-tab').click();             // coming back reads fresh again
  await waitFor(() => summary('🚀主组') === '3 个节点 · 当前 AI "x" / 新 99ms', 're-entering groups re-reads the panel');
  check('the re-entry read went through fetch', reads().length === 5, reads().length + ' reads');
  check('leaving the page had cleared the previews and re-entry restored them',
    dotsOf('🚀主组').length === 3 && dotsOf('🚀主组')[1].classList.contains('current') && dotsOf('边界组').length === 10,
    dotsOf('🚀主组').length + ' dots');

  // --- the header 组测速 button lifecycle: one authority, one batch ---
  {
    const btnOf = tag => cardOf(tag).querySelector('.studio-group-test');
    const batchGets = () => requests.filter(r => r[0] === 'GET' && r[1].includes('/group/') && r[1].includes('/delay'));
    const everyCard = [...document.querySelectorAll('article.studio-group')];
    const stack = cardOf('🚀主组').querySelector('.studio-group-buttons');
    check('every card carries exactly one 组测速 in the header stack above the edit toggle',
      everyCard.every(c => c.querySelectorAll('.studio-group-test').length === 1
        && c.querySelector('.studio-group-test').closest('.studio-group-buttons') !== null)
        && !!stack && stack.parentElement.classList.contains('studio-group-head')
        && !!(stack.querySelector('.studio-group-test').compareDocumentPosition(stack.querySelector('.studio-group-toggle')) & 4)
        && stack.querySelector('.studio-group-toggle').textContent === '编辑'
        && !cardOf('🚀主组').querySelector('.studio-node-tools .studio-group-test'),
      everyCard.length + ' cards');
    check('a disabled or memberless group keeps its 组测速 disabled',
      btnOf('备份组').disabled === true && btnOf('无匹配组').disabled === true && btnOf('🚀主组').disabled === false,
      btnOf('备份组').disabled + '/' + btnOf('无匹配组').disabled + '/' + btnOf('🚀主组').disabled);
    // expanding the accordion and opening the editor never fire a group test
    const batches0 = batchGets().length;
    cardOf('🚀主组').querySelector('.studio-group-title').click();
    cardOf('🚀主组').querySelector('.studio-group-toggle').click();
    await sleep(3);
    check('expanding and editing never fire the group test',
      batchGets().length === batches0 && btnOf('🚀主组').disabled === false && btnOf('🚀主组').textContent === '组测速',
      batchGets().length - batches0 + ' batches');
    cardOf('🚀主组').querySelector('.studio-group-toggle').click();
    cardOf('🚀主组').querySelector('.studio-group-title').click();
    check('the accordion is collapsed again and still offers the test',
      cardOf('🚀主组').querySelector('.studio-group-nodes').hidden === true && !btnOf('🚀主组').disabled,
      cardOf('🚀主组').querySelector('.studio-group-nodes').hidden + '');
    // the collapsed test runs exactly one batch, keeps the card collapsed and survives a repeat click
    batchDelay = 30;                        // hold the batch answer so the mid-run state is observable
    btnOf('大组').click();
    await sleep(6);
    check('mid-run the collapsed group test button is disabled and reads 测速中',
      btnOf('大组').disabled === true && btnOf('大组').textContent === '测速中'
        && cardOf('大组').querySelector('.studio-group-nodes').hidden === true,
      btnOf('大组').disabled + '/' + btnOf('大组').textContent);
    btnOf('大组').click();                   // a repeat click on the disabled control
    await waitFor(() => el('proxy-status').textContent.includes('0 个节点返回延迟，60 个失败或超时'),
      'the collapsed-group batch reports');
    check('rapid repeat clicks run exactly one batch',
      batchGets().length === batches0 + 1, batchGets().length - batches0 + ' batches');
    check('the completed run restores the label and the enabled state',
      btnOf('大组').disabled === false && btnOf('大组').textContent === '组测速'
        && cardOf('大组').querySelector('.studio-group-nodes').hidden === true,
      btnOf('大组').disabled + '/' + btnOf('大组').textContent);
    // leaving mid-run cancels; the button stays disabled until a fresh read restores it
    stateDelay = 25; batchDelay = 30;
    btnOf('🚀主组').click();
    await sleep(6);
    el('apps-tab').click();                 // leave mid-run: gen++ invalidates, the dictionary drops
    await sleep(90);                        // the cancelled run settles its in-flight hop now
    check('the cancelled run keeps the live button disabled while the dictionary is empty',
      cardOf('🚀主组').querySelector('.studio-group-test').disabled === true
        && cardOf('🚀主组').querySelector('.studio-group-test').textContent === '组测速',
      cardOf('🚀主组').querySelector('.studio-group-test').disabled + '/'
        + cardOf('🚀主组').querySelector('.studio-group-test').textContent);
    stateDelay = 0; batchDelay = 0;
    el('groups-tab').click();               // coming back reads fresh again
    await waitFor(() => !cardOf('🚀主组').querySelector('.studio-group-test').disabled,
      'the fresh read re-enables the header test button');
    check('the fresh read restored the operable state',
      btnOf('🚀主组').disabled === false && btnOf('🚀主组').textContent === '组测速',
      btnOf('🚀主组').disabled + '/' + btnOf('🚀主组').textContent);
  }

  // --- the split summary: count, current node and the colored delay are separate spans ---
  check('the selector summary splits count, current node and colored delay',
    sgParts('🚀主组').some(s => s.classList.contains('sg-count') && s.textContent === '3 个节点')
      && sgParts('🚀主组').some(s => s.classList.contains('sg-now') && s.textContent === '当前 AI "x" / 新')
      && sgParts('🚀主组').some(s => s.classList.contains('sg-delay') && s.textContent === '99ms' && s.classList.contains('fast')),
    sgParts('🚀主组').map(s => s.textContent).join('|'));
  check('the URLTest summary is still split and marked read-only',
    sgParts('🤖AI').some(s => s.classList.contains('sg-now') && s.textContent === '当前 old*')
      && sgParts('🤖AI').some(s => s.classList.contains('sg-delay') && s.classList.contains('fast'))
      && sgParts('🤖AI').some(s => s.classList.contains('sg-flag') && s.textContent === '只读'),
    summary('🤖AI'));

  // --- node cards: protocol chip, selection check, own delay test ---
  const nodeRowOf = name => [...cardOf('🚀主组').querySelectorAll('.studio-node')].find(r => r.dataset.name === name);
  cardOf('🚀主组').querySelector('.studio-group-title').click();   // open the group for its cards
  await waitFor(() => nodeRowOf('old*') && nodeRowOf('AI "x" / 新'), 'the selector group reopens its node cards');
  check('the current node carries the selection check next to its name',
    nodeRowOf('AI "x" / 新').querySelector('.studio-node-check')?.textContent === '✓'
      && nodeRowOf('AI "x" / 新').querySelector('.studio-node-check').closest('button') === null
      && nodeRowOf('AI "x" / 新').querySelector('.studio-node-pick').textContent === 'AI "x" / 新');
  check('a non-current node has no check',
    !nodeRowOf('old*').querySelector('.studio-node-check'));
  check('node cards abbreviate long protocols but keep the full type as title',
    nodeRowOf('old*').querySelector('.studio-node-protocol')?.textContent === 'SS'
      && nodeRowOf('old*').querySelector('.studio-node-protocol').title === 'Shadowsocks'
      && nodeRowOf('AI "x" / 新').querySelector('.studio-node-protocol')?.textContent === 'WG'
      && nodeRowOf('AI "x" / 新').querySelector('.studio-node-protocol').title === 'WireGuard');
  check('a node without a type degrades to no chip', !nodeRowOf('🈯斜杠/名称 🎉').querySelector('.studio-node-protocol'));
  check('each node card carries the single delay control with its live value',
    nodeRowOf('old*').querySelector('.studio-node-test').textContent === '193ms'
      && nodeRowOf('old*').querySelector('.studio-node-test').getAttribute('aria-label') === '重新测试延迟'
      && nodeRowOf('AI "x" / 新').querySelector('.studio-node-test').textContent === '99ms'
      && !nodeRowOf('old*').querySelector('.studio-node-meta'));

  // --- runtime diagnostics: collapsed next to the proxy bar, read on demand only ---
  const diag = el('studio-diag');
  const connBody = () => el('diag-connections').querySelector('.studio-diag-body')?.textContent || '';
  const connRows = () => [...el('diag-connections').querySelectorAll('.studio-diag-row')];
  const connReads = () => spans.filter(s => s[0] === 'GET' && s[1].endsWith('/connections'));
  check('the build injected the collapsed diagnostics panel next to the proxy bar',
    !!diag && !diag.open && el('proxy-refresh').closest('.proxy-bar').nextElementSibling === diag);
  check('the collapsed panel issued zero diagnostics reads',
    !spans.some(s => /\/(connections|rules|providers\/rules|providers\/proxies|version|configs)$/.test(s[1])),
    spans.length + ' spans so far');
  // --- A10: the header version line and the last hot-install record ---
  const meta = name => document.querySelector(`meta[name="${name}"]`)?.content || '';
  const expectedVersion = `WebUI ${meta('studio-version')}（${meta('studio-version-code')}）· 模块 ${meta('studio-version')}（${meta('studio-version-code')}）· 一致`;
  check('the header carries the version and last-install lines', !!el('diag-version') && !!el('diag-install'));
  check('the header version line reports the built version as matched before opening',
    el('diag-version').textContent === expectedVersion, el('diag-version').textContent);
  check('the collapsed panel read no hot-install record yet', hotCats.length === 0, hotCats.length + ' cats');
  const builtWhitelist = fs.readFileSync(path.join(webroot, 'whitelist.js'), 'utf8');
  check('the built whitelist carries the studio hot-install path and all three fixed records',
    builtWhitelist.includes("'/data/adb/sh_singbox_studio/runtime/hot-install.status'")
    && !builtWhitelist.includes('sh_singbox_test')
    && ['failed: previous version restored', 'ready: no reboot required; core not started', 'pending: awaiting module activation']
      .every(text => builtWhitelist.includes(text)));
  diag.querySelector('summary').click();   // expand: the one serial pass runs on demand
  await waitFor(() => el('diag-status').textContent.includes('诊断已更新'), 'the first open runs one diagnostics pass');
  check('opening the panel read the hot-install record once via the studio data path',
    hotCats.length === 1 && hotCats[0] === "/system/bin/cat '/data/adb/sh_singbox_studio/runtime/hot-install.status'",
    hotCats.join(' | '));
  check('the record maps to the fixed Chinese text',
    el('diag-install').textContent === '上次热安装完成：无需重启，安装时未启动核心。', el('diag-install').textContent);
  const first = spans.filter(s => s[0] === 'GET' && /\/(connections|rules|providers\/rules|providers\/proxies|version|configs)$/.test(s[1]));
  check('the pass reads each diagnostics endpoint exactly once', first.length === 6, first.length + ' reads');
  check('the pass runs in the fixed column order',
    [/\/connections$/, /\/rules$/, /\/providers\/rules$/, /\/providers\/proxies$/, /\/version$/, /\/configs$/]
      .every((pattern, i) => pattern.test(first[i]?.[1] || '')),
    first.map(s => s[1].split('/').slice(-2).join('/')).join(','));
  check('the pass is serial - no overlapping diagnostics requests', first.every((s, i) => i === 0 || s[2] >= first[i - 1][3]));
  check('the connections column shows the snapshot totals',
    connBody().includes('24 条连接') && connBody().includes('976.6 KB'), connBody().slice(0, 60));
  check('the rules column lists rule hits',
    (el('diag-rules').querySelector('.studio-diag-body')?.textContent || '').includes('domain: a.example.com → 🚀主组'));
  check('the rule-set column lists behavior and rule count',
    (el('diag-rulesets').querySelector('.studio-diag-body')?.textContent || '').includes('geoip · ipcidr · 100 条规则'));
  check('the node-source column lists provider and node count',
    (el('diag-providers').querySelector('.studio-diag-body')?.textContent || '').includes('p1 · HTTP · 4 个节点'));
  check('the core column shows version and running mode',
    (el('diag-core').querySelector('.studio-diag-body')?.textContent || '').includes('核心版本 1.11.0（Meta）')
      && (el('diag-core').querySelector('.studio-diag-body')?.textContent || '').includes('运行模式 rule'));
  check('a connection with missing fields degrades instead of breaking',
    connBody().includes('未知目标') && connBody().includes('未知链路'));  // a null metadata and empty chains never claim 直连

  // --- connections search: domain, IP, rule and chain ---
  const diagSearch = el('diag-search');
  diagSearch.value = 'a.example';
  diagSearch.dispatchEvent(new window.Event('input'));
  await waitFor(() => connRows().length === 1, 'search by domain filters the snapshot');
  diagSearch.value = '1.2.3.4';
  diagSearch.dispatchEvent(new window.Event('input'));
  await waitFor(() => connRows().length === 2, 'search by IP filters the snapshot');
  diagSearch.value = 'ip_cidr';
  diagSearch.dispatchEvent(new window.Event('input'));
  await waitFor(() => connRows().length === 1, 'search by rule filters the snapshot');
  diagSearch.value = 'old*';
  diagSearch.dispatchEvent(new window.Event('input'));
  await waitFor(() => connRows().length === 20, 'search by chain filters the snapshot');
  check('the chain search keeps the pagination at twenty rows',
    el('diag-connections').querySelector('.studio-diag-more')?.textContent === '显示更多（20/21）');
  diagSearch.value = '';
  diagSearch.dispatchEvent(new window.Event('input'));
  await waitFor(() => connRows().length === 20, 'clearing the search restores the snapshot');

  // --- exact group filter and 20-per-page pagination ---
  const diagGroup = el('diag-group');
  check('the group filter lists the page groups',
    [...diagGroup.options].some(o => o.value === '🚀主组') && [...diagGroup.options].some(o => o.value === '🤖AI'));
  check('the fixed direct outbound renders no standalone card while every other group stays',
    !cardOf('direct') && el('builtins').dataset.hiddenDirect === '1'
      && !!cardOf('🤖AI') && ['🚀主组', '备份组', '无匹配组', '边界组', '大组', '超大组'].every(tag => !!cardOf(tag)),
    el('builtins').dataset.hiddenDirect + ' flag');
  check('the diagnostics group filter keeps the hidden direct exactly once',
    [...diagGroup.options].filter(o => o.value === 'direct').length === 1,
    [...diagGroup.options].map(o => o.value).join(','));
  diagGroup.value = '🚀主组';
  diagGroup.dispatchEvent(new window.Event('change'));
  await waitFor(() => connRows().length === 20, 'the exact group filter narrows to its chains');
  check('the group filter matches exactly, never by substring',
    !connBody().includes('sub.example.io') && !connBody().includes('b.example.net'));
  diagGroup.value = '🤖AI';
  diagGroup.dispatchEvent(new window.Event('change'));
  await waitFor(() => connRows().length === 1, 'the other group keeps only its own chain');
  check('no pagination button is needed below twenty rows', !el('diag-connections').querySelector('.studio-diag-more'));
  diagGroup.value = '';
  diagGroup.dispatchEvent(new window.Event('change'));
  await waitFor(() => connRows().length === 20, 'the full snapshot pages at twenty rows');
  check('the more button reports the page size',
    el('diag-connections').querySelector('.studio-diag-more')?.textContent === '显示更多（20/24）');
  el('diag-connections').querySelector('.studio-diag-more').click();
  await waitFor(() => connRows().length === 24, 'showing more reveals every connection');

  // --- expandable detail: target, ports, traffic, duration, rule, reversed chains ---
  connRows()[0].querySelector('.studio-diag-rowhead').click();
  const detail = connRows()[0].querySelector('.studio-diag-detail');
  const detailText = detail?.textContent || '';
  check('the detail shows target, port, traffic, duration and the rule hit',
    detailText.includes('a.example.com') && detailText.includes('443')
      && detailText.includes('上行 / 下行') && detailText.includes('已持续') && detailText.includes('1 分')
      && detailText.includes('domain: a.example.com'), detailText.slice(0, 120));
  check('the detail shows the reversed chains copy',
    detailText.includes('old* → 🚀主组') && !detailText.includes('🚀主组 → old*'));
  check('the detail shows the connection id and a single disconnect button',
    detailText.includes(connId(1)) && detail.querySelectorAll('.studio-diag-close').length === 1);

  // --- disconnect: explicit double confirmation of one single UUID ---
  const closeBtn = detail.querySelector('.studio-diag-close');
  closeBtn.click();
  check('the first click only arms the confirmation', closeBtn.textContent === '确认断开' && dels().length === 0);
  closeBtn.click();
  // the status line is transient (the refresh rewrites it); wait for the durable outcome
  await waitFor(() => dels().length === 1 && connReads().length >= 2 && connBody().includes('23 条连接'),
    'the confirmed disconnect closes the connection');
  check('the disconnect deleted exactly one UUID',
    dels().length === 1 && dels()[0][1] === `http://127.0.0.1:${PANEL}/connections/${connId(1)}` && connList.length === 23,
    JSON.stringify(dels()));
  check('the disconnect refreshes the snapshot', connReads().length >= 2 && connBody().includes('23 条连接'));
  check('no bulk disconnect endpoint was ever called',
    !requests.some(r => r[0] === 'DELETE' && r[1].endsWith('/connections')));

  // --- a failed disconnect clears the armed state: one stray click never deletes ---
  // Wait for the refresh pass after the first disconnect to fully settle
  // (its final status is 诊断已更新), so no click below can land on a busy
  // panel and be silently ignored by the busy guard.
  await waitFor(() => el('diag-status').textContent.includes('诊断已更新'), 'the first disconnect refresh finishes');
  const delsBeforeFail = dels().length;      // 1 so far
  failNextDelete = true;
  connRows().find(row => row.textContent.includes('sub.example.io')).querySelector('.studio-diag-rowhead').click();
  const failBtn = connRows().find(row => row.textContent.includes('sub.example.io')).querySelector('.studio-diag-close');
  failBtn.click();                           // arm
  check('the failure path still needs two clicks', failBtn.textContent === '确认断开' && dels().length === delsBeforeFail);
  failBtn.click();                           // confirm -> the DELETE fails with 503
  await waitFor(() => el('diag-status').textContent.includes('断开失败'), 'a failed disconnect shows the fixed error');
  check('the failed delete still shows only the fixed Chinese error, never raw text',
    el('diag-status').textContent === '断开失败，请重试。' && !el('diag-status').textContent.includes('HTTP')
      && !el('diag-status').textContent.includes('{'), el('diag-status').textContent);
  check('the failed connection stays in the snapshot', connBody().includes('sub.example.io'));
  failBtn.click();                           // after the failure: one click only re-arms
  check('after a failed disconnect one click never deletes again',
    dels().length === delsBeforeFail + 1 && failBtn.textContent === '确认断开',
    dels().length + ' deletes, ' + failBtn.textContent);
  failNextDelete = false;
  failBtn.click();                           // the second click after the failure closes it
  await waitFor(() => dels().length === delsBeforeFail + 2 && !connBody().includes('sub.example.io'),
    'the re-armed confirmed disconnect closes the connection');
  const liveConns = connList.length;         // 22: everything below counts from here

  // --- no background polling ---
  // First wait until the disconnect refresh pass has fully finished (its
  // status line settles on 诊断已更新), so the next refresh click can never
  // land while a pass is still busy and get ignored by the busy guard.
  await waitFor(() => el('diag-status').textContent.includes('诊断已更新'), 'the disconnect refresh finishes');
  const pollBaseline = connReads().length;
  await sleep(150);
  check('nothing polls in the background', connReads().length === pollBaseline, connReads().length + ' reads');

  // --- a failed inspect column degrades to the fixed error, never raw JSON ---
  const readsBeforeFailRules = connReads().length;
  failNextRules = true;
  el('diag-refresh').click();
  check('the controls lock while the failing pass runs',
    el('diag-search').disabled === true && el('diag-group').disabled === true);
  await waitFor(() => !el('diag-search').disabled && !el('diag-group').disabled, 'the failing pass finishes');
  check('the manual refresh re-ran the pass', connReads().length === readsBeforeFailRules + 1,
    connReads().length + ' reads, status: ' + el('diag-status').textContent);
  const rulesText = el('diag-rules').querySelector('.studio-diag-body').textContent;
  check('a failed rules read shows the fixed Chinese error only',
    rulesText.includes('读取失败，请点击刷新重试。') && !rulesText.includes('HTTP')
      && !rulesText.includes('Unexpected') && !rulesText.includes('{'), rulesText.slice(0, 60));
  check('the other sections still render after a failed column',
    connBody().includes(liveConns + ' 条连接') && (el('diag-core').querySelector('.studio-diag-body')?.textContent || '').includes('运行模式 rule'));
  check('the filter controls stay enabled between passes',
    !el('diag-search').disabled && !el('diag-group').disabled);

  // --- busy passes disable the filter controls; zero memory hides the line ---
  connMemory = 0;
  const readsBeforeMemory = connReads().length;
  el('diag-refresh').click();
  check('the search and group controls lock while a pass runs',
    el('diag-search').disabled === true && el('diag-group').disabled === true);
  await waitFor(() => !el('diag-search').disabled && !el('diag-group').disabled, 'the refresh pass completes');
  check('the refresh pass re-read the snapshot', connReads().length === readsBeforeMemory + 1);
  check('every open or manual refresh read the hot-install record exactly once each',
    hotCats.length === 3, hotCats.length + ' cats');
  check('a zero or missing memory hides the memory line',
    !connBody().includes('内存') && connBody().includes(liveConns + ' 条连接'), connBody().slice(0, 50));
  check('the filter controls unlock after the pass',
    !el('diag-search').disabled && !el('diag-group').disabled);

  // --- collapsing mid-pass: the pending pass never blocks the next open ---
  const readsBeforeMidCollapse = connReads().length;
  el('diag-refresh').click();                 // a new pass starts
  diag.querySelector('summary').click();      // collapse mid-flight: gen++ invalidates it
  diag.querySelector('summary').click();      // reopen at once: busy still blocks a new read
  await waitFor(() => !el('diag-search').disabled && el('diag-status').textContent.includes('诊断已更新'),
    'the invalidated pass recovers and reloads');
  check('the reopened panel ran exactly one recovery pass',
    connReads().length === readsBeforeMidCollapse + 1, connReads().length + ' reads');
  check('the recovery pass reports completion',
    el('diag-status').textContent.includes('诊断已更新'), el('diag-status').textContent);
  check('the recovery pass restored the snapshot and unlocked the controls',
    connBody().includes(liveConns + ' 条连接') && !el('diag-search').disabled && !el('diag-group').disabled);

  // --- collapsing clears the snapshot; re-expanding reads a fresh pass ---
  const readsBeforeCollapse = connReads().length;
  diag.querySelector('summary').click();   // collapse
  await waitFor(() => connBody() === '' || !connBody().includes('a.example.com'), 'collapsing clears the snapshot');
  check('collapse clears the status line and every section',
    el('diag-status').textContent === ''
      && ![...document.querySelectorAll('.studio-diag-body')].some(b => b.textContent.includes('a.example.com')),
    connBody().slice(0, 40));
  diag.querySelector('summary').click();   // expand again
  await waitFor(() => el('diag-status').textContent.includes('诊断已更新'), 're-expanding reads a fresh pass');
  check('the fresh pass re-read every endpoint', connReads().length === readsBeforeCollapse + 1);

  // --- a stale confirmed disconnect never deletes after leaving the page ---
  const delsBeforeStale = dels().length;
  const staleRow = connRows().find(row => row.textContent.includes('b.example.net'));
  staleRow.querySelector('.studio-diag-rowhead').click();
  const staleClose = connRows().find(row => row.textContent.includes('b.example.net')).querySelector('.studio-diag-close');
  staleClose.click();
  stateDelay = 25;                      // the state callback is still pending now
  staleClose.click();
  await sleep(5);
  el('apps-tab').click();               // leave groups: gen++ invalidates the disconnect
  await sleep(80);
  check('the stale disconnect never deletes', dels().length === delsBeforeStale && connList.length === liveConns,
    dels().length + ' deletes, ' + connList.length + ' connections');
  check('leaving the page cleared the snapshot from the DOM', !connBody().includes('a.example.com'));
  stateDelay = 0;
  el('groups-tab').click();             // coming back reloads the open panel
  await waitFor(() => el('diag-status').textContent.includes('诊断已更新'), 'returning to groups reloads the panel');
  check('the reload restored the snapshot', connBody().includes(liveConns + ' 条连接'));
  const catsAfterReturn = hotCats.length;
  await sleep(150);
  check('the hot-install record is never polled in the background', hotCats.length === catsAfterReturn,
    catsAfterReturn + ' manual reads so far');

  // --- a dirty groups draft invalidates the panel too ---
  const g1card = cardOf('🚀主组');
  g1card.querySelector('.studio-group-toggle').click();
  [...g1card.querySelectorAll('.studio-group-body .actions button')].find(b => b.textContent === '编辑配置').click();
  const include = document.getElementById('include');
  include.value = '东京\n备用';
  document.getElementById('accept').click();
  await waitFor(() => !el('groups-dirty').hidden, 'the groups draft is dirty');
  await waitFor(() => !connBody().includes('a.example.com'), 'a dirty draft clears the diagnostics panel');
  check('the dirty state cleared the status line', el('diag-status').textContent === '');

  check('the resize observer holds only live previews', roInstances.length === 1
    && [...roInstances[0].targets].every(t => t.isConnected) && roInstances[0].targets.size >= 3,
    roInstances[0].targets.size + ' observed');

  // --- R16f: a real directory refresh never clobbers the dirty draft ---
  // The wrapper around window.createSubscriptions recorded whitelist.js's
  // own refreshCatalog (the 4th argument): calling it re-reads the policy
  // catalog through the real exec path and hands it to
  // studio.directoryChanged - exactly what a subscriptions edit does.
  // The refreshed directory keeps p1 and adds a duplicate tag pair, a
  // disabled tag, a slash tag, an empty tag and the new available p2:
  // StudioGroupSources must disable every unusable entry without ever
  // checking it, while both editors keep their drafts - the custom group
  // keeps its two keyword lines and exactly p1, the builtin keeps
  // 全部来源 with p1 and p2 checked.
  check('the wrapper captured the real directory refresh callback',
    typeof capturedCatalogRefresh === 'function', typeof capturedCatalogRefresh);
  catalogProviders.push(
    {tag: 'p重复', enabled: true},   // a duplicate tag: both entries must disable and stay unchecked
    {tag: 'p重复', enabled: true},
    {tag: 'p禁用', enabled: false},  // explicitly disabled
    {tag: 'p/斜杠', enabled: true},  // a slash inside the tag
    {tag: '', enabled: true},        // the empty string
    {tag: 'p2', enabled: true},      // the new available provider
  );
  await capturedCatalogRefresh();
  check('the catalog refresh kept the groups draft dirty', !el('groups-dirty').hidden);
  const chipRows = () => [...document.querySelectorAll('#fields .chips label')]
    .map(l => ({text: l.querySelector('span').textContent, box: l.querySelector('input')}));
  const openEditor = tag => {
    const card = cardOf(tag);
    if (card.querySelector('.studio-group-body').hidden)
      card.querySelector('.studio-group-toggle').click();
    [...card.querySelectorAll('.studio-group-body .actions button')]
      .find(b => b.textContent === '编辑配置').click();
  };
  openEditor('🚀主组');
  check('the custom editor kept the two-line keyword draft through the refresh',
    el('editor').open && el('entry-name').value === '🚀主组' && el('include').value === '东京\n备用',
    el('entry-name')?.value + ' / ' + JSON.stringify(el('include')?.value));
  const customChips = chipRows();
  check('the refreshed directory lists all seven provider entries in order',
    customChips.length === 7 && customChips.map(c => c.text).join(',')
      === 'p1,p重复 · 不可用,p重复 · 不可用,p禁用 · 不可用,p/斜杠 · 不可用, · 不可用,p2',
    customChips.map(c => c.text).join(','));
  check('the custom draft still checks exactly p1',
    customChips.filter(c => c.box.checked).length === 1
      && customChips.find(c => c.text === 'p1').box.checked === true
      && customChips.find(c => c.text === 'p2').box.disabled === false
      && customChips.find(c => c.text === 'p2').box.checked === false,
    customChips.map(c => (c.box.checked ? '[x]' : '[ ]') + c.text).join(' '));
  check('every unusable provider stays disabled and unchecked in the custom editor',
    customChips.filter(c => c.text.endsWith(' · 不可用')).length === 5
      && customChips.filter(c => c.text.endsWith(' · 不可用')).every(c => c.box.disabled && !c.box.checked),
    customChips.map(c => (c.box.disabled ? 'D' : '-') + c.text).join(' '));
  el('cancel').click();
  openEditor('🤖AI');
  check('the builtin editor kept 全部来源 on',
    el('editor').open && el('editor-title').textContent === '编辑内置策略组 · 🤖AI'
      && document.getElementById('all-sources').checked === true
      && document.querySelector('#fields .chips').hidden === true,
    el('editor-title')?.textContent);
  const builtinChips = chipRows();
  check('the builtin checks the whole available directory: p1 and p2',
    builtinChips.filter(c => c.box.checked).length === 2
      && builtinChips.find(c => c.text === 'p1').box.checked === true
      && builtinChips.find(c => c.text === 'p2').box.checked === true,
    builtinChips.map(c => (c.box.checked ? '[x]' : '[ ]') + c.text).join(' '));
  check('every unusable provider stays disabled and unchecked in the builtin editor',
    builtinChips.filter(c => c.text.endsWith(' · 不可用')).length === 5
      && builtinChips.filter(c => c.text.endsWith(' · 不可用')).every(c => c.box.disabled && !c.box.checked),
    builtinChips.map(c => (c.box.disabled ? 'D' : '-') + c.text).join(' '));
  el('cancel').click();

  // --- R16f: a dirty draft plus an illegal gate answer: the refresh fails ---
  // With the dirty draft pending, proxy-refresh still goes through the
  // gate: a broken status answer must fail there - the fixed notice, no
  // panel request, no leak of the sentinel it carried - and the dirty
  // draft must survive untouched for a later edit.
  const DIRTY_SENTINEL = 'R16F-SECRET-9e2b-panel-token';
  const requestsBeforeDirtyRefresh = requests.length;
  const gateBeforeDirtyRefresh = gateCalls.length;
  stateAnswer = '{"schema":1,"ok":true,"code":"service.status","data":{"service":"on","hasSecret":true,"secret":"'
    + DIRTY_SENTINEL + '"';
  el('proxy-refresh').click();                    // truncated JSON carrying a secret, dirty draft pending
  await waitFor(() => el('proxy-status').textContent === '服务状态读取失败，请稍后重试。',
    'the dirty refresh still fails through the gate with the fixed notice');
  check('the dirty failed refresh leaks neither the sentinel nor any raw text',
    !el('proxy-status').textContent.includes(DIRTY_SENTINEL) && !el('proxy-status').textContent.includes('{')
      && !el('proxy-status').textContent.includes('schema'),
    el('proxy-status').textContent);
  check('the failed gate read issued no panel request at all',
    requests.length === requestsBeforeDirtyRefresh,
    (requests.length - requestsBeforeDirtyRefresh) + ' requests');
  check('the dirty refresh still went through the gate command first',
    gateCalls.length === gateBeforeDirtyRefresh + 1 && gateCalls.every(c => c === STATUS_CMD),
    (gateCalls.length - gateBeforeDirtyRefresh) + ' gate reads');
  stateAnswer = statusEnvelope();                 // restore the good answer
  openEditor('🚀主组');
  check('the editor still opens with the untouched draft after the failed dirty refresh',
    el('editor').open && el('entry-name').value === '🚀主组' && el('include').value === '东京\n备用',
    el('entry-name')?.value + ' / ' + JSON.stringify(el('include')?.value));
  el('cancel').click();
  check('the failed dirty refresh never cleared the dirty flag', !el('editor').open && !el('groups-dirty').hidden);

  // --- R16j: a pending network draft never rides the groups save ---
  // The groups draft (include 东京+备用) stays dirty while the network
  // strategy select dirties the network draft too. Back on groups,
  // groups-save must run exactly one check then one save on the custom
  // target, both carrying the same original revision and the same
  // groups-only candidate (东京+备用 kept, no network field riding along),
  // clear only the groups dirty flag, and leave the network draft saveable.
  el('settings-tab').click(); el('network-tab').click();
  const strategy = el('network-strategy');
  strategy.value = 'prefer_ipv4';
  strategy.dispatchEvent(new window.Event('change'));
  check('the strategy change dirtied the network draft beside the group draft',
    strategy.value === 'prefer_ipv4' && !el('network-save').disabled && !el('groups-dirty').hidden
      && !el('network-dirty').hidden && el('rules-dirty').hidden,
    strategy.value + ' / save ' + el('network-save').disabled);
  el('groups-tab').click();
  el('groups-save').click();
  await waitFor(() => el('message').textContent.includes('分组已保存'), 'the groups save completes');
  check('the save ran exactly one check then one save on the custom target',
    policyOps.join(',') === 'check,save'
      && policyChecks.length === 1 && policySaves.length === 1
      && policyChecks[0].target === 'custom' && policySaves[0].target === 'custom',
    policyOps.join(',') + ' | ' + policyChecks.length + ' checks, ' + policySaves.length + ' saves, '
      + [policyChecks[0]?.target, policySaves[0]?.target].join('/'));
  check('the check and the save carried the same original revision and candidate',
    policyChecks.length === 1 && policySaves.length === 1
      && policyChecks[0].request.revision === revision && policySaves[0].request.revision === revision
      && JSON.stringify(policyChecks[0].request.policy) === JSON.stringify(policySaves[0].request.policy),
    JSON.stringify([policyChecks[0]?.request.revision, policySaves[0]?.request.revision]));
  const savedMain = policySaves[0]?.request.policy.groups.find(g => g.name === '🚀主组');
  check('the candidate kept the custom draft - 东京+备用 - and never the network',
    !!savedMain && savedMain.filter.include.join(',') === '东京,备用'
      && policySaves[0].request.policy.network === undefined
      && policySaves[0].request.policy.rules.length === 0
      && policySaves[0].request.policy.apps.length === 0,
    JSON.stringify(savedMain?.filter?.include) + ' / network '
      + (policySaves[0]?.request.policy.network ? 'present' : 'absent'));
  check('the groups save cleared the groups dirty flag and kept the network draft saveable',
    el('groups-dirty').hidden && el('network-strategy').value === 'prefer_ipv4' && !el('network-save').disabled,
    el('groups-dirty').hidden + ' / ' + el('network-strategy').value + ' / save ' + el('network-save').disabled);

  // --- R16j: a fresh group edit checks only, against the saved revision ---
  openEditor('🚀主组');
  el('include').value = '东京\n备用\n追加';
  el('accept').click();
  await waitFor(() => !el('groups-dirty').hidden, 'the re-edit dirties the groups draft again');
  el('groups-check').click();
  await waitFor(() => el('message').textContent.includes('分组通过核心检查'), 'the check-only round reports its result');
  check('the re-check ran only a check, against the saved revision',
    policyOps.join(',') === 'check,save,check' && policyChecks.length === 2 && policySaves.length === 1
      && policyChecks[1].target === 'custom' && policyChecks[1].request.revision === 'b'.repeat(64),
    policyOps.join(',') + ' | ' + policyChecks.length + ' checks, ' + policySaves.length + ' saves, rev '
      + (policyChecks[1]?.request.revision || 'none').slice(0, 8) + '…');
  const recheckedMain = policyChecks[1]?.request.policy.groups.find(g => g.name === '🚀主组');
  check('the re-check candidate carried the newest group draft and wrote nothing',
    !!recheckedMain && recheckedMain.filter.include.join(',') === '东京,备用,追加'
      && !el('groups-dirty').hidden,
    JSON.stringify(recheckedMain?.filter?.include));

  // --- R16y: the real subscriptions page drives the web-mode group binding ---
  // With the dirty three-line groups draft (东京+备用+追加) and the pending
  // prefer_ipv4 network draft, the subscriptions tab runs the real page: the
  // fake web directory (p1, p2 and the plain group 普通组 - the built page's
  // studioSelectors pass keeps 🚀proxy/🤖AI on the groups page) renders
  // through the real createSubscriptions, its sub-groups binding editor
  // saves 指定来源 with only p2 through the page's own controls, and the
  // round trip must stay on the page's own lanes - exactly one bind, then
  // exactly one custom catalog read, no extra policy save - while the group
  // editor keeps the dirty draft (three keyword lines, still exactly p1,
  // the fresh p3 available but unchecked) and the network draft stays
  // saveable.
  const bindsBefore = subBinds.length, catalogsBefore = policyCatalogs.length, savesBefore = policySaves.length;
  el('subscriptions-tab').click();
  await waitFor(() => !el('sub-bindings').hidden, 'the web mode shows the group bindings');
  const groupSums = () => [...document.querySelectorAll('#sub-groups > details summary')].map(s => s.textContent);
  check('the binding list keeps only the plain group, 🚀proxy and 🤖AI stay on the groups page',
    groupSums().join(',') === '普通组 · 全部来源', groupSums().join(','));
  const bindBox = document.querySelector('#sub-groups > details');
  const bindMode = bindBox.querySelector('select');
  bindMode.selectedIndex = 1;                     // 指定来源
  bindMode.dispatchEvent(new window.Event('change'));
  const bindChecks = [...bindBox.querySelectorAll('.chips input')];
  bindChecks[0].checked = false;                  // only p2 stays checked
  bindChecks[0].dispatchEvent(new window.Event('change'));
  check('the binding editor offers the two web sources with p2 alone checked',
    bindChecks.length === 2 && !bindBox.querySelector('.chips').hidden && bindChecks[1].checked,
    bindChecks.map(c => (c.checked ? '[x]' : '[ ]')).join(' '));
  bindBox.querySelector('button.primary').click();
  await waitFor(() => el('sub-message').textContent.includes('已保存分组来源'), 'the page confirms the binding save');
  check('the bind ran exactly once and decoded the exact payload',
    subBinds.length === bindsBefore + 1 && subBinds[bindsBefore].revision === revision
      && subBinds[bindsBefore].tag === '普通组'
      && JSON.stringify(subBinds[bindsBefore].sources) === JSON.stringify(['p2']),
    JSON.stringify(subBinds));
  check('the bind was followed by exactly one custom catalog read and no extra policy save',
    policyCatalogs.length === catalogsBefore + 1 && policyCatalogs[catalogsBefore].target === 'custom'
      && subBinds[bindsBefore].at < policyCatalogs[catalogsBefore].at
      && policySaves.length === savesBefore && policyOps.join(',') === 'check,save,check',
    policyCatalogs.map(c => c.target + '@' + c.at).join(' | ') + ' / ' + policyOps.join(','));
  check('the bind answer re-rendered the binding with its one specified source',
    groupSums().join(',') === '普通组 · 指定来源 1', groupSums().join(','));
  el('groups-tab').click();
  await waitFor(() => summary('🚀主组') === '3 个节点 · 当前 AI "x" / 新 99ms', 'returning to groups re-renders the cards');
  check('the subscription edit never cleared the groups draft', !el('groups-dirty').hidden);
  openEditor('🚀主组');
  check('the reopened main group editor kept the three-line keyword draft',
    el('editor').open && el('entry-name').value === '🚀主组' && el('include').value === '东京\n备用\n追加',
    el('entry-name')?.value + ' / ' + JSON.stringify(el('include')?.value));
  const r16yChips = chipRows();
  const chipOf = tag => r16yChips.find(c => c.text === tag);
  check('the refreshed directory offers p3 available and unchecked while the draft still checks exactly p1',
    r16yChips.length === 8 && !!chipOf('p3') && chipOf('p3').box.disabled === false
      && chipOf('p3').box.checked === false && r16yChips.filter(c => c.box.checked).length === 1
      && chipOf('p1').box.checked === true,
    r16yChips.map(c => (c.box.checked ? '[x]' : c.box.disabled ? 'D' : '[ ]') + c.text).join(' '));
  el('cancel').click();
  check('the network draft kept prefer_ipv4 saveable and the groups draft dirty',
    !el('editor').open && el('network-strategy').value === 'prefer_ipv4' && !el('network-save').disabled
      && !el('groups-dirty').hidden,
    el('network-strategy').value + ' / save ' + el('network-save').disabled + ' / dirty ' + el('groups-dirty').hidden);

  // --- R16x: the packaged subscription-update actuator answers through its
  // own injected lanes - the real window.StudioSubscriptionUpdate.create from
  // the built subscriptions.js rides with an independent fake request and a
  // fixed valid current: the exact backend die text passes verbatim with the
  // log hint, a leaked backend URL collapses to the packaged fixed text (the
  // studio-copy pass replaced 重读 with 重新读取), and nothing ever touches
  // the network or the page bridge.
  check('the packaged page exposes the real subscription update actuator',
    typeof window.StudioSubscriptionUpdate?.create === 'function',
    typeof window.StudioSubscriptionUpdate?.create);
  {
    const actuatorCalls = [];
    let settle = null;
    const fakeRequest = (op, payload, timeout) => new Promise((resolve, reject) => {
      actuatorCalls.push([op, payload, timeout]);
      settle = reject;
    });
    const fixedCurrent = () => ({ target: 'custom', blocked: false });
    const actuator = window.StudioSubscriptionUpdate.create(fakeRequest, fixedCurrent);
    const requestsBeforeActuator = requests.length;
    const realExec = window.ksu.exec;
    let bridgeCalls = 0;
    window.ksu.exec = function (command, options, callback) {
      bridgeCalls++;
      return realExec.call(window.ksu, command, options, callback);
    };
    try {
      const started = actuator.start('远程 1');
      check('the actuator issued exactly one fixed literal request call',
        actuatorCalls.length === 1 && actuatorCalls[0][0] === 'update'
          && actuatorCalls[0].length === 3 && actuatorCalls[0][2] === 30000
          && JSON.stringify(actuatorCalls[0][1]) === JSON.stringify({ tag: '远程 1' }),
        JSON.stringify(actuatorCalls));
      settle(new Error('请先启动 Studio 并应用配置。'));
      const startedResult = await started;
      check('the exact studio die text returns kind error with the original text plus the log hint',
        startedResult.kind === 'error' && Object.isFrozen(startedResult)
          && startedResult.message === '请先启动 Studio 并应用配置。 · 可到「日志」页查看已记录的失败。',
        startedResult.kind + ' :: ' + startedResult.message);
      const retry = actuator.start('远程 1');
      settle(new Error('更新失败：https://secret.invalid'));
      const retryResult = await retry;
      check('a leaked backend URL collapses strictly to the packaged fixed text',
        retryResult.kind === 'error'
          && retryResult.message === '更新失败，请重新读取配置。 · 可到「日志」页查看已记录的失败。'
          && !retryResult.message.includes('secret') && !retryResult.message.includes('http'),
        retryResult.kind + ' :: ' + retryResult.message);
      check('the actuator never touched the network or the page bridge',
        requests.length === requestsBeforeActuator && bridgeCalls === 0,
        (requests.length - requestsBeforeActuator) + ' fetches, ' + bridgeCalls + ' bridge calls');
    } finally {
      window.ksu.exec = realExec;
    }
  }

  await Promise.race([window.happyDOM.close().catch(() => {}), sleep(3000)]);
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });

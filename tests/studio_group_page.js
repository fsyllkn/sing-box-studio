// Real-build integration check for the groups-page runtime picker, launched
// by tests/test_studio_group_page.py. The webroot comes from the release
// archive (the actual build output, not a source re-concat): the built
// whitelist.js carries the wiring, the built studio.js carries the proxies
// layer plus the picker, index.html carries the proxy bar. A mocked ksu
// bridge answers service-control state and a mocked fetch serves the panel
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
  'old*': {name: 'old*', history: [{time: 1, delay: 400}]},
  'AI "x" / 新': {name: 'AI "x" / 新', history: [{time: 1, delay: 99}]},
  '🈯斜杠/名称 🎉': {name: '🈯斜杠/名称 🎉', history: []},
  'Policy Studio · 阻断': {name: 'Policy Studio · 阻断', history: []},
  'Compatible': {type: 'Direct', name: 'Compatible', history: []},
  '无匹配组': {type: 'Selector', now: 'Compatible', all: ['Compatible']},
  '🤖AI': {type: 'URLTest', now: 'old*', all: ['old*', 'AI "x" / 新']},
  'direct': {type: 'Direct'},
};
const revision = 'a'.repeat(64);
const requests = [];   // [method, url, body] - every panel call, for the PUT audit
const puts = () => requests.filter(r => r[0] === 'PUT');
const reads = () => requests.filter(r => r[1] === `http://127.0.0.1:${PANEL}/proxies`);
let stateAnswer = `on running 28 15 10 0 panel=${PANEL}\n`;
let stateDelay = 0;    // >0 delays the ksu state callback - for the stale-callback case

const window = new Window({ url: 'http://127.0.0.1:1/', settings: {
  disableJavaScriptFileLoading: true, disableCSSFileLoading: true,
  enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
const document = window.document;
const html = fs.readFileSync(path.join(webroot, 'index.html'), 'utf8');
document.body.innerHTML = html.split('<body>')[1].split('</body>')[0];
const pm = {
  listPackages() { return JSON.stringify(['com.example.keep']); },
  getPackagesInfo(names) { return JSON.stringify(JSON.parse(names).map(n => ({packageName: n, appLabel: n, isSystem: false, userId: 0}))); },
};
window.ksu = {
  exec(command, options, callback) {
    let errno = 0, output = '', error = '';
    if (command.includes('service-control.sh')) {
      const op = command.split("'").at(-2);
      if (op === 'state') {
        if (stateDelay) { setTimeout(() => window[callback](0, stateAnswer, ''), stateDelay); return; }
        output = stateAnswer;
      } else { errno = 1; error = 'service op not mocked'; }
    } else if (command.includes('shared-settings.sh')) output = JSON.stringify({revision, enabled: false});
    else if (command.includes('home-settings.sh')) output = JSON.stringify({revision, settings: {version: 2, enabled: false, routes: []}, outbounds: ['direct']});
    else if (command.includes('subscriptions.sh')) output = JSON.stringify({revision, templateType: 'builtin', mode: 'web', primary: [], items: []});
    else if (command.includes('studio-link.sh')) output = JSON.stringify({revision: 'c'.repeat(64), main: '🚀主代理', ai: '🤖AI', canSync: true, canRestore: false, linked: false});
    else if (command.includes('studio-traffic.sh')) { errno = 1; error = 'no secret is set: the bridge must stay unused'; }
    else if (command.includes('app-routes.sh')) output = JSON.stringify({template: {rules: []}, state: 'unavailable'});
    else if (command.includes('app-whitelist.sh')) output = 'com.example.keep\n';
    else if (command.includes('policy-settings.sh')) {
      output = command.includes("'catalog'")
        ? JSON.stringify({providers: [{tag: 'p1', enabled: true}],
          groups: [{tag: '🤖AI', type: 'selector', sources: 'all'}, {tag: 'direct', type: 'direct', sources: []}],
          builtins: [{tag: '🤖AI', mode: 'keyword', sources: 'all', include: [], exclude: ['HK'], ignore_case: true, interrupt_exist_connections: true}],
          ruleSets: []})
        : JSON.stringify({revision, packages: [], policy: {version: 1, enabled: true, apps: [], rules: [], groups: [
          {id: 'g1', type: 'selector', name: '🚀主组', enabled: true, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['东京'], exclude: []}},
          {id: 'g2', type: 'selector', name: '备份组', enabled: false, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['备用'], exclude: []}},
          {id: 'g3', type: 'selector', name: '无匹配组', enabled: true, sources: ['p1'], interrupt_exist_connections: true, filter: {mode: 'keyword', match: 'any', ignore_case: true, include: ['不存在的关键词'], exclude: []}}]}});
    } else { errno = 1; error = 'unexpected: ' + command; }
    queueMicrotask(() => window[callback](errno, output, error));
  },
  pm: () => pm,
};
window.fetch = (url, init = {}) => {
  const method = (init.method || 'GET').toUpperCase();
  requests.push([method, String(url), init.body || null]);
  if (method === 'PUT') {
    const tag = decodeURIComponent(String(url).split('/proxies/')[1] || '');
    dict[tag].now = JSON.parse(init.body).name;   // the core applies the switch
    return Promise.resolve({ok: true, status: 204, json: async () => null});
  }
  if (String(url).endsWith('/proxies')) return Promise.resolve({ok: true, status: 200, json: async () => ({proxies: dict})});
  if (String(url).includes('/group/')) return Promise.resolve({ok: true, status: 200, json: async () => ({'old*': 111, '🈯斜杠/名称 🎉': 222})});
  if (String(url).includes('/delay?')) {
    const name = decodeURIComponent(String(url).split('/proxies/')[1].split('/delay')[0]);
    return name === 'old*' ? Promise.resolve({ok: true, status: 200, json: async () => ({delay: 87})})
      : Promise.resolve({ok: false, status: 503, json: async () => ({message: 'delay test failed'})});
  }
  return Promise.resolve({ok: false, status: 404, json: async () => ({})});
};
window.WebSocket = class {  // no live core: the traffic widget fails fast, bounded
  constructor() { setTimeout(() => { this.onerror?.({}); this.onclose?.({code: 1006}); }, 5); }
  send() {} close() { this.onclose?.({code: 1000}); }
};
window.studioPresets = [];
window.confirm = () => true;

(async () => {
  for (const [, src] of html.matchAll(/<script defer src="([^"]+)"/g))
    window.eval(fs.readFileSync(path.join(webroot, src), 'utf8'));
  const el = id => document.getElementById(id);
  const cardOf = tag => [...document.querySelectorAll('article')].find(c => c.dataset.tag === tag) || null;
  const summary = tag => cardOf(tag)?.querySelector('.studio-group-summary')?.textContent;
  const holder = tag => cardOf(tag)?.querySelector('.studio-group-nodes');
  const rows = () => [...cardOf('🚀主组')?.querySelectorAll('.studio-node') || []].map(r => r.dataset.name);

  check('build injected the proxy bar into the groups panel', !!el('proxy-refresh') && !!el('proxy-status'));
  await waitFor(() => el('groups-count').textContent.includes('3 个自定义分组'), 'page booted and the policy loaded');

  // --- package DOM order: the nav swaps groups ahead of apps; builtins sit above the custom list ---
  const navOrder = [...document.querySelectorAll('nav button')].map(b => b.id).join(',');
  check('the nav order is overview, groups, rules, apps, subscriptions, logs',
    navOrder === 'overview-tab,groups-tab,rules-tab,apps-tab,subscriptions-tab,logs-tab', navOrder);
  const panel = el('groups-panel');
  const before = (a, b) => !!(a.compareDocumentPosition(b) & 4) && !(b.compareDocumentPosition(a) & 4);
  const seq = ['proxy-refresh', 'builtins', 'add-group', 'groups', 'preview', 'groups-save'].map(el);
  check('the groups page runs notice, builtins, custom toolbar, groups, preview, then savebar',
    seq.every(node => panel.contains(node)) && seq.every((node, i) => i === 0 || before(seq[i - 1], node)),
    seq.map(node => node.id).join(','));
  const builtinTitle = [...panel.querySelectorAll('h2')].find(h => h.textContent.includes('内置策略组'));
  check('the read-only built-in title heads the builtins block',
    !!builtinTitle && before(builtinTitle, el('builtins')) && before(builtinTitle, el('add-group')));

  // --- entering groups auto-reads once; the edit collapse still works ---
  el('groups-tab').click();
  await waitFor(() => summary('🚀主组') === '3 个节点 · 当前 old* 400ms', 'page entry auto-reads the panel once');
  check('only one proxies read so far (no timer)', reads().length === 1, reads().length + ' reads');
  check('the root bridge stayed unused without a secret', !requests.some(r => r[1].includes('studio-proxies.sh')));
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

  // --- delay tests never write ---
  const oldRow = () => cardOf('🚀主组').querySelector('.studio-node[data-name="old*"]');
  oldRow().querySelector('.studio-node-test').click();
  await waitFor(() => oldRow().querySelector('.studio-node-meta').textContent === '87ms', 'a single-node test shows its delay');
  cardOf('🚀主组').querySelector('.studio-group-test').click();
  await waitFor(() => el('proxy-status').textContent.includes('本组延迟测试完成'), 'the whole-group test reports');
  check('delay tests issued zero PUTs', puts().length === 1,
    requests.filter(r => r[0] !== 'PUT' && r[1].includes('delay')).length + ' delay calls');
  check('nodes missing from the batch are marked failed',
    [...cardOf('🚀主组').querySelectorAll('.studio-node')].find(r => r.dataset.name === 'AI "x" / 新')
      .querySelector('.studio-node-meta').textContent === '延迟测试失败');

  // --- search and sort ---
  const search = cardOf('🚀主组').querySelector('.studio-node-search');
  search.value = '斜杠';
  search.dispatchEvent(new window.Event('input'));
  await waitFor(() => rows().length === 1 && rows()[0] === '🈯斜杠/名称 🎉', 'search filters the node list');
  search.value = '';
  search.dispatchEvent(new window.Event('input'));
  await waitFor(() => rows().length === 3, 'clearing the search restores the list');
  cardOf('🚀主组').querySelector('.studio-node-sort').click();
  await waitFor(() => rows().join(',') === 'old*,🈯斜杠/名称 🎉,AI "x" / 新', 'sorting by delay ranks tested, then failed nodes');

  // --- wrong running target and complete mode are friendly errors, no calls ---
  stateAnswer = `on fallback 28 15 10 0 panel=${PANEL}\n`;
  el('proxy-refresh').click();
  await waitFor(() => el('proxy-status').textContent.includes('默认模板'), 'a template mismatch explains itself');
  stateAnswer = `on running 28 15 10 0 panel=${PANEL} selected=complete\n`;
  el('proxy-refresh').click();
  await waitFor(() => el('proxy-status').textContent.includes('完整配置'), 'complete mode refuses the picker');
  // A full config still running while the next selection is already a template.
  stateAnswer = `on running 28 15 10 0 panel=${PANEL} source=complete\n`;
  el('proxy-refresh').click();
  await waitFor(() => el('proxy-status').textContent.includes('完整配置'), 'a running complete config also refuses the picker');
  check('the refused refreshes issued no panel calls', reads().length === 2, reads().length + ' reads');

  // --- leaving the page invalidates in-flight operations ---
  stateAnswer = `on running 28 15 10 0 panel=${PANEL}\n`;
  el('proxy-refresh').click();   // a good refresh restores the node list first
  await waitFor(() => rows().length === 3, 'a healthy refresh restores the node list');
  stateDelay = 25;
  [...cardOf('🚀主组').querySelectorAll('.studio-node-pick')].find(b => b.textContent === 'old*').click();
  await sleep(5);                       // the state check is still pending
  el('apps-tab').click();               // leave groups: gen++ invalidates the switch
  await sleep(60);
  check('the stale switch never PUT', puts().length === 1 && dict['🚀主组'].now === 'AI "x" / 新',
    puts().length + ' puts, now=' + dict['🚀主组'].now);
  stateDelay = 0;
  el('groups-tab').click();             // coming back reads fresh again
  await waitFor(() => summary('🚀主组') === '3 个节点 · 当前 AI "x" / 新 99ms', 're-entering groups re-reads the panel');
  check('the re-entry read went through fetch', reads().length === 4, reads().length + ' reads');

  await Promise.race([window.happyDOM.close().catch(() => {}), sleep(3000)]);
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });

// Real-page-code WebSocket check against an isolated live core, launched by
// tests/test_studio_traffic.py. The exact build-time injection of build-studio.py
// (whitelist.js + studio-traffic.js wiring, index.html snippets) runs inside a
// happy-dom window whose ksu bridge reports the live core's panel port; the page
// must open a real ws://127.0.0.1:<port>/traffic socket and render its frames.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const port = parseInt(process.argv[2], 10);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error('usage: studio_ws_page.js <api-port>');
  process.exit(2);
}

const { Window } = require('happy-dom');
const webroot = path.join(__dirname, '../test-module-src/webroot');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) pass++; else fail++;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' :: ' + detail : ''}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Mirrors build-studio.py's whitelist.js and index.html injections exactly;
// anchor drift here means build-studio.py would refuse too.
function buildSources() {
  let whitelist = fs.readFileSync(path.join(webroot, 'whitelist.js'), 'utf8');
  const wiring = fs.readFileSync(path.join(__dirname, '../studio-link.js'), 'utf8') +
    fs.readFileSync(path.join(__dirname, '../studio-traffic.js'), 'utf8') + `
  let trafficTick = () => {};
  try {
    trafficTick = window.createStudioTraffic({rootExec, scripts, state:() => serviceState, page:() => page, hidden:() => document.hidden, panel:() => trafficPanel}).tick;
    document.addEventListener('visibilitychange', trafficTick);
  } catch (_) {}
  function syncSwitch() {
    linkControls();
    trafficTick();`;
  for (const [anchor, replacement] of [
    ['  function syncSwitch() {', wiring],
    ['      page = id;', '      page = id;\n      trafficTick();'],
    ["    syncSwitch();\n  }\n  $('refresh-status')", "    syncSwitch();\n    updateLink();\n  }\n  $('refresh-status')"]]) {
    if (whitelist.split(anchor).length !== 2) { console.error('anchor drift: ' + JSON.stringify(anchor)); process.exit(2); }
    whitelist = whitelist.replace(anchor, replacement);
  }
  let html = fs.readFileSync(path.join(webroot, 'index.html'), 'utf8');
  // Mirrors the build: the live-rate section lands at its own slot, the AI egress section right before the shared one.
  const trafficSlot = '      <!-- studio-traffic -->';
  const sharedSlot = '      <div class="ovs"><label class="master">热点与 USB 共享代理';
  for (const slot of [trafficSlot, sharedSlot]) if (html.split(slot).length !== 2) throw Error('anchor drift: '+slot);
  html = html.replace(trafficSlot, fs.readFileSync(path.join(__dirname, '../studio-traffic.html'), 'utf8').trimEnd());
  html = html.replace(sharedSlot, fs.readFileSync(path.join(__dirname, '../studio-link.html'), 'utf8').trimEnd() + '\n' + sharedSlot);
  return { whitelist, html };
}

const revision = 'a'.repeat(64);
const commands = [];
const state = `on running 28 15 10 0 panel=${port}\n`;

(async () => {
  const { whitelist, html } = buildSources();
  const window = new Window({ url: 'http://127.0.0.1:1/', settings: {
    disableJavaScriptFileLoading: true, disableCSSFileLoading: true,
    enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  const document = window.document;
  // Bun's native WebSocket: a real socket against the live core, and never a
  // happy-dom async task that waitUntilComplete()/close() would block on.
  window.WebSocket = WebSocket;
  document.body.innerHTML = html.split('<body>')[1].split('</body>')[0];
  const pm = {
    listPackages() { return JSON.stringify(['com.example.keep', 'com.example.system', 'android']); },
    getPackagesInfo(names) { return JSON.stringify(JSON.parse(names).map(n => ({packageName: n, appLabel: n, isSystem: false, userId: 0}))); },
  };
  window.ksu = {
    exec(command, options, callback) {
      commands.push(command);
      let errno = 0, output = '', error = '';
      if (command.includes('service-control.sh')) {
        const op = command.split("'").at(-2);
        if (op === 'state') output = state;
        else { errno = 1; error = 'service op not mocked'; }
      } else if (command.includes('shared-settings.sh')) output = JSON.stringify({revision, enabled: false});
      else if (command.includes('home-settings.sh')) output = JSON.stringify({revision, settings: {version: 2, enabled: false, routes: []}, outbounds: ['direct']});
      else if (command.includes('subscriptions.sh')) output = JSON.stringify({revision, templateType: 'builtin', mode: 'web', primary: [], items: []});
      else if (command.includes('studio-link.sh')) output = JSON.stringify({revision: 'c'.repeat(64), main: '🚀主代理', ai: '🤖AI', canSync: true, canRestore: false, linked: false});
      else if (command.includes('studio-traffic.sh')) { errno = 1; error = 'the WS mode must not touch the root bridge'; }
      else if (command.includes('app-routes.sh')) output = JSON.stringify({template: {rules: []}, state: 'unavailable'});
      else if (command.includes('app-whitelist.sh')) output = 'com.example.keep\n';
      else if (command.includes('policy-settings.sh')) {
        output = command.includes("'catalog'")
          ? JSON.stringify({providers: [], groups: [], ruleSets: []})
          : JSON.stringify({revision, packages: [], policy: {version: 1, enabled: true, groups: [], apps: [], rules: []}});
      } else { errno = 1; error = 'unexpected: ' + command; }
      queueMicrotask(() => window[callback](errno, output, error));
    },
    pm: () => pm,
  };
  window.studioPresets = [];
  window.confirm = () => true;
  for (const [, src] of html.matchAll(/<script defer src="([^"]+)"/g)) {
    // The bare source webroot home.js carries no build-time rides either,
    // so the home routes pure-function library rides first, ahead of the
    // presets line the build prepends before the page's own text.
    if (src === 'home.js')
      window.eval(fs.readFileSync(path.join(__dirname, '../src/webui/home-routes.js'), 'utf8'));
    // The bare source webroot studio.js carries no build-time rides, so the
    // libraries it delegates to load first, in build order: the group
    // sources checkbox helper, the policy scope pure functions, then the
    // rules editor (its save reference guard throws on the
    // StudioPolicyScope.candidate gate, which must load first), and the app
    // network layer.
    if (src === 'studio.js')
      for (const lib of ['group-sources.js','policy-scope.js','rules-editor.js','app-network.js'])
        window.eval(fs.readFileSync(path.join(__dirname, '../src/webui', lib), 'utf8'));
    // The bare source webroot subscriptions.js carries no build-time rides
    // either, so the libraries it rides in the build load first, in build
    // order: the reader, the upload and the update helpers - the update
    // module rides raw here (no Test->Studio pass: only the build brands it).
    if (src === 'subscriptions.js')
      for (const lib of ['subscription-reader.js', 'subscription-upload.js', 'subscription-update.js'])
        window.eval(fs.readFileSync(path.join(__dirname, '../src/webui', lib), 'utf8'));
    if (src === 'whitelist.js')
      for (const lib of ['layout.js','logs-view.js','history-view.js'])
        window.eval(fs.readFileSync(path.join(__dirname, '../src/webui', lib), 'utf8'));
    window.eval(src === 'whitelist.js' ? whitelist : fs.readFileSync(path.join(webroot, src), 'utf8'));
  }
  const el = id => document.getElementById(id);
  // No waitUntilComplete(): the long-lived traffic socket keeps it pending
  // forever. Instead poll bounded real DOM conditions - a rendered rate, at
  // least three actual chart points (the values themselves may repeat) and a
  // nonzero one while real traffic flows.
  let rates = 0, nonzero = false, points = 0;
  for (let i = 0; i < 100 && fail === 0; i++) {  // bounded: up to ~20 s of 200 ms polls
    const up = el('traffic-up') ? el('traffic-up').textContent : '';
    if (/[KMG]?B\/s$/.test(up)) {
      rates++;
      if (!/^0 B\/s$/.test(up)) nonzero = true;
    }
    const line = el('traffic-up-line') ? (el('traffic-up-line').getAttribute('points') || '').trim() : '';
    points = Math.max(points, line ? line.split(' ').length : 0);
    if (points >= 3 && nonzero) break;
    await sleep(200);
  }
  check('page booted and the widget exists', !!el('traffic-up') && !!el('traffic-scale'));
  check('live frames rendered a rate', rates >= 1, el('traffic-up').textContent);
  check('at least three actual chart points arrived', points >= 3, points + ' points');
  check('a nonzero rate arrived while traffic flowed', nonzero, el('traffic-up').textContent);
  check('status shows a live update', /更新于 /.test(el('traffic-status').textContent), el('traffic-status').textContent);
  check('the root bridge was never used for traffic', !commands.some(c => c.includes('studio-traffic.sh')),
    commands.filter(c => c.includes('traffic')).join(' ; '));
  // Flip the toolbar switch off before leaving: the widget then closes its
  // socket itself, so happyDOM.close() has no live connection left to hang on.
  const box = el('traffic-enabled');
  if (box) {
    box.checked = false;
    await box.dispatchEvent(new window.Event('change'));
    await sleep(200);
  }
  check('the switch-off hid the content', !el('traffic-body') || el('traffic-body').hidden);
  await Promise.race([window.happyDOM.close().catch(() => {}), sleep(3000)]);
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });

'use strict';
// Global WebUI unification checks: the strips stay static (no repaints on an
// idle page), the protected invariants ([hidden], virtual-row layout, the
// four-tier delay palette and chart colors) survive every copy pass, the
// shared-UID/DNS risk text rides only in the help chapters, and every
// studio-copy.json label still matches the source file it rewrites - the
// same offline guarantee build-studio.py enforces at build time.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const css = read('test-module-src/webroot/style.css');
const html = read('test-module-src/webroot/index.html');
const help = read('studio-help.html');
const copy = JSON.parse(read('studio-copy.json'));

// Mirrors build-studio.py: the live-rate section injects at its own slot, the AI egress section right before the shared
// one - each anchor found exactly once.
const injectWidgets = text => {
  const trafficSlot = '      <!-- studio-traffic -->';
  const sharedSlot = '      <div class="ovs"><label class="master">热点与 USB 共享代理';
  for (const slot of [trafficSlot, sharedSlot]) assert.equal(text.split(slot).length - 1, 1, `anchor drift: ${JSON.stringify(slot)}`);
  return text
    .replace(trafficSlot, read('studio-traffic.html').trimEnd())
    .replace(sharedSlot, read('studio-link.html').trimEnd() + '\n' + sharedSlot);
};

test('partition strips are static: no keyframes, no animation declarations', () => {
  assert.ok(!/@keyframes/.test(css), 'style.css must not define keyframes');
  assert.ok(!/animation\s*:/.test(css), 'style.css must not declare animations');
  for (const selector of ['#apps-panel .bulk.filtered::after', '.rule-part::after', '.sub-part::after']) {
    const at = css.indexOf(selector);
    assert.ok(at >= 0, selector + ' is missing');
    const body = css.slice(at, css.indexOf('}', at));
    assert.match(body, /linear-gradient\(90deg, transparent, var\(--accent\) 30%, var\(--accent\) 70%, transparent\)/,
      selector + ' keeps the theme-aware accent strip');
  }
});

test('protected layout and color invariants survive the unification', () => {
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/, '[hidden] override stays');
  assert.match(css, /#apps\s*\{\s*position:\s*relative;\s*overflow:\s*clip;\s*\}/, 'virtual list viewport stays');
  assert.match(css, /\.app\s*\{\s*position:\s*absolute;/, 'absolutely positioned rows stay');
  const light = css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)'));
  const dark = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf('* { box-sizing'));
  for (const block of [light, dark]) {
    for (const tier of ['--delay-fast', '--delay-mid', '--delay-slow', '--delay-high', '--chart-up', '--chart-down']) {
      assert.ok(block.includes(tier + ':'), tier + ' stays theme-defined');
    }
  }
  assert.match(css, /dialog\s*\{[^}]*overflow-y:\s*auto/, 'long dialogs scroll inside their box');
});

test('four top pages wire navigation, dirty hints and dialogs', () => {
  const tabs = [...html.matchAll(/<button id="(\w+)-tab" aria-controls="(\w+-panel)" aria-pressed="(\w+)">/g)];
  assert.deepEqual(tabs.map(tab => tab[1]), ['overview','groups','subscriptions','settings']);
  for (const [, tab, panel] of tabs) {
    assert.equal(panel, tab + '-panel', tab + ' tab pairs with its panel id');
    assert.ok(html.includes(`id="${panel}"`), panel + ' panel exists');
  }
  for (const dot of ['groups-dirty', 'rules-dirty', 'home-dirty', 'network-dirty', 'apps-dirty', 'subscriptions-dirty']) {
    assert.match(html, new RegExp(`id="${dot}"[^>]*hidden`), dot + ' starts hidden');
  }
  assert.doesNotMatch(css, /#rules-dirty.*#home-dirty/);
  for (const id of ['rules','home','network']) {
    const entry = html.match(new RegExp('<button id="'+id+'-tab".*?</button>'))[0];
    assert.ok(entry.includes('id="'+id+'-dirty"'));
    assert.equal(entry.match(/-dirty"/g).length, 1);
  }
  for (const id of ['sub-viewer', 'editor']) assert.ok(html.includes(`id="${id}"`), id + ' dialog exists');
});

test('the apps takeover risk text lives in both help chapters, not on the page', () => {
  // The panel keeps only its controls; the shared-UID / DNS / FakeIP / LAN
  // risks moved into the help chapters (dev and built).
  const at = html.indexOf('<h2>应用白名单</h2>');
  const panel = html.slice(at, html.indexOf('<div id="apps"', at));
  for (const gone of ['共享同一 Android UID', '一并接管', 'DNS 劫持', 'FakeIP', '「内网」开关'])
    assert.ok(!panel.includes(gone), `the page top no longer repeats: ${gone}`);
  const start = html.indexOf('    <details class="help" id="overview-help">');
  const devHelp = html.slice(start, html.indexOf('  </main>', start));
  for (const [name, source] of [['dev help', devHelp], ['built help', help]]) {
    assert.match(source, /勾选只决定哪些应用交给核心处理，具体出站由规则决定/, `${name}: takeover vs rules`);
    assert.match(source, /共享同一 Android UID/, `${name}: shared-UID risk`);
    assert.match(source, /同组其他应用也会被一并接管/, `${name}: group takeover consequence`);
    assert.match(source, /DNS 劫持/, `${name}: DNS hijack exception`);
    assert.match(source, /未勾选应用的普通 DNS 查询也可能由核心处理/, `${name}: plain DNS exception`);
    assert.match(source, /id="help-apps-fakeip"[^>]*>[^<]*FakeIP/, `${name}: fakeip condition`);
    assert.match(source, /id="help-apps-lan"[^>]*>[^<]*「禁内网」列/, `${name}: restricted LAN condition`);
    // The restricted-LAN wording must not keep the old column name.
    assert.ok(!source.includes('「内网」开关'), `${name}: the old LAN label is gone`);
  }
});

test('the apps help splits into five sibling chapters in dev and built form', () => {
  // Shared chapter layout: takeover (help-apps + source/path), shared UID and
  // DNS, automatic FakeIP, restricted LAN, and the DNS/STUN boundary notes.
  const chapters = (source, name) => {
    const at = source.indexOf('<details class="help" id="apps-help"');
    const end = source.indexOf('<details class="help" id="subscriptions-help"', at);
    assert.ok(at >= 0 && end > at, `${name}: the apps help root is bounded`);
    const block = source.slice(at, end);
    const list = [...block.matchAll(/<details(?: id="([^"]+)")?[^>]*><summary>([^<]+)<\/summary>/g)];
    const labels = list.map(m => m[2]);
    assert.deepEqual(labels, ['应用接管', '共享 UID 及 DNS', '自动 FakeIP', '禁内网', 'DNS 与 STUN 边界'],
      `${name}: five sibling chapters in order`);
    assert.equal(list[0][1], 'help-apps', `${name}: the takeover chapter keeps help-apps`);
    assert.match(block, /id="source"/, `${name}: source rides in the takeover chapter`);
    assert.match(block, /id="path"/, `${name}: path rides in the takeover chapter`);
  };
  chapters(html, 'dev help');
  chapters(help, 'built help');
});

test('studio-copy.json labels still match their source files', () => {
  // Mirrors build-studio.py render(): the copy pass runs on the rebranded
  // index.html after the widget and diag injections, and on
  // the rebranded scripts - labels must be found in exactly that text.
  const rebrand = text => text
    .replaceAll('A_sh_singbox_copy_test', 'A_sh_singbox_studio')
    .replaceAll('sh_singbox_test', 'sh_singbox_studio')
    .replaceAll('Copy Test', 'Studio')
    .replace(/\bTest\b/g, 'Studio');
  let rendered = read('test-module-src/webroot/index.html');
  rendered = injectWidgets(rendered);
  rendered = rendered.replace('内置出站 · 只读', '内置策略组');
  const panelAnchor = '    <section id="groups-panel" class="card" hidden>';
  rendered = rendered.replace(panelAnchor,
    panelAnchor + '\n      <div class="proxy-bar"><button id="proxy-refresh" type="button">刷新运行节点</button><p id="proxy-status" role="status"></p></div>\n'
    + read('studio-diag.html').trimEnd());
  for (const [name, labels] of Object.entries(copy)) {
    let source = name === 'index.html' ? rendered : read('test-module-src/webroot', name);
    if (name === 'whitelist.js') {
      source = read('src/webui/layout.js') + read('src/webui/logs-view.js') + read('src/webui/history-view.js') + source;
    } else if (name === 'studio.js') {
      source = read('src/webui/rules-editor.js') + source;
    }
    source = rebrand(source);
    for (const [original, revised] of Object.entries(labels)) {
      assert.ok(source.includes(original), `${name} lost the label: ${original}`);
      assert.ok(revised && revised !== original, `${name} has a pointless mapping`);
    }
  }
  assert.ok(!JSON.stringify(copy).includes('应用白名单</h2><p class=\\"notice'), 'notice injection is gone (unified in the source)');
});

test('the injected overview runs runtime status, live rate, AI egress, then sharing', () => {
  // Mirrors build-studio.py: each widget lands at its own anchor, so the
  // built overview reads 核心服务 → 运行状态 → 实时速率 →
  // AI 出口联动 → 热点与 USB 共享.
  const window = new Window({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
  window.document.body.innerHTML = injectWidgets(html).split('<body>')[1].split('</body>')[0];
  const doc = window.document;
  const titles = [...doc.querySelectorAll('#overview-panel .ovs')].map(section =>
    (section.querySelector('h2') || section.querySelector('.master')).textContent.trim());
  assert.deepEqual(titles,
    ['Sing-box 服务', '运行状态', '实时速率', 'AI 出口联动', '热点与 USB 共享代理']);
  assert.equal(doc.querySelector('#network-panel h2').textContent,'全局 IP 策略');
  assert.ok(doc.querySelector('#network-panel #rule-mirror'));
  assert.ok(!doc.querySelector('#overview-panel #network-strategy, #rules-panel #rule-mirror'));
  // The dev template keeps its own sections, without the widgets.
  assert.ok(!html.includes('id="traffic-enabled"') && !html.includes('id="link-refresh"'));
});

test('built help keeps every control the source help block carries', () => {
  const start = html.indexOf('    <details class="help" id="overview-help">');
  const end = html.indexOf('  </main>', start);
  const sourceIds = new Set([...html.slice(start, end).matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const helpIds = new Set([...help.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  for (const id of sourceIds) assert.ok(helpIds.has(id), `studio-help.html is missing control #${id}`);
});

test('eight in-place help roots serve the page anchors in dev and in the injected build', () => {
  // Mirrors build-studio.py render(): the widget and diag injections
  // land first, then the whole dev help block is replaced by studio-help.html.
  const injected = injectWidgets(html)
    .replace('    <section id="groups-panel" class="card" hidden>',
      '    <section id="groups-panel" class="card" hidden>\n      <div class="proxy-bar"><button id="proxy-refresh" type="button">刷新运行节点</button><p id="proxy-status" role="status"></p></div>\n' + read('studio-diag.html').trimEnd());
  const start = injected.indexOf('    <details class="help" id="overview-help">');
  const end = injected.indexOf('  </main>', start);
  const built = injected.slice(0, start) + help.trimEnd() + '\n' + injected.slice(end);
  const pages = ['overview', 'groups', 'rules', 'home', 'network', 'apps', 'subscriptions', 'logs'];
  for (const [name, source] of [['dev', html], ['injected build', built]]) {
    const window = new Window({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
    window.document.body.innerHTML = source.split('<body>')[1].split('</body>')[0];
    const doc = window.document;
    const rootOf = node => {
      for (let el = node; el; el = el.parentElement)
        if (el.tagName === 'DETAILS' && el.classList.contains('help') && el.parentElement === doc.querySelector('main')) return el;
      return null;
    };
    const roots = [...doc.querySelectorAll('main > details.help')];
    assert.equal(roots.length, 8, `${name}: exactly eight in-place help roots`);
    assert.deepEqual(roots.map(r => r.id), pages.map(p => p + '-help'), `${name}: the root ids follow the page order`);
    assert.equal(new Set(roots.map(r => r.id)).size, 8, `${name}: every root id is unique`);
    for (const root of roots) {
      assert.ok(!root.open, `${name}: ${root.id} starts folded`);
      assert.equal(root.hidden, root.id !== 'overview-help', `${name}: only the overview root is visible at load`);
    }
    const pagePanels = new Set(pages.map(p => p + '-panel'));
    const pagePanelOf = node => {
      for (let el = node; el; el = el.parentElement) if (pagePanels.has(el.id)) return el;
      return null;
    };
    for (const button of doc.querySelectorAll('button[data-help]')) {
      const target = button.getAttribute('data-help');
      const panel = pagePanelOf(button);
      assert.ok(panel, `${name}: the ${target} trigger lives inside a page panel`);
      const page = panel.id.slice(0, -'-panel'.length);
      const matches = [...doc.querySelectorAll(`[id="${target}"]`)];
      assert.equal(matches.length, 1, `${name}: ${target} resolves to exactly one anchor`);
      assert.equal(rootOf(matches[0]).id, `${page}-help`, `${name}: ${target} belongs to its own page root`);
    }
    assert.ok(!doc.getElementById('help-view'), `${name}: the old help dialog is gone`);
    assert.ok(doc.getElementById('editor'), `${name}: the editor dialog stays`);
  }
});

// --- UI1: unified rounded press feedback -----------------------------------
// happy-dom's CSSOM applies real specificity (a class rule still beats the
// zero-specificity :where shape below) but computes neither :active pseudo
// state nor the -webkit-tap-highlight property, so the tap-highlight and
// press halves of these checks are static rule assertions - none of this
// claims a real WebView visual pass, which stays a manual on-device step.
test('tap highlights close on the real tap targets only', () => {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...bare.matchAll(/([^{}]+)\{[^}]*-webkit-tap-highlight-color:\s*transparent[^}]*\}/g)];
  assert.equal(rules.length, 1, 'exactly one shared tap-highlight rule (nav no longer carries its own copy)');
  const targets = rules[0][1].split(',').map(part => part.trim());
  for (const target of ['button', 'a', 'select', 'summary', 'input[type=checkbox]',
    'label:has(input[type=checkbox])', '.app-lan'])
    assert.ok(targets.includes(target), `${target} closes its WebView tap highlight`);
  assert.ok(!targets.includes('*'), 'no universal closure: plain text and log lines keep long-press selection');
  assert.ok(!/user-select:\s*none/.test(css), 'text selection stays untouched');
  assert.ok(!/outline:\s*none/.test(css), 'focus outlines stay untouched');
});

test('one shared rounded press shape keeps every dedicated shape', () => {
  const window = new Window({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
  const style = window.document.createElement('style');
  style.textContent = css;
  window.document.head.append(style);
  window.document.body.innerHTML = html.split('<body>')[1].split('</body>')[0];
  const doc = window.document;
  // Dynamic controls built at runtime: an app row with its LAN cell, the
  // rule picker list, the sub-more enable toggle and the group chips.
  doc.querySelector('#apps').innerHTML =
    '<label class="app" style="height:58px"><input type="checkbox" aria-label="接管"><span class="app-text"></span>'
    + '<img class="app-icon" alt=""><span class="app-lan on"><input type="checkbox"></span></label>';
  doc.querySelector('#sub-groups').innerHTML =
    '<div class="chips"><label><input type="checkbox"><span>组</span></label></div>';
  const dynamic = window.document.createElement('div');
  dynamic.innerHTML = '<div id="rule-app-list"><label><input type="checkbox"><span></span></label></div>'
    + '<details class="sub-more" open><summary>更多操作</summary><label><input type="checkbox"><span>启用来源</span></label></details>'
    + '<details class="studio-diag" open><summary>运行诊断</summary></details>';
  doc.body.append(dynamic);
  const cs = (element, prop) => window.getComputedStyle(element)[prop];
  // Every real tap target now presses as the shared 12px shape, including
  // the follow-up settings entries (their square-corner override is gone).
  for (const [selector, name] of [['#settings-menu button + button', 'follow-up settings entry'],
    ['.app', 'virtual app row'], ['.app-lan', 'LAN cell'], ['.master', 'master switch label'],
    ['#rule-app-list label', 'rule picker label'], ['.sub-more > label', 'sub-more toggle'],
    ['#logs-summary summary', 'plain summary fold'], ['nav button', 'nav pseudo-element target']])
    assert.equal(cs(doc.querySelector(selector), 'borderRadius'), '12px', `${name} (${selector}) presses as the shared 12px shape`);
  assert.equal(cs(doc.querySelector('#settings-menu button + button'), 'borderTopWidth'), '1px', 'the settings divider line stays');
  assert.equal(cs(doc.querySelector('#sub-groups .chips label'), 'borderRadius'), '11px', 'chips keep their 11px pill');
  assert.equal(cs(doc.querySelector('.studio-diag > summary'), 'borderRadius'), '12px 12px 0px 0px', 'the open diagnostics summary keeps its flat-bottom cap');
  // Protected bodies: the 42x24/16px switch, the 22x22/7px row checkbox,
  // the 20x4px picker box and the absolute virtual row layout.
  const masterBox = doc.querySelector('.master input[type=checkbox]');
  assert.equal(cs(masterBox, 'width') + '/' + cs(masterBox, 'height') + '/' + cs(masterBox, 'borderRadius'), '42px/24px/16px',
    'the master switch body keeps its size and shape');
  const rowBox = doc.querySelector('.app > input[type=checkbox]');
  assert.equal(cs(rowBox, 'width') + '/' + cs(rowBox, 'height') + '/' + cs(rowBox, 'borderRadius'), '22px/22px/7px',
    'the row checkbox body keeps its size and shape');
  const pickerBox = doc.querySelector('#rule-app-list input');
  assert.equal(cs(pickerBox, 'width') + '/' + cs(pickerBox, 'borderRadius'), '20px/4px',
    'the picker checkbox keeps its native box shape');
  assert.equal(cs(doc.querySelector('.app'), 'position'), 'absolute', 'the virtual row stays absolutely positioned');
});

test('press feedback lights operable targets and the square override stays gone', () => {
  // Static rule assertion (happy-dom computes no :active state): one shared
  // tint press for buttons, summary folds, the LAN cell, and checkbox
  // labels gated on their own checkbox being enabled - a disabled switch
  // label (busy rows, #service-enabled while unavailable) never lights up.
  const press = css.match(/button:active:not\(:disabled\),[^{}]*\{[^}]*\}/);
  assert.ok(press, 'the shared press rule survives');
  assert.match(press[0], /:where\(label:has\(input\[type=checkbox\]:enabled\), summary, \.app-lan\):active/);
  assert.match(press[0], /background:\s*var\(--tint\)/);
  assert.ok(!press[0].includes('!important'), 'no importance hammer in the press rule');
  assert.ok(!css.includes('.app:active'), 'the app row press style merged into the shared rule');
  const divider = css.match(/#settings-menu button \+ button\s*\{[^}]*\}/)[0];
  assert.ok(!divider.includes('border-radius'), 'no square-corner override on follow-up settings entries');
  assert.match(divider, /border-top:/, 'the settings separator line stays');
  // Dedicated press colors and protected shapes survive the unification.
  assert.match(css, /nav button:active:not\(:disabled\)\s*\{\s*background:\s*transparent;\s*\}/,
    'the nav press stays on the pseudo-element plan');
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*2px solid var\(--accent\);\s*outline-offset:\s*1px;\s*\}/,
    'focus-visible outlines stay');
  assert.match(css, /input\[type=checkbox\]::after\s*\{[^}]*border-radius:\s*50%/,
    'the round toggle knob stays round');
  assert.match(css, /#rule-app-list input\s*\{[^}]*appearance:\s*auto/, 'the picker checkbox keeps its native appearance');
});

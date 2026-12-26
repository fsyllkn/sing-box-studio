'use strict';
// Global WebUI unification checks: the strips stay static (no repaints on an
// idle page), the protected invariants ([hidden], virtual-row layout, the
// four-tier delay palette and chart colors) survive every copy pass, the
// unified shared-UID/DNS notice rides in the source index.html, and every
// studio-copy.json label still matches the source file it rewrites - the
// same offline guarantee build-studio.py enforces at build time.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const css = read('test-module-src/webroot/style.css');
const html = read('test-module-src/webroot/index.html');
const help = read('studio-help.html');
const copy = JSON.parse(read('studio-copy.json'));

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

test('six pages wire navigation, dirty hints and dialogs', () => {
  const tabs = [...html.matchAll(/<button id="(\w+)-tab" aria-controls="(\w+-panel)" aria-pressed="(\w+)">/g)];
  assert.equal(tabs.length, 6, 'exactly six nav buttons');
  for (const [, tab, panel] of tabs) {
    assert.equal(panel, tab + '-panel', tab + ' tab pairs with its panel id');
    assert.ok(html.includes(`id="${panel}"`), panel + ' panel exists');
  }
  for (const dot of ['groups-dirty', 'rules-dirty', 'home-dirty', 'apps-dirty', 'subscriptions-dirty']) {
    assert.match(html, new RegExp(`id="${dot}"[^>]*hidden`), dot + ' starts hidden');
  }
  assert.match(css, /#rules-dirty:not\(\[hidden\]\) \+ #home-dirty \{ display: none; \}/, 'dirty dot precedence rule stays');
  for (const id of ['sub-viewer', 'editor']) assert.ok(html.includes(`id="${id}"`), id + ' dialog exists');
});

test('apps page states the shared-UID takeover risk and the DNS exception', () => {
  const notice = html.slice(html.indexOf('<h2>应用白名单</h2>'), html.indexOf('<h2>应用白名单</h2>') + 400);
  assert.match(notice, /共享同一 Android UID/, 'shared UID risk is explicit');
  assert.match(notice, /同组应用也会被一并接管/, 'group takeover consequence is explicit');
  assert.match(notice, /DNS 劫持/, 'DNS hijack exception is explicit');
  assert.match(notice, /未勾选应用的普通 DNS 查询也可能由核心处理/, 'plain DNS exception is explicit');
  // The risk paragraphs stay in the built help too, elaborated.
  assert.match(help, /共享同一 Android UID/, 'help keeps the shared-UID elaboration');
  assert.match(help, /未勾选应用的普通 DNS 查询也可能由核心处理/, 'help keeps the DNS elaboration');
});

test('studio-copy.json labels still match their source files', () => {
  // Mirrors build-studio.py render(): the copy pass runs on the rebranded
  // index.html after the widget, diag and builtins-help injections, and on
  // the rebranded scripts - labels must be found in exactly that text.
  const rebrand = text => text
    .replaceAll('A_sh_singbox_copy_test', 'A_sh_singbox_studio')
    .replaceAll('sh_singbox_test', 'sh_singbox_studio')
    .replaceAll('Copy Test', 'Studio')
    .replace(/\bTest\b/g, 'Studio');
  let rendered = read('test-module-src/webroot/index.html');
  const widgetAnchor = '      <div class="ovs"><label class="master">热点与 USB 共享代理';
  rendered = rendered.replace(widgetAnchor,
    read('studio-traffic.html').trimEnd() + '\n' + read('studio-link.html').trimEnd() + '\n' + widgetAnchor);
  rendered = rendered.replace('内置出站 · 只读', '内置策略组').replace('<div id="builtins"></div>',
    '<details class="groups-help"><summary>内置筛选说明</summary><p>内置筛选独立于自定义策略开关。恢复默认沿用模板及原有来源绑定。保存分组并重启核心后生效。</p></details><div id="builtins"></div>');
  const noticeAnchor = '      <p class="notice">启动时优先沿用有效选择，否则选取首个匹配节点。无匹配时核心按 Compatible 兼容直连，流量不经代理，可能直接访问当前网络同地址设备，请检查来源与筛选条件。</p>';
  rendered = rendered.replace(noticeAnchor,
    '      <div class="proxy-bar"><button id="proxy-refresh" type="button">刷新运行节点</button><p id="proxy-status" role="status"></p></div>\n'
    + read('studio-diag.html').trimEnd() + '\n      <details class="groups-help"><summary>分组与节点说明</summary>\n'
    + noticeAnchor + '\n      </details>');
  for (const [name, labels] of Object.entries(copy)) {
    const source = rebrand(name === 'index.html' ? rendered : read('test-module-src/webroot', name));
    for (const [original, revised] of Object.entries(labels)) {
      assert.ok(source.includes(original), `${name} lost the label: ${original}`);
      assert.ok(revised && revised !== original, `${name} has a pointless mapping`);
    }
  }
  assert.ok(!JSON.stringify(copy).includes('应用白名单</h2><p class=\\"notice'), 'notice injection is gone (unified in the source)');
});

test('built help keeps every control the source help block carries', () => {
  const start = html.indexOf('    <details class="help" id="overview-help">');
  const end = html.indexOf('  </main>', start);
  const sourceIds = new Set([...html.slice(start, end).matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const helpIds = new Set([...help.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  for (const id of sourceIds) assert.ok(helpIds.has(id), `studio-help.html is missing control #${id}`);
});

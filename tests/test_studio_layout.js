'use strict';
// layout 的隔离单测：node:vm 注入假 window，仅覆盖唯一布局表与 compile
// 纯函数的校验、派生与不可变行为，不触达 DOM、框架或真实设备。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/layout.js'), 'utf8');

// 唯一布局表在测试侧的期望快照（与规格逐项一致）。
const EXPECTED = [
  { id: 'overview', title: '总览', components: ['service-status', 'traffic', 'ai-link', 'shared'], shortcuts: ['apps-editor', 'logs-view'] },
  { id: 'groups', title: '分组', components: ['group-runtime', 'group-editor'] },
  { id: 'subscriptions', title: '订阅', components: ['subscription-editor'] },
  { id: 'settings', title: '设置', components: ['settings-menu'] },
  { id: 'apps', title: '应用白名单', components: ['apps-editor'], parent: 'settings' },
  { id: 'rules', title: '分流规则', components: ['rules-editor'], parent: 'settings' },
  { id: 'home', title: '回家与内网', components: ['home-editor'], parent: 'settings' },
  { id: 'network', title: '网络设置', components: ['network-editor'], parent: 'settings' },
  { id: 'core', title: '核心管理', components: ['core-manager'], parent: 'settings' },
  { id: 'logs', title: '日志', components: ['logs-view'], parent: 'settings' },
  { id: 'history', title: '历史恢复', components: ['history-view'], parent: 'settings' },
  { id: 'about', title: '关于', components: ['about-info'], parent: 'settings' }
];
const TOP_IDS = ['overview', 'groups', 'subscriptions', 'settings'];
const SETTINGS_CHILDREN = ['apps', 'rules', 'home', 'network', 'core', 'logs', 'history', 'about'];

// vm 上下文中产生的对象原型与宿主不同，序列化后再比较。
const plain = value => JSON.parse(JSON.stringify(value));
const clone = plain;

function harness() {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  return { window: window };
}

// 每个非法布局都必须以 code=layout.invalid 的 Error 被拒绝。
function rejects(h, pages, label) {
  assert.throws(() => h.window.StudioLayout.compile(pages), error => {
    assert.equal(error.code, 'layout.invalid', label);
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length > 0);
    return true;
  }, label);
}

// 最小合法布局：一个顶级页、一个顶级容器页及其一级子页。
const MINIMAL = () => [
  { id: 'overview', title: '总览', components: ['service-status'] },
  { id: 'settings', title: '设置', components: ['settings-menu'] },
  { id: 'network', title: '网络', components: ['network-editor'], parent: 'settings' }
];
const withBase = mutate => {
  const pages = MINIMAL();
  mutate(pages);
  return pages;
};

test('exposes only frozen default pages and compile', () => {
  const h = harness();
  const layout = h.window.StudioLayout;
  assert.ok(Object.isFrozen(layout));
  assert.deepEqual(Object.keys(layout), ['pages', 'compile']);
  assert.equal(typeof layout.compile, 'function');
  assert.deepEqual(plain(layout.pages), EXPECTED);
  assert.ok(Object.isFrozen(layout.pages));
  for (const page of layout.pages) {
    assert.ok(Object.isFrozen(page), page.id);
    assert.ok(Object.isFrozen(page.components), page.id);
    if (page.shortcuts !== undefined) assert.ok(Object.isFrozen(page.shortcuts), page.id);
  }
});

test('compile validates defaults and derives tabs and lookups', () => {
  const h = harness();
  const result = h.window.StudioLayout.compile(h.window.StudioLayout.pages);
  assert.deepEqual(plain(result.pages), EXPECTED);
  const tabIds = tabs => Array.from(tabs, p => p.id);
  assert.deepEqual(tabIds(result.tabs), TOP_IDS);
  assert.ok(Object.isFrozen(result.pages));
  assert.ok(Object.isFrozen(result.tabs));
  // tabs 与 page 查询共享同一批页面对象，不存在第二份布局表。
  for (const tab of result.tabs) assert.equal(tab, result.page(tab.id));
  // 子页不进入 tabs，但可按 id 查到，且按序跟随设置页之后。
  assert.deepEqual(Array.from(result.tabs, p => p.parent), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(plain(result.pages).filter(p => p.parent === 'settings').map(p => p.id), SETTINGS_CHILDREN);
  assert.equal(result.page('network').parent, 'settings');
  assert.equal(result.page('settings').parent, undefined);
  assert.equal(result.page('nope'), undefined);
  // owner 按组件反查所属页。
  assert.equal(result.owner('apps-editor').id, 'apps');
  assert.equal(result.owner('settings-menu').id, 'settings');
  assert.equal(result.owner('group-runtime').id, 'groups');
  assert.equal(result.owner('about-info').id, 'about');
  assert.equal(result.owner('apps-editor'), result.page('apps'));
  assert.equal(result.owner('nope'), undefined);
  assert.equal(result.owner(undefined), undefined);
});

test('shortcuts never create instances', () => {
  const h = harness();
  const result = h.window.StudioLayout.compile(h.window.StudioLayout.pages);
  const overview = result.page('overview');
  assert.deepEqual(plain(overview.shortcuts), ['apps-editor', 'logs-view']);
  // 快捷目标不出现在 overview 的组件里，owner 指向真实所属页。
  assert.ok(!overview.components.includes('apps-editor'));
  assert.ok(!overview.components.includes('logs-view'));
  assert.equal(result.owner('apps-editor').id, 'apps');
  assert.equal(result.owner('logs-view').id, 'logs');
  // 组件全局唯一且总数与布局表一致（快捷不计入实例）。
  const all = new Set();
  let total = 0;
  for (const page of result.pages) {
    for (const component of page.components) {
      assert.ok(!all.has(component), component);
      all.add(component);
      total += 1;
    }
  }
  assert.equal(total, 16);
  assert.equal(all.size, 16);
});

test('compile is pure: input untouched, output frozen and independent', () => {
  const h = harness();
  const input = clone(EXPECTED);
  const snapshot = clone(input);
  const result = h.window.StudioLayout.compile(input);
  assert.deepEqual(plain(input), snapshot);
  assert.deepEqual(plain(result.pages), EXPECTED);
  assert.ok(Object.isFrozen(result.pages));
  for (const page of result.pages) {
    assert.ok(Object.isFrozen(page), page.id);
    assert.ok(Object.isFrozen(page.components), page.id);
    if (page.shortcuts !== undefined) assert.ok(Object.isFrozen(page.shortcuts), page.id);
  }
  // 编译后改入参不影响已生成的副本。
  input[0].title = '被篡改的标题';
  input[0].components.push('extra-widget');
  assert.equal(result.page('overview').title, '总览');
  assert.deepEqual(plain(result.page('overview').components), EXPECTED[0].components);
  // 再次编译同一入参得到反映新数据的独立副本，旧副本不受影响。
  const again = h.window.StudioLayout.compile(input);
  assert.equal(again.page('overview').title, '被篡改的标题');
  assert.equal(again.owner('extra-widget').id, 'overview');
  assert.equal(result.page('overview').title, '总览');
  assert.equal(result.owner('extra-widget'), undefined);
});

test('one config change moves three components to network, reorders, shortcuts follow', () => {
  const h = harness();
  // 仅改这份纯数据配置（不动任何代码）即可重排整个布局。
  const config = clone(EXPECTED);
  const byId = Object.fromEntries(config.map(p => [p.id, p]));
  // 改序 1：总览组件倒序。
  byId.overview.components = ['shared', 'ai-link', 'traffic', 'service-status'];
  // 三个组件（home-editor、core-manager、logs-view）移动到 network。
  byId.network.components = ['home-editor', 'network-editor', 'core-manager', 'logs-view'];
  byId.home.components = [];
  byId.core.components = [];
  byId.logs.components = [];
  // 改序 2：顶级页 settings 提前，子页仍按序跟随。
  const reordered = [
    byId.overview, byId.settings, byId.groups, byId.subscriptions,
    byId.apps, byId.rules, byId.home, byId.network, byId.core, byId.logs, byId.history, byId.about
  ];
  const snapshot = clone(reordered);
  const result = h.window.StudioLayout.compile(reordered);
  assert.deepEqual(plain(reordered), snapshot);
  assert.deepEqual(Array.from(result.tabs, p => p.id), ['overview', 'settings', 'groups', 'subscriptions']);
  assert.deepEqual(plain(result.page('overview').components), ['shared', 'ai-link', 'traffic', 'service-status']);
  assert.deepEqual(plain(result.page('network').components), ['home-editor', 'network-editor', 'core-manager', 'logs-view']);
  // 三个组件的新归属都是 network，且与 page('network') 是同一个对象。
  assert.equal(result.owner('home-editor'), result.page('network'));
  assert.equal(result.owner('core-manager'), result.page('network'));
  assert.equal(result.owner('logs-view'), result.page('network'));
  // 快捷跟随：overview 的快捷目标仍解析到移动后的真实实例。
  assert.deepEqual(plain(result.page('overview').shortcuts), ['apps-editor', 'logs-view']);
  assert.equal(result.owner('apps-editor').id, 'apps');
  assert.equal(result.owner('logs-view').id, 'network');
  // 快捷不创建实例：被移空的页面保持为空，组件全局唯一。
  assert.deepEqual(plain(result.page('home').components), []);
  assert.deepEqual(plain(result.page('core').components), []);
  assert.deepEqual(plain(result.page('logs').components), []);
  const owners = new Set(['home-editor', 'core-manager', 'logs-view'].map(c => result.owner(c)));
  assert.equal(owners.size, 1);
  assert.equal(owners.has(result.page('network')), true);
});

test('invalid layouts are rejected', () => {
  const h = harness();
  const cases = [
    ['not an array (undefined)', undefined],
    ['not an array (null)', null],
    ['not an array (object)', {}],
    ['not an array (string)', 'overview'],
    ['entry not object (string)', ['overview']],
    ['entry not object (null)', [null]],
    ['entry not object (array)', [[]]],
    ['unknown key', [{ id: 'overview', title: '总览', components: [], extra: 1 }]],
    ['empty id', [{ id: '', title: '总览', components: [] }]],
    ['uppercase id', [{ id: 'Overview', title: '总览', components: [] }]],
    ['underscore in id', [{ id: 'over_view', title: '总览', components: [] }]],
    ['space in id', [{ id: 'over view', title: '总览', components: [] }]],
    ['leading dash id', [{ id: '-overview', title: '总览', components: [] }]],
    ['non-string id', [{ id: 7, title: '总览', components: [] }]],
    ['missing id', [{ title: '总览', components: [] }]],
    ['blank title', [{ id: 'overview', title: '', components: [] }]],
    ['whitespace title', [{ id: 'overview', title: '   ', components: [] }]],
    ['non-string title', [{ id: 'overview', title: 42, components: [] }]],
    ['missing title', [{ id: 'overview', components: [] }]],
    ['components not array', [{ id: 'overview', title: '总览', components: 'service-status' }]],
    ['component bad id', [{ id: 'overview', title: '总览', components: ['Bad'] }]],
    ['component empty id', [{ id: 'overview', title: '总览', components: [''] }]],
    ['component non-string', [{ id: 'overview', title: '总览', components: [1] }]],
    ['duplicate page id', withBase(pages => pages.push({ id: 'overview', title: '重复', components: [] }))],
    ['duplicate component across pages', withBase(pages => pages.push({ id: 'extra', title: '额外', components: ['service-status'] }))],
    ['duplicate component within page', withBase(pages => { pages[0].components.push('service-status'); })],
    ['unknown parent', withBase(pages => { pages[2].parent = 'ghost'; })],
    ['parent two levels deep', withBase(pages => pages.push({ id: 'deep', title: '深层', components: [], parent: 'network' }))],
    ['parent is itself', withBase(pages => pages.push({ id: 'loop', title: '自指', components: [], parent: 'loop' }))],
    ['non-string parent', withBase(pages => { pages[2].parent = 5; })],
    ['shortcuts not array', withBase(pages => { pages[0].shortcuts = 'settings-menu'; })],
    ['shortcut bad id', withBase(pages => { pages[0].shortcuts = ['Bad']; })],
    ['shortcut non-string', withBase(pages => { pages[0].shortcuts = [1]; })],
    ['shortcut target missing', withBase(pages => { pages[0].shortcuts = ['ghost-widget']; })],
    ['shortcut duplicate', withBase(pages => { pages[0].shortcuts = ['settings-menu', 'settings-menu']; })]
  ];
  for (const [label, pages] of cases) rejects(h, pages, label);
  // 对照：最小合法布局本身必须通过。
  const ok = h.window.StudioLayout.compile(MINIMAL());
  assert.deepEqual(Array.from(ok.tabs, p => p.id), ['overview', 'settings']);
  assert.equal(ok.owner('network-editor').id, 'network');
});

test('rejections use fixed Chinese messages without echoing input', () => {
  const h = harness();
  const attempts = [
    [{ id: 'SECRET-id', title: '总览', components: [] }],
    [{ id: 'overview', title: 'SECRET 标题', components: [1] }],
    withBase(pages => { pages[0].shortcuts = ['SECRET-widget']; })
  ];
  for (const pages of attempts) {
    let caught = null;
    try {
      h.window.StudioLayout.compile(pages);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught);
    assert.equal(caught.code, 'layout.invalid');
    assert.match(caught.message, /布局数据无效/);
    assert.ok(!caught.message.includes('SECRET'));
  }
  // 合法布局绝不抛错，默认表始终可用。
  assert.equal(h.window.StudioLayout.compile(h.window.StudioLayout.pages).page('overview').id, 'overview');
});

test('repeated load keeps the same frozen instance', () => {
  const h = harness();
  const first = h.window.StudioLayout;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioLayout, first);
  assert.ok(Object.isFrozen(h.window.StudioLayout));
  assert.deepEqual(Object.keys(h.window.StudioLayout), ['pages', 'compile']);
});

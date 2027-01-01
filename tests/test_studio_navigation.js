'use strict';
// navigation 的隔离单测：happy-dom 窗口内加载 layout / lifecycle / navigation
// 三个经典脚本，仅覆盖挂载校验与占用、四个一级按钮点击切页、设置子页往返
// （子页高亮父级按钮、返回父页）、快捷入口单实例与 open 定位同一 slot、
// activate 瞬间面板已可见且缺工厂切换回滚原页、document.hidden 初始激活
// 与 visibilitychange 恢复、destroy 幂等解绑清空释放、仅改布局时三组件迁移
// 至网络页的 DOM 顺序；不触达任何真实设备、旧页面或全局状态。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');

const WEBUI = path.join(__dirname, '../src/webui');
const LAYOUT_SOURCE = fs.readFileSync(path.join(WEBUI, 'layout.js'), 'utf8');
const LIFECYCLE_SOURCE = fs.readFileSync(path.join(WEBUI, 'lifecycle.js'), 'utf8');
const NAVIGATION_SOURCE = fs.readFileSync(path.join(WEBUI, 'navigation.js'), 'utf8');

const plain = value => JSON.parse(JSON.stringify(value));

// 隔离窗口：只评估脚本、不加载任何外部文件；宿主 AbortController 供生命周期造信号。
function makeWindow(sources) {
  const window = new Window({ url: 'http://127.0.0.1:1/', settings: {
    disableJavaScriptFileLoading: true, disableCSSFileLoading: true,
    enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  if (!window.AbortController) window.AbortController = AbortController;
  for (const source of sources || [LAYOUT_SOURCE, LIFECYCLE_SOURCE, NAVIGATION_SOURCE]) {
    window.eval(source);
  }
  return window;
}

// 假工厂：记录 create/activate/deactivate/destroy，实例持有容器元素，
// 并记录 activate 瞬间其所在面板是否仍处于 hidden（必须为 false）。
function makeFactories(layout, log, sharedRegistry) {
  const registry = sharedRegistry || new Map();
  const factories = new Map();
  for (const page of layout.pages) {
    for (const id of page.components) {
      factories.set(id, function (slotEl, componentId) {
        log.push('create:' + componentId);
        const instance = {
          id: componentId,
          slotEl: slotEl,
          activate() {
            instance.activatedPanelHidden = slotEl.parentNode !== null && slotEl.parentNode.hidden;
            log.push('activate:' + componentId);
          },
          deactivate() { log.push('deactivate:' + componentId); },
          destroy() { log.push('destroy:' + componentId); }
        };
        registry.set(componentId, instance);
        return instance;
      });
    }
  }
  return { factories: factories, registry: registry };
}

// 现场装配：默认布局（可按需改写 config），空 root 挂在 body 上再挂载。
function setup(mutate) {
  const window = makeWindow();
  const document = window.document;
  const config = plain(window.StudioLayout.pages);
  if (mutate) mutate(config, Object.fromEntries(config.map(p => [p.id, p])));
  const layout = window.StudioLayout.compile(config);
  const log = [];
  const { factories, registry } = makeFactories(layout, log);
  const root = document.createElement('main');
  document.body.appendChild(root);
  const mount = () => window.StudioNavigation.mount(root, layout, factories);
  return { window, document, root, layout, factories, registry, log, mount, api: window.StudioNavigation };
}

// 改写 document.hidden（实例属性遮蔽原型 getter）并按需触发 visibilitychange。
function setHidden(h, hidden, fire) {
  Object.defineProperty(h.document, 'hidden', { configurable: true, get: () => hidden });
  if (fire) h.document.dispatchEvent(new h.window.Event('visibilitychange'));
}

const tab = (h, id) => h.root.querySelector('nav > button[data-page="' + id + '"]');
const entry = (h, id) => h.root.querySelector('button[data-page="' + id + '"]:not(nav > button)');
const panel = (h, id) => h.root.querySelector('#panel-' + id);
const slot = (h, id) => h.root.querySelector('[data-component="' + id + '"]');
const invalid = error => error.code === 'navigation.invalid' &&
  typeof error.message === 'string' && error.message.length > 0;

test('exposes only frozen mount, builds only with textContent and rejects bad inputs before touching the root', () => {
  const h = setup();
  assert.ok(Object.isFrozen(h.api));
  assert.deepEqual(Object.keys(h.api), ['mount']);
  assert.equal(typeof h.api.mount, 'function');
  // 重复加载保留首个实例。
  h.window.eval(NAVIGATION_SOURCE);
  h.window.eval(NAVIGATION_SOURCE);
  assert.equal(h.window.StudioNavigation, h.api);
  // 源码级不变量：不用 HTML 字符串注入、不写样式、不触达任何设备桥。
  for (const token of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'className', 'classList', 'ksu', 'XMLHttpRequest', 'fetch(']) {
    assert.ok(!NAVIGATION_SOURCE.includes(token), 'navigation.js 不得包含 ' + token);
  }
  // 非法入参整体拒绝：错误为固定中文且不回显入参。
  assert.throws(() => h.api.mount(null, h.layout, h.factories), invalid);
  assert.throws(() => h.api.mount(h.document.createTextNode('x'), h.layout, h.factories), invalid);
  h.root.appendChild(h.document.createElement('div'));
  assert.throws(() => h.mount(), invalid);
  assert.equal(h.root.childElementCount, 1); // 拒绝不改写 root
  h.root.replaceChildren(); // 清掉占位子节点，继续校验其余入参
  assert.throws(() => h.api.mount(h.root, { pages: [] }, h.factories), invalid);
  assert.throws(() => h.api.mount(h.root, h.layout, {}), invalid);
  let caught = null;
  try { h.api.mount(h.root, h.layout, {}); } catch (error) { caught = error; }
  assert.match(caught.message, /导航无效/);
  assert.ok(!caught.message.includes('pages'));
  // 缺少 StudioLifecycle 的窗口同样整体拒绝，且不写 root。
  const bare = makeWindow([LAYOUT_SOURCE, NAVIGATION_SOURCE]);
  const bareRoot = bare.document.createElement('main');
  bare.document.body.appendChild(bareRoot);
  const bareLayout = bare.StudioLayout.compile(plain(bare.StudioLayout.pages));
  assert.throws(() => bare.StudioNavigation.mount(bareRoot, bareLayout, new Map()), invalid);
  assert.equal(bareRoot.childElementCount, 0);
  const nav = h.mount();
  assert.ok(Object.isFrozen(nav));
  assert.deepEqual(Object.keys(nav), ['show', 'open', 'destroy', 'current']);
  assert.equal(nav.current, null);
  assert.deepEqual(h.log, []);
  assert.equal(h.root.childElementCount, 13); // nav + 12 个面板
});

test('four first-level tabs switch pages, panels and aria state', () => {
  const h = setup();
  const nav = h.mount();
  // 结构：四个一级按钮按 tabs 顺序，全部初始未选中、面板全部隐藏。
  const tabs = [...h.root.querySelectorAll('nav > button')];
  assert.deepEqual(tabs.map(b => b.textContent), ['总览', '分组', '订阅', '设置']);
  for (const button of tabs) {
    assert.equal(button.getAttribute('aria-pressed'), 'false');
    assert.equal(button.getAttribute('aria-controls'), 'panel-' + button.dataset.page);
  }
  const panels = [...h.root.querySelectorAll('section')];
  assert.equal(panels.length, 12);
  assert.deepEqual(panels.map(p => p.dataset.page),
    ['overview', 'groups', 'subscriptions', 'settings', 'apps', 'rules', 'home', 'network', 'core', 'logs', 'history', 'about']);
  assert.ok(panels.every(p => p.hidden));
  // 点击总览：按 components 顺序懒创建并激活，仅总览面板可见。
  tab(h, 'overview').click();
  assert.equal(nav.current, 'overview');
  assert.deepEqual(h.log, [
    'create:service-status', 'activate:service-status',
    'create:traffic', 'activate:traffic',
    'create:ai-link', 'activate:ai-link',
    'create:shared', 'activate:shared'
  ]);
  assert.ok(!panel(h, 'overview').hidden);
  for (const id of ['groups', 'subscriptions', 'settings', 'network']) assert.ok(panel(h, id).hidden, id);
  assert.equal(tab(h, 'overview').getAttribute('aria-pressed'), 'true');
  for (const id of ['groups', 'subscriptions', 'settings']) {
    assert.equal(tab(h, id).getAttribute('aria-pressed'), 'false', id);
  }
  // 点击分组：先停用旧组件再创建新组件。
  tab(h, 'groups').click();
  assert.equal(nav.current, 'groups');
  assert.deepEqual(h.log.slice(8), [
    'deactivate:service-status', 'deactivate:traffic', 'deactivate:ai-link', 'deactivate:shared',
    'create:group-runtime', 'activate:group-runtime',
    'create:group-editor', 'activate:group-editor'
  ]);
  assert.ok(panel(h, 'overview').hidden);
  assert.ok(!panel(h, 'groups').hidden);
  assert.equal(tab(h, 'groups').getAttribute('aria-pressed'), 'true');
  assert.equal(tab(h, 'overview').getAttribute('aria-pressed'), 'false');
  // 点击订阅与设置：同样切换，各自组件只创建一次。
  tab(h, 'subscriptions').click();
  assert.equal(nav.current, 'subscriptions');
  assert.deepEqual(h.log.slice(16), ['deactivate:group-runtime', 'deactivate:group-editor',
    'create:subscription-editor', 'activate:subscription-editor']);
  tab(h, 'settings').click();
  assert.equal(nav.current, 'settings');
  assert.deepEqual(h.log.slice(20), ['deactivate:subscription-editor',
    'create:settings-menu', 'activate:settings-menu']);
  // 重复点击同一页不重复激活，切回总览不重复创建（单实例）。
  const size = h.log.length;
  tab(h, 'settings').click();
  assert.equal(h.log.length, size);
  tab(h, 'overview').click();
  assert.equal(nav.current, 'overview');
  assert.deepEqual(h.log.slice(size), ['deactivate:settings-menu',
    'activate:service-status', 'activate:traffic', 'activate:ai-link', 'activate:shared']);
  assert.equal(h.log.filter(e => e.startsWith('create:')).length, 8);
});

test('settings sub-page roundtrip: entry buttons, parent tab highlight and back button', () => {
  const h = setup();
  const nav = h.mount();
  tab(h, 'settings').click();
  assert.deepEqual(h.log, ['create:settings-menu', 'activate:settings-menu']);
  // 子页入口挂在设置面板内，按 pages 顺序，指向各自面板。
  const entries = [...panel(h, 'settings').querySelectorAll('button')];
  assert.deepEqual(entries.map(b => b.textContent),
    ['应用白名单', '分流规则', '回家与内网', '网络设置', '核心管理', '日志', '历史恢复', '关于']);
  for (const button of entries) {
    assert.equal(button.getAttribute('aria-controls'), 'panel-' + button.dataset.page);
  }
  // 进入网络设置子页：子页可见、父页按钮高亮、父页面板让位。
  entry(h, 'network').click();
  assert.equal(nav.current, 'network');
  assert.deepEqual(h.log.slice(2), ['deactivate:settings-menu', 'create:network-editor', 'activate:network-editor']);
  assert.ok(!panel(h, 'network').hidden);
  assert.ok(panel(h, 'settings').hidden);
  assert.equal(tab(h, 'settings').getAttribute('aria-pressed'), 'true');
  for (const id of ['overview', 'groups', 'subscriptions']) {
    assert.equal(tab(h, id).getAttribute('aria-pressed'), 'false', id);
  }
  // 返回父页按钮位于子页面板内。
  const back = panel(h, 'network').querySelector('button');
  assert.equal(back.textContent, '返回设置');
  assert.equal(back.getAttribute('aria-controls'), 'panel-settings');
  back.click();
  assert.equal(nav.current, 'settings');
  assert.ok(!panel(h, 'settings').hidden);
  assert.ok(panel(h, 'network').hidden);
  assert.equal(tab(h, 'settings').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(h.log.slice(5), ['deactivate:network-editor', 'activate:settings-menu']);
  assert.equal(h.log.filter(e => e === 'create:settings-menu').length, 1); // 单实例
  // 直达其他设置子页同样只高亮父页按钮。
  entry(h, 'apps').click();
  assert.equal(nav.current, 'apps');
  assert.equal(tab(h, 'settings').getAttribute('aria-pressed'), 'true');
  assert.ok(!panel(h, 'apps').hidden);
  assert.equal(h.log.filter(e => e === 'create:apps-editor').length, 1);
});

test('shortcuts show target page titles and open focuses the very same slot with a single instance', () => {
  const h = setup();
  const nav = h.mount();
  // 快捷入口显示目标页标题（经 owner 路由），指向目标面板。
  const shortcuts = [...panel(h, 'overview').querySelectorAll('button')];
  assert.deepEqual(shortcuts.map(b => b.textContent), ['应用白名单', '日志']);
  assert.deepEqual(shortcuts.map(b => b.dataset.open), ['apps-editor', 'logs-view']);
  assert.deepEqual(shortcuts.map(b => b.getAttribute('aria-controls')), ['panel-apps', 'panel-logs']);
  // 点击快捷（初始未选中任何页）：直达目标页、创建单实例并 focus 同一 slot。
  shortcuts[0].click();
  assert.equal(nav.current, 'apps');
  assert.deepEqual(h.log, ['create:apps-editor', 'activate:apps-editor']);
  assert.ok(!panel(h, 'apps').hidden);
  assert.equal(tab(h, 'settings').getAttribute('aria-pressed'), 'true'); // apps 是设置子页
  const appsSlot = slot(h, 'apps-editor');
  assert.strictEqual(h.registry.get('apps-editor').slotEl, appsSlot); // 工厂与 DOM 是同一 slot
  assert.equal(h.document.activeElement, appsSlot);
  // 控制器 open 同样路由、定位并 focus。
  nav.open('logs-view');
  assert.equal(nav.current, 'logs');
  assert.equal(h.log.filter(e => e === 'create:logs-view').length, 1);
  assert.equal(h.document.activeElement, slot(h, 'logs-view'));
  assert.ok(!panel(h, 'logs').hidden);
  // 离开再回到目标：仍单实例，仅重新激活。
  tab(h, 'overview').click();
  nav.open('apps-editor');
  assert.equal(nav.current, 'apps');
  assert.equal(h.log.filter(e => e === 'create:apps-editor').length, 1);
  assert.equal(h.log.filter(e => e === 'activate:apps-editor').length, 2);
  assert.equal(h.document.activeElement, appsSlot);
  // 非法 open 在切换前整体拒绝。
  assert.throws(() => nav.open('ghost-widget'), invalid);
  assert.throws(() => nav.open('overview'), invalid); // 页面 id 不是组件 id
  assert.throws(() => nav.open(42), invalid);
  assert.equal(nav.current, 'apps');
});

test('components activate with an already visible panel and a rejected switch rolls the DOM back', () => {
  const h = setup();
  const nav = h.mount();
  // 首次显示：每个组件 activate 瞬间所在面板必须已经可见。
  nav.show('overview');
  for (const id of ['service-status', 'traffic', 'ai-link', 'shared']) {
    assert.equal(h.registry.get(id).activatedPanelHidden, false, id);
  }
  // 切页：目标组件 activate 瞬间面板同样可见。
  tab(h, 'groups').click();
  for (const id of ['group-runtime', 'group-editor']) {
    assert.equal(h.registry.get(id).activatedPanelHidden, false, id);
  }
  // 快捷入口（open 路由）：目标组件 activate 瞬间面板可见。
  nav.show('overview');
  nav.open('apps-editor');
  assert.equal(h.registry.get('apps-editor').activatedPanelHidden, false);
  // 缺失工厂的目标页：切换被生命周期整体拒绝，DOM 与 aria 回滚原页。
  h.factories.delete('subscription-editor');
  assert.throws(() => nav.show('subscriptions'), e => e.code === 'lifecycle.invalid');
  assert.equal(nav.current, 'apps');
  assert.ok(!panel(h, 'apps').hidden);
  assert.ok(panel(h, 'subscriptions').hidden);
  assert.equal(tab(h, 'settings').getAttribute('aria-pressed'), 'true');
  for (const id of ['overview', 'groups', 'subscriptions']) {
    assert.equal(tab(h, id).getAttribute('aria-pressed'), 'false', id);
  }
  // 原页现场未被破坏：同页重复选择不重复激活，工厂恢复后即可正常切换。
  const size = h.log.length;
  nav.show('apps');
  assert.equal(h.log.length, size);
  const { factories } = makeFactories(h.layout, [], h.registry);
  h.factories.set('subscription-editor', factories.get('subscription-editor'));
  nav.show('subscriptions');
  assert.equal(nav.current, 'subscriptions');
  assert.ok(!panel(h, 'subscriptions').hidden);
  assert.equal(h.registry.get('subscription-editor').activatedPanelHidden, false);
});

test('document.hidden gates the initial activation and visibilitychange restores it', () => {
  // 初始隐藏：选中只记录，不创建；恢复可见立即按序激活。
  const h = setup();
  setHidden(h, true, false);
  const nav = h.mount();
  nav.show('overview');
  assert.equal(nav.current, 'overview');
  assert.deepEqual(h.log, []);
  assert.ok(!panel(h, 'overview').hidden); // 导航状态照常同步
  setHidden(h, false, true);
  assert.equal(h.log.length, 8);
  assert.deepEqual(h.log.filter(e => e.startsWith('create:')),
    ['create:service-status', 'create:traffic', 'create:ai-link', 'create:shared']);
  // 再次隐藏：停用全部，实例与选中保留。
  const signal = h.log.length;
  setHidden(h, true, true);
  assert.deepEqual(h.log.slice(signal),
    ['deactivate:service-status', 'deactivate:traffic', 'deactivate:ai-link', 'deactivate:shared']);
  assert.equal(nav.current, 'overview');
  // 隐藏期间换页：不创建；恢复时只激活新页。
  nav.show('groups');
  assert.equal(nav.current, 'groups');
  assert.equal(h.log.length, signal + 4);
  setHidden(h, false, true);
  assert.deepEqual(h.log.slice(signal + 4), [
    'create:group-runtime', 'activate:group-runtime',
    'create:group-editor', 'activate:group-editor'
  ]);
  // 总览组件全程单实例。
  assert.equal(h.log.filter(e => e === 'create:service-status').length, 1);
  // 初始可见的挂载立即激活（无 visibilitychange 事件也能工作）。
  const h2 = setup();
  const nav2 = h2.mount();
  nav2.show('settings');
  assert.deepEqual(h2.log, ['create:settings-menu', 'activate:settings-menu']);
});

test('destroy is idempotent: unbinds, clears the root, releases in creation order', () => {
  const h = setup();
  const nav = h.mount();
  tab(h, 'overview').click();
  nav.open('apps-editor');
  // 重复挂载同一 root 整体拒绝且现场不变。
  assert.throws(() => h.mount(), invalid);
  assert.equal(h.root.childElementCount, 13);
  // 销毁：按创建顺序释放、清空 root、解绑监听。
  nav.destroy();
  assert.deepEqual(h.log.filter(e => e.startsWith('destroy:')), [
    'destroy:service-status', 'destroy:traffic', 'destroy:ai-link', 'destroy:shared', 'destroy:apps-editor'
  ]);
  assert.equal(h.root.childElementCount, 0);
  assert.equal(nav.current, null);
  // 解绑验证：可见性翻转不再产生任何钩子调用，也不抛错。
  const size = h.log.length;
  setHidden(h, true, true);
  setHidden(h, false, true);
  assert.equal(h.log.length, size);
  // 幂等：二次销毁无任何钩子。
  nav.destroy();
  assert.equal(h.log.length, size);
  // 销毁后一切操作整体拒绝。
  assert.throws(() => nav.show('overview'), invalid);
  assert.throws(() => nav.open('apps-editor'), invalid);
  assert.equal(nav.current, null);
  assert.equal(h.root.childElementCount, 0);
  // 销毁后的空 root 允许重新挂载，得到全新控制器。
  const nav2 = h.mount();
  assert.ok(Object.isFrozen(nav2));
  assert.equal(nav2.current, null);
  nav2.show('groups');
  assert.equal(nav2.current, 'groups');
  assert.deepEqual(h.log.slice(size), ['create:group-runtime', 'activate:group-runtime',
    'create:group-editor', 'activate:group-editor']);
  assert.ok(!panel(h, 'groups').hidden);
});

test('a layout-only change moves service-status/traffic/shared to network with the same DOM order', () => {
  const h = setup((config, byId) => {
    byId.overview.components = ['ai-link'];
    byId.network.components = ['service-status', 'traffic', 'network-editor', 'shared'];
  });
  const nav = h.mount();
  // 总览面板只剩 ai-link 的 slot。
  assert.deepEqual([...panel(h, 'overview').querySelectorAll('[data-component]')].map(el => el.dataset.component),
    ['ai-link']);
  // 网络面板 slot 按新布局顺序，返回按钮在最前。
  const networkChildren = [...panel(h, 'network').children];
  assert.equal(networkChildren[0].tagName, 'BUTTON');
  assert.equal(networkChildren[0].textContent, '返回设置');
  assert.deepEqual(networkChildren.slice(1).map(el => el.dataset.component),
    ['service-status', 'traffic', 'network-editor', 'shared']);
  // 打开网络页：被移入的组件按新顺序懒创建。
  nav.show('network');
  assert.equal(nav.current, 'network');
  assert.deepEqual(h.log, [
    'create:service-status', 'activate:service-status',
    'create:traffic', 'activate:traffic',
    'create:network-editor', 'activate:network-editor',
    'create:shared', 'activate:shared'
  ]);
  // open 定位同一 slot 并 focus。
  nav.open('traffic');
  assert.equal(nav.current, 'network');
  assert.equal(h.document.activeElement, slot(h, 'traffic'));
  assert.strictEqual(h.registry.get('traffic').slotEl, slot(h, 'traffic'));
  // 快捷入口不受仅改布局影响，仍显示目标页标题。
  nav.show('overview');
  assert.deepEqual([...panel(h, 'overview').querySelectorAll('button')].map(b => b.textContent),
    ['应用白名单', '日志']);
  assert.equal(h.log.filter(e => e === 'create:ai-link').length, 1);
});

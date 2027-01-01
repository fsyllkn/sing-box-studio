'use strict';
// 布局试点（pilot）的全链路集成测试：happy-dom 提供真实 DOM，接入真实
// layout / lifecycle / navigation / service-state / root-bridge 源码、真实
// service-status / traffic / shared 组件与根目录 studio-traffic.js 的真实
// 采集逻辑；仅 ksu.exec（严格记录并只回放固定命令，绝不真实执行）、
// WebSocket、版本守卫与 shared 的配置上下文为假，其余组件一律无操作桩。
// 共用同一装配函数与断言，先跑默认布局，再仅改布局把三张卡片移到网络页
// （调整顺序）并加指向 shared 的快捷入口。覆盖：owner 与 DOM 顺序、快捷
// 定位同一实例、同一次激活仅一次 service.status 与一条活连接、隐藏/切页
// 断开再入恢复、共享开关仅一次 save 请求并解码核对 revision 与 enabled、
// 版本不匹配不再写、销毁清理。绝不触达真实设备、模块路径或网络。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');

const read = name => fs.readFileSync(path.join(__dirname, '../src/webui', name), 'utf8');
const LAYOUT_SOURCE = read('layout.js');
const NAVIGATION_SOURCE = read('navigation.js');
const LIFECYCLE_SOURCE = read('lifecycle.js');
const STATE_SOURCE = read('service-state.js');
const BRIDGE_SOURCE = read('root-bridge.js');
const STATUS_SOURCE = read('components/service-status.js');
const SHARED_SOURCE = read('components/shared.js');
const CARD_SOURCE = read('components/traffic.js');
// 根目录的原件：模板与采集算法都复用它，绝不重写。
const WIDGET_SOURCE = fs.readFileSync(path.join(__dirname, '../studio-traffic.js'), 'utf8');
const TEMPLATE_HTML = fs.readFileSync(path.join(__dirname, '../studio-traffic.html'), 'utf8');

// root-bridge 白名单里的固定命令：假 ksu.exec 只按这些字面量回放。
const STUDIO = '/data/adb/modules/A_sh_singbox_studio/scripts/studio';
const SHARED_SCRIPT = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/shared-settings.sh';
const STATUS_CMD = STUDIO + ' service status';
const READ_CUSTOM_CMD = SHARED_SCRIPT + ' read custom';
const SAVE_PREFIX = SHARED_SCRIPT + ' save custom ';
const REV = 'a'.repeat(64);
const REV2 = 'b'.repeat(64);
const SAVE_PAYLOAD = Buffer.from(JSON.stringify({ revision: REV, enabled: true }), 'binary').toString('base64');
const SAVE_CMD = SAVE_PREFIX + SAVE_PAYLOAD;
const FIXED_COMMANDS = new Set([STATUS_CMD, READ_CUSTOM_CMD, SAVE_CMD]);

// 与 service-state 投影契约一致的样本快照；信封与 main.go 单行 JSON 一致。
const line = envelope => JSON.stringify(envelope) + '\n';
const pretty = value => JSON.stringify(value, null, 2) + '\n';
const SERVICE_DATA = {
  service: 'on', status: 'running', elapsedMs: 1200,
  selectedComplete: false, fallbackEmpty: false,
  source: 'web', providerCount: 3, panelPort: 9090, hasSecret: false
};
const decode = payload => JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));

const plain = value => JSON.parse(JSON.stringify(value));
const flush = () => new Promise(resolve => setTimeout(resolve, 1));
const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };

// 全链路夹具：真布局 + 真导航 + 真生命周期 + 真状态源 + 真桥（root-bridge
// 原件）+ 三张真实卡片；假 ksu.exec（只回放固定命令）、假 WebSocket、假
// 版本守卫与假 context（custom 目标），其余组件无操作。定时器与时钟手动驱动。
function fixture(options = {}) {
  const window = new Window({ url: 'http://127.0.0.1:1/', settings: {
    disableJavaScriptFileLoading: true, disableCSSFileLoading: true,
    enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  if (!window.AbortController) window.AbortController = AbortController;
  if (!window.btoa) window.btoa = input => Buffer.from(input, 'binary').toString('base64');
  let clock = 1000;
  const timers = new Map(); let nextId = 1;
  window.performance = { now: () => clock };
  window.setTimeout = (fn, delay = 0) => {
    const id = nextId++; timers.set(id, { fn, due: clock + (Number(delay) || 0) }); return id;
  };
  window.clearTimeout = id => { timers.delete(id); };
  const sockets = [];
  class MockSocket {  // 手动驱动 open/message/close
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(String(data)); }
    open() { if (this.readyState !== 0) return; this.readyState = 1; if (this.onopen) this.onopen({}); }
    message(data) {
      if (this.readyState !== 1) return;
      if (this.onmessage) this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) });
    }
    close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; if (this.onclose) this.onclose({ code }); }
  }
  window.WebSocket = MockSocket;
  // 假版本守卫：默认放行，可切换为抛错（版本不匹配）。
  let guardOk = true;
  window.__studioGuardConfigWrite = () => { if (!guardOk) throw new Error('版本不一致'); };
  // 假 ksu.exec：严格记录全部调用并只回放固定命令，绝不真实执行。
  const calls = [];
  const replies = new Map([
    [STATUS_CMD, [0, line({ schema: 1, ok: true, code: 'service.status', message: '状态获取成功', data: SERVICE_DATA })]],
    [READ_CUSTOM_CMD, [0, line({ revision: REV, enabled: false })]],
    [SAVE_CMD, [0, pretty({ revision: REV2, enabled: true })]]
  ]);
  window.ksu = {
    exec(command, options, callbackName) {
      calls.push({ command, options, callbackName });
      const reply = replies.get(command);
      if (reply !== undefined) window[callbackName](reply[0], reply[1]);
    }
  };
  for (const source of [LAYOUT_SOURCE, NAVIGATION_SOURCE, LIFECYCLE_SOURCE,
    STATE_SOURCE, BRIDGE_SOURCE, STATUS_SOURCE, SHARED_SOURCE, WIDGET_SOURCE, CARD_SOURCE]) window.eval(source);
  const document = window.document;

  // 可信 studio-traffic.html 生成模板：组件只克隆，绝不拼 HTML 字符串。
  const template = document.createElement('template');
  template.innerHTML = TEMPLATE_HTML;

  // 真桥 + 真状态源；假 context：custom 目标、非完整配置、不忙。
  const bridge = window.StudioBridge;
  const state = window.StudioServiceState.create(bridge);
  const cfg = { target: 'custom', selectedComplete: false, busy: false };
  const listeners = new Set();
  const context = {
    current() { return cfg; },
    subscribe(signal, fn) { listeners.add(fn); signal.addEventListener('abort', () => listeners.delete(fn)); }
  };

  const factories = new Map();
  factories.set('service-status', window.StudioServiceStatus.factory(state));
  factories.set('traffic', window.StudioTrafficCard.factory(state, bridge, template));
  factories.set('shared', window.StudioSharedCard.factory(bridge, context));
  factories.set('stub', () => ({ activate() {}, deactivate() {}, destroy() {} }));

  const config = plain(window.StudioLayout.pages);
  if (options.mutate) options.mutate(config, Object.fromEntries(config.map(p => [p.id, p])));
  const layout = window.StudioLayout.compile(config);

  // 工厂调用记录：每个组件只创建一次，快捷/切页都定位同一实例与同一 slot。
  const made = new Map();
  const wrapped = new Map();
  for (const page of layout.pages) {
    for (const id of page.components) {
      if (wrapped.has(id)) continue;
      const factory = factories.get(id) || factories.get('stub');
      wrapped.set(id, (slot, cid) => {
        const rec = made.get(cid) || { count: 0, slot: null };
        rec.count += 1; rec.slot = slot; made.set(cid, rec);
        return factory(slot, cid);
      });
    }
  }
  const root = document.createElement('main');
  document.body.appendChild(root);
  const nav = window.StudioNavigation.mount(root, layout, wrapped);

  const slotOf = id => root.querySelector('[data-component="' + id + '"]');
  return {
    window, document, nav, root, layout, calls, sockets, made, slotOf, settle,
    text: id => { const node = slotOf('traffic').querySelector('#' + id); return node === null ? null : node.textContent; },
    pending: () => timers.size,
    async show(page) { nav.show(page); await settle(); },
    setHidden(hidden) {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      document.dispatchEvent(new window.Event('visibilitychange'));
    },
    setGuardPass(ok) { guardOk = ok; },
    toggle: () => slotOf('shared').querySelector('input.studio-shared-toggle'),
    hint: () => slotOf('shared').querySelector('p.studio-shared-hint').textContent,
    async flick(checked) { const toggle = this.toggle(); toggle.checked = checked; await toggle.dispatchEvent(new window.Event('change')); }
  };
}

// 结构断言：面板按 pages 顺序、slot 按 components 顺序且与 owner 一致、
// 一级按钮按 tabs 顺序、快捷入口按 owner 标注（初始无选中页，全部隐藏）。
function assertShell(fx) {
  // window.eval 里的数组是跨 realm 对象：统一经 JSON 投影回宿主再比较。
  assert.deepEqual([...fx.root.querySelectorAll('nav > button')].map(b => b.dataset.page),
    plain(fx.layout.tabs.map(t => t.id)));
  const panels = [...fx.root.querySelectorAll('section')];
  assert.deepEqual(panels.map(p => p.dataset.page), plain(fx.layout.pages.map(p => p.id)));
  for (const page of fx.layout.pages) {
    const panel = fx.root.querySelector('#panel-' + page.id);
    assert.ok(panel.hidden);
    const slots = [...panel.children].filter(el => el.hasAttribute('data-component'));
    assert.deepEqual(slots.map(s => s.dataset.component), plain(page.components));
    for (const id of page.components) {
      assert.equal(fx.layout.owner(id).id, page.id);
      assert.equal(slots.find(s => s.dataset.component === id).closest('section').dataset.page, page.id);
    }
    if (page.shortcuts === undefined) continue;
    for (const target of page.shortcuts) {
      const owner = fx.layout.owner(target);
      const button = panel.querySelector('[data-open="' + target + '"]');
      assert.ok(button !== null);
      assert.equal(button.textContent, owner.title);
      assert.equal(button.getAttribute('aria-controls'), 'panel-' + owner.id);
    }
  }
}

// 行为断言（默认与改布局配置共用）：同一次激活仅一次 service.status 与
// 一条活连接；共享开关仅一次 save 请求并解码核对；版本不匹配不再写；
// 隐藏与切页断开、再入恢复；销毁清理。
async function assertLivePage(fx, home, away) {
  const status = () => fx.calls.filter(c => c.command === STATUS_CMD).length;
  const readCustom = () => fx.calls.filter(c => c.command === READ_CUSTOM_CMD).length;
  const saves = () => fx.calls.filter(c => c.command === SAVE_CMD).length;

  await fx.show(home);
  // 同一次激活：状态卡与速率卡复用同一在途读取，shared 只读一次 custom。
  assert.equal(status(), 1);
  assert.equal(readCustom(), 1);
  await fx.settle();
  assert.equal(fx.sockets.length, 1); // 一条活连接
  assert.equal(fx.sockets[0].url, 'ws://127.0.0.1:9090/traffic');
  assert.equal(fx.pending(), 1); // 仅一条静默看门狗
  fx.sockets[0].open();
  fx.sockets[0].message({ up: 51200, down: 0 });
  assert.equal(fx.text('traffic-up'), '50.0 KB/s');
  assert.equal(fx.slotOf('service-status').querySelector('.service-status-title').textContent, '运行中 · 用户配置');

  // 共享开关：仅一次 save 请求，解码核对 revision 与 enabled。
  await fx.flick(true);
  await fx.settle();
  assert.equal(saves(), 1);
  const save = fx.calls.find(c => c.command === SAVE_CMD);
  assert.equal(save.options, '{}');
  assert.deepEqual(decode(save.command.slice(SAVE_PREFIX.length)), { revision: REV, enabled: true });
  assert.equal(fx.hint(), '热点代理已开启 · 待应用，请启动或重启核心。');

  // 版本不匹配：守卫抛错，不再发起任何写入。
  fx.setGuardPass(false);
  const before = fx.calls.length;
  await fx.flick(false);
  await fx.settle();
  assert.equal(fx.calls.length, before); // 不再写：没有任何新命令
  assert.equal(saves(), 1);
  assert.equal(fx.toggle().checked, true); // 回弹到确认状态
  assert.equal(fx.hint(), 'WebUI 与模块版本不一致，已阻止保存共享代理。');
  fx.setGuardPass(true);

  // 隐藏断开且无残留定时器；重新可见读取新状态并恢复连接。
  fx.setHidden(true);
  assert.equal(fx.sockets[0].readyState, 3);
  assert.equal(fx.pending(), 0);
  fx.setHidden(false);
  await fx.settle();
  assert.equal(status(), 2);
  assert.equal(readCustom(), 2);
  assert.equal(fx.sockets.length, 2);
  fx.sockets[1].open();
  fx.sockets[1].message({ up: 0, down: 0 });
  assert.equal(fx.text('traffic-up'), '0 B/s');

  // 切页断开；再入恢复且仍只有一条活连接。
  await fx.show(away);
  assert.equal(fx.sockets[1].readyState, 3);
  assert.equal(fx.pending(), 0);
  await fx.show(home);
  assert.equal(status(), 3);
  await fx.settle();
  assert.equal(fx.sockets.length, 3);
  fx.sockets[2].open();
  fx.sockets[2].message({ up: 102400, down: 204800 });
  assert.equal(fx.text('traffic-up'), '100 KB/s');
}

// 快捷断言：点击快捷入口路由到 owner 页、聚焦工厂拿到的同一 slot、
// 定位同一实例（重复进入绝不二次创建）。
async function assertShortcuts(fx, home) {
  for (const page of fx.layout.pages) {
    if (page.shortcuts === undefined) continue;
    for (const target of page.shortcuts) {
      const owner = fx.layout.owner(target);
      const button = fx.root.querySelector('#panel-' + page.id + ' [data-open="' + target + '"]');
      const once = Math.max((fx.made.get(target) || { count: 0 }).count, 1);
      for (let i = 0; i < 2; i++) { // 两次经快捷进入：仍是同一实例
        button.click();
        assert.equal(fx.nav.current, owner.id);
        assert.equal(fx.document.activeElement, fx.slotOf(target));
        assert.equal(fx.made.get(target).slot, fx.slotOf(target));
        assert.equal(fx.made.get(target).count, once);
        await fx.show(home);
      }
    }
  }
}

// 销毁断言：三卡片 slot 清空、连接断开、无定时器；迟到帧与可见性事件
// 不再产生任何命令；只出现过白名单内的固定命令。
async function assertTeardown(fx, home) {
  const slots = ['service-status', 'traffic', 'shared'].map(fx.slotOf);
  const socket = fx.sockets[fx.sockets.length - 1];
  const before = fx.calls.length;
  fx.nav.destroy();
  for (const slot of slots) {
    assert.equal(slot.childElementCount, 0);
    assert.equal(slot.textContent, '');
  }
  assert.equal(socket.readyState, 3); // 采集停止
  assert.equal(fx.pending(), 0);
  socket.message({ up: 999999, down: 999999 }); // 迟到帧无处可写
  fx.setHidden(true); // 监听已解绑
  await fx.settle();
  assert.equal(fx.calls.length, before); // 不再发起任何命令
  for (const call of fx.calls) {
    assert.ok(FIXED_COMMANDS.has(call.command), call.command);
    assert.equal(call.options, '{}');
  }
  fx.nav.destroy(); // 幂等
  assert.throws(() => fx.nav.show(home), e => e.code === 'navigation.invalid');
}

test('pilot on the default layout: owners, one status read, one live socket, one save, teardown', async () => {
  const fx = fixture();
  assertShell(fx);
  await assertLivePage(fx, 'overview', 'groups');
  await assertShortcuts(fx, 'overview');
  await assertTeardown(fx, 'overview');
});

test('pilot after a layout-only move to network with adjusted order and a shared shortcut', async () => {
  const fx = fixture({ mutate: (config, byId) => {
    byId.overview.components = ['ai-link'];
    byId.network.components = ['shared', 'traffic', 'service-status', 'network-editor'];
    byId.overview.shortcuts = ['apps-editor', 'logs-view', 'shared'];
  }});
  assertShell(fx);
  // 仅改布局：三张卡片都挂到 network 且按新顺序，总览页不再有它们的 slot。
  const order = [...fx.root.querySelector('#panel-network').children]
    .filter(el => el.hasAttribute('data-component')).map(el => el.dataset.component);
  assert.deepEqual(order, ['shared', 'traffic', 'service-status', 'network-editor']);
  for (const id of ['service-status', 'traffic', 'shared']) {
    assert.equal(fx.slotOf(id).closest('section').dataset.page, 'network');
    assert.equal(fx.root.querySelector('#panel-overview [data-component="' + id + '"]'), null);
  }
  await assertLivePage(fx, 'network', 'overview');
  await assertShortcuts(fx, 'network');
  await assertTeardown(fx, 'network');
});

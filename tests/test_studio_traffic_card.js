'use strict';
// traffic 卡片的全链路隔离集成测试：happy-dom 提供真实 DOM，接入真实
// layout / navigation / lifecycle / service-state 源码、真实 service-status
// 与 traffic 组件和根目录 studio-traffic.js 的真实采集逻辑；仅 WebSocket
// 与 bridge 为假（内存中手动驱动）。覆盖：同页仅一次状态查询、重复刷新
// 不多连接、隐藏断开且无旧快照重连、恢复重连、仅改布局把 traffic 迁到
// 网络页、带密钥只走 bridge.trafficTotals、读取失败/停机清旧、销毁不再
// 采集。绝不触达真实设备、模块路径或网络。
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
const STATUS_SOURCE = read('components/service-status.js');
const CARD_SOURCE = read('components/traffic.js');
// 根目录的原件：模板与采集算法都复用它，绝不重写。
const WIDGET_SOURCE = fs.readFileSync(path.join(__dirname, '../studio-traffic.js'), 'utf8');
const TEMPLATE_HTML = fs.readFileSync(path.join(__dirname, '../studio-traffic.html'), 'utf8');

const plain = value => JSON.parse(JSON.stringify(value));
const flush = () => new Promise(resolve => setTimeout(resolve, 1));
const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };

// 与 service-state 投影契约一致的样本数据；overwrites 逐用例覆盖。
const BASE = {
  service: 'on', status: 'running', elapsedMs: 1200,
  selectedComplete: false, fallbackEmpty: false,
  source: 'web', providerCount: 3, panelPort: 9090, hasSecret: false
};
const data = overwrites => Object.assign({}, BASE, overwrites);

// 全链路夹具：真布局 + 真导航 + 真生命周期 + 真状态源 + 真状态卡片 +
// 真速率卡片（复用根目录 studio-traffic.js），假 WebSocket 与假 bridge；
// 定时器与时钟手动驱动，一次 step 推进连接、帧与退避。
function fixture(options = {}) {
  const window = new Window({ url: 'http://127.0.0.1:1/', settings: {
    disableJavaScriptFileLoading: true, disableCSSFileLoading: true,
    enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  if (!window.AbortController) window.AbortController = AbortController;
  let clock = 1000;
  const timers = new Map(); let nextId = 1;
  window.performance = { now: () => clock };
  window.setTimeout = (fn, delay = 0) => {
    const id = nextId++; timers.set(id, { fn, due: clock + (Number(delay) || 0) }); return id;
  };
  window.clearTimeout = id => { timers.delete(id); };
  const sockets = [];
  class MockSocket {  // 手动驱动 open/message/close/fail
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(String(data)); }
    open() { if (this.readyState !== 0) return; this.readyState = 1; if (this.onopen) this.onopen({}); }
    message(data) {
      if (this.readyState !== 1) return;
      if (this.onmessage) this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) });
    }
    close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; if (this.onclose) this.onclose({ code }); }
    fail() { if (this.readyState === 3) return; if (this.onerror) this.onerror({}); this.readyState = 3; if (this.onclose) this.onclose({ code: 1006 }); }
  }
  window.WebSocket = MockSocket;
  for (const source of [LAYOUT_SOURCE, NAVIGATION_SOURCE, LIFECYCLE_SOURCE,
    STATE_SOURCE, STATUS_SOURCE, WIDGET_SOURCE, CARD_SOURCE]) window.eval(source);
  const document = window.document;

  // 可信 studio-traffic.html 生成模板：组件只克隆，绝不拼 HTML 字符串。
  const template = document.createElement('template');
  template.innerHTML = TEMPLATE_HTML;

  const reads = [];
  const readCalls = [];
  const totalsCalls = [];
  const totalsQueue = (options.totals || []).slice();
  const bridge = {
    read(name) { readCalls.push(name); return new Promise((resolve, reject) => reads.push({ resolve, reject })); },
    trafficTotals() {
      totalsCalls.push(Array.from(arguments));
      const value = totalsQueue.shift();
      return value === undefined ? Promise.reject(new Error('traffic.unavailable')) : Promise.resolve(value);
    }
  };
  const state = window.StudioServiceState.create(bridge);

  // 组件工厂：真实状态卡片 + 真实速率卡片，其余一律桩。
  const factories = new Map();
  factories.set('service-status', window.StudioServiceStatus.factory(state));
  factories.set('traffic', window.StudioTrafficCard.factory(state, bridge, template));
  factories.set('stub', () => ({ activate() {}, deactivate() {}, destroy() {} }));

  const config = plain(window.StudioLayout.pages);
  if (options.mutate) options.mutate(config, Object.fromEntries(config.map(p => [p.id, p])));
  const layout = window.StudioLayout.compile(config);
  for (const page of layout.pages) {
    for (const id of page.components) if (!factories.has(id)) factories.set(id, factories.get('stub'));
  }
  const root = document.createElement('main');
  document.body.appendChild(root);
  const nav = window.StudioNavigation.mount(root, layout, factories);

  const fire = async () => {
    for (let guard = 0; guard < 64; guard++) {
      const due = [...timers.entries()].filter(([, t]) => t.due <= clock).sort((a, b) => a[1].due - b[1].due);
      if (!due.length) return;
      for (const [id, t] of due) { timers.delete(id); t.fn(); await settle(); }
    }
    assert.fail('timer storm: backoff never settles');
  };
  const slotOf = id => root.querySelector('[data-component="' + id + '"]');
  const fx = {
    window, document, nav, root, state, bridge, template, reads, readCalls, totalsCalls, sockets,
    slotOf,
    el: id => slotOf('traffic').querySelector('#' + id),
    text: id => { const node = slotOf('traffic').querySelector('#' + id); return node === null ? null : node.textContent; },
    line: id => { const node = slotOf('traffic').querySelector('#' + id); return node === null ? null : node.getAttribute('points'); },
    pending: () => timers.size,
    settle,
    async step(ms) { clock += ms; await fire(); },
    async show(page) { nav.show(page); await settle(); },
    resolveLast: snapshot => { reads[reads.length - 1].resolve(snapshot); },
    rejectLast: error => { reads[reads.length - 1].reject(error); },
    setHidden(hidden, fireEvent = true) {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      if (fireEvent) document.dispatchEvent(new window.Event('visibilitychange'));
    }
  };
  return fx;
}

const invalid = error => error.code === 'traffic-card.invalid' &&
  typeof error.message === 'string' && error.message.length > 0;

test('repeated load keeps the instance; factory validates state, bridge and template; instance contract', () => {
  const fx = fixture();
  const first = fx.window.StudioTrafficCard;
  fx.window.eval(CARD_SOURCE);
  fx.window.eval(CARD_SOURCE);
  assert.equal(fx.window.StudioTrafficCard, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['factory']);
  // state 必须是 StudioServiceState 的状态源。
  for (const bad of [null, undefined, {}, [], 'x', 1, { subscribe() {}, refresh: 1 }, { refresh() {} }]) {
    assert.throws(() => first.factory(bad, fx.bridge, fx.template), invalid);
  }
  // bridge 必须带 trafficTotals。
  for (const bad of [null, undefined, {}, [], 'x', 1, { read() {} }, { trafficTotals: 1 }]) {
    assert.throws(() => first.factory(fx.state, bad, fx.template), invalid);
  }
  // template 必须是由可信 HTML 生成的模板元素。
  const div = fx.document.createElement('div');
  const span = fx.document.createElement('span');
  for (const bad of [null, undefined, {}, [], 'x', 1, div, span, fx.document.createTextNode('t')]) {
    assert.throws(() => first.factory(fx.state, fx.bridge, bad), invalid);
  }
  // slot 校验与实例契约。
  assert.throws(() => first.factory(fx.state, fx.bridge, fx.template)(null), invalid);
  const instance = first.factory(fx.state, fx.bridge, fx.template)(fx.document.createElement('div'));
  assert.ok(Object.isFrozen(instance));
  assert.deepEqual(Object.keys(instance), ['activate', 'deactivate', 'destroy']);
  instance.destroy();
  instance.destroy(); // 未激活也可销毁且幂等
  // 缺少 createStudioTraffic 的窗口：实例创建整体拒绝。
  const bare = new Window({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, enableJavaScriptEvaluation: true } });
  bare.eval(LAYOUT_SOURCE);
  bare.eval(STATE_SOURCE);
  bare.eval(CARD_SOURCE);
  const bareTemplate = bare.document.createElement('template');
  bareTemplate.innerHTML = TEMPLATE_HTML;
  assert.throws(() => bare.StudioTrafficCard.factory(
    bare.StudioServiceState.create({ read() { return Promise.resolve({}); } }), fx.bridge, bareTemplate)(bare.document.createElement('div')), invalid);
});

test('component source stays native DOM: no html assembly, no global id lookups, no page names, no new algorithms', () => {
  assert.ok(!/\.(innerHTML|insertAdjacentHTML|outerHTML)\s*=/.test(CARD_SOURCE));
  assert.ok(!/getElementById|document\.write/.test(CARD_SOURCE));
  // 绝不硬编码页面名：挂载位置完全由布局决定。
  assert.ok(!/\b(overview|groups|subscriptions|settings|network|logs|history)\b/.test(CARD_SOURCE));
  // 绝不新写算法：连接、退避与速率全部复用 createStudioTraffic。
  assert.ok(!CARD_SOURCE.includes('new WebSocket'));
  assert.ok(!/backoff|Math\.pow|1024/.test(CARD_SOURCE));
});

test('one status query serves the whole page; snapshots connect once and refreshes never reconnect', async () => {
  const fx = fixture();
  await fx.show('overview');
  // 状态卡与速率卡复用同一在途读取：同页仅一次状态查询。
  assert.deepEqual(fx.readCalls, ['service.status']);
  assert.equal(fx.reads.length, 1);
  assert.equal(fx.sockets.length, 0); // 快照未落定绝不盲连
  fx.resolveLast(data({}));
  await fx.settle();
  assert.equal(fx.sockets.length, 1);
  assert.equal(fx.sockets[0].url, 'ws://127.0.0.1:9090/traffic');
  fx.sockets[0].open();
  fx.sockets[0].message({ up: 102400, down: 204800 });
  assert.equal(fx.text('traffic-up'), '100 KB/s');
  assert.equal(fx.text('traffic-down'), '200 KB/s');
  assert.equal(fx.pending(), 1); // 仅一个静默看门狗
  // 重复选择同一页：不重复激活、不重复读取。
  await fx.show('overview');
  assert.equal(fx.reads.length, 1);
  // 重复刷新：在途复用，一次只多一次读取，绝不新建连接。
  const r1 = fx.state.refresh();
  const r2 = fx.state.refresh();
  assert.equal(fx.reads.length, 2); // 第二次刷新复用在途请求
  fx.resolveLast(data({}));
  await Promise.all([r1, r2]);
  await fx.settle();
  assert.equal(fx.sockets.length, 1);
  const r3 = fx.state.refresh();
  fx.resolveLast(data({}));
  await r3;
  await fx.settle();
  assert.equal(fx.reads.length, 3);
  assert.equal(fx.sockets.length, 1); // 同端口快照重放：连接复用
  assert.equal(fx.text('traffic-up'), '100 KB/s');
  assert.equal(fx.pending(), 1);
  fx.nav.destroy();
});

test('hiding pauses without a stale reconnect; becoming visible reads fresh and reconnects', async () => {
  const fx = fixture();
  await fx.show('overview');
  fx.resolveLast(data({}));
  await fx.settle();
  fx.sockets[0].open();
  fx.sockets[0].message({ up: 102400, down: 204800 });
  assert.equal(fx.text('traffic-up'), '100 KB/s');
  assert.ok(fx.line('traffic-up-line').trim().length > 0);
  fx.setHidden(true); // 整壳隐藏：visibilitychange 真实路由
  assert.equal(fx.sockets[0].readyState, 3); // 主动断开
  assert.equal(fx.pending(), 0); // 无看门狗、无退避
  assert.equal(fx.text('traffic-up'), '—'); // pause 清旧速率
  assert.ok(fx.line('traffic-up-line').trim().length > 0); // 历史保留（pause 语义）
  fx.sockets[0].message({ up: 999999, down: 999999 }); // 旧 socket 迟到帧
  assert.equal(fx.text('traffic-up'), '—');
  fx.setHidden(false);
  await fx.settle();
  // 重新激活重新读取；新快照未落定前绝不凭旧快照重连。
  assert.equal(fx.reads.length, 2);
  assert.equal(fx.sockets.length, 1);
  fx.resolveLast(data({}));
  await fx.settle();
  assert.equal(fx.sockets.length, 2);
  fx.sockets[1].open();
  fx.sockets[1].message({ up: 0, down: 0 });
  assert.equal(fx.text('traffic-up'), '0 B/s'); // 恢复采集
  assert.match(fx.text('traffic-status'), /更新于 /);
  fx.nav.destroy();
});

test('a layout-only change moves traffic to the network page with the same behaviour', async () => {
  const fx = fixture({ mutate: (config, byId) => {
    byId.overview.components = ['service-status', 'ai-link', 'shared'];
    byId.network.components = ['network-editor', 'traffic'];
  }});
  // 真实布局改写后：traffic 挂在网络页，总览页不再有它的 slot。
  const trafficSlot = fx.slotOf('traffic');
  assert.equal(trafficSlot.closest('section').dataset.page, 'network');
  assert.equal(fx.root.querySelector('#panel-overview [data-component="traffic"]'), null);
  await fx.show('network');
  assert.deepEqual(fx.readCalls, ['service.status']); // 该页仅速率卡订阅
  fx.resolveLast(data({}));
  await fx.settle();
  assert.equal(fx.sockets.length, 1); // 与页面无关，照样连接
  fx.sockets[0].open();
  fx.sockets[0].message({ up: 51200, down: 0 });
  assert.equal(fx.text('traffic-up'), '50.0 KB/s');
  // 切回总览：traffic 不在总览组件表内，被停用并断开。
  await fx.show('overview');
  assert.equal(fx.sockets[0].readyState, 3);
  assert.equal(fx.sockets.length, 1);
  fx.resolveLast(data({})); // 总览的状态卡读取落定
  await fx.settle();
  assert.equal(fx.sockets.length, 1); // 停用期间绝不重连
  fx.nav.destroy();
});

test('a secret panel never opens a socket: totals only via bridge.trafficTotals', async () => {
  const fx = fixture({ totals: [
    { uploadTotal: 0, downloadTotal: 0 },
    { uploadTotal: 409600, downloadTotal: 819200 }
  ]});
  await fx.show('overview');
  fx.resolveLast(data({ hasSecret: true }));
  await fx.settle();
  assert.equal(fx.sockets.length, 0); // 带密钥绝不连无令牌 socket
  assert.equal(fx.totalsCalls.length, 1);
  assert.deepEqual(fx.totalsCalls[0], []); // trafficTotals 不接受任何参数
  assert.equal(fx.text('traffic-up'), '—'); // 首个快照只建基线
  assert.equal(fx.text('traffic-status'), '正在采样…');
  await fx.step(2000);
  assert.equal(fx.totalsCalls.length, 2);
  assert.equal(fx.text('traffic-up'), '200 KB/s'); // 409600 / 2s
  assert.equal(fx.text('traffic-down'), '400 KB/s');
  assert.equal(fx.sockets.length, 0);
  assert.equal(fx.reads.length, 1); // 状态源读取仍是唯一入口
  fx.nav.destroy();
});

test('a failed read or a stopped service clears stale numbers and closes the socket', async () => {
  const fx = fixture();
  await fx.show('overview');
  fx.resolveLast(data({}));
  await fx.settle();
  fx.sockets[0].open();
  fx.sockets[0].message({ up: 102400, down: 204800 });
  assert.equal(fx.text('traffic-up'), '100 KB/s');
  // 读取失败：状态源发 null，速率卡清旧并断开。
  const r1 = fx.state.refresh();
  fx.rejectLast(new Error('root 私钥 xyz-secret'));
  await r1;
  await fx.settle();
  assert.equal(fx.sockets[0].readyState, 3);
  assert.equal(fx.text('traffic-up'), '—');
  assert.equal(fx.line('traffic-up-line'), '');
  assert.equal(fx.text('traffic-status'), '核心运行后自动更新');
  assert.ok(!fx.slotOf('traffic').textContent.includes('xyz-secret')); // 绝不透传错误原文
  // 服务停机快照同样清旧且不再采集。
  const r2 = fx.state.refresh();
  fx.resolveLast(data({ service: 'off', status: 'stopped' }));
  await r2;
  await fx.settle();
  assert.equal(fx.text('traffic-up'), '—');
  assert.equal(fx.text('traffic-status'), '核心运行后自动更新');
  await fx.step(30000); // 长时间推进：无重试、无新连接
  assert.equal(fx.sockets.length, 1);
  assert.equal(fx.pending(), 0);
  assert.equal(fx.totalsCalls.length, 0);
  fx.nav.destroy();
});

test('destroy unbinds, empties the slot and never collects again', async () => {
  const fx = fixture();
  await fx.show('overview');
  fx.resolveLast(data({}));
  await fx.settle();
  fx.sockets[0].open();
  fx.sockets[0].message({ up: 102400, down: 204800 });
  const slot = fx.slotOf('traffic');
  const readsBefore = fx.reads.length;
  const toggle = fx.el('traffic-enabled');
  fx.nav.destroy();
  assert.equal(slot.childElementCount, 0); // 克隆内容整体清空
  assert.equal(slot.textContent, '');
  assert.equal(fx.sockets[0].readyState, 3); // 采集停止
  assert.equal(fx.pending(), 0);
  fx.sockets[0].message({ up: 999999, down: 999999 }); // 迟到帧无处可写
  // 开关已解绑：change 不再产生任何采集。
  toggle.checked = true;
  await toggle.dispatchEvent(new fx.window.Event('change'));
  await fx.step(30000);
  assert.equal(fx.sockets.length, 1); // 永不重连
  assert.equal(fx.reads.length, readsBefore); // 不再发起状态查询
  assert.equal(fx.totalsCalls.length, 0);
  fx.nav.destroy(); // 幂等
  assert.throws(() => fx.nav.show('overview'), e => e.code === 'navigation.invalid');
});

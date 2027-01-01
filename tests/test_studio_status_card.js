'use strict';
// service-status 组件的隔离单测：happy-dom 提供真实 DOM，接入真实
// layout / lifecycle / service-state 源码与真实组件，仅 bridge 为假（内存
// 中手动驱动读取），覆盖运行态文案、清旧信息、切页再回、隐藏迟到、
// 手动刷新与销毁，绝不触达真实设备或模块路径。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');

const read = name => fs.readFileSync(path.join(__dirname, '../src/webui', name), 'utf8');
const LAYOUT_SOURCE = read('layout.js');
const LIFECYCLE_SOURCE = read('lifecycle.js');
const STATE_SOURCE = read('service-state.js');
const COMPONENT_SOURCE = read('components/service-status.js');

const flush = () => new Promise(resolve => setTimeout(resolve, 1));
const settle = async () => { for (let i = 0; i < 4; i++) await flush(); };

// 与 service-state 投影契约一致的样本数据；overwrites 逐用例覆盖。
const BASE = {
  service: 'on', status: 'running', elapsedMs: 1200,
  selectedComplete: false, fallbackEmpty: false,
  source: 'web', providerCount: 3, panelPort: 9090, hasSecret: true
};
const data = overwrites => Object.assign({}, BASE, overwrites);

// 全链路夹具：真布局 + 真生命周期 + 真状态源 + 真组件，假 bridge。
function fixture() {
  const window = new Window({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
  window.eval(LAYOUT_SOURCE);
  window.eval(LIFECYCLE_SOURCE);
  window.eval(STATE_SOURCE);
  window.eval(COMPONENT_SOURCE);
  const document = window.document;
  const calls = [];
  const reads = [];
  const bridge = {
    read(name) {
      calls.push(name);
      return new Promise((resolve, reject) => reads.push({ resolve, reject }));
    }
  };
  const state = window.StudioServiceState.create(bridge);
  const slots = new Map();
  const slot = id => {
    if (!slots.has(id)) {
      const el = document.createElement('div');
      slots.set(id, el);
      document.body.appendChild(el);
    }
    return slots.get(id);
  };
  const factories = new Map();
  factories.set('stub', () => ({ activate() {}, deactivate() {}, destroy() {} }));
  factories.set('service-status', window.StudioServiceStatus.factory(state));
  const layout = window.StudioLayout.compile([
    { id: 'page-a', title: '页一', components: ['service-status'] },
    { id: 'page-b', title: '页二', components: ['stub'] }
  ]);
  const controller = window.StudioLifecycle.create(layout, factories, slot);
  return { window, document, calls, reads, state, slots, controller };
}

function card(fx) { return fx.slots.get('service-status').firstElementChild; }
const titleOf = fx => card(fx).querySelector('[role="status"]').textContent;
const linesOf = fx => Array.from(card(fx).querySelectorAll('.service-status-line')).map(n => n.textContent);
const elapsedOf = fx => card(fx).querySelector('.service-status-elapsed').textContent;
const refreshOf = fx => card(fx).querySelector('button.service-status-refresh');
function hintOf(fx) {
  const hint = card(fx).querySelector('p.service-status-hint');
  return hint.hidden ? null : hint.textContent;
}
// 读取中/失败时旧信息必须全部清空。
const assertCleared = fx => {
  assert.equal(elapsedOf(fx), '');
  assert.deepEqual(linesOf(fx), []);
  assert.equal(hintOf(fx), null);
};

// 启动页一后当前读取的驱动句柄。
const lastRead = fx => fx.reads[fx.reads.length - 1];

test('repeated load keeps the instance; factory validates state and slot', () => {
  const fx = fixture();
  const first = fx.window.StudioServiceStatus;
  fx.window.eval(COMPONENT_SOURCE);
  assert.equal(fx.window.StudioServiceStatus, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['factory']);
  for (const bad of [null, undefined, {}, [], 'x', 1, { subscribe() {}, refresh: 1 }, { refresh() {} }]) {
    assert.throws(() => first.factory(bad), e => e.code === 'service-status.invalid');
  }
  assert.throws(() => first.factory(fx.state)(null), e => e.code === 'service-status.invalid');
  const instance = first.factory(fx.state)(fx.document.createElement('div'));
  assert.ok(Object.isFrozen(instance));
  assert.deepEqual(Object.keys(instance), ['activate', 'deactivate', 'destroy']);
  instance.destroy();
  instance.destroy(); // 未激活也可销毁且幂等
});

test('component source stays native DOM without html assembly, id lookups or page names', () => {
  assert.ok(!/\.(innerHTML|insertAdjacentHTML|outerHTML)\s*=/.test(COMPONENT_SOURCE));
  assert.ok(!/getElementById|document\.write/.test(COMPONENT_SOURCE));
  assert.ok(!/\b(overview|groups|subscriptions|settings)\b/.test(COMPONENT_SOURCE));
  // 提示绝不写死界面方位（顶部/总览），移动卡片位置后不会误导。
  assert.ok(!COMPONENT_SOURCE.includes('顶部'));
  assert.ok(!COMPONENT_SOURCE.includes('总览'));
});

test('running-state text matrix, with each change clearing stale info', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  assert.equal(titleOf(fx), '读取中…');
  assertCleared(fx);
  assert.equal(refreshOf(fx).disabled, false);
  assert.deepEqual(fx.calls, ['service.status']);
  // [输入, {标题, 耗时行, 附加行, 提示}]：语义逐项对应原 whitelist.js。
  const CASES = [
    [data({}), {
      title: '运行中 · 用户配置',
      elapsed: '上次启动耗时 1.2 秒',
      lines: ['节点来源：订阅页 · 已加载 3 个'], hint: null
    }],
    // off 携带滞后的 running 状态：绝不显示运行中。
    [data({ service: 'off', status: 'running' }), {
      title: '已停止', elapsed: '上次启动耗时 1.2 秒', lines: [], hint: null
    }],
    [data({ service: 'off', status: 'error' }), {
      title: '已停止 · 上次启动失败', elapsed: '上次启动耗时 1.2 秒', lines: [], hint: null
    }],
    // 正式名 Studio。
    [data({ service: 'blocked', status: 'stopped' }), {
      title: '请确认 Studio 已启用、安装已完成且原模块已停用',
      elapsed: '上次启动耗时 1.2 秒', lines: [], hint: null
    }],
    [data({ service: 'recovering', status: 'running' }), {
      title: '守护进程运行中 · 用户配置', elapsed: '上次启动耗时 1.2 秒', lines: [], hint: null
    }],
    [data({ service: 'stopping', status: 'exited' }), {
      title: '正在停止…', elapsed: '上次启动耗时 1.2 秒', lines: [], hint: null
    }],
    [data({ service: 'unknown', status: 'stopped' }), {
      title: '无法确认进程身份，请刷新状态', elapsed: '上次启动耗时 1.2 秒', lines: [], hint: null
    }],
    [data({ status: 'setup', fallbackEmpty: false }), {
      title: '运行中 · 初始化模式 · 代理分组已阻断',
      elapsed: '上次启动耗时 1.2 秒',
      lines: ['节点来源：订阅页 · 已加载 3 个'],
      hint: '⚠️ 请先配置兜底节点。切换到「默认模板」，在「订阅」添加来源后再启动或重启核心。若 providers.json 已声明来源，请先补全对应节点或将清单改为 []。确认兜底可用后，再调整用户配置。'
    }],
    [data({ fallbackEmpty: true }), {
      title: '运行中 · 用户配置', elapsed: '上次启动耗时 1.2 秒',
      lines: ['节点来源：订阅页 · 已加载 3 个'],
      hint: '⚠️ 当前使用用户节点，尚未配置兜底。建议切换到「默认模板」，在「订阅」添加来源。'
    }],
    // off 不给提示，即使兜底为空。
    [data({ service: 'off', status: 'stopped', fallbackEmpty: true }), {
      title: '已停止', elapsed: '上次启动耗时 1.2 秒', lines: [], hint: null
    }],
    // selectedComplete 与实际 source 独立：仅在选中完整而实际未运行时警告。
    [data({ selectedComplete: true }), {
      title: '运行中 · 用户配置', elapsed: '上次启动耗时 1.2 秒',
      lines: ['完整配置未在运行，若已重启请查看日志。', '节点来源：订阅页 · 已加载 3 个'], hint: null
    }],
    // 实际运行完整配置：标题换文案，无警告、无来源行。
    [data({ selectedComplete: true, source: 'complete' }), {
      title: '运行中 · 完整 Sing-box 配置', elapsed: '上次启动耗时 1.2 秒', lines: [], hint: null
    }],
    [data({ source: 'primary', providerCount: 7 }), {
      title: '运行中 · 用户配置', elapsed: '上次启动耗时 1.2 秒',
      lines: ['节点来源：自定义清单 · 已加载 7 个'], hint: null
    }],
    // 毫秒换算一位小数秒；repairMs 为 0 时不出现修复段。
    [data({ timings: { buildMs: 2500, launchMs: 3000, repairMs: 0 } }), {
      title: '运行中 · 用户配置', elapsed: '上次启动耗时 1.2 秒',
      lines: ['节点来源：订阅页 · 已加载 3 个', '构建与检查 2.5 秒 · 启动 3.0 秒'], hint: null
    }],
    [data({ timings: { buildMs: 100, launchMs: 200, repairMs: 50 } }), {
      title: '运行中 · 用户配置', elapsed: '上次启动耗时 1.2 秒',
      lines: ['节点来源：订阅页 · 已加载 3 个', '构建与检查 0.1 秒 · 启动 0.2 秒 · 修复 0.1 秒'], hint: null
    }],
    // elapsedMs 为 0 不出现耗时行。
    [data({ elapsedMs: 0 }), {
      title: '运行中 · 用户配置', elapsed: '',
      lines: ['节点来源：订阅页 · 已加载 3 个'], hint: null
    }]
  ];
  for (const [input, expect] of CASES) {
    lastRead(fx).resolve(input);
    await settle();
    assert.equal(titleOf(fx), expect.title, 'title: ' + JSON.stringify(input));
    assert.equal(elapsedOf(fx), expect.elapsed, 'elapsed: ' + JSON.stringify(input));
    assert.deepEqual(linesOf(fx), expect.lines, 'lines: ' + JSON.stringify(input));
    assert.equal(hintOf(fx), expect.hint, 'hint: ' + JSON.stringify(input));
    // 下一状态经手动刷新驱动：读取中先清旧信息。
    refreshOf(fx).click();
    assert.equal(titleOf(fx), '读取中…');
    assertCleared(fx);
  }
  lastRead(fx).resolve(data({}));
  await settle();
  assert.equal(titleOf(fx), '运行中 · 用户配置');
});

test('failed or invalid reads show a fixed message only, never error text or secrets', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  lastRead(fx).resolve(data({}));
  await settle();
  assert.equal(titleOf(fx), '运行中 · 用户配置');
  refreshOf(fx).click();
  lastRead(fx).reject(new Error('root 私钥 xyz-secret'));
  await settle();
  assert.equal(titleOf(fx), '服务状态读取失败，请刷新状态。');
  assertCleared(fx);
  assert.ok(!card(fx).textContent.includes('xyz-secret'));
  assert.ok(!card(fx).textContent.includes('root'));
  // 非法数据同样按失败处理。
  refreshOf(fx).click();
  lastRead(fx).resolve({ service: 'on', bogus: 'x' });
  await settle();
  assert.equal(titleOf(fx), '服务状态读取失败，请刷新状态。');
  assertCleared(fx);
});

test('switching pages disables the card; late results while away never land', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  // 在途未落定就切走：隐藏期间迟到结果不得写入 DOM。
  fx.controller.show('page-b');
  assert.equal(refreshOf(fx).disabled, true);
  assert.equal(titleOf(fx), '读取中…');
  fx.reads[0].resolve(data({}));
  await settle();
  assert.equal(titleOf(fx), '读取中…');
  assertCleared(fx);
  // 切回：重新读取并渲染。
  fx.controller.show('page-a');
  assert.equal(fx.reads.length, 2);
  assert.equal(refreshOf(fx).disabled, false);
  fx.reads[1].resolve(data({ service: 'blocked', status: 'stopped' }));
  await settle();
  assert.equal(titleOf(fx), '请确认 Studio 已启用、安装已完成且原模块已停用');
});

test('switching back after a render keeps content while away, then re-reads', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  fx.reads[0].resolve(data({}));
  await settle();
  assert.equal(titleOf(fx), '运行中 · 用户配置');
  fx.controller.show('page-b');
  assert.equal(refreshOf(fx).disabled, true);
  // 草稿保留：内容仍在，仅停用。
  assert.equal(titleOf(fx), '运行中 · 用户配置');
  assert.deepEqual(linesOf(fx), ['节点来源：订阅页 · 已加载 3 个']);
  fx.controller.show('page-a');
  // 重新激活先清旧信息再读。
  assert.equal(titleOf(fx), '读取中…');
  assertCleared(fx);
  fx.reads[1].resolve(data({ service: 'stopping', status: 'exited' }));
  await settle();
  assert.equal(titleOf(fx), '正在停止…');
});

test('hiding the shell mid-flight discards the late result; showing re-reads', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  fx.controller.setVisible(false);
  assert.equal(refreshOf(fx).disabled, true);
  assert.equal(titleOf(fx), '读取中…');
  fx.reads[0].resolve(data({}));
  await settle();
  assert.equal(titleOf(fx), '读取中…');
  assertCleared(fx);
  fx.controller.setVisible(true);
  assert.equal(fx.reads.length, 2);
  assert.equal(refreshOf(fx).disabled, false);
  fx.reads[1].resolve(data({}));
  await settle();
  assert.equal(titleOf(fx), '运行中 · 用户配置');
});

test('single refresh click drives exactly one read and reuses the in-flight one', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  fx.reads[0].resolve(data({ service: 'stopping', status: 'exited' }));
  await settle();
  assert.equal(titleOf(fx), '正在停止…');
  refreshOf(fx).click();
  assert.equal(fx.reads.length, 2);
  assert.ok(fx.calls.every(name => name === 'service.status'));
  assert.equal(titleOf(fx), '读取中…');
  assertCleared(fx);
  // 在途重复单击：复用同一读取，不产生轮询。
  refreshOf(fx).click();
  refreshOf(fx).click();
  assert.equal(fx.reads.length, 2);
  fx.reads[1].resolve(data({}));
  await settle();
  assert.equal(titleOf(fx), '运行中 · 用户配置');
  assert.deepEqual(linesOf(fx), ['节点来源：订阅页 · 已加载 3 个']);
});

test('a disabled refresh while deactivated never reads', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  fx.reads[0].resolve(data({}));
  await settle();
  fx.controller.show('page-b');
  const before = fx.reads.length;
  assert.equal(refreshOf(fx).disabled, true);
  refreshOf(fx).click();
  assert.equal(fx.reads.length, before);
  assert.equal(titleOf(fx), '运行中 · 用户配置');
});

test('destroy empties the slot, is idempotent and safe with a late result', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  fx.reads[0].resolve(data({}));
  await settle();
  assert.ok(card(fx) !== null);
  fx.controller.destroy();
  assert.equal(fx.slots.get('service-status').childElementCount, 0);
  assert.equal(fx.slots.get('service-status').textContent, '');
  fx.controller.destroy(); // 幂等
  assert.throws(() => fx.controller.show('page-a'), e => e.code === 'lifecycle.invalid');
  assert.equal(fx.reads.length, 1);
  // 在途销毁：迟到结果不写任何 DOM。
  const fx2 = fixture();
  fx2.controller.show('page-a');
  fx2.controller.destroy();
  fx2.reads[0].resolve(data({}));
  await settle();
  assert.equal(fx2.slots.get('service-status').childElementCount, 0);
  assert.equal(fx2.slots.get('service-status').textContent, '');
});

'use strict';
// shared 卡片（热点与 USB 共享代理）的隔离单测：happy-dom 提供真实 DOM，
// 接入真实 layout / lifecycle / root-bridge 源码与真实组件；仅 bridge 与
// 配置上下文为假（内存中手动驱动）。覆盖：成功、读取/保存失败、版本
// 拦截、超时与结果未知、乱序废弃、禁写（完整配置与 busy）、跨页与跨
// 目标保存、隐藏与销毁，绝不触达真实设备、模块路径或网络。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');

const read = name => fs.readFileSync(path.join(__dirname, '../src/webui', name), 'utf8');
const LAYOUT_SOURCE = read('layout.js');
const LIFECYCLE_SOURCE = read('lifecycle.js');
const BRIDGE_SOURCE = read('root-bridge.js');
const COMPONENT_SOURCE = read('components/shared.js');

const flush = () => new Promise(resolve => setTimeout(resolve, 1));
const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };

const REV = 'a'.repeat(64);
const REV2 = 'b'.repeat(64);
const HINT_DEFAULT = '先开启系统共享，修改后重启核心生效。';
const HINT_LOADING = '正在读取共享代理状态…';
const HINT_SAVING = '正在保存共享代理设置…';
const HINT_COMPLETE = '完整配置模式下无法编辑共享代理。';
const HINT_READ_FAIL = '共享代理状态读取失败，请刷新状态。';
const HINT_SAVE_FAIL = '共享代理保存失败，请刷新后重试。';
const HINT_BLOCKED = 'WebUI 与模块版本不一致，已阻止保存共享代理。';
const HINT_UNCERTAIN = '保存结果未知，请重新读取以确认。';
const HINT_SAVED_ON = '热点代理已开启 · 待应用，请启动或重启核心。';
const HINT_SAVED_OFF = '热点代理已关闭 · 待应用，请启动或重启核心。';

// 全链路夹具：真布局 + 真生命周期 + 真组件 + 真实 StudioBridge 形态；
// 假 bridge（手动驱动读取与保存）与假配置上下文（current/subscribe）。
function fixture() {
  const window = new Window({ settings: {
    disableJavaScriptFileLoading: true, disableCSSFileLoading: true,
    enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  if (!window.AbortController) window.AbortController = AbortController;
  for (const source of [LAYOUT_SOURCE, LIFECYCLE_SOURCE, BRIDGE_SOURCE, COMPONENT_SOURCE]) {
    window.eval(source);
  }
  const document = window.document;

  const readCalls = [];
  const reads = [];
  const saveCalls = [];
  const saves = [];
  const bridge = {
    readShared(target) {
      readCalls.push(target);
      return new Promise((resolve, reject) => reads.push({ resolve, reject }));
    },
    saveShared(target, revision, enabled) {
      saveCalls.push({ target, revision, enabled });
      return new Promise((resolve, reject) => saves.push({ resolve, reject }));
    }
  };

  let cfg = { target: 'custom', selectedComplete: false, busy: false };
  const listeners = new Set();
  const context = {
    current() { return cfg; },
    subscribe(signal, fn) {
      listeners.add(fn);
      signal.addEventListener('abort', () => listeners.delete(fn));
    }
  };
  const fire = () => { for (const fn of [...listeners]) fn(); };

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
  factories.set('shared', window.StudioSharedCard.factory(bridge, context));
  const layout = window.StudioLayout.compile([
    { id: 'page-a', title: '页一', components: ['shared'] },
    { id: 'page-b', title: '页二', components: ['stub'] }
  ]);
  const controller = window.StudioLifecycle.create(layout, factories, slot);
  return {
    window, document, bridge, context, controller, slots, readCalls, reads, saveCalls, saves,
    setCfg(patch, silent = false) {
      cfg = Object.assign({}, cfg, patch);
      if (!silent) fire();
    },
    setRaw(value) { cfg = value; fire(); }
  };
}

const card = fx => fx.slots.get('shared').firstElementChild;
const toggleOf = fx => card(fx).querySelector('input.studio-shared-toggle');
const refreshOf = fx => card(fx).querySelector('button.studio-shared-refresh');
const hintOf = fx => card(fx).querySelector('p.studio-shared-hint').textContent;
const flick = (fx, checked) => {
  const toggle = toggleOf(fx);
  toggle.checked = checked;
  toggle.dispatchEvent(new fx.window.Event('change'));
};
const clickRefresh = fx => refreshOf(fx).dispatchEvent(new fx.window.Event('click'));

test('repeated load keeps the instance; factory validates bridge, context and slot', () => {
  const fx = fixture();
  const first = fx.window.StudioSharedCard;
  fx.window.eval(COMPONENT_SOURCE);
  assert.equal(fx.window.StudioSharedCard, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['factory']);
  for (const bad of [null, undefined, {}, [], 'x', 1,
    { readShared() {} }, { saveShared() {} }, { readShared: 1, saveShared() {} }]) {
    assert.throws(() => first.factory(bad, fx.context), e => e.code === 'shared-card.invalid');
  }
  for (const bad of [null, undefined, {}, [], 'x', 1,
    { current() {} }, { subscribe() {} }, { current() {}, subscribe: 1 }]) {
    assert.throws(() => first.factory(fx.bridge, bad), e => e.code === 'shared-card.invalid');
  }
  // 真实 StudioBridge 满足桥契约：工厂接受且不触发任何调用。
  const real = first.factory(fx.window.StudioBridge, fx.context)(fx.document.createElement('div'));
  real.destroy();
  assert.throws(() => first.factory(fx.bridge, fx.context)(null),
    e => e.code === 'shared-card.invalid');
  const instance = first.factory(fx.bridge, fx.context)(fx.document.createElement('div'));
  assert.ok(Object.isFrozen(instance));
  assert.deepEqual(Object.keys(instance), ['activate', 'deactivate', 'destroy']);
  instance.destroy();
  instance.destroy(); // 未激活也可销毁且幂等
  fx.controller.destroy();
});

test('component source stays native DOM without bridge reimplementation or page names', () => {
  assert.ok(!/\.(innerHTML|insertAdjacentHTML|outerHTML)\s*=/.test(COMPONENT_SOURCE));
  assert.ok(!/getElementById|document\.write/.test(COMPONENT_SOURCE));
  assert.ok(!/\b(overview|groups|subscriptions|settings|network|logs|history)\b/.test(COMPONENT_SOURCE));
  assert.ok(!COMPONENT_SOURCE.includes('总览'));
  assert.ok(!COMPONENT_SOURCE.includes('顶部'));
  // 桥协议全部复用 root-bridge.js：绝不自行执行命令、编码请求或启停核心。
  assert.ok(!/ksu|__studioGuardConfigWrite|btoa|\.exec\(/.test(COMPONENT_SOURCE));
  assert.ok(!/core (start|stop)|restartCore/.test(COMPONENT_SOURCE));
});

test('successful read and save: confirmed receipt prompts pending start or restart', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  assert.deepEqual(fx.readCalls, ['custom']);
  assert.equal(hintOf(fx), HINT_LOADING);
  assert.equal(toggleOf(fx).disabled, true);
  assert.equal(refreshOf(fx).disabled, false);
  fx.reads[0].resolve({ revision: REV, enabled: false });
  await settle();
  assert.equal(toggleOf(fx).checked, false);
  assert.equal(toggleOf(fx).disabled, false);
  assert.equal(hintOf(fx), HINT_DEFAULT); // 提示先开启系统共享
  assert.ok(hintOf(fx).includes('先开启系统共享'));
  // 开启：保存参数与读取回执一致。
  flick(fx, true);
  assert.equal(fx.saveCalls.length, 1);
  assert.deepEqual(fx.saveCalls[0], { target: 'custom', revision: REV, enabled: true });
  assert.equal(toggleOf(fx).disabled, true); // 保存中禁重复
  assert.equal(refreshOf(fx).disabled, true);
  assert.equal(hintOf(fx), HINT_SAVING);
  // 保存中再次拨动：忽略，不发第二次写入。
  flick(fx, false);
  assert.equal(fx.saveCalls.length, 1);
  assert.equal(toggleOf(fx).checked, false); // 保持拨动，不回弹
  fx.saves[0].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.equal(toggleOf(fx).checked, true);
  assert.equal(toggleOf(fx).disabled, false);
  assert.equal(refreshOf(fx).disabled, false);
  assert.equal(hintOf(fx), HINT_SAVED_ON);
  assert.ok(!hintOf(fx).includes('总览')); // 不耦合页面名
  assert.deepEqual(fx.readCalls, ['custom']); // 确认回执后不重读
  // 关闭同样提示待启动或重启，绝不启停核心。
  flick(fx, false);
  assert.equal(fx.saveCalls.length, 2);
  fx.saves[1].resolve({ revision: REV, enabled: false });
  await settle();
  assert.equal(hintOf(fx), HINT_SAVED_OFF);
  assert.equal(fx.saveCalls.length, 2); // 桥上只有读与保存，无其它动作
  fx.controller.destroy();
});

test('failed reads and saves use fixed text, never retry automatically', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  // 读取超时：固定文案，不自动重试。
  fx.reads[0].reject(Object.assign(new Error('boom-secret'), { code: 'bridge.timeout' }));
  await settle();
  assert.equal(hintOf(fx), HINT_READ_FAIL);
  assert.equal(toggleOf(fx).checked, false);
  assert.equal(toggleOf(fx).disabled, true);
  assert.equal(refreshOf(fx).disabled, false);
  await settle();
  assert.deepEqual(fx.readCalls, ['custom']); // 不自动重试
  assert.ok(!card(fx).textContent.includes('boom-secret')); // 绝不透传错误原文
  // 手动刷新可重读。
  clickRefresh(fx);
  assert.deepEqual(fx.readCalls, ['custom', 'custom']);
  // 回执形态非法同样视为读取失败。
  fx.reads[1].resolve({ revision: 'zz', enabled: true });
  await settle();
  assert.equal(hintOf(fx), HINT_READ_FAIL);
  assert.equal(toggleOf(fx).disabled, true);
  clickRefresh(fx);
  fx.reads[2].resolve({ revision: REV, enabled: false });
  await settle();
  assert.equal(toggleOf(fx).disabled, false);
  // 保存失败：固定文案、回弹、可重试。
  flick(fx, true);
  assert.equal(fx.saveCalls.length, 1);
  fx.saves[0].reject(Object.assign(new Error('x'), { code: 'shared.unavailable' }));
  await settle();
  assert.equal(toggleOf(fx).checked, false); // 回弹到确认状态
  assert.equal(hintOf(fx), HINT_SAVE_FAIL);
  assert.equal(toggleOf(fx).disabled, false); // 失败后仍可重试
  assert.ok(!card(fx).textContent.includes('shared.unavailable'));
  flick(fx, true);
  assert.equal(fx.saveCalls.length, 2); // 重试由用户发起
  fx.controller.destroy();
});

test('a version.blocked save failure gets its own fixed text', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  fx.reads[0].resolve({ revision: REV, enabled: false });
  await settle();
  flick(fx, true);
  fx.saves[0].reject(Object.assign(new Error('x'), { code: 'version.blocked' }));
  await settle();
  assert.equal(hintOf(fx), HINT_BLOCKED);
  assert.equal(toggleOf(fx).checked, false); // 回弹
  assert.equal(toggleOf(fx).disabled, false); // 与结果未知不同：仍可重试
  assert.equal(fx.saveCalls.length, 1);
  fx.controller.destroy();
});

test('an uncertain save outcome disables writing and prompts a re-read without auto retry', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  fx.reads[0].resolve({ revision: REV, enabled: false });
  await settle();
  flick(fx, true);
  // root-bridge 把保存超时归为 shared.uncertain。
  fx.saves[0].reject(Object.assign(new Error('t'), { code: 'shared.uncertain' }));
  await settle();
  assert.equal(hintOf(fx), HINT_UNCERTAIN);
  assert.equal(toggleOf(fx).checked, false);
  assert.equal(toggleOf(fx).disabled, true); // 必须禁写
  assert.equal(refreshOf(fx).disabled, false); // 可手动重读
  await settle();
  assert.deepEqual(fx.readCalls, ['custom']); // 不自动重试
  // 禁写期间拨动被拒。
  flick(fx, true);
  assert.equal(fx.saveCalls.length, 1);
  assert.equal(toggleOf(fx).checked, false);
  // 手动重读成功后恢复可写。
  clickRefresh(fx);
  fx.reads[1].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.equal(toggleOf(fx).checked, true);
  assert.equal(toggleOf(fx).disabled, false);
  fx.controller.destroy();
});

test('out-of-order results are discarded on target change, page switch and hide', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  assert.deepEqual(fx.readCalls, ['custom']);
  // 目标变化：旧读取作废，改读 defaults；迟到结果不写 DOM。
  fx.setCfg({ target: 'defaults' });
  assert.deepEqual(fx.readCalls, ['custom', 'defaults']);
  fx.reads[0].resolve({ revision: REV, enabled: true });
  await settle();
  assert.equal(hintOf(fx), HINT_LOADING);
  assert.equal(toggleOf(fx).checked, false);
  fx.reads[1].resolve({ revision: REV2, enabled: false });
  await settle();
  assert.equal(toggleOf(fx).checked, false);
  assert.equal(hintOf(fx), HINT_DEFAULT);
  // 切页：在途读取作废，控件停用。
  clickRefresh(fx);
  assert.equal(fx.readCalls.length, 3);
  fx.controller.show('page-b');
  assert.equal(toggleOf(fx).disabled, true);
  assert.equal(refreshOf(fx).disabled, true);
  fx.reads[2].resolve({ revision: REV, enabled: true }); // 隐藏期间迟到
  await settle();
  assert.equal(hintOf(fx), HINT_LOADING); // 未落定，绝不写旧结果
  fx.controller.show('page-a');
  assert.equal(fx.readCalls.length, 4); // 重新激活重读
  fx.reads[3].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.equal(toggleOf(fx).checked, true);
  assert.equal(hintOf(fx), HINT_DEFAULT);
  // 整壳隐藏：同样废弃旧结果，恢复可见重读。
  fx.controller.setVisible(false);
  assert.equal(toggleOf(fx).disabled, true);
  assert.equal(fx.readCalls.length, 4);
  fx.controller.setVisible(true);
  assert.equal(fx.readCalls.length, 5);
  fx.reads[4].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.equal(toggleOf(fx).checked, true);
  assert.equal(toggleOf(fx).disabled, false);
  fx.controller.destroy();
});

test('a save survives page switches: no second write, re-read of the current target after it settles', async () => {
  // A：保存中切页，落定时不渲染、不重读；回页重读当前目标。
  const fx = fixture();
  fx.controller.show('page-a');
  fx.reads[0].resolve({ revision: REV, enabled: false });
  await settle();
  flick(fx, true);
  assert.equal(fx.saveCalls.length, 1);
  fx.controller.show('page-b'); // 切页：废弃旧结果，保存仍在途
  assert.equal(toggleOf(fx).disabled, true);
  fx.saves[0].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.deepEqual(fx.readCalls, ['custom']); // 未激活不重读
  assert.equal(hintOf(fx), HINT_SAVING); // 未激活不渲染新结果
  fx.controller.show('page-a');
  assert.deepEqual(fx.readCalls, ['custom', 'custom']); // 回页重读当前目标
  fx.reads[1].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.equal(toggleOf(fx).checked, true);
  assert.equal(toggleOf(fx).disabled, false);
  fx.controller.destroy();

  // B：保存未完时重新激活：不可再写，等其结束后重读当前目标。
  const fx2 = fixture();
  fx2.controller.show('page-a');
  fx2.reads[0].resolve({ revision: REV, enabled: false });
  await settle();
  flick(fx2, true);
  fx2.controller.show('page-b');
  fx2.controller.show('page-a'); // 保存未完重新激活
  assert.equal(toggleOf(fx2).disabled, true);
  assert.equal(refreshOf(fx2).disabled, true);
  assert.equal(hintOf(fx2), HINT_SAVING);
  assert.deepEqual(fx2.readCalls, ['custom']); // 保存未完不读
  flick(fx2, false); // 不可再写
  assert.equal(fx2.saveCalls.length, 1);
  fx2.saves[0].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.deepEqual(fx2.readCalls, ['custom', 'custom']); // 保存结束重读当前目标
  fx2.reads[1].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.equal(toggleOf(fx2).checked, true);
  assert.equal(toggleOf(fx2).disabled, false);
  fx2.controller.destroy();

  // C：保存中目标变化：保存结束后重读新目标。
  const fx3 = fixture();
  fx3.controller.show('page-a');
  fx3.reads[0].resolve({ revision: REV, enabled: false });
  await settle();
  flick(fx3, true);
  fx3.setCfg({ target: 'defaults' }); // 保存中目标变化
  assert.deepEqual(fx3.readCalls, ['custom']); // 保存中不读
  fx3.saves[0].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.deepEqual(fx3.readCalls, ['custom', 'defaults']); // 落定后重读当前目标
  fx3.reads[1].resolve({ revision: REV, enabled: true });
  await settle();
  assert.equal(toggleOf(fx3).checked, true);
  assert.equal(hintOf(fx3), HINT_DEFAULT);
  fx3.controller.destroy();
});

test('write is disabled for a complete custom config and while busy; defaults stay writable', async () => {
  // custom 已选完整：禁编辑且不发读取。
  const fx = fixture();
  fx.setCfg({ selectedComplete: true });
  fx.controller.show('page-a');
  assert.deepEqual(fx.readCalls, []);
  assert.equal(toggleOf(fx).disabled, true);
  assert.equal(hintOf(fx), HINT_COMPLETE);
  flick(fx, true);
  assert.equal(fx.saveCalls.length, 0);
  assert.equal(toggleOf(fx).checked, false);
  // defaults：始终可读写。
  fx.setCfg({ target: 'defaults' });
  assert.deepEqual(fx.readCalls, ['defaults']);
  fx.reads[0].resolve({ revision: REV, enabled: false });
  await settle();
  assert.equal(toggleOf(fx).disabled, false);
  flick(fx, true);
  assert.deepEqual(fx.saveCalls[0], { target: 'defaults', revision: REV, enabled: true });
  fx.saves[0].resolve({ revision: REV2, enabled: true });
  await settle();
  assert.equal(toggleOf(fx).checked, true);
  // busy：禁写并回弹，解除后已有状态无需重读。
  fx.setCfg({ busy: true });
  assert.equal(toggleOf(fx).disabled, true);
  flick(fx, false);
  assert.equal(fx.saveCalls.length, 1);
  assert.equal(toggleOf(fx).checked, true); // 回弹到确认状态
  fx.setCfg({ busy: false });
  assert.equal(toggleOf(fx).disabled, false);
  assert.deepEqual(fx.readCalls, ['defaults']); // 无重复读取
  // 目标在无通知时切回 custom 且退出完整配置：写入前复核，回弹并重读。
  fx.setCfg({ target: 'custom', selectedComplete: false }, true);
  flick(fx, false);
  assert.equal(fx.saveCalls.length, 1); // 复核拒绝写入
  assert.equal(toggleOf(fx).checked, true);
  assert.deepEqual(fx.readCalls, ['defaults', 'custom']); // 自动重读当前目标
  assert.equal(hintOf(fx), HINT_LOADING);
  fx.reads[1].resolve({ revision: REV, enabled: false });
  await settle();
  assert.equal(toggleOf(fx).checked, false);
  assert.equal(toggleOf(fx).disabled, false);
  // 进入完整配置：立即作废在途读取并禁写，迟到结果不写 DOM。
  clickRefresh(fx);
  assert.deepEqual(fx.readCalls, ['defaults', 'custom', 'custom']);
  fx.setCfg({ selectedComplete: true });
  assert.equal(hintOf(fx), HINT_COMPLETE);
  assert.equal(toggleOf(fx).disabled, true);
  assert.equal(toggleOf(fx).checked, false);
  fx.reads[2].resolve({ revision: REV2, enabled: true }); // 已作废的迟到读取
  await settle();
  assert.equal(hintOf(fx), HINT_COMPLETE); // 不被过期结果覆盖
  // 完整配置下仍 selectedComplete 为 true：禁读禁写。
  flick(fx, true);
  assert.equal(fx.saveCalls.length, 1);
  assert.equal(fx.readCalls.length, 3);
  assert.equal(toggleOf(fx).checked, false);
  // 退出完整配置：重读当前目标。
  fx.setCfg({ selectedComplete: false });
  assert.deepEqual(fx.readCalls, ['defaults', 'custom', 'custom', 'custom']);
  fx.reads[3].resolve({ revision: REV, enabled: false });
  await settle();
  assert.equal(hintOf(fx), HINT_DEFAULT);
  assert.equal(toggleOf(fx).disabled, false);
  fx.controller.destroy();

  // 激活时 busy：不读取；解除后补读。
  const fx2 = fixture();
  fx2.setCfg({ busy: true });
  fx2.controller.show('page-a');
  assert.deepEqual(fx2.readCalls, []);
  assert.equal(hintOf(fx2), '配置切换中，请稍候。');
  fx2.setCfg({ busy: false });
  assert.deepEqual(fx2.readCalls, ['custom']);
  fx2.reads[0].resolve({ revision: REV, enabled: true });
  await settle();
  assert.equal(toggleOf(fx2).checked, true);
  fx2.controller.destroy();

  // 上下文无效：读取失败固定文案；恢复后补读。
  const fx3 = fixture();
  fx3.controller.show('page-a');
  fx3.reads[0].resolve({ revision: REV, enabled: true });
  await settle();
  fx3.setRaw(null);
  assert.equal(hintOf(fx3), HINT_READ_FAIL);
  assert.equal(toggleOf(fx3).disabled, true);
  fx3.setRaw({ target: 'custom', selectedComplete: false, busy: false });
  assert.deepEqual(fx3.readCalls, ['custom', 'custom']); // 恢复后重读
  fx3.reads[1].resolve({ revision: REV, enabled: true });
  await settle();
  assert.equal(toggleOf(fx3).disabled, false);
  fx3.controller.destroy();
});

test('destroy empties the slot and late results land nowhere', async () => {
  const fx = fixture();
  fx.controller.show('page-a');
  fx.reads[0].resolve({ revision: REV, enabled: false });
  await settle();
  flick(fx, true); // 保存中销毁
  const slot = fx.slots.get('shared');
  fx.controller.destroy();
  assert.equal(slot.childElementCount, 0);
  assert.equal(slot.textContent, '');
  fx.saves[0].resolve({ revision: REV2, enabled: true }); // 迟到回执不抛、不渲染
  await settle();
  assert.equal(fx.saveCalls.length, 1);
  assert.deepEqual(fx.readCalls, ['custom']); // 不再读取
  // 在途读取期间销毁：迟到读取同样不写任何 DOM。
  const fx2 = fixture();
  fx2.controller.show('page-a');
  const slot2 = fx2.slots.get('shared');
  fx2.controller.destroy();
  assert.equal(slot2.childElementCount, 0);
  fx2.reads[0].resolve({ revision: REV, enabled: true });
  await settle();
  assert.equal(slot2.textContent, '');
});

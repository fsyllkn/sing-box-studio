'use strict';
// group-gate 的隔离单测：node:vm 注入假 window，假 bridge 与假 current 均
// 用可控 Promise 手动驱动，覆盖全部门控、读取后复核（异步切目标/换
// revision/停用/阻塞）、每次重读与脱敏，绝不触达真实设备、网络或模块路径。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/group-gate.js'), 'utf8');

const REV1 = 'a'.repeat(64);
const REV2 = 'b'.repeat(64);
const LEAK = 'RAW-SECRET-xyz';

// 与 snapshot 投影一致的合法样本：默认 custom 目标 + running。
function data(overrides) {
  return Object.assign({
    service: 'on', status: 'running', elapsedMs: 1200,
    selectedComplete: false, fallbackEmpty: false,
    source: 'web', providerCount: 3, panelPort: 9090, hasSecret: true
  }, overrides || {});
}

// 门控的固定中文错误与 code：与 studio-group-wiring.js 的既有文案一致。
const M = {
  invalidBridge: 'bridge 必须是带 read 函数的只读桥',
  invalidCurrent: 'current 必须是返回运行状态的函数',
  invalidMakeApi: 'makeApi 必须是函数',
  invalidArgs: 'openApi 不接受任何参数',
  invalidPayload: '服务状态数据无效。',
  unavailable: '当前不可操作策略组，请稍后重试。',
  readFail: '服务状态读取失败，请稍后重试。',
  stale: '策略组目标或版本已变化，请重新读取后再试。',
  off: '核心未运行，请先启动或重启核心。',
  complete: '完整配置模式下没有 Studio 策略组，无法切换节点。',
  port: '核心面板端口未知，请刷新状态后再试。',
  targetCustom: '核心正在运行用户模板，请切换到用户模板并重新读取。',
  targetDefaults: '核心正在运行默认模板，请切换到默认模板并重新读取。',
  status: '核心当前状态不支持节点切换，请稍后重试或查看日志。',
  apiFail: '策略组接口初始化失败，请稍后重试。'
};

// 假桥 + 可控 current + 记录式 makeApi：current 每次返回同一 view 对象，
// 测试可在读取在途时改写它以模拟真实的中途变化。
function harness() {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  const kit = {
    window: window,
    calls: [],       // bridge.read 目标记录
    reads: [],       // 可控读取 Promise
    ops: [],         // current / read / makeApi 时序记录
    apis: [],        // makeApi 收到的参数
    api: { marker: 'fake-proxies' },
    view: { active: true, blocked: false, target: 'custom', revision: REV1 },
    throwCurrent: false,
    apiMode: 'ok'  // ok | throw | reject | throw-string | reject-string
  };
  kit.bridge = {
    read: function (name) {
      kit.calls.push(name);
      kit.ops.push('read');
      return new Promise(function (resolve, reject) {
        kit.reads.push({ resolve: resolve, reject: reject });
      });
    }
  };
  kit.current = function () {
    kit.ops.push('current');
    if (kit.throwCurrent) throw new Error('current boom ' + LEAK);
    return kit.view;
  };
  kit.makeApi = function (opts) {
    kit.ops.push('makeApi');
    kit.apis.push(opts);
    if (kit.apiMode === 'throw') throw new Error('makeApi boom ' + LEAK);
    if (kit.apiMode === 'reject') return Promise.reject(new Error('makeApi reject ' + LEAK));
    if (kit.apiMode === 'throw-string') throw LEAK;
    if (kit.apiMode === 'reject-string') return Promise.reject(LEAK);
    return kit.api;
  };
  kit.gate = window.StudioGroupGate.create(kit.bridge, kit.current, kit.makeApi);
  return kit;
}

// 等待 promise 以固定 code（与可选固定文案）拒绝，返回错误对象。
async function refuse(promise, code, message) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error.code, code);
    if (message !== undefined) assert.equal(error.message, message);
    return error;
  }
  assert.fail('openApi 应以 ' + code + ' 拒绝');
}

test('repeated load keeps the frozen instance and create validates arguments', () => {
  const h = harness();
  const first = h.window.StudioGroupGate;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioGroupGate, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['create']);
  assert.ok(Object.isFrozen(h.gate));
  assert.deepEqual(Object.keys(h.gate), ['openApi']);
  assert.equal(typeof h.gate.openApi, 'function');
  for (const bad of [null, undefined, {}, [], 'x', 1, { read: 1 }, function () {}]) {
    assert.throws(function () { first.create(bad, h.current, h.makeApi); },
      function (e) { return e.code === 'group-gate.invalid' && e.message === M.invalidBridge; });
  }
  for (const bad of [null, undefined, {}, [], 'x', 1]) {
    assert.throws(function () { first.create(h.bridge, bad, h.makeApi); },
      function (e) { return e.code === 'group-gate.invalid' && e.message === M.invalidCurrent; });
    assert.throws(function () { first.create(h.bridge, h.current, bad); },
      function (e) { return e.code === 'group-gate.invalid' && e.message === M.invalidMakeApi; });
  }
});

test('happy path runs current -> read -> recheck -> makeApi with exact args', async () => {
  const cases = [
    ['running + custom', { status: 'running' }, 'custom', true],
    ['running_default_providers + custom', { status: 'running_default_providers' }, 'custom', false],
    ['fallback + defaults', { status: 'fallback' }, 'defaults', true],
    ['default + defaults', { status: 'default' }, 'defaults', false]
  ];
  for (const [label, overrides, target, secret] of cases) {
    const h = harness();
    h.view.target = target;
    const p = h.gate.openApi();
    assert.deepEqual(h.ops, ['current', 'read'], label + '：先 current 再读取');
    assert.deepEqual(h.calls, ['service.status'], label);
    h.reads[0].resolve(data(Object.assign({ hasSecret: secret }, overrides)));
    const result = await p;
    assert.equal(result, h.api, label + '：原样返回 makeApi 结果');
    assert.deepEqual(h.ops, ['current', 'read', 'current', 'makeApi'], label);
    assert.equal(h.apis.length, 1, label);
    assert.deepEqual(Object.keys(h.apis[0]).sort(), ['port', 'secret'], label);
    assert.equal(h.apis[0].port, 9090, label);
    assert.equal(h.apis[0].secret, secret, label);
  }
});

test('every operation re-reads and never reuses the previous result', async () => {
  const h = harness();
  const p1 = h.gate.openApi();
  h.reads[0].resolve(data({ panelPort: 1111 }));
  await p1;
  const p2 = h.gate.openApi();
  assert.equal(h.calls.length, 2, '第二次操作必须重新读取');
  assert.equal(h.reads.length, 2);
  h.reads[1].resolve(data({ panelPort: 2222 }));
  await p2;
  assert.equal(h.apis.length, 2);
  assert.equal(h.apis[0].port, 1111);
  assert.equal(h.apis[1].port, 2222, '不缓存上一次读取结果');
});

test('gate rejects any service other than on', async () => {
  for (const bad of ['off', 'recovering', 'stopping', 'blocked', 'unknown', LEAK, 1, null, undefined]) {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].resolve(data({ service: bad }));
    const error = await refuse(p, 'group-gate.off', M.off);
    assert.ok(!error.message.includes(LEAK));
    assert.equal(h.apis.length, 0);
  }
});

test('gate requires strictly false selectedComplete and a non-complete source', async () => {
  const bad = [
    ['selected true', data({ selectedComplete: true })],
    ['selected truthy non-boolean', data({ selectedComplete: 1 })],
    ['selected missing', Object.assign(data(), { selectedComplete: undefined })]
  ];
  const noSelected = data();
  delete noSelected.selectedComplete;
  bad.push(['selected deleted', noSelected]);
  const noSource = data();
  delete noSource.source;
  bad.push(['source deleted', noSource], ['source complete', data({ source: 'complete' })],
    ['source invalid', data({ source: LEAK })], ['source number', data({ source: 7 })]);
  for (const [label, payload] of bad) {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].resolve(payload);
    await refuse(p, 'group-gate.complete', M.complete);
    assert.equal(h.apis.length, 0, label);
  }
  for (const source of ['unknown', 'web', 'primary']) {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].resolve(data({ source: source }));
    assert.equal((await p).marker, 'fake-proxies', source);
    assert.equal(h.apis[0].port, 9090);
  }
});

test('gate requires a safe integer panel port in 1..65535', async () => {
  for (const bad of [0, -1, 65536, 9090.5, '9090', null, undefined, NaN, Infinity, 2 ** 53]) {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].resolve(data({ panelPort: bad }));
    await refuse(p, 'group-gate.port', M.port);
    assert.equal(h.apis.length, 0);
  }
  for (const good of [1, 65535]) {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].resolve(data({ panelPort: good }));
    await p;
    assert.equal(h.apis[0].port, good);
  }
});

test('running status must match the loaded target and others are rejected', async () => {
  const mismatched = [
    ['running vs defaults', { status: 'running' }, 'defaults', M.targetCustom],
    ['running_default_providers vs defaults', { status: 'running_default_providers' }, 'defaults', M.targetCustom],
    ['fallback vs custom', { status: 'fallback' }, 'custom', M.targetDefaults],
    ['default vs custom', { status: 'default' }, 'custom', M.targetDefaults]
  ];
  for (const [label, overrides, target, message] of mismatched) {
    const h = harness();
    h.view.target = target;
    const p = h.gate.openApi();
    h.reads[0].resolve(data(overrides));
    await refuse(p, 'group-gate.target', message);
    assert.equal(h.apis.length, 0, label);
  }
  for (const bad of ['setup', 'building', 'starting', 'preparing', 'error', 'exited',
    'stopped', 'unknown', LEAK, 42, undefined]) {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].resolve(data({ status: bad }));
    const error = await refuse(p, 'group-gate.status', M.status);
    assert.ok(!error.message.includes(LEAK));
    assert.equal(h.apis.length, 0);
  }
});

test('malformed payloads are rejected as invalid without calling makeApi', async () => {
  const bad = [
    ['null', null],
    ['string', 'text'],
    ['number', 42],
    ['array', [data()]],
    ['empty object', {}],
    ['secret non-boolean', data({ hasSecret: 1 })],
    ['secret string', data({ hasSecret: 'true' })],
    ['secret missing', data({ hasSecret: undefined })]
  ];
  const noSecret = data();
  delete noSecret.hasSecret;
  bad.push(['secret deleted', noSecret]);
  for (const [label, payload] of bad) {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].resolve(payload);
    await refuse(p, 'group-gate.invalid', M.invalidPayload);
    assert.equal(h.apis.length, 0, label);
  }
});

test('unusable current is rejected before any read is started', async () => {
  const views = [
    ['inactive', { active: false, blocked: false, target: 'custom', revision: REV1 }],
    ['blocked', { active: true, blocked: true, target: 'custom', revision: REV1 }],
    ['target invalid', { active: true, blocked: false, target: 'other', revision: REV1 }],
    ['revision empty', { active: true, blocked: false, target: 'defaults', revision: '' }],
    ['revision number', { active: true, blocked: false, target: 'defaults', revision: 7 }],
    ['revision missing', { active: true, blocked: false, target: 'defaults' }],
    ['loose booleans', { active: 1, blocked: 0, target: 'custom', revision: REV1 }],
    ['null view', null],
    ['string view', 'nope']
  ];
  for (const [label, view] of views) {
    const h = harness();
    h.view = view;
    await refuse(h.gate.openApi(), 'group-gate.unavailable', M.unavailable);
    assert.equal(h.calls.length, 0, label + '：不可用时不发起读取');
    assert.equal(h.apis.length, 0, label);
    assert.deepEqual(h.ops, ['current'], label);
  }
  const h = harness();
  h.throwCurrent = true;
  await refuse(h.gate.openApi(), 'group-gate.unavailable', M.unavailable);
  assert.equal(h.calls.length, 0, 'current 抛错时不发起读取');
  assert.equal(h.apis.length, 0);
});

test('current turning unusable mid-read is rejected after the read', async () => {
  const flips = [
    ['deactivated', function (v) { v.active = false; }],
    ['blocked', function (v) { v.blocked = true; }],
    ['target invalidated', function (v) { v.target = 'other'; }],
    ['revision emptied', function (v) { v.revision = ''; }]
  ];
  for (const [label, flip] of flips) {
    const h = harness();
    const p = h.gate.openApi();
    assert.equal(h.calls.length, 1, label + '：读取已发起');
    flip(h.view);
    h.reads[0].resolve(data());
    await refuse(p, 'group-gate.unavailable', M.unavailable);
    assert.equal(h.apis.length, 0, label);
  }
  const h = harness();
  const p = h.gate.openApi();
  h.throwCurrent = true; // 复核时 current() 抛错
  h.reads[0].resolve(data());
  await refuse(p, 'group-gate.unavailable', M.unavailable);
  assert.equal(h.apis.length, 0);
});

test('switching target or revision mid-read is stale even when data would match', async () => {
  const flips = [
    ['switch target', function (v) { v.target = 'defaults'; }, data({ status: 'running' })],
    ['switch revision', function (v) { v.revision = REV2; }, data()],
    ['switch both', function (v) { v.target = 'defaults'; v.revision = REV2; }, data({ status: 'running' })]
  ];
  for (const [label, flip, payload] of flips) {
    const h = harness();
    const p = h.gate.openApi();
    // current() 每次返回同一对象：捕获的是标量快照，改写即真实的中途变化。
    flip(h.view);
    h.reads[0].resolve(payload);
    await refuse(p, 'group-gate.stale', M.stale);
    assert.equal(h.apis.length, 0, label);
  }
  // 中途切到与读取结果匹配的默认模板目标：依然按已变化拒绝。
  {
    const h = harness();
    const p = h.gate.openApi();
    h.view.target = 'defaults';
    h.reads[0].resolve(data({ status: 'fallback' }));
    await refuse(p, 'group-gate.stale', M.stale);
    assert.equal(h.apis.length, 0);
  }
  // 拒绝后恢复状态即可再次操作：门控无残留状态。
  {
    const h = harness();
    const p1 = h.gate.openApi();
    h.view.target = 'defaults';
    h.reads[0].resolve(data());
    await refuse(p1, 'group-gate.stale', M.stale);
    h.view.target = 'custom';
    const p2 = h.gate.openApi();
    h.reads[1].resolve(data());
    assert.equal((await p2).marker, 'fake-proxies');
    assert.equal(h.apis.length, 1);
  }
});

test('refuses to leak raw payloads, secrets or exception text', async () => {
  // 读取失败：不透传异常原文。
  {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].reject(new Error('bridge blew up ' + LEAK + ' /data/adb/token'));
    const error = await refuse(p, 'group-gate.unavailable', M.readFail);
    for (const leak of [LEAK, '/data/adb', 'blew']) {
      assert.ok(!error.message.includes(leak), leak);
    }
    assert.equal(h.apis.length, 0);
  }
  // 合法快照附带敏感多余键：门控通过，但 makeApi 只收到 {port, secret}。
  {
    const h = harness();
    const p = h.gate.openApi();
    h.reads[0].resolve(Object.assign(data(), { secretValue: LEAK, token: 'Bearer abc' }));
    assert.equal((await p).marker, 'fake-proxies');
    assert.deepEqual(Object.keys(h.apis[0]).sort(), ['port', 'secret']);
    const json = JSON.stringify(h.apis[0]);
    for (const leak of [LEAK, 'Bearer', 'secretValue', 'token']) {
      assert.ok(!json.includes(leak), leak);
    }
  }
  // 各类失败文案均为固定中文，不回显任何读取值或入参。
  const echoes = [
    ['service value', function (h) { h.reads[0].resolve(data({ service: LEAK })); }, 'group-gate.off', M.off],
    ['source value', function (h) { h.reads[0].resolve(data({ source: LEAK })); }, 'group-gate.complete', M.complete],
    ['port value', function (h) { h.reads[0].resolve(data({ panelPort: LEAK })); }, 'group-gate.port', M.port],
    ['status value', function (h) { h.reads[0].resolve(data({ status: LEAK })); }, 'group-gate.status', M.status],
    ['secret value', function (h) { h.reads[0].resolve(data({ hasSecret: LEAK })); }, 'group-gate.invalid', M.invalidPayload],
    ['current value', function (h) { h.view = { active: true, blocked: false, target: LEAK, revision: REV1 }; h.reads[0].resolve(data()); }, 'group-gate.unavailable', M.unavailable]
  ];
  for (const [label, drive, code, message] of echoes) {
    const h = harness();
    const p = h.gate.openApi();
    drive(h);
    const error = await refuse(p, code, message);
    assert.ok(!error.message.includes(LEAK), label);
    assert.equal(h.apis.length, 0, label);
  }
});

test('openApi accepts no arguments at all', async () => {
  const h = harness();
  await refuse(h.gate.openApi(1), 'group-gate.invalid', M.invalidArgs);
  await refuse(h.gate.openApi('x'), 'group-gate.invalid', M.invalidArgs);
  assert.equal(h.calls.length, 0);
  assert.equal(h.apis.length, 0);
});

test('current returning fresh objects with identical scalars still passes', async () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  const reads = [];
  const bridge = {
    read: function (name) {
      return new Promise(function (resolve, reject) {
        reads.push({ resolve: resolve, reject: reject });
      });
    }
  };
  let calls = 0;
  const current = function () {
    calls += 1;
    return { active: true, blocked: false, target: 'defaults', revision: REV1 };
  };
  const apis = [];
  const gate = window.StudioGroupGate.create(bridge, current, function (opts) {
    apis.push(opts);
    return 42;
  });
  const p = gate.openApi();
  assert.equal(calls, 1);
  reads[0].resolve(data({ status: 'default' }));
  assert.equal(await p, 42, '原样透传 makeApi 的非对象返回值');
  assert.equal(calls, 2);
  assert.equal(apis.length, 1);
  assert.equal(apis[0].port, 9090);
  assert.equal(apis[0].secret, true);
});

test('makeApi throwing or rejecting is sanitized as unavailable', async () => {
  const modes = ['throw', 'reject', 'throw-string', 'reject-string'];
  for (const mode of modes) {
    const h = harness();
    h.apiMode = mode;
    const p = h.gate.openApi();
    h.reads[0].resolve(data());
    const error = await refuse(p, 'group-gate.unavailable', M.apiFail);
    for (const leak of [LEAK, 'boom', 'reject']) {
      assert.ok(!error.message.includes(leak), mode + '：' + leak);
    }
    assert.equal(h.apis.length, 1, mode + '：门控通过后 makeApi 恰好被调用一次');
  }
});

test('module source never touches networking, shell or page names', () => {
  for (const banned of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'ksu', 'exec(', 'document', 'localStorage', 'navigator',
    // 方位词（以转义书写，测试文件不出现字面）不得出现在源码文案中。
    '\u603b\u89c8', '\u9876\u90e8']) {
    assert.ok(!SOURCE.includes(banned), banned);
  }
});

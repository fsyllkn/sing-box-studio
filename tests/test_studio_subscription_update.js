'use strict';
// subscription-update 的隔离单测：node:vm 注入假 window 加载经典脚本
// IIFE，假 request 只在内存中记录每次调用的完整参数并用可控 Promise
// 手动驱动，current 只在闭包中切换目标与写锁，绝不触达真实设备、模
// 块路径或网络。覆盖：字面量请求参数、同步抛与异步失败、全局单飞与
// 并发、目标切换/invalidate/切回、失败后再发、错误白名单与脱敏、版
// 本守卫标记。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/subscription-update.js'), 'utf8');
const HINT = ' · 可到「日志」页查看已记录的失败。';
const GENERIC = '更新失败，请重读配置。' + HINT;
// 原版守卫文案（whitelist.js 的 __studioGuardConfigWrite 同款形状）。
const GUARD_TEXT = 'WebUI 与模块版本不一致，已阻止修改订阅来源：请先在本地另行记录未保存的修改，再退出管理器重新打开。';
const LEAK = 'https://user:token@secret.example/subscription';
const isPromise = value => !!value && typeof value.then === 'function';

// 假桥：request 记录每次调用的完整参数并返回测试手动驱动的 Promise；
// current 读可变目标与写锁（broken 为 true 时抛错，shape 非 null 时模拟
// 损坏的返回形状）。
function harness(target, blocked) {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  const calls = [];
  const flights = [];
  const request = function () {
    const args = Array.prototype.slice.call(arguments);
    calls.push(args);
    return new Promise(function (resolve, reject) {
      flights.push({ resolve: resolve, reject: reject });
    });
  };
  const state = {
    target: target || 'custom',
    blocked: blocked === true,
    broken: false,
    shape: null
  };
  const current = function () {
    if (state.broken) throw new Error('current boom /secret');
    if (state.shape !== null) return state.shape;
    return { target: state.target, blocked: state.blocked };
  };
  const api = window.StudioSubscriptionUpdate.create(request, current);
  return {
    window: window, calls: calls, flights: flights, state: state, api: api,
    argsOk: function () {
      return calls.every(function (args) {
        return args.length === 3 && args[0] === 'update' && args[2] === 30000 &&
          Object.keys(args[1]).length === 1 && typeof args[1].tag === 'string';
      });
    }
  };
}

// 单独加载：按入参形状逐例构造，用于 start 门的同步拒绝矩阵。
function load(shape, throws) {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  const calls = [];
  const api = window.StudioSubscriptionUpdate.create(
    function () {
      const args = Array.prototype.slice.call(arguments);
      calls.push(args);
      return Promise.resolve();
    },
    throws ? function () { throw new Error('boom /secret'); } : function () { return shape; });
  return { window: window, api: api, calls: calls };
}

// 与原实现逐字一致的完整白名单文案。
const WHITELIST = [
  '更新失败：控制器拒绝连接，核心可能未在运行。',
  '更新失败：等待控制器响应超时（3s）。',
  '更新失败：等待控制器响应超时（123s）。',
  '更新失败：控制器地址无法解析。',
  '更新失败：无法连接控制器。',
  '更新失败：控制器鉴权失败。',
  '更新失败：控制器密钥配置无效。',
  '核心更新失败（HTTP 503）。',
  '核心没有该订阅（HTTP 404），请核对模板并在总览重启核心。',
  '该订阅未加载，请核对模板并在总览重启核心。',
  '控制器未在本机监听。',
  '控制器地址无效，请在总览重启核心。',
  '配置有变，请重新读取订阅。',
  '请先启动 Test 并应用配置。',
  '操作忙，请稍后重试。',
  '管理器命令超时，请刷新确认状态。'
];

test('repeated load keeps the frozen instance and create validates inputs', () => {
  const h = harness();
  const first = h.window.StudioSubscriptionUpdate;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioSubscriptionUpdate, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['create']);
  const api = first.create(function () {}, function () {});
  assert.ok(Object.isFrozen(api));
  assert.deepEqual(Object.keys(api), ['start', 'invalidate']);
  for (const bad of [[null, function () {}], [function () {}, null],
    ['x', function () {}], [function () {}, 1], [undefined, undefined], [{}, {}]]) {
    assert.throws(function () { first.create(bad[0], bad[1]); },
      function (e) { return e.code === 'subscription-update.invalid'; });
  }
});

test('an accepted start issues exactly one request with the fixed literal arguments', async () => {
  const h = harness();
  const p = h.api.start('远程 1');
  assert.ok(isPromise(p));
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].length, 3);
  assert.equal(h.calls[0][0], 'update');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[0][1])), { tag: '远程 1' });
  assert.equal(h.calls[0][2], 30000);
  h.flights[0].resolve('{}');
  const result = await p;
  assert.equal(result.kind, 'ok');
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(Object.keys(result), ['kind']);
  assert.equal(h.calls.length, 1, 'still exactly one request after settle');
  assert.ok(h.argsOk());
});

test('defaults is an allowed target and starts the same way', async () => {
  const h = harness('defaults');
  const p = h.api.start('home');
  assert.ok(isPromise(p));
  h.flights[0].resolve();
  const result = await p;
  assert.equal(result.kind, 'ok');
  assert.ok(h.argsOk());
});

test('start synchronously rejects with null and zero requests when current disallows', () => {
  const shapes = [undefined, null, 'custom', 5, true, [], {}, { target: 'other', blocked: false },
    { target: 'CUSTOM', blocked: false }, { target: 'custom' }, { target: 'custom', blocked: true },
    { target: 'custom', blocked: 0 }, { target: 'custom', blocked: 'false' },
    { target: 'defaults', blocked: 1 }, { blocked: false }, { target: null, blocked: false }];
  for (const shape of shapes) {
    const box = load(shape, false);
    assert.equal(box.api.start('x'), null, 'no start for ' + JSON.stringify(shape));
    assert.equal(box.calls.length, 0, 'zero requests for ' + JSON.stringify(shape));
  }
  // current 抛错同样同步拒绝，且绝无 request。
  const broken = load(null, true);
  assert.equal(broken.api.start('x'), null);
  assert.equal(broken.calls.length, 0);
});

test('a single flight is global: concurrent starts return null until settle cleans up', async () => {
  const h = harness();
  const a = h.api.start('one');
  assert.ok(isPromise(a));
  assert.equal(h.api.start('two'), null);
  assert.equal(h.api.start('three'), null);
  assert.equal(h.calls.length, 1, 'still a single request in flight');
  // invalidate 只作废旧结果，绝不提前放开单飞。
  h.api.invalidate();
  assert.equal(h.api.start('four'), null);
  // current 变为不允许同样不释放占用中的单飞。
  h.state.blocked = true;
  assert.equal(h.api.start('five'), null);
  h.flights[0].resolve();
  assert.equal((await a).kind, 'stale');
  // settle 之后清理：单飞恢复，可再次受理。
  h.state.blocked = false;
  const b = h.api.start('six');
  assert.ok(isPromise(b));
  assert.equal(h.calls.length, 2);
  h.flights[1].resolve();
  assert.equal((await b).kind, 'ok');
  assert.ok(h.argsOk());
});

test('settle rechecks the sequence and the target: switching stales, switching back without invalidate revives', async () => {
  // 切走目标：settle 复核不过 → stale。
  const a = harness();
  const pa = a.api.start('one');
  a.state.target = 'defaults';
  a.flights[0].resolve();
  assert.equal((await pa).kind, 'stale');
  // 切走又切回且序号未动：settle 复核只看目标，仍有效 → ok。
  const b = harness();
  const pb = b.api.start('one');
  b.state.target = 'defaults';
  b.state.target = 'custom';
  b.flights[0].resolve();
  assert.equal((await pb).kind, 'ok');
  // invalidate 后切回也不复活：序号已前进。
  const c = harness();
  const pc = c.api.start('one');
  c.api.invalidate();
  c.state.target = 'defaults';
  c.state.target = 'custom';
  c.flights[0].resolve();
  assert.equal((await pc).kind, 'stale');
  // 迟到失败同样只算 stale，绝不进入脱敏路径。
  const d = harness();
  const pd = d.api.start('one');
  d.state.target = 'defaults';
  d.flights[0].reject(new Error('更新失败：无法连接控制器。'));
  const rd = await pd;
  assert.equal(rd.kind, 'stale');
  assert.deepEqual(Object.keys(rd), ['kind']);
  // current 在 settle 时抛错视作目标未知 → stale。
  const e = harness();
  const pe = e.api.start('one');
  e.state.broken = true;
  e.flights[0].resolve();
  assert.equal((await pe).kind, 'stale');
  // current 在 settle 时返回损坏形状（缺 target）同样视作目标未知。
  const f = harness();
  const pf = f.api.start('one');
  f.state.shape = { blocked: false };
  f.flights[0].resolve();
  assert.equal((await pf).kind, 'stale');
  // settle 复核只看序号与目标，不看写锁：blocked 中途翻转不影响已受理结果。
  const g = harness();
  const pg = g.api.start('one');
  g.state.blocked = true;
  g.flights[0].resolve();
  assert.equal((await pg).kind, 'ok');
});

test('whitelisted backend die texts pass through verbatim with the log hint', async () => {
  for (const text of WHITELIST) {
    const h = harness();
    const p = h.api.start('one');
    h.flights[0].reject(new Error(text));
    const result = await p;
    assert.equal(result.kind, 'error', text);
    assert.equal(result.message, text + HINT, text);
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(Object.keys(result), ['kind', 'message']);
  }
  // 尾部空白（stderr 换行）先修剪再比对白名单。
  const h = harness();
  const p = h.api.start('one');
  h.flights[0].reject(new Error('更新失败：等待控制器响应超时（20s）。\n'));
  assert.equal((await p).message, '更新失败：等待控制器响应超时（20s）。' + HINT);
});

test('anything outside the strict enumeration collapses to the fixed text and leaks nothing', async () => {
  const hostile = [
    new Error('更新失败：' + LEAK),                       // 伪造前缀走私 URL
    new Error('更新失败：无法连接控制器。更多'),          // 白名单后追加内容
    new Error('更新失败：等待控制器响应超时（1234s）。'),  // 4 位秒数出界
    new Error('更新失败：等待控制器响应超时（s）。'),     // 缺秒数
    new Error('核心更新失败（HTTP 50）。'),               // 非 3 位状态
    new Error('核心更新失败（HTTP 5034）。'),
    new Error(LEAK),
    new Error('stderr /data/adb/SECRET ' + LEAK),
    '更新失败：无法连接控制器。',                          // 非 Error：字符串
    undefined,
    null,
    42,
    { message: '更新失败：无法连接控制器。 extra' },       // 非 Error 且白名单外
    { message: LEAK },
    { secret: LEAK }                                      // 缺 message 的普通对象
  ];
  for (const thrown of hostile) {
    const h = harness();
    const p = h.api.start('one');
    h.flights[0].reject(thrown);
    const result = await p;
    assert.equal(result.kind, 'error', 'case ' + String(thrown));
    assert.equal(result.message, GENERIC, 'case ' + String(thrown));
    assert.ok(!result.message.includes('secret') && !result.message.includes('token'));
  }
});

test('only the exact studioVersionBlocked marker surfaces verbatim without the log hint', async () => {
  const guard = new Error(GUARD_TEXT);
  guard.studioVersionBlocked = true;
  const h = harness();
  const p = h.api.start('one');
  h.flights[0].reject(guard);
  const result = await p;
  assert.equal(result.kind, 'error');
  assert.equal(result.message, GUARD_TEXT);
  assert.ok(!result.message.endsWith(HINT), 'no log-page hint for the frontend guard');
  // 守卫文案同样先修剪尾部空白。
  const raw = new Error(GUARD_TEXT + '\n');
  raw.studioVersionBlocked = true;
  const g = harness();
  const q = g.api.start('one');
  g.flights[0].reject(raw);
  assert.equal((await q).message, GUARD_TEXT);
  // 标记不严格等于 true 的一切值都不走守卫路径，折叠为固定文案。
  for (const marker of [undefined, null, 'true', 1, {}, false]) {
    const k = harness();
    const r = k.api.start('one');
    const fake = new Error(GUARD_TEXT);
    fake.studioVersionBlocked = marker;
    k.flights[0].reject(fake);
    const out = await r;
    assert.equal(out.kind, 'error');
    assert.equal(out.message, GENERIC, 'marker ' + JSON.stringify(marker));
  }
});

test('a synchronously throwing request is treated as failure and a retry works after settle', async () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  const calls = [];
  let n = 0;
  const api = window.StudioSubscriptionUpdate.create(
    function (op, payload, timeout) {
      calls.push([op, payload, timeout]);
      n += 1;
      if (n === 1) throw new Error('sync boom /secret ' + LEAK);
      return Promise.resolve();
    },
    function () { return { target: 'custom', blocked: false }; });
  const first = await api.start('one');
  assert.equal(first.kind, 'error');
  assert.equal(first.message, GENERIC);
  // 失败 settle 后：再次 start 重新受理，仍是恰好一次字面量调用。
  const second = await api.start('two');
  assert.equal(second.kind, 'ok');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].length, 3);
  assert.equal(calls[0][0], 'update');
  assert.equal(calls[0][2], 30000);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0][1])), { tag: 'one' });
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1][1])), { tag: 'two' });
});

test('a failed flight settles cleanly and the next start flies again', async () => {
  const h = harness();
  const a = h.api.start('one');
  h.flights[0].reject(new Error('更新失败：控制器鉴权失败。'));
  assert.equal((await a).kind, 'error');
  const b = h.api.start('one');
  assert.ok(isPromise(b));
  assert.equal(h.calls.length, 2);
  h.flights[1].resolve();
  assert.equal((await b).kind, 'ok');
  assert.ok(h.argsOk());
});

'use strict';
// subscription-reader 的隔离单测：node:vm 注入假 window，假 rpc 只在内存中
// 记录每次调用的完整参数并用可控 Promise 手动驱动，current 只在闭包中切换
// 目标，绝不触达真实设备、模块路径或网络。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/subscription-reader.js'), 'utf8');
const FAIL_TEXT = '读取失败，请重读配置。';

// 假读取器：rpc 记录每次调用的完整参数并返回测试手动驱动的 Promise；
// current 读可变目标（state.broken 为 true 时抛错，模拟损坏的 getter）。
function harness(target) {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  const calls = [];
  const flights = [];
  const rpc = function () {
    const args = Array.prototype.slice.call(arguments);
    calls.push(args);
    return new Promise(function (resolve, reject) {
      flights.push({ op: args[0], resolve: resolve, reject: reject });
    });
  };
  const state = { target: target || 'custom', broken: false };
  const current = function () {
    if (state.broken) throw new Error('current boom /secret');
    return state.target;
  };
  const reader = window.StudioSubscriptionReader.create(rpc, current);
  return {
    window: window, calls: calls, flights: flights, state: state, reader: reader,
    ops: function () { return calls.map(function (args) { return args[0]; }); },
    argsOk: function () {
      return calls.every(function (args) {
        return args.length === 1 && (args[0] === 'read' || args[0] === 'complete');
      });
    }
  };
}

// 一个 macrotask 空翻：跨 realm 微任务链必然全部落定，便于确定性断言。
const tick = () => new Promise(function (r) { setTimeout(r, 0); });

// vm 上下文中产生的对象与宿主原型不同，序列化后再比较。
const plain = value => JSON.parse(JSON.stringify(value));

// 与订阅页一致的样本数据：成功页面与完整配置回执。
const PAGE = { revision: 'a'.repeat(64), mode: 'web', items: [{ tag: 'one' }], primary: [] };
const META = { status: 'active', revision: 'b'.repeat(64) };

// 最终失败的固定形态：固定中文文案与 code（vm 错误与宿主 Error 原型不同，
// 不能用 instanceof）。
const isFailure = function (e) {
  return !!e && typeof e === 'object' && e.message === FAIL_TEXT &&
    e.code === 'subscription-reader.read';
};

test('repeated load keeps the frozen instance and create validates inputs', () => {
  const h = harness();
  const first = h.window.StudioSubscriptionReader;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioSubscriptionReader, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['create']);
  const reader = first.create(function () {}, function () {});
  assert.ok(Object.isFrozen(reader));
  assert.deepEqual(Object.keys(reader), ['read', 'invalidate']);
  for (const bad of [[null, function () {}], [function () {}, null],
    ['x', function () {}], [function () {}, 1], [undefined, undefined], [{}, {}]]) {
    assert.throws(function () { first.create(bad[0], bad[1]); },
      function (e) { return e.code === 'subscription-reader.invalid'; });
  }
});

test('normal custom read resolves a frozen page and never calls complete', async () => {
  const h = harness();
  const p = h.reader.read();
  assert.deepEqual(h.ops(), ['read']);
  h.flights[0].resolve(JSON.stringify(PAGE));
  const result = await p;
  assert.equal(result.kind, 'page');
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(Object.keys(result), ['kind', 'data']);
  assert.deepEqual(plain(result.data), PAGE);
  assert.deepEqual(h.ops(), ['read']);
  assert.ok(h.argsOk(), 'only single whitelisted rpc ops');
});

test('defaults target resolves pages the same way', async () => {
  const h = harness('defaults');
  const p = h.reader.read();
  assert.deepEqual(h.ops(), ['read']);
  h.flights[0].resolve(JSON.stringify(PAGE));
  const result = await p;
  assert.equal(result.kind, 'page');
  assert.deepEqual(plain(result.data), PAGE);
  assert.deepEqual(h.ops(), ['read']);
});

test('custom JSON parse failure falls back to complete while still valid', async () => {
  const h = harness();
  const p = h.reader.read();
  h.flights[0].resolve('{{not-json');
  await tick();
  assert.deepEqual(h.ops(), ['read', 'complete']);
  h.flights[1].resolve(JSON.stringify(META));
  const result = await p;
  assert.equal(result.kind, 'complete');
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(Object.keys(result), ['kind', 'data']);
  assert.deepEqual(plain(result.data), META);
  assert.ok(h.argsOk());
});

test('custom read rejection falls back to complete the same way', async () => {
  const h = harness();
  const p = h.reader.read();
  h.flights[0].reject(new Error('read boom /secret/path'));
  await tick();
  assert.deepEqual(h.ops(), ['read', 'complete']);
  h.flights[1].resolve(JSON.stringify(META));
  const result = await p;
  assert.equal(result.kind, 'complete');
  assert.deepEqual(plain(result.data), META);
});

test('fallback failure rejects with the fixed Chinese error and leaks nothing', async () => {
  const h = harness();
  const p = h.reader.read();
  h.flights[0].reject(new Error('stderr /data/adb/SECRET'));
  await tick();
  assert.deepEqual(h.ops(), ['read', 'complete']);
  h.flights[1].reject(new Error('complete boom TOKEN'));
  await assert.rejects(p, isFailure);
  // 回执不是 JSON 文本：同样归入最终失败，仍是固定文案。
  const g = harness();
  const q = g.reader.read();
  g.flights[0].resolve('nope{');
  await tick();
  assert.deepEqual(g.ops(), ['read', 'complete']);
  g.flights[1].resolve('still not json');
  await assert.rejects(q, isFailure);
});

test('defaults failure never falls back to complete', async () => {
  const h = harness('defaults');
  const p = h.reader.read();
  h.flights[0].reject(new Error('boom'));
  await assert.rejects(p, isFailure);
  assert.deepEqual(h.ops(), ['read']);
  const g = harness('defaults');
  const q = g.reader.read();
  g.flights[0].resolve('{bad json');
  await assert.rejects(q, isFailure);
  assert.deepEqual(g.ops(), ['read']);
});

test('interleaved reads on the same target keep only the latest valid', async () => {
  const h = harness();
  const a = h.reader.read();
  const b = h.reader.read();
  assert.deepEqual(h.ops(), ['read', 'read']);
  h.flights[0].resolve(JSON.stringify({ tag: 'first' })); // 旧序号即使先到也作废
  const ra = await a;
  assert.equal(ra.kind, 'stale');
  assert.ok(Object.isFrozen(ra));
  assert.deepEqual(Object.keys(ra), ['kind']);
  h.flights[1].resolve(JSON.stringify({ tag: 'second' }));
  const rb = await b;
  assert.equal(rb.kind, 'page');
  assert.deepEqual(plain(rb.data), { tag: 'second' });
  assert.deepEqual(h.ops(), ['read', 'read'], 'neither read fell back');
});

test('switching the target stales the older read and its failures', async () => {
  const h = harness();
  const a = h.reader.read(); // custom
  h.state.target = 'defaults';
  h.flights[0].resolve(JSON.stringify({ tag: 'old' }));
  assert.equal((await a).kind, 'stale');
  const b = h.reader.read();
  assert.deepEqual(h.ops(), ['read', 'read']);
  h.flights[1].resolve(JSON.stringify({ tag: 'new' }));
  const rb = await b;
  assert.equal(rb.kind, 'page');
  assert.deepEqual(plain(rb.data), { tag: 'new' });
  // 切走后 custom 的迟到失败：只算 stale，不回退、不额外调用。
  const g = harness();
  const c = g.reader.read(); // custom
  g.state.target = 'defaults';
  g.flights[0].reject(new Error('late custom failure'));
  assert.equal((await c).kind, 'stale');
  assert.deepEqual(g.ops(), ['read']);
});

test('invalidate alone voids in-flight results without breaking later reads', async () => {
  const h = harness();
  const a = h.reader.read();
  h.reader.invalidate();
  h.flights[0].resolve(JSON.stringify({ tag: 'voided' }));
  assert.equal((await a).kind, 'stale');
  const b = h.reader.read();
  assert.deepEqual(h.ops(), ['read', 'read']);
  h.flights[1].resolve(JSON.stringify(PAGE));
  const rb = await b;
  assert.equal(rb.kind, 'page');
  assert.deepEqual(plain(rb.data), PAGE);
});

test('invalidate then switching back still voids the in-flight read', async () => {
  const h = harness();
  const a = h.reader.read(); // custom
  h.reader.invalidate();
  h.state.target = 'defaults';
  h.state.target = 'custom'; // 切回也不复活已作废的读取
  const b = h.reader.read();
  assert.deepEqual(h.ops(), ['read', 'read']);
  h.flights[0].resolve(JSON.stringify({ tag: 'voided' }));
  assert.equal((await a).kind, 'stale');
  h.flights[1].resolve(JSON.stringify({ tag: 'fresh' }));
  const rb = await b;
  assert.equal(rb.kind, 'page');
  assert.deepEqual(plain(rb.data), { tag: 'fresh' });
});

test('a late failure resolves stale without any extra rpc call', async () => {
  const h = harness();
  const a = h.reader.read();
  h.reader.invalidate();
  h.flights[0].reject(new Error('late failure /secret'));
  const ra = await a;
  assert.equal(ra.kind, 'stale');
  assert.deepEqual(h.ops(), ['read'], 'no complete call for a voided failure');
  assert.ok(h.argsOk());
});

test('a fallback result arriving after invalidation is stale', async () => {
  const h = harness();
  const a = h.reader.read(); // custom，失败时仍有效才发起回退
  h.flights[0].reject(new Error('read fail'));
  await tick();
  assert.deepEqual(h.ops(), ['read', 'complete']);
  h.reader.invalidate(); // 回退在途时作废
  h.flights[1].resolve(JSON.stringify(META));
  assert.equal((await a).kind, 'stale');
});

test('a fallback result after switching targets is stale', async () => {
  const h = harness();
  const a = h.reader.read(); // custom
  h.flights[0].reject(new Error('read fail'));
  await tick();
  h.state.target = 'defaults';
  h.flights[1].resolve(JSON.stringify(META));
  assert.equal((await a).kind, 'stale');
});

test('switching away and back without a new read keeps the original valid', async () => {
  const h = harness();
  const a = h.reader.read(); // custom
  h.state.target = 'defaults';
  h.state.target = 'custom';
  h.flights[0].reject(new Error('fail'));
  await tick();
  assert.deepEqual(h.ops(), ['read', 'complete'], 'still the latest on the same target');
  h.flights[1].resolve(JSON.stringify(META));
  const ra = await a;
  assert.equal(ra.kind, 'complete');
  assert.deepEqual(plain(ra.data), META);
});

test('a synchronously throwing rpc is treated as failure and still falls back', async () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  let n = 0;
  const calls = [];
  const reader = window.StudioSubscriptionReader.create(
    function (op) {
      calls.push(op);
      n += 1;
      if (n === 1) throw new Error('sync boom /secret');
      return Promise.resolve(JSON.stringify(META));
    },
    function () { return 'custom'; });
  const result = await reader.read();
  assert.equal(result.kind, 'complete');
  assert.deepEqual(plain(result.data), META);
  assert.deepEqual(calls, ['read', 'complete']);
});

test('a throwing current voids the read without any rpc call', async () => {
  const h = harness();
  h.state.broken = true;
  const a = await h.reader.read(); // 起始即无目标：立即作废
  assert.equal(a.kind, 'stale');
  assert.deepEqual(h.calls, [], 'no rpc at all');
  const g = harness();
  const p = g.reader.read();
  g.state.broken = true; // 在途时 getter 损坏
  g.flights[0].resolve(JSON.stringify(PAGE));
  assert.equal((await p).kind, 'stale');
  assert.deepEqual(g.ops(), ['read'], 'no fallback for an unknown target');
});

test('only the exact two target strings start a read; others are stale with zero rpc', async () => {
  for (const bad of [undefined, null, 'other', '', 'CUSTOM', 'custom ', 0, 1, true, {}, ['custom']]) {
    const window = {};
    vm.runInContext(SOURCE, vm.createContext({ window: window }));
    let reads = 0;
    const reader = window.StudioSubscriptionReader.create(
      function () {
        reads += 1;
        return Promise.resolve(JSON.stringify(PAGE));
      },
      function () { return bad; });
    const result = await reader.read();
    assert.equal(result.kind, 'stale');
    assert.equal(reads, 0, 'no rpc for target ' + JSON.stringify(bad));
  }
});

test('a non-target value from current mid-flight also stales the read', async () => {
  const h = harness();
  const p = h.reader.read();
  h.state.target = 'other'; // 中途变成非法目标：复核不再通过
  h.flights[0].resolve(JSON.stringify(PAGE));
  assert.equal((await p).kind, 'stale');
  assert.deepEqual(h.ops(), ['read'], 'no fallback for a mid-flight non-target');
});

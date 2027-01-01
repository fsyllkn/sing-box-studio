'use strict';
// service-state 的隔离单测：node:vm 注入假 window，假 bridge 只在内存中
// 记录读取并用可控 Promise 手动驱动，绝不触达真实设备或模块路径。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/service-state.js'), 'utf8');

// 假桥：read 只记录目标并返回测试手动驱动结果的 Promise。
function harness() {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  const calls = [];
  const reads = [];
  const bridge = {
    read(name) {
      calls.push(name);
      return new Promise(function (resolve, reject) {
        reads.push({ resolve: resolve, reject: reject });
      });
    }
  };
  const state = window.StudioServiceState.create(bridge);
  return { window: window, calls: calls, reads: reads, state: state, bridge: bridge };
}

// 一个 macrotask 空翻：跨 realm 微任务链必然全部落定，便于确定性断言。
const tick = () => new Promise(function (r) { setTimeout(r, 0); });

// listener 记录每次收到的值。
function listener() {
  const calls = [];
  const fn = function (value) { calls.push(value); };
  fn.calls = calls;
  return fn;
}

// vm 上下文中产生的对象与宿主原型不同，序列化后再比较。
const plain = value => JSON.parse(JSON.stringify(value));
const omit = (obj, key) => { const copy = Object.assign({}, obj); delete copy[key]; return copy; };
const put = (obj, key, value) => Object.assign({}, obj, { [key]: value });

// 与 snapshot.go 投影一致的样本数据。
const DATA_ON = {
  service: 'on', status: 'running', elapsedMs: 1200,
  selectedComplete: true, fallbackEmpty: false,
  source: 'web', providerCount: 3, panelPort: 9090, hasSecret: true
};
const DATA_OFF_RUNNING = put(DATA_ON, 'service', 'off');
const DATA_TIMINGS = Object.assign({}, DATA_ON, { timings: { buildMs: 100, launchMs: 200, repairMs: 50 } });

test('repeated load keeps the frozen instance and create validates bridge', () => {
  const h = harness();
  const first = h.window.StudioServiceState;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioServiceState, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['create', 'readFresh']);
  assert.equal(first.readFresh.length, 1);
  const state = first.create({ read: function () {} });
  assert.ok(Object.isFrozen(state));
  assert.deepEqual(Object.keys(state), ['subscribe', 'refresh']);
  for (const bad of [null, undefined, {}, [], 'x', 1, { read: 1 }]) {
    assert.throws(function () { first.create(bad); }, function (e) { return e.code === 'service-state.invalid'; });
  }
});

test('subscribe reads on demand and concurrent subscribe/refresh dedupe one flight', async () => {
  const h = harness();
  const a = listener(), b = listener(), c = listener();
  h.state.subscribe(new AbortController().signal, a);
  h.state.subscribe(new AbortController().signal, b);
  const p = h.state.refresh(); // 复用在途请求
  h.state.subscribe(new AbortController().signal, c);
  assert.deepEqual(h.calls, ['service.status']);
  h.reads[0].resolve(DATA_ON);
  await p;
  for (const l of [a, b, c]) {
    assert.equal(l.calls.length, 1);
    assert.ok(Object.isFrozen(l.calls[0]));
    assert.deepEqual(plain(l.calls[0]), DATA_ON);
  }
  assert.equal(h.reads.length, 1);
});

test('valid result replays to new subscribers without extra reads or polling', async () => {
  const h = harness();
  const a = listener();
  h.state.subscribe(new AbortController().signal, a);
  h.reads[0].resolve(DATA_ON);
  await tick();
  assert.equal(a.calls.length, 1);
  const b = listener();
  h.state.subscribe(new AbortController().signal, b);
  assert.equal(b.calls.length, 1, 'replay is synchronous');
  assert.equal(b.calls[0], a.calls[0], 'same frozen snapshot object');
  assert.equal(h.calls.length, 1, 'no read for replay');
  await tick();
  await tick();
  assert.equal(h.calls.length, 1, 'no polling');
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 1);
});

test('manual refresh re-reads while subscribed and new subscribers ride the flight', async () => {
  const h = harness();
  const a = listener();
  h.state.subscribe(new AbortController().signal, a);
  h.reads[0].resolve(DATA_ON);
  await tick();
  const p = h.state.refresh(); // 缓存有效仍手动重读
  assert.equal(h.calls.length, 2);
  const b = listener();
  h.state.subscribe(new AbortController().signal, b);
  assert.deepEqual(plain(b.calls[0]), DATA_ON, 'replays cache during refresh');
  assert.equal(h.calls.length, 2, 'rides the in-flight refresh');
  h.reads[1].resolve(DATA_OFF_RUNNING);
  await p;
  assert.deepEqual(plain(a.calls[1]), DATA_OFF_RUNNING);
  assert.deepEqual(plain(b.calls[1]), DATA_OFF_RUNNING);
  const c = listener();
  h.state.subscribe(new AbortController().signal, c);
  assert.deepEqual(plain(c.calls[0]), DATA_OFF_RUNNING, 'new cache replays');
});

test('refresh without subscribers never reads and its promise never rejects', async () => {
  const h = harness();
  await h.state.refresh();
  assert.equal(h.calls.length, 0);
  const a = listener();
  const ca = new AbortController();
  h.state.subscribe(ca.signal, a);
  h.reads[0].reject(new Error('boom /secret'));
  await tick();
  assert.deepEqual(a.calls, [null]);
  ca.abort();
  await h.state.refresh();
  assert.equal(h.calls.length, 1, 'no read after last unsubscribe');
});

test('failures and invalid data never produce unhandled rejections', async () => {
  const seen = [];
  const onUnhandled = reason => seen.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const h = harness();
    const a = listener();
    h.state.subscribe(new AbortController().signal, a);
    h.state.refresh(); // 不 await：也不得产生 unhandled
    h.reads[0].reject(new Error('secret-detail'));
    await tick();
    assert.deepEqual(a.calls, [null]);
    h.state.refresh();
    h.reads[1].resolve({ evil: true });
    await tick();
    assert.deepEqual(a.calls, [null, null]);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
  await tick();
  assert.deepEqual(seen, []);
});

test('aborting the last subscriber voids the in-flight result and clears cache', async () => {
  const h = harness();
  const a = listener();
  const ca = new AbortController();
  h.state.subscribe(ca.signal, a);
  ca.abort();
  assert.equal(a.calls.length, 0, 'abort unbinds silently');
  assert.equal(h.calls.length, 1, 'read already started');
  h.reads[0].resolve(DATA_ON); // 旧结果：必须被作废
  await tick();
  assert.equal(a.calls.length, 0);
  const b = listener();
  h.state.subscribe(new AbortController().signal, b);
  assert.equal(b.calls.length, 0, 'no replay of the voided result');
  assert.equal(h.calls.length, 2, 'fresh read for the new activation');
  h.reads[1].resolve(DATA_OFF_RUNNING);
  await tick();
  assert.deepEqual(plain(b.calls[0]), DATA_OFF_RUNNING);
});

test('stale late result never reaches new subscribers or the cache', async () => {
  const h = harness();
  const a = listener();
  const ca = new AbortController();
  h.state.subscribe(ca.signal, a);
  ca.abort(); // 第一个飞行作废
  const b = listener();
  h.state.subscribe(new AbortController().signal, b); // 新飞行
  assert.equal(h.calls.length, 2);
  h.reads[1].resolve(DATA_ON); // 新结果先到
  await tick();
  assert.deepEqual(plain(b.calls), [DATA_ON]);
  h.reads[0].resolve(DATA_OFF_RUNNING); // 旧结果迟到
  await tick();
  assert.deepEqual(plain(b.calls), [DATA_ON], 'late stale result ignored');
  const c = listener();
  h.state.subscribe(new AbortController().signal, c);
  assert.deepEqual(plain(c.calls[0]), DATA_ON, 'cache keeps the new result');
});

test('failure or invalid data clears the previous snapshot with null', async () => {
  const h = harness();
  const a = listener();
  h.state.subscribe(new AbortController().signal, a);
  h.reads[0].resolve(DATA_ON);
  await tick();
  assert.deepEqual(plain(a.calls[0]), DATA_ON);
  let p = h.state.refresh();
  h.reads[1].reject(new Error('bridge.timeout SECRET'));
  await p;
  assert.deepEqual(a.calls[1], null, 'failure sends null');
  const b = listener();
  h.state.subscribe(new AbortController().signal, b);
  assert.equal(b.calls.length, 0, 'old cache cleared');
  assert.equal(h.calls.length, 3, 'new subscriber triggers a fresh read');
  p = h.state.refresh();
  h.reads[2].resolve({ service: 'on', status: 'stopped' });
  await p;
  assert.deepEqual(b.calls, [null], 'invalid data sends null');
  const c = listener();
  h.state.subscribe(new AbortController().signal, c);
  assert.equal(c.calls.length, 0, 'invalid result is not replayed');
  assert.equal(h.calls.length, 4);
});

test('abort unbinds silently and keeps other subscribers active', async () => {
  const h = harness();
  const a = listener(), b = listener();
  const ca = new AbortController(), cb = new AbortController();
  h.state.subscribe(ca.signal, a);
  h.state.subscribe(cb.signal, b);
  h.reads[0].resolve(DATA_ON);
  await tick();
  ca.abort();
  assert.equal(a.calls.length, 1, 'no null on abort');
  const p = h.state.refresh();
  h.reads[1].resolve(DATA_OFF_RUNNING);
  await p;
  assert.equal(a.calls.length, 1, 'unbound listener gets nothing');
  assert.deepEqual(plain(b.calls[1]), DATA_OFF_RUNNING);
});

test('projection rejects malformed payloads with null', async () => {
  const bad = [
    ['non-object', 'oops'],
    ['array', [DATA_ON]],
    ['null', null],
    ['missing panelPort', omit(DATA_ON, 'panelPort')],
    ['missing service', omit(DATA_ON, 'service')],
    ['extra key', put(DATA_ON, 'extra', 1)],
    ['service enum', put(DATA_ON, 'service', 'paused')],
    ['status enum', put(DATA_ON, 'status', 'weird')],
    ['source enum', put(DATA_ON, 'source', 'secondary')],
    ['on with stopped status', put(DATA_ON, 'status', 'stopped')],
    ['on with building status', put(DATA_ON, 'status', 'building')],
    ['negative elapsed', put(DATA_ON, 'elapsedMs', -1)],
    ['float elapsed', put(DATA_ON, 'elapsedMs', 1.5)],
    ['unsafe elapsed', put(DATA_ON, 'elapsedMs', Number.MAX_SAFE_INTEGER + 1)],
    ['string elapsed', put(DATA_ON, 'elapsedMs', '1200')],
    ['panel above range', put(DATA_ON, 'panelPort', 65536)],
    ['panel negative', put(DATA_ON, 'panelPort', -1)],
    ['panel float', put(DATA_ON, 'panelPort', 9090.5)],
    ['provider negative', put(DATA_ON, 'providerCount', -2)],
    ['selected not boolean', put(DATA_ON, 'selectedComplete', 1)],
    ['secret not boolean', put(DATA_ON, 'hasSecret', 'true')],
    ['timings incomplete', Object.assign({}, DATA_ON, { timings: { buildMs: 1, launchMs: 2 } })],
    ['timings extra key', Object.assign({}, DATA_ON, { timings: { buildMs: 1, launchMs: 2, repairMs: 3, total: 4 } })],
    ['timings null', Object.assign({}, DATA_ON, { timings: null })],
    ['timings negative', Object.assign({}, DATA_ON, { timings: { buildMs: 1, launchMs: 2, repairMs: -3 } })],
    ['timings array', Object.assign({}, DATA_ON, { timings: [1, 2, 3] })]
  ];
  for (const [label, data] of bad) {
    const h = harness();
    const l = listener();
    h.state.subscribe(new AbortController().signal, l);
    h.reads[0].resolve(data);
    await tick();
    assert.deepEqual(l.calls, [null], label);
    assert.equal(h.calls.length, 1, label);
  }
});

test('projection accepts exactly the snapshot.go vocabulary incl. stale running on off', async () => {
  const cases = [
    ['on running', DATA_ON],
    ['off with stale running', DATA_OFF_RUNNING],
    ['stopping with running', put(DATA_ON, 'service', 'stopping')],
    ['recovering with building', Object.assign({}, put(DATA_ON, 'service', 'recovering'), { status: 'building' })],
    ['unknown unknown', Object.assign({}, put(DATA_ON, 'service', 'unknown'), { status: 'unknown' })],
    ['on running_default_providers', put(DATA_ON, 'status', 'running_default_providers')],
    ['timings complete', DATA_TIMINGS],
    ['panel upper bound', put(DATA_ON, 'panelPort', 65535)],
    ['panel unset', put(DATA_ON, 'panelPort', 0)],
    ['zero elapsed and count', Object.assign({}, DATA_ON, { elapsedMs: 0, providerCount: 0 })],
    ['selected true with source unknown', put(DATA_ON, 'source', 'unknown')],
    ['source complete independent', Object.assign({}, DATA_ON, { source: 'complete', selectedComplete: false, providerCount: 0 })],
    ['source primary', put(DATA_ON, 'source', 'primary')],
    ['no secret', put(DATA_ON, 'hasSecret', false)]
  ];
  for (const [label, data] of cases) {
    const h = harness();
    const l = listener();
    h.state.subscribe(new AbortController().signal, l);
    h.reads[0].resolve(data);
    await tick();
    assert.equal(l.calls.length, 1, label);
    assert.ok(Object.isFrozen(l.calls[0]), label);
    assert.deepEqual(plain(l.calls[0]), data, label);
  }
  // 投影键序与冻结：timings 存在时的完整形态。
  const h = harness();
  const l = listener();
  h.state.subscribe(new AbortController().signal, l);
  h.reads[0].resolve(DATA_TIMINGS);
  await tick();
  const snap = l.calls[0];
  assert.deepEqual(Object.keys(snap), ['service', 'status', 'elapsedMs', 'timings',
    'selectedComplete', 'fallbackEmpty', 'source', 'providerCount', 'panelPort', 'hasSecret']);
  assert.ok(Object.isFrozen(snap.timings));
  assert.deepEqual(Object.keys(snap.timings), ['buildMs', 'launchMs', 'repairMs']);
});

test('no secret material or extra keys ever reach the snapshot', async () => {
  const h = harness();
  const l = listener();
  h.state.subscribe(new AbortController().signal, l);
  h.reads[0].resolve(Object.assign({}, DATA_ON, { secretValue: 'RAW-SECRET-xyz', token: 'Bearer abc' }));
  await tick();
  assert.deepEqual(l.calls, [null], 'extra keys invalidate the whole payload');
  const p = h.state.refresh();
  h.reads[1].resolve(DATA_ON); // hasSecret: true 的合法数据
  await p;
  const snap = l.calls[1];
  assert.equal(snap.hasSecret, true, 'secret only as a boolean');
  const json = JSON.stringify(snap);
  for (const leak of ['RAW-SECRET', 'Bearer', 'secretValue', 'token']) {
    assert.ok(!json.includes(leak), leak);
  }
  assert.deepEqual(Object.keys(snap).sort(), ['elapsedMs', 'fallbackEmpty', 'hasSecret',
    'panelPort', 'providerCount', 'selectedComplete', 'service', 'source', 'status']);
});

test('listener exceptions are isolated everywhere', async () => {
  const h = harness();
  const stable = listener();
  const boom = function () { throw new Error('listener boom /secret'); };
  h.state.subscribe(new AbortController().signal, boom);
  h.state.subscribe(new AbortController().signal, stable);
  h.reads[0].resolve(DATA_ON);
  await tick();
  assert.equal(stable.calls.length, 1, 'emit survives a throwing listener');
  const boomReplay = function () { throw new Error('replay boom'); };
  h.state.subscribe(new AbortController().signal, boomReplay);
  const fresh = listener();
  h.state.subscribe(new AbortController().signal, fresh);
  assert.equal(fresh.calls.length, 1, 'replay after a throwing listener still works');
  const boomNull = function (value) { if (value === null) throw new Error('null boom'); };
  h.state.subscribe(new AbortController().signal, boomNull);
  const p = h.state.refresh();
  h.reads[1].reject(new Error('read fail'));
  await p;
  assert.deepEqual(stable.calls[1], null, 'failure delivery survives a throwing listener');
  assert.equal(fresh.calls.length, 2);
});

test('subscribe validates signal and listener up front', () => {
  const h = harness();
  const good = new AbortController();
  const bad = [
    [undefined, function () {}],
    [null, function () {}],
    [{}, function () {}],
    [{ addEventListener: function () {} }, function () {}],
    [{ aborted: true, addEventListener: function () {} }, function () {}],
    [good.signal, 'not-a-function'],
    [good.signal, undefined],
    [good.signal, null]
  ];
  for (const [signal, listener] of bad) {
    assert.throws(function () { h.state.subscribe(signal, listener); },
      function (e) { return e.code === 'service-state.invalid'; });
  }
  good.abort();
  assert.throws(function () { h.state.subscribe(good.signal, function () {}); },
    function (e) { return e.code === 'service-state.invalid'; });
  assert.equal(h.calls.length, 0, 'no read started by rejected subscribes');
});

test('synchronous throw from bridge.read is treated as failure', async () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  let n = 0;
  const state = window.StudioServiceState.create({
    read: function () {
      n += 1;
      if (n === 1) throw new Error('sync boom /secret');
      return Promise.resolve(DATA_ON);
    }
  });
  const l = listener();
  state.subscribe(new AbortController().signal, l);
  await tick();
  assert.deepEqual(l.calls, [null]);
  const p = state.refresh();
  await p;
  assert.equal(l.calls.length, 2);
  assert.deepEqual(plain(l.calls[1]), DATA_ON);
});

test('readFresh reads synchronously without subscriptions and never reuses a read', async () => {
  const h = harness();
  const readFresh = h.window.StudioServiceState.readFresh;
  assert.equal(h.calls.length, 0, 'loading and create do not read');
  const a = readFresh(h.bridge);
  const b = readFresh(h.bridge);
  assert.deepEqual(h.calls, ['service.status', 'service.status']);
  h.reads[1].resolve(DATA_OFF_RUNNING);
  assert.deepEqual(plain(await b), DATA_OFF_RUNNING);
  h.reads[0].resolve(DATA_TIMINGS);
  const snapshot = await a;
  assert.deepEqual(plain(snapshot), DATA_TIMINGS);
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.timings));
  const c = readFresh(h.bridge);
  assert.equal(h.calls.length, 3);
  h.reads[2].resolve(DATA_ON);
  assert.deepEqual(plain(await c), DATA_ON);
  await tick();
  assert.equal(h.calls.length, 3, 'no polling');
});

test('readFresh is isolated from cached snapshots, old flights and broadcasts', async () => {
  const h = harness();
  const a = listener();
  h.state.subscribe(new AbortController().signal, a);
  h.reads[0].resolve(DATA_ON);
  await tick();
  const old = h.state.refresh();
  const fresh = h.window.StudioServiceState.readFresh(h.bridge);
  assert.equal(h.calls.length, 3, 'fresh read does not join old flight or use cache');
  h.reads[2].resolve(DATA_OFF_RUNNING);
  assert.deepEqual(plain(await fresh), DATA_OFF_RUNNING);
  assert.deepEqual(plain(a.calls), [DATA_ON], 'fresh result never broadcasts');
  const b = listener();
  h.state.subscribe(new AbortController().signal, b);
  assert.deepEqual(plain(b.calls), [DATA_ON], 'fresh result never changes cache');
  assert.equal(h.state.refresh(), old, 'fresh read leaves old flight intact');
  h.reads[1].resolve(DATA_TIMINGS);
  await old;
  assert.deepEqual(plain(a.calls), [DATA_ON, DATA_TIMINGS]);
  const failure = h.window.StudioServiceState.readFresh(h.bridge);
  h.reads[3].reject(new Error('PRIVATE'));
  assert.equal(await failure, null);
  const c = listener();
  h.state.subscribe(new AbortController().signal, c);
  assert.deepEqual(plain(c.calls), [DATA_TIMINGS], 'fresh failure leaves cache intact');
  assert.equal(h.calls.length, 4);
});

test('readFresh retains valid on/off and every non-on historical running status', async () => {
  const h = harness();
  for (const service of ['on', 'off', 'recovering', 'stopping', 'blocked', 'unknown']) {
    for (const status of ['running', 'running_default_providers', 'fallback', 'default', 'setup']) {
      const data = Object.assign({}, DATA_ON, { service, status });
      const result = await h.window.StudioServiceState.readFresh({ read(key) {
        assert.equal(key, 'service.status');
        assert.equal(arguments.length, 1);
        assert.equal(typeof this.read, 'function', 'bridge receiver is preserved');
        return data;
      } });
      assert.deepEqual(plain(result), data);
      assert.ok(Object.isFrozen(result));
    }
  }
  const off = Object.assign({}, DATA_ON, { service: 'off', status: 'stopped' });
  assert.deepEqual(plain(await h.window.StudioServiceState.readFresh({ read: () => off })), off);
});

test('readFresh rejects invalid arguments without issuing commands', async () => {
  const h = harness();
  const readFresh = h.window.StudioServiceState.readFresh;
  for (const args of [[], [undefined], [null], [{}], [[]], ['x'], [1],
    [function () {}], [{ read: 1 }], [h.bridge, undefined], [h.bridge, h.bridge]]) {
    assert.equal(await readFresh(...args), null);
  }
  assert.equal(h.calls.length, 0);
  assert.equal(await readFresh({ get read() { throw new Error('PRIVATE'); } }), null);
});

test('readFresh sanitizes throws, rejections and malformed receipts without retries', async () => {
  const h = harness();
  const readFresh = h.window.StudioServiceState.readFresh;
  const bad = [undefined, null, [], 'PRIVATE', {},
    put(DATA_ON, 'secretValue', 'PRIVATE'), put(DATA_ON, 'service', 'PRIVATE'),
    put(DATA_ON, 'status', 'PRIVATE'), put(DATA_ON, 'source', 'PRIVATE'),
    put(DATA_ON, 'status', 'stopped'), put(DATA_ON, 'panelPort', 65536),
    put(DATA_ON, 'timings', { buildMs: 1 }),
    new Proxy({}, { ownKeys() { throw new Error('PRIVATE'); } })];
  for (const data of bad) {
    let calls = 0;
    assert.equal(await readFresh({ read() { calls++; return data; } }), null);
    assert.equal(calls, 1);
  }
  for (const read of [() => { throw new Error('PRIVATE'); },
    () => Promise.reject(new Error('PRIVATE')),
    () => ({ get then() { throw new Error('PRIVATE'); } })]) {
    assert.equal(await readFresh({ read }), null);
  }
  const pending = readFresh(h.bridge);
  h.reads[0].reject(new Error('PRIVATE'));
  assert.equal(await pending, null);
  await tick();
  assert.equal(h.calls.length, 1, 'no retry');
});

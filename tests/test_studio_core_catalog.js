'use strict';
// core-catalog 的隔离单测：node:vm 注入假 window，只测纯解析的严格校验、
// 固定目录顺序、关系复算、深冻结与错误脱敏，全程不触达真实设备、模块
// 路径或网络，也不需要任何真实资源（pins 与回执均为测试自备字面量）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/core-catalog.js'), 'utf8');
const FAILURE = '核心目录数据无效，请刷新重试。';
const CODE = 'core.catalog.invalid';
const MODULE = '/data/adb/modules/A_sh_singbox_studio';
const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64), D = 'd'.repeat(64);

// 测试自备的可信 pins，与脚本同构：builtin 无 tarSize，stable/beta 有。
const PINS = Object.freeze({
  builtin: Object.freeze({ version: '1.15.0-alpha.11', sha256: A }),
  stable: Object.freeze({ version: '1.14.11', sha256: B, tarSize: 32034832 }),
  beta: Object.freeze({ version: '1.15.0-beta.6', sha256: C, tarSize: 29314583 })
});

const put = (obj, key, value) => Object.assign({}, obj, { [key]: value });
const omit = (obj, key) => { const copy = Object.assign({}, obj); delete copy[key]; return copy; };
// vm 上下文中产生的对象与宿主原型不同，序列化后再比较。
const plain = value => JSON.parse(JSON.stringify(value));
const coded = error => !!error && error.message === FAILURE && error.code === CODE;
const rank = { stable: 1, builtin: 2, beta: 3 };
function relation(a, b) {
  const ra = a ? rank[a] || 0 : 0, rb = b ? rank[b] || 0 : 0;
  if (!ra || !rb) return 'unknown';
  return ra > rb ? 'upgrade' : ra === rb ? 'same' : 'downgrade';
}

function harness() {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  return window.StudioCoreCatalog;
}

const known = channel => ({ channel, version: PINS[channel].version, sha256: PINS[channel].sha256 });
const unknown = (sha256 = D) => ({ channel: 'unknown', version: null, sha256: sha256 });

// 与 studio-core.sh status() 同构的完整回执；各身份可为 'builtin'/'stable'/
// 'beta'/'unknown' 或 null（缺失）。
function full(options) {
  const o = Object.assign({ current: 'builtin', candidate: 'beta', previous: 'stable', saved: 'builtin' }, options);
  const id = c => c === null ? null : c === 'unknown' ? unknown() : known(c);
  return {
    module: MODULE,
    catalog: { fixed: true, online: false, order: ['stable', 'builtin', 'beta'] },
    current: id(o.current),
    candidate: o.candidate === null ? null : put(id(o.candidate), 'relation', relation(o.candidate, o.current)),
    previous: id(o.previous),
    builtin: { catalog: known('builtin'), saved: id(o.saved) },
    available: [
      { channel: 'beta', version: PINS.beta.version, tarSize: PINS.beta.tarSize, relation: relation('beta', o.current) },
      { channel: 'stable', version: PINS.stable.version, tarSize: PINS.stable.tarSize, relation: relation('stable', o.current) }
    ]
  };
}

test('full receipt projects exactly the script-shaped view and stays pure', () => {
  const catalog = harness();
  const out = catalog.parse(full(), PINS);
  assert.deepEqual(Object.keys(out), ['current', 'candidate', 'previous', 'saved', 'available', 'checkable']);
  assert.deepEqual(plain(out), {
    current: known('builtin'),
    candidate: put(known('beta'), 'relation', 'upgrade'),
    previous: known('stable'),
    saved: known('builtin'),
    available: [
      { channel: 'beta', version: PINS.beta.version, tarSize: PINS.beta.tarSize, relation: 'upgrade' },
      { channel: 'stable', version: PINS.stable.version, tarSize: PINS.stable.tarSize, relation: 'downgrade' }
    ],
    checkable: true
  });
  // 每次调用都新建投影：内容一致但实例不同。
  const again = catalog.parse(full(), PINS);
  assert.notEqual(again, out);
  assert.deepEqual(plain(again), plain(out));
});

test('relation and checkable follow the pinned order across the channel matrix', () => {
  const catalog = harness();
  const cases = [
    ['builtin', 'beta', 'upgrade', true], ['builtin', 'stable', 'downgrade', true],
    ['beta', 'stable', 'downgrade', true], ['stable', 'beta', 'upgrade', true],
    ['stable', 'builtin', 'upgrade', true], ['beta', 'builtin', 'downgrade', true],
    ['builtin', 'builtin', 'same', false], ['stable', 'stable', 'same', false],
    ['beta', 'beta', 'same', false],
    [null, 'beta', 'unknown', false], ['unknown', 'stable', 'unknown', false],
    ['beta', 'unknown', 'unknown', false], ['unknown', 'unknown', 'unknown', false],
    ['stable', null, null, false], [null, null, null, false]
  ];
  for (const [current, candidate, candidateRelation, checkable] of cases) {
    const out = catalog.parse(full({ current: current, candidate: candidate }), PINS);
    assert.equal(out.candidate && out.candidate.relation, candidateRelation,
      'candidate relation for ' + JSON.stringify([current, candidate]));
    assert.equal(out.checkable, checkable, 'checkable for ' + JSON.stringify([current, candidate]));
    // available 的关系同样严格复算，缺失或未知的当前核心一律 unknown。
    assert.equal(out.available[0].relation, relation('beta', current));
    assert.equal(out.available[1].relation, relation('stable', current));
    const expected = current === null ? null : current === 'unknown' ? unknown() : known(current);
    assert.deepEqual(plain(out.current), plain(expected));
  }
});

test('an empty studio yields the all-null view with unknown relations', () => {
  const catalog = harness();
  const out = catalog.parse(full({ current: null, candidate: null, previous: null, saved: null }), PINS);
  assert.deepEqual(plain(out), {
    current: null, candidate: null, previous: null, saved: null,
    available: [
      { channel: 'beta', version: PINS.beta.version, tarSize: PINS.beta.tarSize, relation: 'unknown' },
      { channel: 'stable', version: PINS.stable.version, tarSize: PINS.stable.tarSize, relation: 'unknown' }
    ],
    checkable: false
  });
});

test('previous and saved stay display-only identities from any trusted channel', () => {
  const catalog = harness();
  const empty = catalog.parse(full({ previous: null, saved: null }), PINS);
  assert.equal(empty.previous, null);
  assert.equal(empty.saved, null);
  const mixed = catalog.parse(full({ previous: 'unknown', saved: 'beta' }), PINS);
  assert.deepEqual(Object.keys(mixed.previous), ['channel', 'version', 'sha256']);
  assert.equal(mixed.previous.version, null);
  assert.equal(mixed.previous.sha256, D);
  assert.deepEqual(plain(mixed.saved), known('beta'));
  const other = catalog.parse(full({ previous: 'builtin', saved: 'stable' }), PINS);
  assert.deepEqual(plain(other.previous), known('builtin'));
  assert.deepEqual(plain(other.saved), known('stable'));
});

test('receipt values can never bootstrap their own pins', () => {
  const catalog = harness();
  assert.doesNotThrow(() => catalog.parse(full(), PINS));
  const stranger = {
    builtin: put(PINS.builtin, 'version', '9.9.9'),
    stable: Object.assign({}, PINS.stable),
    beta: Object.assign({}, PINS.beta)
  };
  // 回执中的 builtin 身份声称 1.15.0-alpha.11；pins 才是唯一受信来源。
  assert.throws(() => catalog.parse(full(), stranger), coded);
  const renamed = {
    builtin: Object.assign({}, PINS.builtin),
    stable: put(PINS.stable, 'version', '0.0.0'),
    beta: Object.assign({}, PINS.beta)
  };
  assert.throws(() => catalog.parse(full(), renamed), coded);
});

test('malformed receipts fail with the fixed coded message and never echo cargo', () => {
  const catalog = harness();
  const av = full().available;
  const avail = (index, entry) => put(full(), 'available', index === 0 ? [entry, av[1]] : [av[0], entry]);
  const bad = [
    null, [], 'SENTINEL', 42, true, {},
    put(full(), 'SENTINEL', 1),
    omit(full(), 'module'), omit(full(), 'catalog'), omit(full(), 'current'), omit(full(), 'candidate'),
    omit(full(), 'previous'), omit(full(), 'builtin'), omit(full(), 'available'),
    put(full(), 'module', '/data/adb/modules/A_sh_singbox_copy_test'),
    put(full(), 'module', null),
    put(full(), 'catalog', put(full().catalog, 'fixed', false)),
    put(full(), 'catalog', put(full().catalog, 'fixed', 'true')),
    put(full(), 'catalog', put(full().catalog, 'online', true)),
    put(full(), 'catalog', put(full().catalog, 'online', 'false')),
    put(full(), 'catalog', put(full().catalog, 'order', ['beta', 'builtin', 'stable'])),
    put(full(), 'catalog', put(full().catalog, 'order', ['stable', 'beta', 'builtin'])),
    put(full(), 'catalog', put(full().catalog, 'order', ['stable', 'builtin'])),
    put(full(), 'catalog', put(full().catalog, 'order', ['stable', 'builtin', 'beta', 'beta'])),
    put(full(), 'catalog', put(full().catalog, 'order', 'stable')),
    put(full(), 'catalog', put(full().catalog, 'extra', 1)),
    put(full(), 'builtin', { catalog: known('builtin'), saved: null, extra: 1 }),
    put(full(), 'builtin', omit({ catalog: known('builtin'), saved: null }, 'saved')),
    put(full(), 'builtin', { catalog: null, saved: null }),
    put(full(), 'builtin', { catalog: known('stable'), saved: null }),
    put(full(), 'builtin', { catalog: put(known('builtin'), 'version', 'SENTINEL'), saved: null }),
    put(full(), 'builtin', { catalog: put(known('builtin'), 'sha256', B), saved: null }),
    put(full(), 'builtin', { catalog: known('builtin'), saved: unknown(A) }),
    put(full(), 'builtin', { catalog: known('builtin'), saved: put(known('builtin'), 'extra', 1) }),
    put(full(), 'current', 'SENTINEL'),
    put(full(), 'current', []),
    put(full(), 'current', put(known('builtin'), 'version', 'SENTINEL')),
    put(full(), 'current', put(known('builtin'), 'sha256', B)),
    put(full(), 'current', put(known('builtin'), 'relation', 'upgrade')),
    put(full(), 'current', omit(known('builtin'), 'sha256')),
    put(full(), 'current', { channel: 'gamma', version: '1.2.3', sha256: A }),
    put(full(), 'current', { channel: null, version: '1.2.3', sha256: A }),
    put(full(), 'current', { channel: 'unknown', version: '1.2.3', sha256: D }),
    put(full(), 'current', { channel: 'unknown', version: null, sha256: A }),
    put(full(), 'current', { channel: 'unknown', version: null, sha256: D.toUpperCase() }),
    put(full(), 'current', { channel: 'unknown', version: null, sha256: D.slice(0, 63) }),
    put(full(), 'current', { channel: 'unknown', version: null, sha256: 'SENTINEL' }),
    put(full(), 'candidate', known('beta')),
    put(full(), 'candidate', put(put(known('beta'), 'version', 'SENTINEL'), 'relation', 'upgrade')),
    put(full(), 'candidate', put(put(known('beta'), 'relation', 'upgrade'), 'relation', 'same')),
    put(full(), 'candidate', put(put(known('beta'), 'relation', 'upgrade'), 'relation', 'unknown')),
    put(full(), 'candidate', put(put(known('beta'), 'relation', 'upgrade'), 'relation', true)),
    put(full(), 'candidate', put(put(known('beta'), 'relation', 'upgrade'), 'extra', 1)),
    put(full(), 'candidate', put(known('stable'), 'relation', 'upgrade')),
    put(full(), 'previous', unknown(A)),
    put(full(), 'available', [av[1], av[0]]),
    put(full(), 'available', [av[0]]),
    put(full(), 'available', [av[0], av[1], av[0]]),
    put(full(), 'available', { bad: 1 }),
    put(full(), 'available', null),
    avail(0, put(av[0], 'channel', 'stable')),
    avail(0, put(av[0], 'version', 'SENTINEL')),
    avail(0, put(av[0], 'tarSize', 32034833)),
    avail(0, put(av[0], 'tarSize', '32034832')),
    avail(0, put(av[0], 'tarSize', null)),
    avail(0, put(av[0], 'relation', 'same')),
    avail(1, put(av[1], 'relation', 'upgrade')),
    avail(0, put(av[0], 'extra', 1)),
    avail(0, 'SENTINEL')
  ];
  for (const data of bad) assert.throws(() => catalog.parse(data, PINS), coded,
    'expected coded rejection for ' + JSON.stringify(data).slice(0, 120));
  // 消息是固定常量：与载荷内容完全无关，天然不可能回显任何 SENTINEL。
  for (const data of bad) {
    try { catalog.parse(data, PINS); } catch (error) {
      assert.ok(!error.message.includes('SENTINEL'));
      assert.ok(!String(error.code).includes('SENTINEL'));
    }
  }
});

test('malformed pins fail with the same fixed coded error', () => {
  const catalog = harness();
  const bad = [
    undefined, null, [], 'SENTINEL', 42, {},
    put(PINS, 'extra', 1),
    omit(PINS, 'builtin'), omit(PINS, 'stable'), omit(PINS, 'beta'),
    put(PINS, 'builtin', put(PINS.builtin, 'tarSize', 1)),
    put(PINS, 'builtin', omit(PINS.builtin, 'sha256')),
    put(PINS, 'builtin', put(PINS.builtin, 'version', '')),
    put(PINS, 'builtin', put(PINS.builtin, 'version', ' ')),
    put(PINS, 'builtin', put(PINS.builtin, 'version', '1.2 3')),
    put(PINS, 'builtin', put(PINS.builtin, 'version', '1.2.3\n')),
    put(PINS, 'builtin', put(PINS.builtin, 'version', null)),
    put(PINS, 'builtin', put(PINS.builtin, 'version', 12)),
    put(PINS, 'builtin', put(PINS.builtin, 'sha256', A.toUpperCase())),
    put(PINS, 'builtin', put(PINS.builtin, 'sha256', A.slice(0, 63))),
    put(PINS, 'builtin', put(PINS.builtin, 'sha256', A + 'a')),
    put(PINS, 'builtin', put(PINS.builtin, 'sha256', 'SENTINEL')),
    put(PINS, 'builtin', put(PINS.builtin, 'sha256', null)),
    put(PINS, 'stable', put(PINS.stable, 'sha256', A)),
    put(PINS, 'beta', put(PINS.beta, 'sha256', B)),
    put(PINS, 'stable', omit(PINS.stable, 'tarSize')),
    put(PINS, 'stable', put(PINS.stable, 'tarSize', 0)),
    put(PINS, 'stable', put(PINS.stable, 'tarSize', -1)),
    put(PINS, 'stable', put(PINS.stable, 'tarSize', 1.5)),
    put(PINS, 'stable', put(PINS.stable, 'tarSize', '32034832')),
    put(PINS, 'stable', put(PINS.stable, 'tarSize', Infinity)),
    put(PINS, 'stable', put(PINS.stable, 'tarSize', NaN)),
    put(PINS, 'stable', put(PINS.stable, 'tarSize', null)),
    put(PINS, 'beta', put(PINS.beta, 'version', 'x y'))
  ];
  for (const pins of bad) assert.throws(() => catalog.parse(full(), pins), coded,
    'expected coded rejection for pins ' + JSON.stringify([pins]).slice(0, 120));
});

test('export is frozen and idempotent and the projection is deeply frozen', () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  const catalog = window.StudioCoreCatalog;
  assert.ok(Object.isFrozen(catalog));
  assert.deepEqual(Object.keys(catalog), ['parse']);
  assert.equal(typeof catalog.parse, 'function');
  // 幂等：重复加载保持同一冻结实例。
  vm.runInContext(SOURCE, vm.createContext(window));
  assert.equal(window.StudioCoreCatalog, catalog);
  const out = catalog.parse(full(), PINS);
  assert.ok(Object.isFrozen(out));
  assert.ok(Object.isFrozen(out.available));
  for (const value of [out.current, out.candidate, out.previous, out.saved, out.available[0], out.available[1]]) {
    assert.ok(Object.isFrozen(value));
  }
  // 跨 realm 的 TypeError 不 instanceof 宿主 TypeError，按名称断言。
  const frozenWrite = error => !!error && error.name === 'TypeError';
  assert.throws(() => { out.checkable = false; }, frozenWrite);
  assert.throws(() => { out.current.channel = 'SENTINEL'; }, frozenWrite);
  assert.throws(() => { out.candidate.relation = 'SENTINEL'; }, frozenWrite);
  assert.throws(() => { out.available.push(1); }, frozenWrite);
  assert.throws(() => { out.available[0].tarSize = 1; }, frozenWrite);
});

test('parse never mutates the receipt or the pins', () => {
  const catalog = harness();
  const data = full({ previous: 'unknown', saved: null });
  const before = JSON.stringify({ data: data, pins: PINS });
  catalog.parse(data, PINS);
  assert.equal(JSON.stringify({ data: data, pins: PINS }), before);
  assert.equal(data.current.channel, 'builtin');
  assert.equal(PINS.builtin.version, '1.15.0-alpha.11');
});

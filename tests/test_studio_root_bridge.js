'use strict';
// root-bridge 的隔离单测：node:vm 注入假 window 与假时钟，假 ksu.exec 只在
// 内存中记录调用并按测试需要回放回调，绝不触达真实设备或模块路径。
// read 覆盖白名单（含 autostart.status 单布尔字段严格投影）/ 信封 /
// 超时语义，readCoreCatalog 覆盖延后加载的真实 core-catalog 与手工假
// pins、零参数约束、缺依赖不发命令、单行 JSON 回执与可选终止 LF/CRLF、
// 解析器拒绝（含 pins 哈希冲突）、非零 / 非法退出、15000ms 超时单次
// 无重试与迟到回调忽略、固定中文脱敏；trafficTotals
// 覆盖旧脚本固定命令、严格两字段校验与 8000ms 超时，readShared / saveShared
// 覆盖 shared-settings.sh 的固定命令与 btoa 编码请求、target / revision /
// enabled 越界、版本守卫、多行 yq 回执、错误脱敏与 15s / 40s 超时单次
// 无重试；saveAutostart 覆盖布尔开关往返（on / off）、非布尔参数表、
// data.enabled 不一致、非零退出、10000ms 超时等不确定语义、脱敏、迟到
// 回调与无守卫写入。prepareCore 覆盖固定四命令、捕获 pins、守卫、严格回执、
// 不确定结果脱敏、下载/本地超时、单次清理与迟到回调，不自动读取或应用。
// checkCore 覆盖两 mode 三渠道、严格哈希与 pins 快照、版本守卫、四字段
// 单行回执、非零/超时/桥故障脱敏及清理；不执行真实脚本、不缓存检查凭证。
// applyCore 覆盖三渠道两种 was、共享 pin 校验、守卫、严格三字段回执、
// 240s 超时迟到、单次执行与清理脱敏；回执不代表实际服务状态。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/root-bridge.js'), 'utf8');
const CATALOG_SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/core-catalog.js'), 'utf8');
const STUDIO = '/data/adb/modules/A_sh_singbox_studio/scripts/studio';
const FIXED_COMMANDS = new Set([STUDIO + ' version', STUDIO + ' service status', STUDIO + ' core status', STUDIO + ' autostart status']);
const TRAFFIC_SCRIPT = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-traffic.sh';
const SHARED_SCRIPT = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/shared-settings.sh';
const CORE_SCRIPT = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh';
const REVISION = 'a'.repeat(63) + 'b';
const REVISION2 = '0'.repeat(64);

// 手工假 pins 与 studio-core.sh status 同构的完整回执：pins / 回执均为
// 测试自备字面量，加载的是真实 core-catalog 解析器，不触达真实设备。
const HEX_A = 'a'.repeat(64), HEX_B = 'b'.repeat(64), HEX_C = 'c'.repeat(64), HEX_D = 'd'.repeat(64);
const CORE_PINS = Object.freeze({
  builtin: Object.freeze({ version: '1.15.0-alpha.11', sha256: HEX_A }),
  stable: Object.freeze({ version: '1.14.11', sha256: HEX_B, tarSize: 32034832 }),
  beta: Object.freeze({ version: '1.15.0-beta.6', sha256: HEX_C, tarSize: 29314583 })
});
const CORE_RANK = { stable: 1, builtin: 2, beta: 3 };
const coreRelation = (a, b) => {
  const ra = a ? CORE_RANK[a] || 0 : 0, rb = b ? CORE_RANK[b] || 0 : 0;
  if (!ra || !rb) return 'unknown';
  return ra > rb ? 'upgrade' : ra === rb ? 'same' : 'downgrade';
};
const coreKnown = channel => ({ channel, version: CORE_PINS[channel].version, sha256: CORE_PINS[channel].sha256 });
const coreUnknown = () => ({ channel: 'unknown', version: null, sha256: HEX_D });
function coreFull(options) {
  const o = Object.assign({ current: 'builtin', candidate: 'beta', previous: 'stable', saved: 'builtin' }, options);
  const id = c => c === null ? null : c === 'unknown' ? coreUnknown() : coreKnown(c);
  return {
    module: '/data/adb/modules/A_sh_singbox_studio',
    catalog: { fixed: true, online: false, order: ['stable', 'builtin', 'beta'] },
    current: id(o.current),
    candidate: o.candidate === null ? null : Object.assign(id(o.candidate), { relation: coreRelation(o.candidate, o.current) }),
    previous: id(o.previous),
    builtin: { catalog: coreKnown('builtin'), saved: id(o.saved) },
    available: [
      { channel: 'beta', version: CORE_PINS.beta.version, tarSize: CORE_PINS.beta.tarSize, relation: coreRelation('beta', o.current) },
      { channel: 'stable', version: CORE_PINS.stable.version, tarSize: CORE_PINS.stable.tarSize, relation: coreRelation('stable', o.current) }
    ]
  };
}
// 预置真实 core-catalog 与手工假 pins 的 harness：root-bridge 先加载，
// core-catalog 与 pins 随后注入（同 window），模拟成包 studio.js 的装配顺序。
function catalogHarness() {
  const h = harness();
  vm.runInContext(CATALOG_SOURCE, vm.createContext(h.window));
  h.window.StudioCorePins = CORE_PINS;
  return h;
}

// 假内核桥：记录每次 exec 的固定参数，测试用 reply 手动驱动回调。
function harness({ bridge = true, throwOnExec = false } = {}) {
  const clock = { now: 0, seq: 0, tasks: [] };
  const setTimeout = (fn, ms) => { const id = ++clock.seq; clock.tasks.push({ id, at: clock.now + ms, fn }); return id; };
  const clearTimeout = (id) => { clock.tasks = clock.tasks.filter(t => t.id !== id); };
  const advance = (ms) => {
    clock.now += ms;
    for (;;) {
      let index = -1;
      for (let i = 0; i < clock.tasks.length; i++) {
        if (clock.tasks[i].at <= clock.now && (index < 0 || clock.tasks[i].at < clock.tasks[index].at)) index = i;
      }
      if (index < 0) break;
      const task = clock.tasks.splice(index, 1)[0];
      task.fn();
    }
  };
  const window = { btoa: input => Buffer.from(input, 'binary').toString('base64') };
  const calls = [];
  if (bridge) {
    window.ksu = {
      exec(command, options, callbackName) {
        calls.push({ command, options, callbackName });
        if (throwOnExec) throw new Error('boom /secret-path');
      }
    };
  }
  const sandbox = vm.createContext({ window, setTimeout, clearTimeout });
  vm.runInContext(SOURCE, sandbox);
  return { window, calls, advance, pending: () => clock.tasks.length };
}

// 信封构造器：与 main.go writeEnvelope 的单行 JSON 输出一致。
const line = envelope => JSON.stringify(envelope) + '\n';
// 旧脚本 yq 回执：既可能是单行紧凑 JSON，也可能是美化输出的多行 JSON。
const pretty = value => JSON.stringify(value, null, 2) + '\n';
const okEnvelope = (code, data) => line({ schema: 1, ok: true, code, message: '版本信息获取成功', data });
const failEnvelope = code => line({ schema: 1, ok: false, code, message: '内部细节 SECRET', data: null });

const VERSION_DATA = { version: '0.11.21', versionCode: 1124, codename: 'reF1nd' };
const SERVICE_DATA = { enabled: true, state: 'on' };
const CORE_DATA = { builtin: { version: '1.0.0-reF1nd', sha256: 'a'.repeat(64) }, current: { matched: true } };
const AUTOSTART_DATA = { enabled: false };

// vm 上下文中 JSON.parse 产生的对象原型与宿主不同，序列化后再比较。
const plain = value => JSON.parse(JSON.stringify(value));

function prepareHarness(options) {
  const h = harness(options);
  h.window.StudioCorePins = plain(CORE_PINS);
  h.guards = [];
  h.window.__studioGuardConfigWrite = label => h.guards.push(label);
  return h;
}
const staged = (source, version) => `Staged ${source} core candidate: ${version}`;
const checked = (channel = 'stable', mode = 'built') => ({ check: 'ok', mode, channel, version: CORE_PINS[channel].version });
const applied = (sha256 = HEX_B, was = 'on') => ({ apply: 'ok', sha256, was });
async function attemptApply(h, ...args) {
  try { return { ok: true, data: await h.window.StudioBridge.applyCore(...args) }; }
  catch (error) { return { ok: false, code: error.code, message: error.message }; }
}

test('applyCore uses exactly one whitelisted command and returns a frozen receipt, not service state', async () => {
  for (const channel of ['stable', 'beta', 'builtin']) for (const was of ['on', 'off']) {
    for (const end of ['', '\n', '\r\n']) for (const exit of [0, '0']) {
      const h = prepareHarness(), hash = CORE_PINS[channel].sha256;
      h.window.__studioGuardConfigWrite = label => {
        h.guards.push(label);
        h.window.StudioCorePins = null;
      };
      const p = h.window.StudioBridge.applyCore(hash);
      assert.equal(typeof p.then, 'function');
      assert.deepEqual(h.guards, ['切换核心']);
      assert.equal(h.calls.length, 1);
      const call = h.calls[0], callback = h.window[call.callbackName];
      assert.equal(call.command, CORE_SCRIPT + ' apply ' + hash);
      assert.equal(call.options, '{}');
      callback(exit, JSON.stringify(applied(hash, was)) + end, 'SECRET stderr');
      callback(1, 'SECRET');
      const result = await p;
      assert.deepEqual(plain(result), { sha256: hash, was });
      assert.equal(Object.isFrozen(result), true);
      assert.equal(h.pending(), 0);
      assert.equal(h.window[call.callbackName], undefined);
      assert.equal(h.calls.length, 1);
    }
  }
});

test('applyCore rejects invalid or injected hashes and unknown pins without coercion or commands', async () => {
  const h = prepareHarness();
  for (const args of [[], [undefined], [null], [true], [64], [{}], [[]], [new String(HEX_B)],
    [{ toString() { throw Error('SECRET'); } }], [''], [HEX_B.slice(1)], [HEX_B + 'b'],
    [HEX_B.toUpperCase()], [HEX_B + '\n'], [HEX_B + '\r\n'], [' ' + HEX_B],
    [HEX_B + ';id'], ['$(id)'], ['g'.repeat(64)], [HEX_D], [HEX_B, undefined]]) {
    assert.equal((await attemptApply(h, ...args)).code, 'bridge.invalid');
  }
  assert.equal(h.guards.length, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
});

test('applyCore requires three valid distinct trusted pins before guard or exec', async () => {
  const bad = [undefined, null, [], true, 'SECRET', {}];
  for (const channel of ['stable', 'beta', 'builtin']) {
    for (const [field, values] of [
      ['version', [undefined, null, 1, {}, new String('1'), '', 'v1', '1 2', '1\t', '1\n', '1\r\n', '１', '1_2']],
      ['sha256', [undefined, null, 1, {}, new String(HEX_A), '', HEX_A.slice(1), HEX_A + 'a', HEX_A.toUpperCase(), HEX_A + '\n', 'g'.repeat(64)]]
    ]) for (const value of values) {
      const pins = plain(CORE_PINS);
      pins[channel][field] = value;
      bad.push(pins);
    }
    for (const value of [undefined, null, [], true, 'SECRET']) {
      const pins = plain(CORE_PINS);
      pins[channel] = value;
      bad.push(pins);
    }
    const conflict = plain(CORE_PINS);
    conflict[channel].sha256 = CORE_PINS[channel === 'stable' ? 'beta' : 'stable'].sha256;
    bad.push(conflict);
  }
  const getter = plain(CORE_PINS);
  Object.defineProperty(getter, 'stable', { get() { throw Error('SECRET'); } });
  bad.push(getter);
  for (const pins of bad) {
    const h = prepareHarness();
    h.window.StudioCorePins = pins;
    const r = await attemptApply(h, HEX_B);
    assert.equal(r.code, 'bridge.unavailable');
    assert.equal(r.message, '当前环境缺少可用的内核桥');
    assert.equal(h.guards.length, 0);
    assert.equal(h.calls.length, 0);
    assert.equal(h.pending(), 0);
  }
});

test('applyCore requires synchronous guard and available exec before any command', async () => {
  for (const guard of [undefined, null, true, () => { throw Error('SECRET'); }]) {
    const h = prepareHarness();
    h.window.__studioGuardConfigWrite = guard;
    const r = await attemptApply(h, HEX_B);
    assert.equal(r.code, 'version.blocked');
    assert.equal(r.message, 'WebUI 与模块版本不一致，已阻止切换核心');
    assert.equal(h.calls.length, 0);
    assert.equal(h.pending(), 0);
  }
  for (const ksu of [undefined, null, {}, { exec: true }]) {
    const h = prepareHarness();
    h.window.ksu = ksu;
    const r = await attemptApply(h, HEX_B);
    assert.equal(r.code, 'bridge.unavailable');
    assert.equal(r.message, '当前环境缺少可用的内核桥');
    assert.deepEqual(h.guards, ['切换核心']);
    assert.equal(h.calls.length, 0);
    assert.equal(h.pending(), 0);
  }
});

test('applyCore treats every untrusted receipt or exit as uncertain with fixed redacted message', async () => {
  const valid = applied();
  const cases = ['', 'SECRET', null, 0, '{}', 'null', '[]',
    ...[{ ...valid, apply: 'no' }, { ...valid, sha256: HEX_C }, { ...valid, sha256: HEX_B.toUpperCase() },
      { ...valid, was: true }, { ...valid, was: 'unknown' }, { ...valid, SECRET: 'SECRET' },
      { sha256: HEX_B, was: 'on' }, { apply: 'ok', was: 'on' }, { apply: 'ok', sha256: HEX_B }].map(JSON.stringify),
    '{"apply":"ok","sha256":"' + HEX_B + '","was":"on","__proto__":{}}',
    pretty(valid), line(valid) + '\n', line(valid) + 'SECRET', line(valid) + line(valid),
    '\n' + JSON.stringify(valid), ' ' + JSON.stringify(valid), JSON.stringify(valid) + ' ', JSON.stringify(valid) + '\r'];
  for (const [exit, stdout] of [...cases.map(stdout => [0, stdout]),
    ...[1, '1', 2, '2', -1, 3, '00', undefined, null, true, NaN, {}, []].map(exit => [exit, line(valid)])]) {
    const h = prepareHarness(), p = attemptApply(h, HEX_B);
    const call = h.calls[0];
    h.window[call.callbackName](exit, stdout, 'SECRET stderr');
    const r = await p;
    assert.equal(r.code, 'core.apply.uncertain');
    assert.equal(r.message, '核心切换结果未知，请重新读取以确认');
    assert.equal(h.pending(), 0);
    assert.equal(h.window[call.callbackName], undefined);
    assert.equal(h.calls.length, 1);
  }
});

test('applyCore exec throw and 240000ms timeout are uncertain, cleaned once, with late callbacks ignored', async () => {
  const thrown = prepareHarness({ throwOnExec: true });
  const r = await attemptApply(thrown, HEX_B);
  assert.equal(r.code, 'core.apply.uncertain');
  assert.equal(r.message, '核心切换结果未知，请重新读取以确认');
  assert.equal(thrown.calls.length, 1);
  assert.equal(thrown.pending(), 0);
  assert.equal(thrown.window[thrown.calls[0].callbackName], undefined);
  const h = prepareHarness(), p = attemptApply(h, HEX_B);
  const call = h.calls[0], late = h.window[call.callbackName];
  h.advance(239999);
  assert.equal(h.pending(), 1);
  assert.equal(typeof h.window[call.callbackName], 'function');
  h.advance(1);
  const timeout = await p;
  assert.equal(timeout.code, 'core.apply.uncertain');
  assert.equal(timeout.message, '核心切换结果未知，请重新读取以确认');
  assert.equal(h.window[call.callbackName], undefined);
  late(0, line(applied()));
  late(1, 'SECRET');
  h.advance(500000);
  assert.equal(h.pending(), 0);
  assert.equal(h.calls.length, 1);
});
async function attemptCheck(h, ...args) {
  try { return { ok: true, data: await h.window.StudioBridge.checkCore(...args) }; }
  catch (error) { return { ok: false, code: error.code, message: error.message }; }
}

test('checkCore uses one fixed command for both modes and all channels, with frozen projection', async () => {
  for (const mode of ['built', 'complete']) for (const channel of ['stable', 'beta', 'builtin']) {
    for (const end of ['', '\n', '\r\n']) {
      const h = prepareHarness();
      const p = h.window.StudioBridge.checkCore(CORE_PINS[channel].sha256);
      assert.equal(typeof p.then, 'function');
      assert.deepEqual(h.guards, ['检查核心候选']);
      assert.equal(h.calls.length, 1);
      const call = h.calls[0], callback = h.window[call.callbackName];
      assert.equal(call.command, CORE_SCRIPT + ' check');
      assert.equal(call.options, '{}');
      callback('0', JSON.stringify(checked(channel, mode)) + end, 'SECRET');
      callback(1, 'SECRET');
      const result = await p;
      assert.deepEqual(plain(result), { mode, channel, version: CORE_PINS[channel].version });
      assert.ok(Object.isFrozen(result));
      assert.equal(h.window[call.callbackName], undefined);
      h.advance(500000);
      assert.equal(h.pending(), 0);
      assert.equal(h.calls.length, 1);
    }
  }
});

test('checkCore rejects invalid arguments and unknown hashes before guard or exec', async () => {
  const h = prepareHarness();
  for (const args of [[], [undefined], [null], [true], [64], [{}], [[]], [new String(HEX_B)],
    [{ toString() { throw Error('SECRET'); } }], [''], [HEX_B.slice(1)], [HEX_B + 'b'],
    [HEX_B.toUpperCase()], [HEX_B + '\n'], [HEX_B + '\r\n'], [' ' + HEX_B],
    ['g'.repeat(64)], [HEX_D], [HEX_B, undefined]]) {
    assert.equal((await attemptCheck(h, ...args)).code, 'bridge.invalid');
  }
  assert.equal(h.guards.length, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
});

test('checkCore requires three valid versions and distinct strictly sized lowercase hashes', async () => {
  const bad = [undefined, null, [], true, 'SECRET', {}];
  for (const channel of ['stable', 'beta', 'builtin']) {
    for (const [field, values] of [
      ['version', [undefined, null, 1, {}, new String('1'), '', 'v1', '1 2', '1\t', '1\n', '1\r\n', '１', '1_2']],
      ['sha256', [undefined, null, 1, {}, new String(HEX_A), '', HEX_A.slice(1), HEX_A + 'a', HEX_A.toUpperCase(), HEX_A + '\n', 'g'.repeat(64)]]
    ]) for (const value of values) {
      const pins = plain(CORE_PINS);
      pins[channel][field] = value;
      bad.push(pins);
    }
    const missing = plain(CORE_PINS);
    delete missing[channel];
    bad.push(missing);
    const conflict = plain(CORE_PINS);
    conflict[channel].sha256 = CORE_PINS[channel === 'stable' ? 'beta' : 'stable'].sha256;
    bad.push(conflict);
  }
  for (const pins of bad) {
    const h = prepareHarness();
    h.window.StudioCorePins = pins;
    assert.equal((await attemptCheck(h, HEX_B)).code, 'bridge.unavailable');
    assert.equal(h.calls.length, 0);
    assert.equal(h.guards.length, 0);
  }
});

test('checkCore guard is synchronous and snapshots pins before guard and callback', async () => {
  for (const guard of [undefined, null, true, () => { throw Error('SECRET'); }]) {
    const h = prepareHarness();
    h.window.__studioGuardConfigWrite = guard;
    const r = await attemptCheck(h, HEX_B);
    assert.equal(r.code, 'version.blocked');
    assert.equal(r.message, 'WebUI 与模块版本不一致，已阻止检查核心候选');
    assert.equal(h.calls.length, 0);
  }
  const h = prepareHarness();
  h.window.__studioGuardConfigWrite = label => {
    assert.equal(label, '检查核心候选');
    h.window.StudioCorePins.stable.version = '9.0';
    h.window.StudioCorePins.stable.sha256 = HEX_D;
  };
  const p = h.window.StudioBridge.checkCore(HEX_B);
  h.window.StudioCorePins = null;
  h.window[h.calls[0].callbackName](0, line(checked()));
  assert.equal((await p).version, CORE_PINS.stable.version);
});

test('checkCore rejects wrong identity, extra fields, invalid modes and multiline receipts without leaks', async () => {
  const valid = checked();
  for (const stdout of ['', 'SECRET', null, '{}', 'null', '[]',
    ...[{ ...valid, channel: 'beta' }, { ...valid, version: '9.0' }, { ...valid, check: 'no' },
      { ...valid, mode: 'ok' }, { ...valid, mode: null }, { ...valid, sha256: HEX_B },
      { ...valid, SECRET: 'SECRET' }, { mode: 'built', channel: 'stable', version: valid.version }].map(JSON.stringify),
    pretty(valid), line(valid) + '\n', line(valid) + 'SECRET', ' ' + JSON.stringify(valid), JSON.stringify(valid) + '\r']) {
    const h = prepareHarness();
    const p = attemptCheck(h, HEX_B);
    const call = h.calls[0];
    h.window[call.callbackName](0, stdout, 'SECRET stderr');
    const r = await p;
    assert.equal(r.code, 'bridge.invalid');
    assert.equal(r.message, '后端返回的数据不符合协议');
    assert.equal(h.pending(), 0);
    assert.equal(h.window[call.callbackName], undefined);
    assert.equal(h.calls.length, 1);
  }
});

test('checkCore normalizes exits and preserves unavailable and timeout with cleanup and no retry', async () => {
  for (const exit of [1, '1', 2, '2', -1, 3, '00', undefined, null, true]) {
    const h = prepareHarness(), p = attemptCheck(h, HEX_B);
    h.window[h.calls[0].callbackName](exit, 'SECRET stdout', 'SECRET stderr');
    const r = await p;
    const nonzero = [1, '1', 2, '2'].includes(exit);
    assert.equal(r.code, nonzero ? 'core.check.unavailable' : 'bridge.invalid');
    assert.equal(r.message, nonzero ? '核心候选检查未通过或不可用' : '后端返回的数据不符合协议');
    assert.equal(h.pending(), 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
    assert.equal(h.calls.length, 1);
  }
  for (const options of [{ bridge: false }, { throwOnExec: true }]) {
    const h = prepareHarness(options), r = await attemptCheck(h, HEX_B);
    assert.equal(r.code, 'bridge.unavailable');
    assert.equal(r.message, '当前环境缺少可用的内核桥');
    assert.equal(h.pending(), 0);
    if (h.calls.length) assert.equal(h.window[h.calls[0].callbackName], undefined);
  }
  const h = prepareHarness(), p = attemptCheck(h, HEX_B);
  const call = h.calls[0], late = h.window[call.callbackName];
  h.advance(119999);
  assert.equal(h.pending(), 1);
  assert.equal(typeof h.window[call.callbackName], 'function');
  h.advance(1);
  const r = await p;
  assert.equal(r.code, 'bridge.timeout');
  assert.equal(r.message, '读取超时，请重新读取以确认当前状态');
  assert.equal(h.window[call.callbackName], undefined);
  late(0, line(checked()));
  h.advance(500000);
  assert.equal(h.pending(), 0);
  assert.equal(h.calls.length, 1);
});
async function attemptPrepare(h, ...args) {
  try { return { ok: true, data: await h.window.StudioBridge.prepareCore(...args) }; }
  catch (error) { return { ok: false, code: error.code, message: error.message }; }
}

test('prepareCore uses four fixed commands and returns only a frozen backend receipt', async () => {
  for (const [source, action] of [['stable', 'download stable'], ['beta', 'download beta'], ['builtin', 'stage builtin'], ['previous', 'stage previous']]) {
    for (const channel of source === 'previous' ? ['stable', 'beta', 'builtin'] : [source]) {
      for (const end of ['', '\n', '\r\n']) {
        const h = prepareHarness();
        const version = CORE_PINS[channel].version;
        const promise = h.window.StudioBridge.prepareCore(source);
        assert.equal(typeof promise.then, 'function');
        assert.deepEqual(h.guards, ['准备核心候选']);
        assert.equal(h.calls.length, 1);
        const call = h.calls[0];
        assert.equal(call.command, CORE_SCRIPT + ' ' + action);
        assert.equal(call.options, '{}');
        const callback = h.window[call.callbackName];
        callback('0', staged(source, version) + end, 'SECRET stderr');
        callback(1, 'SECRET');
        const result = await promise;
        assert.deepEqual(plain(result), { source, version });
        assert.ok(Object.isFrozen(result));
        assert.equal(h.window[call.callbackName], undefined);
        h.advance(400000);
        assert.equal(h.pending(), 0);
        assert.equal(h.calls.length, 1);
      }
    }
  }
});

test('prepareCore rejects malformed arguments including prototype keys without coercion', async () => {
  const h = prepareHarness();
  const poison = { toString() { throw new Error('SECRET'); } };
  for (const args of [[], [undefined], [null], [true], [1], [{}], [poison], [['stable']],
    [new String('stable')], ['__proto__'], ['constructor'], ['toString'], [''], ['STABLE'],
    [' stable'], ['stable\n'], ['stable\x00'], ['stable; echo SECRET'], ['$(id)'],
    ['stable', undefined], ['previous', 'beta']]) {
    assert.equal((await attemptPrepare(h, ...args)).code, 'bridge.invalid');
  }
  assert.equal(h.guards.length, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
});

test('prepareCore requires all three primitive ASCII digit-first pin versions', async () => {
  const badPins = [undefined, null, [], true, 'SECRET', {}];
  for (const channel of ['stable', 'beta', 'builtin']) {
    for (const version of [undefined, null, 123, true, {}, new String('1.2'), '', 'v1.2', '.1',
      '１.2', '1_2', '1/2', '1 2', '1\n', '1\r\n', '1;SECRET', '1é']) {
      const pins = plain(CORE_PINS);
      pins[channel].version = version;
      badPins.push(pins);
    }
    const pins = plain(CORE_PINS);
    delete pins[channel];
    badPins.push(pins);
  }
  for (const pins of badPins) {
    const h = prepareHarness();
    h.window.StudioCorePins = pins;
    assert.equal((await attemptPrepare(h, 'builtin')).code, 'bridge.unavailable');
    assert.equal(h.calls.length, 0);
    assert.equal(h.guards.length, 0);
  }
});

test('prepareCore guard and missing ksu reject before execution with fixed messages', async () => {
  for (const guard of [undefined, null, true, () => { throw new Error('SECRET /data/adb boom'); }]) {
    const h = prepareHarness();
    h.window.__studioGuardConfigWrite = guard;
    const r = await attemptPrepare(h, 'stable');
    assert.equal(r.code, 'version.blocked');
    assert.equal(r.message, 'WebUI 与模块版本不一致，已阻止准备核心候选');
    assert.equal(h.calls.length, 0);
  }
  for (const ksu of [undefined, null, {}, { exec: true }]) {
    const h = prepareHarness();
    h.window.ksu = ksu;
    assert.equal((await attemptPrepare(h, 'previous')).code, 'bridge.unavailable');
    assert.equal(h.calls.length, 0);
    assert.equal(h.pending(), 0);
  }
});

test('prepareCore captures trusted versions before the guard and asynchronous reply', async () => {
  const h = prepareHarness();
  h.window.__studioGuardConfigWrite = () => { h.window.StudioCorePins.stable.version = '9.0'; };
  const promise = h.window.StudioBridge.prepareCore('stable');
  h.window.StudioCorePins = null;
  h.window[h.calls[0].callbackName](0, staged('stable', CORE_PINS.stable.version));
  assert.equal((await promise).version, CORE_PINS.stable.version);
});

test('prepareCore maps every untrusted exit or receipt and exec throw to uncertain without leaks', async () => {
  const good = staged('stable', CORE_PINS.stable.version);
  const cases = [
    ...[1, 2, '1', '2', 3, -1, '00', '0 ', true, null, undefined, {}, []].map(exit => [exit, good]),
    ...[undefined, null, {}, new String(good), '', 'SECRET /data/adb boom',
      staged('beta', CORE_PINS.stable.version), staged('stable', CORE_PINS.beta.version),
      staged('stable', '9.0'), good + '\n\n', good + '\r', good + '\r\r\n',
      good + '\nSECRET', ' ' + good, good + ' ', good + '\n' + good].map(stdout => [0, stdout])
  ];
  for (const [exit, stdout] of cases) {
    const h = prepareHarness();
    const result = attemptPrepare(h, 'stable');
    h.window[h.calls[0].callbackName](exit, stdout, 'SECRET stderr');
    const r = await result;
    assert.equal(r.code, 'core.prepare.uncertain');
    assert.equal(r.message, '核心候选准备结果未知，请重新读取以确认');
    assert.doesNotMatch(r.message, /SECRET|boom|data\/adb|成功|失败/);
    assert.equal(h.calls.length, 1);
    assert.equal(h.pending(), 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
  }
  const h = prepareHarness({ throwOnExec: true });
  assert.equal((await attemptPrepare(h, 'beta')).code, 'core.prepare.uncertain');
  assert.equal(h.calls.length, 1);
  assert.equal(h.pending(), 0);
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  const previous = prepareHarness();
  const result = attemptPrepare(previous, 'previous');
  previous.window[previous.calls[0].callbackName](0, staged('previous', '9.0'));
  assert.equal((await result).code, 'core.prepare.uncertain');
});

test('prepareCore times out once at 360000/60000ms and ignores late callbacks', async () => {
  for (const [source, timeout] of [['stable', 360000], ['beta', 360000], ['builtin', 60000], ['previous', 60000]]) {
    const h = prepareHarness();
    const result = attemptPrepare(h, source);
    const call = h.calls[0], callback = h.window[call.callbackName];
    h.advance(timeout - 1);
    assert.equal(h.pending(), 1);
    h.advance(1);
    assert.equal((await result).code, 'core.prepare.uncertain');
    callback(0, staged(source, CORE_PINS.builtin.version));
    callback(1, 'SECRET');
    h.advance(400000);
    assert.equal(h.pending(), 0);
    assert.equal(h.window[call.callbackName], undefined);
    assert.equal(h.calls.length, 1);
  }
});

// 驱动一次 read 并返回 promise 结果，同时捕获错误。
async function attempt(h, name, ...args) {
  try {
    const data = await h.window.StudioBridge.read(name, ...args);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

// 驱动一次 trafficTotals 并返回 promise 结果，同时捕获错误。
async function attemptTraffic(h, ...args) {
  try {
    const data = await h.window.StudioBridge.trafficTotals(...args);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

// 驱动一次 readShared 并返回 promise 结果，同时捕获错误。
async function attemptSharedRead(h, ...args) {
  try {
    const data = await h.window.StudioBridge.readShared(...args);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

// 驱动一次 saveShared 并返回 promise 结果，同时捕获错误。
async function attemptSharedSave(h, ...args) {
  try {
    const data = await h.window.StudioBridge.saveShared(...args);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

// 驱动一次 saveAutostart 并返回 promise 结果，同时捕获错误。
async function attemptAutostartSave(h, ...args) {
  try {
    const data = await h.window.StudioBridge.saveAutostart(...args);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

// 驱动一次 readCoreCatalog 并返回 promise 结果，同时捕获错误。
async function attemptCoreCatalog(h, ...args) {
  try {
    const data = await h.window.StudioBridge.readCoreCatalog(...args);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

test('whitelist maps each key to a fixed command and returns data on success', async () => {
  const replies = new Map([
    [STUDIO + ' version', [0, okEnvelope('studio.version', VERSION_DATA)]],
    [STUDIO + ' service status', [0, okEnvelope('service.status', SERVICE_DATA)]],
    [STUDIO + ' core status', [0, okEnvelope('core.status', CORE_DATA)]],
    [STUDIO + ' autostart status', [0, okEnvelope('autostart.status', AUTOSTART_DATA)]]
  ]);
  const h = harness();
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    const [exit, stdout] = replies.get(command);
    h.window[callbackName](exit, stdout);
  };
  assert.deepEqual(plain(await h.window.StudioBridge.read('version')), VERSION_DATA);
  assert.deepEqual(plain(await h.window.StudioBridge.read('service.status')), SERVICE_DATA);
  assert.deepEqual(plain(await h.window.StudioBridge.read('core.status')), CORE_DATA);
  assert.deepEqual(plain(await h.window.StudioBridge.read('autostart.status')), AUTOSTART_DATA);
  assert.equal(h.calls.length, 4);
  for (const call of h.calls) {
    assert.ok(FIXED_COMMANDS.has(call.command), call.command);
    assert.equal(call.options, '{}');
    assert.equal(typeof call.callbackName, 'string');
    assert.ok(call.callbackName.length > 0);
    assert.equal(h.window[call.callbackName], undefined);
  }
  assert.equal(h.pending(), 0);
});

test('string exit codes are accepted like numbers', async () => {
  const h = harness();
  h.window.ksu.exec = (command, options, callbackName) => h.window[callbackName]('0', okEnvelope('studio.version', VERSION_DATA));
  assert.deepEqual(plain(await h.window.StudioBridge.read('version')), VERSION_DATA);
});

test('read autostart.status returns only the boolean projection for both values', async () => {
  for (const enabled of [true, false]) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](0, okEnvelope('autostart.status', { enabled }));
    };
    assert.deepEqual(plain(await h.window.StudioBridge.read('autostart.status')), { enabled });
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].command, STUDIO + ' autostart status');
    assert.equal(h.calls[0].options, '{}');
    assert.equal(h.window[h.calls[0].callbackName], undefined);
    assert.equal(h.pending(), 0);
  }
});

test('read autostart.status demands exactly one boolean enabled field', async () => {
  const secret = line({ schema: 1, ok: true, code: 'autostart.status', message: '内部细节 SECRET', data: { enabled: 'false' } });
  const stdouts = [
    ['enabled missing', okEnvelope('autostart.status', {})],
    ['extra field', okEnvelope('autostart.status', { enabled: true, extra: 1 })],
    ['proto key counts as extra', '{"schema":1,"ok":true,"code":"autostart.status","message":"内部细节 SECRET","data":{"enabled":true,"__proto__":1}}\n'],
    ['enabled string false', okEnvelope('autostart.status', { enabled: 'false' })],
    ['enabled string true', okEnvelope('autostart.status', { enabled: 'true' })],
    ['enabled number 1', okEnvelope('autostart.status', { enabled: 1 })],
    ['enabled number 0', okEnvelope('autostart.status', { enabled: 0 })],
    ['enabled null', okEnvelope('autostart.status', { enabled: null })],
    ['enabled array', okEnvelope('autostart.status', { enabled: [true] })],
    ['enabled nested object', okEnvelope('autostart.status', { enabled: { on: true } })],
    ['wrong key', okEnvelope('autostart.status', { on: true })],
    ['data array', okEnvelope('autostart.status', [true])],
    ['data null', okEnvelope('autostart.status', null)],
    ['data string', okEnvelope('autostart.status', 'on')],
    ['sentinel message with string enabled', secret]
  ];
  for (const [label, stdout] of stdouts) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](0, stdout);
    };
    const r = await attempt(h, 'autostart.status');
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'bridge.invalid', label);
    assert.equal(r.message, '后端返回的数据不符合协议', label);
    for (const leak of ['SECRET', '内部细节']) {
      assert.ok(!r.message.includes(leak), label + ': ' + r.message);
    }
    assert.equal(h.calls.length, 1, label);
    assert.equal(h.pending(), 0, label);
    assert.equal(h.window[h.calls[0].callbackName], undefined, label);
  }
});

test('non-whitelist and malformed arguments never reach exec', async () => {
  const h = harness();
  const bad = [
    [], [undefined], [null], [0], [1], [true], [{}], [['version']],
    [''], ['VERSION'], ['version '], ['version; rm -rf /'], ['version && su'],
    ["version' || cat /data/adb/.."], ['service.status\x00'], ['core.status extra'],
    ['service'], ['status'], ['__proto__'], ['constructor'], ['toString']
  ];
  for (const args of bad) {
    const r = await attempt(h, ...args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.code, 'bridge.invalid');
    assert.match(r.message, /version、service\.status、autostart\.status 或 core\.status/);
  }
  assert.equal(h.calls.length, 0);
});

test('backend failure codes classify per command and exit code', async () => {
  const cases = [
    ['version', 1, 'build.invalid'],
    ['service.status', 1, 'service.timeout'],
    ['service.status', 1, 'service.unavailable'],
    ['service.status', 1, 'service.invalid'],
    ['core.status', 1, 'build.invalid'],
    ['core.status', 1, 'core.unavailable'],
    ['autostart.status', 1, 'autostart.unavailable'],
    ['version', 2, 'cli.usage'],
    ['service.status', 2, 'cli.usage'],
    ['core.status', 2, 'cli.usage'],
    ['autostart.status', 2, 'cli.usage']
  ];
  for (const [name, exit, code] of cases) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) =>
      h.window[callbackName](exit, exit === 2 ? failEnvelope('cli.usage') : failEnvelope(code));
    const r = await attempt(h, name);
    assert.equal(r.ok, false, name + ' ' + code);
    assert.equal(r.code, code);
    assert.equal(typeof r.message, 'string');
    assert.ok(r.message.length > 0);
    assert.notEqual(r.message, '内部细节 SECRET');
    assert.equal(h.pending(), 0);
  }
});

test('protocol violations reject with bridge.invalid', async () => {
  const stdouts = [
    ['schema 2', okEnvelope('studio.version', VERSION_DATA).replace('"schema":1', '"schema":2')],
    ['schema string', okEnvelope('studio.version', VERSION_DATA).replace('"schema":1', '"schema":"1"')],
    ['ok string', okEnvelope('studio.version', VERSION_DATA).replace('"ok":true', '"ok":"true"')],
    ['ok missing', okEnvelope('studio.version', VERSION_DATA).replace('"ok":true,', '')],
    ['code number', okEnvelope('studio.version', VERSION_DATA).replace('"code":"studio.version"', '"code":1')],
    ['message missing', okEnvelope('studio.version', VERSION_DATA).replace('"message":"版本信息获取成功",', '')],
    ['message number', okEnvelope('studio.version', VERSION_DATA).replace('"message":"版本信息获取成功"', '"message":7')],
    ['data array', line({ schema: 1, ok: true, code: 'studio.version', message: 'm', data: [VERSION_DATA] })],
    ['data null on success', okEnvelope('studio.version', null)],
    ['data string on success', okEnvelope('studio.version', 'x')],
    ['data object on failure', line({ schema: 1, ok: false, code: 'build.invalid', message: 'm', data: VERSION_DATA })],
    ['data missing on failure', line({ schema: 1, ok: false, code: 'build.invalid', message: 'm' })],
    ['ok false with exit 0', line({ schema: 1, ok: false, code: 'studio.version', message: 'm', data: null })],
    ['ok true with exit 1', line({ schema: 1, ok: true, code: 'build.invalid', message: 'm', data: VERSION_DATA })],
    ['ok true with exit 2', line({ schema: 1, ok: true, code: 'cli.usage', message: 'm', data: VERSION_DATA })],
    ['wrong ok code for version', okEnvelope('core.status', CORE_DATA)],
    ['failure code not allowed for version', failEnvelope('core.unavailable')],
    ['failure code not allowed for service.status', failEnvelope('studio.version')],
    ['failure code not allowed for core.status', failEnvelope('service.invalid')],
    ['exit 2 with non-usage code', failEnvelope('build.invalid')],
    ['envelope is array', '[1]\n'],
    ['envelope is null', 'null\n'],
    ['not json', 'oops\n'],
    ['empty stdout', ''],
    ['just newline', '\n'],
    ['multi line', okEnvelope('studio.version', VERSION_DATA) + okEnvelope('studio.version', VERSION_DATA)],
    ['leading space', ' ' + okEnvelope('studio.version', VERSION_DATA).trimEnd()],
    ['trailing space', okEnvelope('studio.version', VERSION_DATA).trimEnd() + ' \n'],
    ['crlf', okEnvelope('studio.version', VERSION_DATA).trimEnd() + '\r\n']
  ];
  for (const [label, stdout] of stdouts) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => h.window[callbackName](0, stdout);
    const r = await attempt(h, 'version');
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'bridge.invalid', label);
    assert.equal(r.message, '后端返回的数据不符合协议', label);
  }
  const exits = [3, -1, '3', '03', '0 ', ' 0', 'x', '1.0', true, null, undefined, {}, []];
  for (const exit of exits) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => h.window[callbackName](exit, okEnvelope('studio.version', VERSION_DATA));
    const r = await attempt(h, 'version');
    assert.equal(r.code, 'bridge.invalid', 'exit ' + JSON.stringify(exit));
  }
});

test('missing bridge or exec rejects with bridge.unavailable', async () => {
  for (const bridge of [false, {}]) {
    const h = harness({ bridge: bridge === false ? false : true });
    if (bridge && !bridge.exec) h.window.ksu = {};
    const r = await attempt(h, 'version');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'bridge.unavailable');
    assert.equal(r.message, '当前环境缺少可用的内核桥');
    assert.equal(h.calls.length, 0);
  }
});

test('sync throw from exec cleans up and never leaks the exception', async () => {
  const h = harness({ throwOnExec: true });
  const r = await attempt(h, 'version');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'bridge.unavailable');
  assert.equal(r.message, '当前环境缺少可用的内核桥');
  assert.notEqual(r.message, 'boom /secret-path');
  assert.equal(h.pending(), 0);
  for (const call of h.calls) assert.equal(h.window[call.callbackName], undefined);
});

test('timeouts are 5s / 15s / 30s and never fire earlier', async () => {
  const cases = [['version', 5000], ['service.status', 15000], ['core.status', 30000], ['autostart.status', 5000]];
  for (const [name, ms] of cases) {
    const h = harness();
    const promise = h.window.StudioBridge.read(name);
    h.advance(ms - 1);
    assert.equal(h.calls.length, 1);
    assert.equal(h.pending(), 1);
    h.advance(1);
    let code = null;
    let message = null;
    await promise.then(() => {}, error => { code = error.code; message = error.message; });
    assert.equal(code, 'bridge.timeout', name);
    assert.match(message, /重新读取/);
    assert.equal(h.calls.length, 1, 'no retry after timeout');
    assert.equal(h.window[h.calls[0].callbackName], undefined);
    assert.equal(h.pending(), 0);
  }
});

test('late callbacks after settle are ignored', async () => {
  const h = harness();
  let callback = null;
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    callback = h.window[callbackName];
  };
  const promise = h.window.StudioBridge.read('version');
  h.advance(5000);
  const first = await promise.then(() => null, error => error.code);
  assert.equal(first, 'bridge.timeout');
  callback(0, okEnvelope('studio.version', VERSION_DATA));
  callback(1, failEnvelope('build.invalid'));
  assert.equal(h.calls.length, 1);
  assert.equal(h.pending(), 0);
  const h2 = harness();
  h2.window.ksu.exec = (command, options, callbackName) => {
    h2.calls.push({ command, options, callbackName });
    h2.window[callbackName](0, okEnvelope('studio.version', VERSION_DATA));
  };
  const data = await h2.window.StudioBridge.read('version');
  assert.deepEqual(plain(data), VERSION_DATA);
  assert.equal(h2.window[h2.calls[0].callbackName], undefined);
});

test('double callback invocation keeps the first outcome', async () => {
  const h = harness();
  h.window.ksu.exec = (command, options, callbackName) => {
    const cb = h.window[callbackName];
    cb(0, okEnvelope('studio.version', VERSION_DATA));
    cb(0, okEnvelope('studio.version', { version: '9.9.9' }));
    cb(1, failEnvelope('build.invalid'));
  };
  const data = await h.window.StudioBridge.read('version');
  assert.deepEqual(plain(data), VERSION_DATA);
  assert.equal(h.pending(), 0);
});

test('concurrent reads use unique callbacks and settle in any order', async () => {
  const h = harness();
  const saved = new Map();
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    saved.set(callbackName, h.window[callbackName]);
  };
  const p1 = h.window.StudioBridge.read('version');
  const p2 = h.window.StudioBridge.read('service.status');
  const p3 = h.window.StudioBridge.read('core.status');
  const p4 = h.window.StudioBridge.read('version');
  const names = h.calls.map(c => c.callbackName);
  assert.equal(new Set(names).size, 4);
  // 逆序回放：core.status、第二个 version、service.status、第一个 version。
  saved.get(names[2])(0, okEnvelope('core.status', CORE_DATA));
  saved.get(names[3])(0, okEnvelope('studio.version', { version: 'second' }));
  saved.get(names[1])(1, failEnvelope('service.invalid'));
  saved.get(names[0])(0, okEnvelope('studio.version', VERSION_DATA));
  assert.deepEqual(plain(await p1), VERSION_DATA);
  assert.deepEqual(plain(await p3), CORE_DATA);
  assert.deepEqual(plain(await p4), { version: 'second' });
  const r = await p2.then(() => null, error => error.code);
  assert.equal(r, 'service.invalid');
  for (const name of names) assert.equal(h.window[name], undefined);
  assert.equal(h.pending(), 0);
});

test('error messages are fixed Chinese and never echo device output', async () => {
  const h = harness();
  const leaks = ['SECRET', '/data/adb', 'boom', '内部细节', 'stdout', 'stderr'];
  const outputs = [
    [0, line({ schema: 1, ok: true, code: 'studio.version', message: 'SECRET leak', data: [1] })],
    [1, failEnvelope('build.invalid')],
    [0, 'not json SECRET'],
    [1, line({ schema: 1, ok: false, code: 'build.invalid', message: 'x', data: { leak: 'SECRET' } })]
  ];
  const messages = [];
  for (const [exit, stdout] of outputs) {
    h.calls.length = 0;
    h.window.ksu.exec = (command, options, callbackName) => h.window[callbackName](exit, stdout);
    const r = await attempt(h, 'version');
    assert.equal(r.ok, false);
    messages.push(r.message);
  }
  h.calls.length = 0;
  h.window.ksu.exec = null;
  messages.push((await attempt(h, 'version')).message);
  for (const message of messages) {
    assert.equal(typeof message, 'string');
    for (const leak of leaks) assert.ok(!message.includes(leak), message);
  }
});

test('repeated load keeps the same frozen instance', () => {
  const h = harness();
  const first = h.window.StudioBridge;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioBridge, first);
  assert.ok(Object.isFrozen(h.window.StudioBridge));
   assert.deepEqual(Object.keys(h.window.StudioBridge), ['read', 'readCoreCatalog', 'prepareCore', 'checkCore', 'applyCore', 'trafficTotals', 'readShared', 'saveShared', 'saveAutostart']);
   assert.equal(typeof h.window.StudioBridge.applyCore, 'function');
   assert.equal(typeof h.window.StudioBridge.checkCore, 'function');
   assert.equal(typeof h.window.StudioBridge.prepareCore, 'function');
  assert.equal(typeof h.window.StudioBridge.read, 'function');
  assert.equal(typeof h.window.StudioBridge.readCoreCatalog, 'function');
  assert.equal(typeof h.window.StudioBridge.trafficTotals, 'function');
  assert.equal(typeof h.window.StudioBridge.readShared, 'function');
  assert.equal(typeof h.window.StudioBridge.saveShared, 'function');
  assert.equal(typeof h.window.StudioBridge.saveAutostart, 'function');
});

test('trafficTotals runs the fixed legacy script and projects both totals', async () => {
  const h = harness();
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    h.window[callbackName](0, line({ uploadTotal: 1048576, downloadTotal: 4294967296 }));
  };
  const data = await h.window.StudioBridge.trafficTotals();
  assert.deepEqual(plain(data), { uploadTotal: 1048576, downloadTotal: 4294967296 });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].command, TRAFFIC_SCRIPT);
  assert.equal(h.calls[0].options, '{}');
  assert.equal(typeof h.calls[0].callbackName, 'string');
  assert.ok(h.calls[0].callbackName.length > 0);
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
  const h2 = harness();
  h2.window.ksu.exec = (command, options, callbackName) => {
    h2.calls.push({ command, options, callbackName });
    h2.window[callbackName]('0', line({ uploadTotal: 0, downloadTotal: 0 }));
  };
  assert.deepEqual(plain(await h2.window.StudioBridge.trafficTotals()), { uploadTotal: 0, downloadTotal: 0 });
  assert.equal(h2.calls.length, 1);
  assert.equal(h2.calls[0].command, TRAFFIC_SCRIPT);
  assert.equal(h2.pending(), 0);
});

test('trafficTotals rejects any argument and never reaches exec', async () => {
  const h = harness();
  const bad = [
    ['version'], [''], ['version; rm -rf /'], ['su'], ['sh ' + TRAFFIC_SCRIPT],
    [0], [1], [null], [undefined], [true], [{}], [['x']], [{ uploadTotal: 1, downloadTotal: 2 }]
  ];
  for (const args of bad) {
    const r = await attemptTraffic(h, ...args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.code, 'bridge.invalid', JSON.stringify(args));
    assert.match(r.message, /不接受任何参数/);
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
});

test('trafficTotals demands exactly two non-negative safe integer fields', async () => {
  const good = JSON.stringify({ uploadTotal: 1, downloadTotal: 2 });
  const stdouts = [
    ['wrong keys', line({ up: 1, down: 2 })],
    ['only upload', line({ uploadTotal: 1 })],
    ['only download', line({ downloadTotal: 2 })],
    ['extra field', line({ uploadTotal: 1, downloadTotal: 2, total: 3 })],
    ['proto key counts as extra', '{"uploadTotal":1,"downloadTotal":2,"__proto__":3}\n'],
    ['negative upload', line({ uploadTotal: -1, downloadTotal: 2 })],
    ['negative download', line({ uploadTotal: 1, downloadTotal: -2 })],
    ['float upload', line({ uploadTotal: 1.5, downloadTotal: 2 })],
    ['string value', line({ uploadTotal: '1', downloadTotal: 2 })],
    ['null value', line({ uploadTotal: null, downloadTotal: 2 })],
    ['boolean value', line({ uploadTotal: true, downloadTotal: 2 })],
    ['nested object value', line({ uploadTotal: { bytes: 1 }, downloadTotal: 2 })],
    ['unsafe integer', '{"uploadTotal":9007199254740992,"downloadTotal":2}\n'],
    ['exponent overflow', '{"uploadTotal":1e999,"downloadTotal":2}\n'],
    ['not json', 'oops SECRET\n'],
    ['empty stdout', ''],
    ['just newline', '\n'],
    ['json null', 'null\n'],
    ['json array', '[1,2]\n'],
    ['json number', '5\n'],
    ['json string', '"totals"\n'],
    ['multi line', good + '\n' + good + '\n'],
    ['leading space', ' ' + good],
    ['trailing space', good + ' \n'],
    ['crlf', good + '\r\n']
  ];
  for (const [label, stdout] of stdouts) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](0, stdout);
    };
    const r = await attemptTraffic(h);
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'bridge.invalid', label);
    assert.equal(r.message, '后端返回的数据不符合协议', label);
    assert.equal(h.pending(), 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
  }
});

test('trafficTotals maps non-zero exit to traffic.unavailable without leaking output', async () => {
  for (const exit of [1, 2, '1', '2']) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, 'SECRET /data/adb/modules boom\n');
    };
    const r = await attemptTraffic(h);
    assert.equal(r.ok, false, 'exit ' + JSON.stringify(exit));
    assert.equal(r.code, 'traffic.unavailable', 'exit ' + JSON.stringify(exit));
    assert.equal(r.message, '流量数据暂不可用');
    assert.equal(h.pending(), 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
  }
  for (const exit of [3, -1, 'x', null, undefined, true, {}, []]) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, 'SECRET /data/adb/modules boom\n');
    };
    const r = await attemptTraffic(h);
    assert.equal(r.ok, false, 'exit ' + String(exit));
    assert.equal(r.code, 'bridge.invalid', 'exit ' + String(exit));
    assert.equal(r.message, '后端返回的数据不符合协议');
    assert.equal(h.pending(), 0);
  }
});

test('trafficTotals times out at 8000ms with no retry', async () => {
  const h = harness();
  const promise = h.window.StudioBridge.trafficTotals();
  h.advance(7999);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].command, TRAFFIC_SCRIPT);
  assert.equal(h.pending(), 1);
  h.advance(1);
  let code = null;
  let message = null;
  await promise.then(() => {}, error => { code = error.code; message = error.message; });
  assert.equal(code, 'bridge.timeout');
  assert.match(message, /重新读取/);
  assert.equal(h.calls.length, 1, 'no retry after timeout');
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
});

test('readShared runs the fixed legacy script for both targets and projects the receipt', async () => {
  const replies = new Map([
    ['custom', [0, pretty({ revision: REVISION, enabled: false })]],
    ['defaults', [0, line({ revision: REVISION2, enabled: true })]]
  ]);
  const h = harness();
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    const [exit, stdout] = replies.get(command === SHARED_SCRIPT + ' read custom' ? 'custom' : 'defaults');
    h.window[callbackName](exit, stdout);
  };
  assert.deepEqual(plain(await h.window.StudioBridge.readShared('custom')), { revision: REVISION, enabled: false });
  assert.deepEqual(plain(await h.window.StudioBridge.readShared('defaults')), { revision: REVISION2, enabled: true });
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].command, SHARED_SCRIPT + ' read custom');
  assert.equal(h.calls[1].command, SHARED_SCRIPT + ' read defaults');
  for (const call of h.calls) {
    assert.equal(call.options, '{}');
    assert.equal(typeof call.callbackName, 'string');
    assert.ok(call.callbackName.length > 0);
    assert.equal(h.window[call.callbackName], undefined);
  }
  assert.equal(h.pending(), 0);
  const h2 = harness();
  h2.window.ksu.exec = (command, options, callbackName) => {
    h2.calls.push({ command, options, callbackName });
    h2.window[callbackName]('0', pretty({ revision: REVISION, enabled: true }));
  };
  assert.deepEqual(plain(await h2.window.StudioBridge.readShared('custom')), { revision: REVISION, enabled: true });
  assert.equal(h2.calls[0].command, SHARED_SCRIPT + ' read custom');
});

test('readShared rejects any other target and never reaches exec', async () => {
  const h = harness();
  const bad = [
    [], [undefined], [null], [0], [1], [true], [{}], [['custom']],
    [''], ['CUSTOM'], ['custom '], [' custom'], ['custom; rm -rf /'], ['custom && su'],
    ["custom' || cat /data/adb/.."], ['custom\x00'], ['custom extra'], ['defaults\n'],
    ['version'], ['read'], ['save'], ['shared'], ['other'], ['__proto__'], ['constructor'],
    ['toString'], ['custom', 'defaults'], ['custom', undefined]
  ];
  for (const args of bad) {
    const r = await attemptSharedRead(h, ...args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.code, 'bridge.invalid', JSON.stringify(args));
    assert.match(r.message, /custom 或 defaults/, JSON.stringify(args));
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
});

test('readShared demands exactly revision and enabled with strict types', async () => {
  const good = JSON.stringify({ revision: REVISION, enabled: true });
  const stdouts = [
    ['wrong keys', line({ rev: REVISION, enabled: true })],
    ['only revision', line({ revision: REVISION })],
    ['only enabled', line({ enabled: true })],
    ['extra field', line({ revision: REVISION, enabled: true, extra: 1 })],
    ['proto key counts as extra', `{"revision":"${REVISION}","enabled":true,"__proto__":1}\n`],
    ['uppercase revision', line({ revision: REVISION.toUpperCase(), enabled: true })],
    ['short revision', line({ revision: 'a'.repeat(63), enabled: true })],
    ['long revision', line({ revision: 'a'.repeat(65), enabled: true })],
    ['non-hex revision', line({ revision: 'g'.repeat(64), enabled: true })],
    ['number revision', line({ revision: 1, enabled: true })],
    ['null revision', line({ revision: null, enabled: true })],
    ['string enabled', line({ revision: REVISION, enabled: 'true' })],
    ['number enabled', line({ revision: REVISION, enabled: 1 })],
    ['null enabled', line({ revision: REVISION, enabled: null })],
    ['json array', '[1]\n'],
    ['json null', 'null\n'],
    ['json number', '5\n'],
    ['json string', '"receipt"\n'],
    ['not json', 'oops SECRET\n'],
    ['empty stdout', ''],
    ['just newline', '\n'],
    ['two documents', good + '\n' + good + '\n'],
    ['truncated pretty json', pretty({ revision: REVISION, enabled: true }).slice(0, -3)]
  ];
  for (const [label, stdout] of stdouts) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](0, stdout);
    };
    const r = await attemptSharedRead(h, 'custom');
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'bridge.invalid', label);
    assert.equal(r.message, '后端返回的数据不符合协议', label);
    assert.equal(h.pending(), 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
  }
});

test('readShared maps non-zero exit to shared.unavailable without leaking output', async () => {
  for (const exit of [1, 2, '1', '2']) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, 'die: SECRET /data/adb/modules boom\n');
    };
    const r = await attemptSharedRead(h, 'defaults');
    assert.equal(r.ok, false, 'exit ' + JSON.stringify(exit));
    assert.equal(r.code, 'shared.unavailable', 'exit ' + JSON.stringify(exit));
    assert.equal(r.message, '共享配置读取失败');
    assert.equal(h.pending(), 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
  }
  for (const exit of [3, -1, 'x', null, undefined, true, {}, []]) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, 'SECRET /data/adb/modules boom\n');
    };
    const r = await attemptSharedRead(h, 'defaults');
    assert.equal(r.ok, false, 'exit ' + String(exit));
    assert.equal(r.code, 'bridge.invalid', 'exit ' + String(exit));
    assert.equal(r.message, '后端返回的数据不符合协议');
    assert.equal(h.pending(), 0);
  }
});

test('readShared times out at 15000ms with no retry and ignores late callbacks', async () => {
  const h = harness();
  let callback = null;
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    callback = h.window[callbackName];
  };
  const promise = h.window.StudioBridge.readShared('custom');
  h.advance(14999);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].command, SHARED_SCRIPT + ' read custom');
  assert.equal(h.pending(), 1);
  h.advance(1);
  let code = null;
  let message = null;
  await promise.then(() => {}, error => { code = error.code; message = error.message; });
  assert.equal(code, 'bridge.timeout');
  assert.match(message, /重新读取/);
  callback(0, pretty({ revision: REVISION, enabled: true }));
  assert.equal(h.calls.length, 1, 'no retry after timeout');
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
});

test('saveShared requires a passing __studioGuardConfigWrite before exec', async () => {
  // 守卫缺失：直接 version.blocked，且不发起 exec。
  const missing = harness();
  const missingResult = await attemptSharedSave(missing, 'custom', REVISION, true);
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.code, 'version.blocked');
  assert.ok(missingResult.message.length > 0);
  assert.equal(missing.calls.length, 0);
  // 守卫抛错：不透传异常原文，固定文案，且不发起 exec。
  const throwing = harness();
  throwing.window.__studioGuardConfigWrite = () => { throw new Error('mismatch SECRET /data/adb boom'); };
  const throwingResult = await attemptSharedSave(throwing, 'defaults', REVISION, false);
  assert.equal(throwingResult.ok, false);
  assert.equal(throwingResult.code, 'version.blocked');
  for (const leak of ['SECRET', 'boom', '/data/adb', 'mismatch']) {
    assert.ok(!throwingResult.message.includes(leak), throwingResult.message);
  }
  assert.equal(throwing.calls.length, 0);
  // 守卫通过：以固定文案调用一次，随后才发起 exec 并信任回执。
  const passing = harness();
  const labels = [];
  passing.window.__studioGuardConfigWrite = (...args) => { labels.push(args); };
  passing.window.ksu.exec = (command, options, callbackName) => {
    passing.calls.push({ command, options, callbackName });
    passing.window[callbackName](0, pretty({ revision: REVISION2, enabled: true }));
  };
  const data = await passing.window.StudioBridge.saveShared('custom', REVISION, true);
  assert.deepEqual(plain(data), { revision: REVISION2, enabled: true });
  assert.deepEqual(labels, [['保存共享代理']]);
  assert.equal(passing.calls.length, 1);
  assert.equal(passing.calls[0].command, SHARED_SCRIPT + ' save custom ' + Buffer.from(JSON.stringify({ revision: REVISION, enabled: true }), 'binary').toString('base64'));
  assert.equal(passing.pending(), 0);
});

test('saveShared rejects malformed arguments before the guard and exec', async () => {
  const h = harness();
  let guardCalls = 0;
  h.window.__studioGuardConfigWrite = () => { guardCalls++; };
  const bad = [
    [], ['custom'], ['custom', REVISION], ['custom', REVISION, true, 'extra'],
    [undefined, REVISION, true], [null, REVISION, true], [0, REVISION, true], [true, REVISION, true],
    ['other', REVISION, true], ['CUSTOM', REVISION, true], ['custom; rm -rf /', REVISION, true],
    ['custom extra', REVISION, true], ['custom\x00', REVISION, true], ['defaults\n', REVISION, true],
    ['custom', undefined, true], ['custom', null, true], ['custom', 0, true], ['custom', true, true],
    ['custom', REVISION.toUpperCase(), true], ['custom', 'a'.repeat(63), true],
    ['custom', 'a'.repeat(65), true], ['custom', 'g'.repeat(64), true], ['custom', REVISION + ' ', true],
    ['custom', REVISION, undefined], ['custom', REVISION, null], ['custom', REVISION, 1],
    ['custom', REVISION, 0], ['custom', REVISION, 'true'], ['custom', REVISION, {}],
    ['custom', {}, true], ['custom', ['x'], true]
  ];
  for (const args of bad) {
    const r = await attemptSharedSave(h, ...args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.code, 'bridge.invalid', JSON.stringify(args));
    assert.match(r.message, /revision 与布尔 enabled/, JSON.stringify(args));
  }
  assert.equal(guardCalls, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
});

test('saveShared sends the fixed command with the encoded request and trusts a matching receipt', async () => {
  const cases = [
    ['custom', REVISION, true, REVISION2],
    ['defaults', REVISION2, false, 'b'.repeat(64)]
  ];
  for (const [target, revision, enabled, receiptRevision] of cases) {
    const h = harness();
    h.window.__studioGuardConfigWrite = () => {};
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](0, pretty({ revision: receiptRevision, enabled }));
    };
    const data = await h.window.StudioBridge.saveShared(target, revision, enabled);
    assert.deepEqual(plain(data), { revision: receiptRevision, enabled }, target);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].options, '{}');
    const expected = Buffer.from(JSON.stringify({ revision, enabled }), 'binary').toString('base64');
    assert.equal(h.calls[0].command, SHARED_SCRIPT + ' save ' + target + ' ' + expected, target);
    // 命令尾段解码后必须恰好是 revision / enabled 两字段请求体。
    const tail = h.calls[0].command.slice((SHARED_SCRIPT + ' save ' + target + ' ').length);
    assert.deepEqual(plain(JSON.parse(Buffer.from(tail, 'base64').toString('binary'))), { revision, enabled }, target);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
    assert.equal(h.pending(), 0);
  }
});

test('saveShared reports shared.uncertain for untrusted responses without claiming failure or success', async () => {
  const outputs = [
    ['non-zero exit 1', 1, 'die: SECRET /data/adb boom\n', true],
    ['non-zero exit 2', 2, '', true],
    ['usage exit 2 string', '2', 'oops\n', true],
    ['weird exit', 'x', 'oops\n', true],
    ['null exit', null, 'oops\n', true],
    ['not json', 0, 'oops SECRET\n', true],
    ['empty stdout', 0, '', true],
    ['just newline', 0, '\n', true],
    ['two documents', 0, line({ revision: REVISION, enabled: true }) + line({ revision: REVISION, enabled: true }), true],
    ['wrong fields', 0, line({ rev: REVISION, enabled: true }), true],
    ['extra field', 0, line({ revision: REVISION, enabled: true, extra: 1 }), true],
    ['bad revision', 0, line({ revision: 'A'.repeat(64), enabled: true }), true],
    ['bad enabled type', 0, line({ revision: REVISION, enabled: 'true' }), true],
    ['enabled mismatch on enable', 0, pretty({ revision: REVISION, enabled: false }), true],
    ['enabled mismatch on disable', 0, pretty({ revision: REVISION, enabled: true }), false]
  ];
  for (const [label, exit, stdout, requested] of outputs) {
    const h = harness();
    h.window.__studioGuardConfigWrite = () => {};
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, stdout);
    };
    const r = await attemptSharedSave(h, 'custom', REVISION, requested);
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'shared.uncertain', label);
    assert.match(r.message, /重新读取/, label);
    for (const leak of ['SECRET', 'boom', '/data/adb', 'die']) {
      assert.ok(!r.message.includes(leak), label + ': ' + r.message);
    }
    assert.equal(h.calls.length, 1, label);
    assert.equal(h.pending(), 0, label);
    assert.equal(h.window[h.calls[0].callbackName], undefined, label);
  }
});

test('saveShared timeout at 40000ms becomes shared.uncertain with a single attempt', async () => {
  const h = harness();
  h.window.__studioGuardConfigWrite = () => {};
  let callback = null;
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    callback = h.window[callbackName];
  };
  const promise = h.window.StudioBridge.saveShared('custom', REVISION, true);
  h.advance(39999);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].command, SHARED_SCRIPT + ' save custom ' + Buffer.from(JSON.stringify({ revision: REVISION, enabled: true }), 'binary').toString('base64'));
  assert.equal(h.pending(), 1);
  h.advance(1);
  let code = null;
  let message = null;
  await promise.then(() => {}, error => { code = error.code; message = error.message; });
  assert.equal(code, 'shared.uncertain');
  assert.match(message, /重新读取/);
  callback(0, pretty({ revision: REVISION, enabled: true }));
  assert.equal(h.calls.length, 1, 'no retry after timeout');
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
});

test('shared functions reject with bridge.unavailable when the kernel bridge is missing', async () => {
  const readResult = await attemptSharedRead(harness({ bridge: false }), 'custom');
  assert.equal(readResult.ok, false);
  assert.equal(readResult.code, 'bridge.unavailable');
  assert.equal(readResult.message, '当前环境缺少可用的内核桥');
  const save = harness({ bridge: false });
  save.window.__studioGuardConfigWrite = () => {};
  const saveResult = await attemptSharedSave(save, 'custom', REVISION, true);
  assert.equal(saveResult.ok, false);
  assert.equal(saveResult.code, 'bridge.unavailable');
  assert.equal(saveResult.message, '当前环境缺少可用的内核桥');
  assert.equal(save.calls.length, 0);
});

test('saveAutostart round-trips both booleans without any config-write guard', async () => {
  // 该开关不属于配置写入：harness 不注入 __studioGuardConfigWrite 仍须成功。
  for (const on of [true, false]) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](0, okEnvelope('autostart.set', { enabled: on }));
    };
    const value = await h.window.StudioBridge.saveAutostart(on);
    assert.equal(value, on);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].command, STUDIO + ' autostart set ' + (on ? 'on' : 'off'));
    assert.equal(h.calls[0].options, '{}');
    assert.equal(typeof h.calls[0].callbackName, 'string');
    assert.ok(h.calls[0].callbackName.length > 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
    assert.equal(h.pending(), 0);
  }
  // 字符串退出码同样按 0 接受。
  const h2 = harness();
  h2.window.ksu.exec = (command, options, callbackName) => {
    h2.calls.push({ command, options, callbackName });
    h2.window[callbackName]('0', okEnvelope('autostart.set', { enabled: false }));
  };
  assert.equal(await h2.window.StudioBridge.saveAutostart(false), false);
  assert.equal(h2.calls[0].command, STUDIO + ' autostart set off');
});

test('saveAutostart rejects non-boolean arguments and never reaches exec', async () => {
  const h = harness();
  const bad = [
    [], [undefined], [null], [0], [1], ['on'], ['off'], ['true'], ['1'], [''],
    [{}], [['on']], [{ enabled: true }], [NaN],
    [true, true], [true, undefined], [true, null], ['on', 'off'], [true, 'extra']
  ];
  for (const args of bad) {
    const r = await attemptAutostartSave(h, ...args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.code, 'bridge.invalid', JSON.stringify(args));
    assert.match(r.message, /布尔/, JSON.stringify(args));
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
});

test('saveAutostart reports autostart.uncertain when the reply cannot confirm the request', async () => {
  const outputs = [
    ['enabled mismatch on enable', 0, okEnvelope('autostart.set', { enabled: false }), true],
    ['enabled mismatch on disable', 0, okEnvelope('autostart.set', { enabled: true }), false],
    ['enabled string', 0, okEnvelope('autostart.set', { enabled: 'true' }), true],
    ['enabled number', 0, okEnvelope('autostart.set', { enabled: 1 }), true],
    ['enabled missing', 0, okEnvelope('autostart.set', {}), true],
    ['enabled null', 0, okEnvelope('autostart.set', { enabled: null }), false],
    ['wrong ok code', 0, okEnvelope('autostart.status', { enabled: true }), true],
    ['not json', 0, 'oops SECRET\n', true],
    ['empty stdout', 0, '', false],
    ['multi line', 0, okEnvelope('autostart.set', { enabled: true }) + okEnvelope('autostart.set', { enabled: true }), true],
    ['ok false with exit 0', 0, line({ schema: 1, ok: false, code: 'autostart.unavailable', message: 'm', data: null }), true]
  ];
  for (const [label, exit, stdout, requested] of outputs) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, stdout);
    };
    const r = await attemptAutostartSave(h, requested);
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'autostart.uncertain', label);
    assert.match(r.message, /重新读取/, label);
    for (const leak of ['SECRET', 'boom', '/data/adb']) {
      assert.ok(!r.message.includes(leak), label + ': ' + r.message);
    }
    assert.equal(h.calls.length, 1, label);
    assert.equal(h.pending(), 0, label);
    assert.equal(h.window[h.calls[0].callbackName], undefined, label);
  }
});

test('saveAutostart maps non-zero exits to autostart.unavailable without leaking output', async () => {
  for (const exit of [1, 2, '1', '2', 3, -1, 'x', null, undefined, true, {}, []]) {
    const h = harness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, 'die: SECRET /data/adb/modules boom\n');
    };
    const r = await attemptAutostartSave(h, true);
    assert.equal(r.ok, false, 'exit ' + String(exit));
    assert.equal(r.code, 'autostart.unavailable', 'exit ' + String(exit));
    assert.equal(r.message, '开机自启动开关暂不可用');
    for (const leak of ['SECRET', 'boom', '/data/adb', 'die']) {
      assert.ok(!r.message.includes(leak), 'exit ' + String(exit));
    }
    assert.equal(h.calls.length, 1);
    assert.equal(h.pending(), 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
  }
  // CLI 协议内失败（exit 1 + autostart.unavailable 信封）同样脱敏归类。
  const h = harness();
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    h.window[callbackName](1, failEnvelope('autostart.unavailable'));
  };
  const r = await attemptAutostartSave(h, false);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'autostart.unavailable');
  assert.equal(r.message, '开机自启动开关暂不可用');
  assert.notEqual(r.message, '内部细节 SECRET');
});

test('saveAutostart timeout at 10000ms becomes autostart.uncertain with a single attempt', async () => {
  const h = harness();
  let callback = null;
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    callback = h.window[callbackName];
  };
  const promise = h.window.StudioBridge.saveAutostart(true);
  h.advance(9999);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].command, STUDIO + ' autostart set on');
  assert.equal(h.pending(), 1);
  h.advance(1);
  let code = null;
  let message = null;
  await promise.then(() => {}, error => { code = error.code; message = error.message; });
  assert.equal(code, 'autostart.uncertain');
  assert.match(message, /重新读取/);
  // 迟到回调忽略：不重试、不改变结局。
  callback(0, okEnvelope('autostart.set', { enabled: true }));
  callback(1, 'die: SECRET\n');
  assert.equal(h.calls.length, 1, 'no retry after timeout');
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
});

test('saveAutostart ignores late callbacks after a settled outcome', async () => {
  const h = harness();
  let callback = null;
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    callback = h.window[callbackName];
  };
  const promise = h.window.StudioBridge.saveAutostart(false);
  callback(0, okEnvelope('autostart.set', { enabled: false }));
  assert.equal(await promise, false);
  // 迟到的成功 / 失败回调均不得改变已定结局或重复执行。
  callback(0, okEnvelope('autostart.set', { enabled: true }));
  callback(1, 'die: SECRET\n');
  assert.equal(h.calls.length, 1);
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
});

test('saveAutostart rejects with bridge.unavailable when the kernel bridge is missing', async () => {
  const missing = harness({ bridge: false });
  const missingResult = await attemptAutostartSave(missing, true);
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.code, 'bridge.unavailable');
  assert.equal(missingResult.message, '当前环境缺少可用的内核桥');
  assert.equal(missing.calls.length, 0);
  const throwing = harness({ throwOnExec: true });
  const throwingResult = await attemptAutostartSave(throwing, false);
  assert.equal(throwingResult.ok, false);
  assert.equal(throwingResult.code, 'bridge.unavailable');
  assert.equal(throwingResult.message, '当前环境缺少可用的内核桥');
  assert.equal(throwing.pending(), 0);
});

test('readCoreCatalog defers to the real core-catalog loaded after root-bridge with hand-made pins', async () => {
  // root-bridge 先加载：此刻尚未注入 pins 与 core-catalog，调用一律
  // bridge.unavailable 且不发起任何命令。
  const h = harness();
  const early = await attemptCoreCatalog(h);
  assert.equal(early.ok, false);
  assert.equal(early.code, 'bridge.unavailable');
  assert.equal(early.message, '当前环境缺少可用的内核桥');
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
  // 成包 studio.js 随后注入真实 core-catalog 与手工假 pins：延后加载即可用。
  vm.runInContext(CATALOG_SOURCE, vm.createContext(h.window));
  h.window.StudioCorePins = CORE_PINS;
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    h.window[callbackName](0, JSON.stringify(coreFull()) + '\n');
  };
  const data = await h.window.StudioBridge.readCoreCatalog();
  assert.deepEqual(plain(data), {
    current: coreKnown('builtin'),
    candidate: Object.assign(coreKnown('beta'), { relation: 'upgrade' }),
    previous: coreKnown('stable'),
    saved: coreKnown('builtin'),
    available: [
      { channel: 'beta', version: CORE_PINS.beta.version, tarSize: CORE_PINS.beta.tarSize, relation: 'upgrade' },
      { channel: 'stable', version: CORE_PINS.stable.version, tarSize: CORE_PINS.stable.tarSize, relation: 'downgrade' }
    ],
    checkable: true
  });
  // 返回的是真实解析器的深冻结投影。
  assert.ok(Object.isFrozen(data));
  assert.ok(Object.isFrozen(data.available));
  assert.ok(Object.isFrozen(data.current));
  assert.ok(Object.isFrozen(data.candidate));
  assert.ok(Object.isFrozen(data.available[0]));
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].command, CORE_SCRIPT + ' status');
  assert.equal(h.calls[0].options, '{}');
  assert.equal(typeof h.calls[0].callbackName, 'string');
  assert.ok(h.calls[0].callbackName.length > 0);
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
  // 手工假 pins 的第二套回执：空工作室投影全空且关系 unknown。
  const h2 = catalogHarness();
  h2.window.ksu.exec = (command, options, callbackName) => {
    h2.calls.push({ command, options, callbackName });
    h2.window[callbackName](0, JSON.stringify(coreFull({ current: null, candidate: null, previous: null, saved: null })) + '\n');
  };
  const empty = await h2.window.StudioBridge.readCoreCatalog();
  assert.deepEqual(plain(empty), {
    current: null, candidate: null, previous: null, saved: null,
    available: [
      { channel: 'beta', version: CORE_PINS.beta.version, tarSize: CORE_PINS.beta.tarSize, relation: 'unknown' },
      { channel: 'stable', version: CORE_PINS.stable.version, tarSize: CORE_PINS.stable.tarSize, relation: 'unknown' }
    ],
    checkable: false
  });
  assert.equal(h2.calls.length, 1);
  assert.equal(h2.calls[0].command, CORE_SCRIPT + ' status');
});

test('readCoreCatalog rejects any argument including explicit undefined and never reaches exec', async () => {
  const h = catalogHarness();
  const bad = [
    [undefined], [null], [0], [1], [true], ['status'], [''], ['core'],
    ['status; rm -rf /'], ['status && su'], [{}], [['status']], [{ channel: 'beta' }],
    ['status', 'extra'], [undefined, undefined], [null, 'status']
  ];
  for (const args of bad) {
    const r = await attemptCoreCatalog(h, ...args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.code, 'bridge.invalid', JSON.stringify(args));
    assert.match(r.message, /不接受任何参数/, JSON.stringify(args));
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending(), 0);
});

test('readCoreCatalog rejects bridge.unavailable when pins or the catalog parser is missing', async () => {
  const cases = [
    ['missing pins', harness()],
    ['missing pins with catalog', (() => { const h = harness(); vm.runInContext(CATALOG_SOURCE, vm.createContext(h.window)); return h; })()],
    ['missing catalog with pins', (() => { const h = harness(); h.window.StudioCorePins = CORE_PINS; return h; })()],
    ['parse is not a function', (() => {
      const h = harness();
      h.window.StudioCorePins = CORE_PINS;
      h.window.StudioCoreCatalog = Object.freeze({ parse: 'not a function' });
      return h;
    })()],
    ['catalog is null', (() => {
      const h = harness();
      h.window.StudioCorePins = CORE_PINS;
      h.window.StudioCoreCatalog = null;
      return h;
    })()],
    ['pins is null', (() => { const h = harness(); h.window.StudioCorePins = null; return h; })()],
    ['pins is false', (() => { const h = harness(); h.window.StudioCorePins = false; return h; })()],
    ['pins is a string', (() => { const h = harness(); h.window.StudioCorePins = 'pins'; return h; })()],
    ['pins is an array', (() => { const h = harness(); h.window.StudioCorePins = [CORE_PINS.builtin, CORE_PINS.stable, CORE_PINS.beta]; return h; })()]
  ];
  for (const [label, h] of cases) {
    const r = await attemptCoreCatalog(h);
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'bridge.unavailable', label);
    assert.equal(r.message, '当前环境缺少可用的内核桥', label);
    assert.equal(h.calls.length, 0, label);
    assert.equal(h.pending(), 0, label);
  }
  // 依赖在场但内核桥缺失：同样 bridge.unavailable 且不发命令。
  const noKsu = catalogHarness();
  noKsu.window.ksu = {};
  const noKsuResult = await attemptCoreCatalog(noKsu);
  assert.equal(noKsuResult.code, 'bridge.unavailable');
  assert.equal(noKsu.calls.length, 0);
});

test('readCoreCatalog maps parser rejections such as colliding pin hashes to bridge.invalid', async () => {
  // 手工假 pins 中 stable 与 builtin 哈希冲突：真实解析器拒绝，桥转为固定
  // bridge.invalid，不回显回执或 pins 内容。
  const h = harness();
  vm.runInContext(CATALOG_SOURCE, vm.createContext(h.window));
  h.window.StudioCorePins = Object.freeze({
    builtin: Object.freeze({ version: '1.15.0-alpha.11', sha256: HEX_A }),
    stable: Object.freeze({ version: '1.14.11', sha256: HEX_A, tarSize: 32034832 }),
    beta: Object.freeze({ version: '1.15.0-beta.6', sha256: HEX_C, tarSize: 29314583 })
  });
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    h.window[callbackName](0, JSON.stringify(coreFull()) + '\n');
  };
  const r = await attemptCoreCatalog(h);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'bridge.invalid');
  assert.equal(r.message, '后端返回的数据不符合协议');
  for (const leak of ['SENTINEL', 'invalid', 'catalog']) {
    assert.ok(!r.message.includes(leak), r.message);
  }
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].command, CORE_SCRIPT + ' status');
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
  // 回执与 pins 不匹配（current 声称 stable 哈希但 pins 未变）同样 bridge.invalid。
  const h2 = catalogHarness();
  h2.window.ksu.exec = (command, options, callbackName) => {
    h2.calls.push({ command, options, callbackName });
    h2.window[callbackName](0, JSON.stringify(Object.assign(coreFull(), { current: coreKnown('stable') })) + '\n');
  };
  const r2 = await attemptCoreCatalog(h2);
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'bridge.invalid');
  assert.equal(r2.message, '后端返回的数据不符合协议');
  assert.equal(h2.calls.length, 1);
  assert.equal(h2.pending(), 0);
});

test('readCoreCatalog demands exit 0 with exactly one line of JSON and optional terminal LF or CRLF', async () => {
  const good = JSON.stringify(coreFull());
  const stdouts = [
    ['multi line', good + '\n' + good + '\n'],
    ['multi line without trailing newline', good + '\n' + good],
    ['blank lines', '\n\n'],
    ['empty stdout', ''],
    ['just newline', '\n'],
    ['lone cr terminator', good + '\r'],
    ['extra crlf', good + '\r\n\r\n'],
    ['leading space', ' ' + good],
    ['trailing space', good + ' \n'],
    ['not json', 'oops SECRET\n'],
    ['json null', 'null\n'],
    ['json array', '[1]\n'],
    ['json number', '5\n'],
    ['json string', '"receipt"\n']
  ];
  for (const [label, stdout] of stdouts) {
    const h = catalogHarness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](0, stdout);
    };
    const r = await attemptCoreCatalog(h);
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'bridge.invalid', label);
    assert.equal(r.message, '后端返回的数据不符合协议', label);
    assert.equal(h.calls.length, 1, label);
    assert.equal(h.window[h.calls[0].callbackName], undefined, label);
    assert.equal(h.pending(), 0, label);
  }
  // 合法终止 LF / CRLF / 无换行均接受。
  for (const [label, stdout] of [['lf', good + '\n'], ['crlf', good + '\r\n'], ['no newline', good]]) {
    const h = catalogHarness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](0, stdout);
    };
    const data = await h.window.StudioBridge.readCoreCatalog();
    assert.equal(plain(data).candidate.relation, 'upgrade', label);
    assert.equal(h.calls.length, 1, label);
    assert.equal(h.calls[0].command, CORE_SCRIPT + ' status', label);
    assert.equal(h.pending(), 0, label);
  }
});

test('readCoreCatalog maps non-zero exits to core.catalog.unavailable and illegal exits to bridge.invalid', async () => {
  for (const exit of [1, 2, '1', '2']) {
    const h = catalogHarness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, 'die: SECRET /data/adb/modules boom\n');
    };
    const r = await attemptCoreCatalog(h);
    assert.equal(r.ok, false, 'exit ' + JSON.stringify(exit));
    assert.equal(r.code, 'core.catalog.unavailable', 'exit ' + JSON.stringify(exit));
    assert.equal(r.message, '核心目录状态暂不可用', 'exit ' + JSON.stringify(exit));
    for (const leak of ['SECRET', 'boom', '/data/adb', 'die']) {
      assert.ok(!r.message.includes(leak), r.message);
    }
    assert.equal(h.calls.length, 1);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
    assert.equal(h.pending(), 0);
  }
  for (const exit of [3, -1, '3', 'x', '1.0', true, null, undefined, {}, []]) {
    const h = catalogHarness();
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, 'oops SECRET\n');
    };
    const r = await attemptCoreCatalog(h);
    assert.equal(r.ok, false, 'exit ' + String(exit));
    assert.equal(r.code, 'bridge.invalid', 'exit ' + String(exit));
    assert.equal(r.message, '后端返回的数据不符合协议', 'exit ' + String(exit));
    assert.equal(h.calls.length, 1);
    assert.equal(h.pending(), 0);
  }
});

test('readCoreCatalog times out at 15000ms once and ignores late callbacks', async () => {
  const h = catalogHarness();
  let callback = null;
  h.window.ksu.exec = (command, options, callbackName) => {
    h.calls.push({ command, options, callbackName });
    callback = h.window[callbackName];
  };
  const promise = h.window.StudioBridge.readCoreCatalog();
  h.advance(14999);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].command, CORE_SCRIPT + ' status');
  assert.equal(h.calls[0].options, '{}');
  assert.equal(h.pending(), 1);
  h.advance(1);
  let code = null;
  let message = null;
  await promise.then(() => {}, error => { code = error.code; message = error.message; });
  assert.equal(code, 'bridge.timeout');
  assert.match(message, /重新读取/);
  // 迟到回调忽略：不重试、不改变结局，仍只有一次 exec。
  callback(0, JSON.stringify(coreFull()) + '\n');
  callback(1, 'die: SECRET\n');
  assert.equal(h.calls.length, 1, 'no retry after timeout');
  assert.equal(h.window[h.calls[0].callbackName], undefined);
  assert.equal(h.pending(), 0);
});

test('readCoreCatalog error messages are fixed Chinese and never echo device output', async () => {
  const h = catalogHarness();
  const leaks = ['SECRET', '/data/adb', 'boom', 'die', '内部细节', 'stdout', 'stderr'];
  const outputs = [
    [0, 'not json SECRET /data/adb/modules boom\n'],
    [0, JSON.stringify(coreFull()) + '\n' + JSON.stringify(coreFull()) + '\n'],
    [1, 'die: SECRET /data/adb/modules boom\n'],
    [2, 'usage: SECRET 内部细节\n'],
    [3, 'weird SECRET\n']
  ];
  const messages = [];
  for (const [exit, stdout] of outputs) {
    h.calls.length = 0;
    h.window.ksu.exec = (command, options, callbackName) => {
      h.calls.push({ command, options, callbackName });
      h.window[callbackName](exit, stdout);
    };
    const r = await attemptCoreCatalog(h);
    assert.equal(r.ok, false);
    messages.push(r.message);
    assert.equal(h.pending(), 0);
    assert.equal(h.window[h.calls[0].callbackName], undefined);
  }
  // 缺依赖路径同样固定中文。
  const missing = harness();
  messages.push((await attemptCoreCatalog(missing)).message);
  for (const message of messages) {
    assert.equal(typeof message, 'string');
    for (const leak of leaks) assert.ok(!message.includes(leak), message);
  }
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/webui/core-workflow.js'), 'utf8');
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const pins = freeze({ stable: { version: '1.0', sha256: 'a'.repeat(64), tarSize: 1 },
  beta: { version: '3.0', sha256: 'b'.repeat(64), tarSize: 2 },
  builtin: { version: '2.0', sha256: 'c'.repeat(64) } });
const id = channel => ({ channel, version: pins[channel].version, sha256: pins[channel].sha256 });
const catalog = (patch = {}) => freeze(Object.assign({ current: id('builtin'), candidate: id('beta'),
  previous: id('stable'), saved: id('builtin'), available: [], checkable: true }, patch));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function harness() {
  const window = {}, calls = [], views = [];
  const context = vm.createContext({ window });
  vm.runInContext(source, context);
  let next = catalog(), readHook, prepareHook, checkHook, applyHook, confirmHook, serviceHook, activeHook = () => true, renderHook;
  const bridge = {
    readCoreCatalog() { calls.push(['read']); return readHook ? readHook() : Promise.resolve(next); },
    prepareCore(s) { calls.push(['prepare', s]); return prepareHook ? prepareHook(s) : Promise.resolve({ source: s, version: next.candidate.version }); },
    checkCore(hash) { calls.push(['check', hash]); return checkHook ? checkHook(hash) : Promise.resolve({ mode: 'built', channel: 'beta', version: pins.beta.version }); },
    applyCore(hash) { calls.push(['apply', hash]); return applyHook ? applyHook(hash) : Promise.resolve({ sha256: hash, was: 'on' }); }
  };
  const flow = window.StudioCoreWorkflow.create({ bridge, pins,
    confirm: text => { calls.push(['confirm', text]); return confirmHook ? confirmHook(text) : true; },
    readService: () => { calls.push(['service']); return serviceHook ? serviceHook() : Promise.resolve('on'); },
    active: () => activeHook(), render: v => {
    assert.ok(Object.isFrozen(v)); views.push(v); if (renderHook) renderHook(v);
  } });
  return { flow, calls, views, window, context, bridge, get last() { return views.at(-1); },
    set apply(v) { applyHook = v; }, set confirm(v) { confirmHook = v; }, set service(v) { serviceHook = v; },
    set next(v) { next = v; }, set read(v) { readHook = v; }, set prepare(v) { prepareHook = v; },
    set check(v) { checkHook = v; }, set active(v) { activeHook = v; }, set render(v) { renderHook = v; } };
}
test('frozen idempotent API; construction performs no read or write', async () => {
  const h = harness(), api = h.window.StudioCoreWorkflow;
  vm.runInContext(source, h.context);
  assert.equal(h.window.StudioCoreWorkflow, api);
  assert.ok(Object.isFrozen(api)); assert.ok(Object.isFrozen(h.flow));
  assert.deepEqual(Object.keys(h.flow), ['refresh', 'prepare', 'check', 'apply', 'invalidate', 'destroy']);
  assert.deepEqual(h.calls, []); assert.deepEqual(h.views, []);
  assert.equal(await h.flow.prepare('beta'), false); assert.equal(await h.flow.check(), false);
  await h.flow.refresh(); assert.deepEqual(h.calls, [['read']]);
});
test('four explicit sources require matching receipt and pinned candidate', async () => {
  for (const s of ['stable', 'beta', 'builtin', 'previous']) {
    const h = harness(); await h.flow.refresh();
    const channel = s === 'previous' ? 'stable' : s;
    h.next = catalog({ candidate: id(channel) });
    assert.equal(await h.flow.prepare(s), true);
    assert.deepEqual(h.calls, [['read'], ['prepare', s], ['read']]);
    assert.equal(h.last.notice, '核心候选准备成功。'); assert.equal(h.last.checkedHash, null);
  }
});
test('unknown/prototype sources and untrusted local identities make zero writes', async () => {
  const h = harness(); h.next = catalog({ saved: id('stable'), previous: { channel: 'unknown', version: null, sha256: 'd'.repeat(64) } });
  await h.flow.refresh();
  for (const s of ['__proto__', 'constructor', 'toString', 'other', {}, null, 'builtin', 'previous']) assert.equal(await h.flow.prepare(s), false);
  assert.deepEqual(h.calls, [['read']]);
  h.next = catalog({ previous: { ...id('stable'), version: 'wrong' } }); await h.flow.refresh();
  assert.equal(await h.flow.prepare('previous'), false);
});
test('prepare mismatch and uncertain read once; preexecution rejection does not read; errors sanitized', async () => {
  for (const mode of ['receipt', 'candidate', 'uncertain', 'blocked', 'read']) {
    const h = harness(); await h.flow.refresh();
    h.prepare = () => mode === 'uncertain' || mode === 'blocked'
      ? Promise.reject(Object.assign(new Error('SECRET'), { code: mode === 'uncertain' ? 'core.prepare.uncertain' : 'version.blocked' }))
      : Promise.resolve({ source: mode === 'receipt' ? 'stable' : 'beta', version: pins.beta.version });
    if (mode === 'candidate') h.next = catalog({ candidate: id('stable') });
    if (mode === 'read') h.read = () => Promise.reject(new Error('SECRET'));
    assert.equal(await h.flow.prepare('beta'), false);
    assert.equal(h.calls.filter(c => c[0] === 'read').length, mode === 'blocked' ? 1 : 2);
    assert.equal(h.last.notice, ''); assert.ok(h.last.error); assert.ok(!JSON.stringify(h.views).includes('SECRET'));
    if (mode === 'read') assert.equal(h.last.catalog, null);
  }
});
test('single flight survives invalidate; only fresh explicit read re-enables writes', async () => {
  const h = harness(); await h.flow.refresh(); const d = deferred(); h.prepare = () => d.promise;
  const work = h.flow.prepare('beta');
  assert.equal(await h.flow.refresh(), false); assert.equal(await h.flow.check(), false);
  h.flow.invalidate(); assert.equal(h.last.busy, true); assert.equal(h.last.catalog, null);
  assert.equal(await h.flow.prepare('stable'), false); assert.equal(await h.flow.refresh(), false);
  d.resolve({ source: 'beta', version: pins.beta.version }); await work;
  assert.equal(h.last.busy, false); assert.equal(h.last.notice, '');
  assert.equal(await h.flow.prepare('beta'), false);
  await h.flow.refresh(); assert.equal(h.last.catalog.candidate.channel, 'beta');
  assert.deepEqual(h.calls.map(c => c[0]), ['read', 'prepare', 'read']);
});
test('check binds both identities, validates mode and receipt; never applies', async () => {
  for (const mode of ['ok', 'current', 'candidate', 'uncheckable', 'mode', 'receipt', 'failure', 'read']) {
    const h = harness(); await h.flow.refresh();
    h.check = () => mode === 'failure' ? Promise.reject(new Error('SECRET')) : Promise.resolve({
      mode: mode === 'mode' ? 'invalid' : 'complete', channel: mode === 'receipt' ? 'stable' : 'beta', version: pins.beta.version });
    if (mode === 'current') h.next = catalog({ current: id('stable') });
    if (mode === 'candidate') h.next = catalog({ candidate: id('stable') });
    if (mode === 'uncheckable') h.next = catalog({ checkable: false });
    if (mode === 'read') h.read = () => Promise.reject(new Error('SECRET'));
    assert.equal(await h.flow.check(), mode === 'ok');
    assert.equal(h.last.checkedHash, mode === 'ok' ? pins.beta.sha256 : null);
    assert.deepEqual(h.calls[1], ['check', pins.beta.sha256]);
    assert.ok(!JSON.stringify(h.views).includes('SECRET'));
    if (mode === 'read') assert.equal(h.last.catalog, null);
  }
});
test('refresh, accepted prepare/check, invalidate clear credentials immediately', async () => {
  for (const operation of ['refresh', 'prepare', 'check', 'invalidate']) {
    const h = harness(); await h.flow.refresh(); await h.flow.check(); assert.equal(h.last.checkedHash, pins.beta.sha256);
    const d = deferred(); h.read = () => d.promise; h.prepare = () => d.promise; h.check = () => d.promise;
    const p = operation === 'prepare' ? h.flow.prepare('beta') : h.flow[operation]();
    assert.equal(h.last.checkedHash, null); assert.equal(h.last.notice, '');
    h.flow.destroy(); d.resolve(catalog()); await p;
  }
});
test('active synchronous invalidate, bridge reentry, render leave and destroy suppress stale work', async () => {
  for (const edge of ['active', 'bridge', 'render', 'late', 'destroy']) {
    const h = harness(); const d = deferred();
    if (edge === 'active') h.active = () => { h.flow.invalidate(); return true; };
    if (edge === 'bridge') h.read = () => { h.flow.invalidate(); return d.promise; };
    if (edge === 'render') h.render = v => { if (v.busy) h.flow.invalidate(); };
    if (edge === 'late' || edge === 'destroy') h.read = () => d.promise;
    const p = h.flow.refresh();
    if (edge === 'late') { h.active = () => false; }
    if (edge === 'destroy') h.flow.destroy();
    const count = h.views.length;
    d.resolve(catalog()); await p;
    if (edge === 'destroy') { assert.equal(h.views.length, count); await h.flow.refresh(); assert.equal(h.views.length, count); }
    else assert.ok(!h.last || h.last.catalog === null);
    if (edge === 'active' || edge === 'render') assert.equal(h.calls.length, 0);
  }
});
test('read failure clears old catalog and check rejects same or unknown identities', async () => {
  const h = harness(); await h.flow.refresh(); h.read = () => Promise.reject(new Error('SECRET'));
  await h.flow.refresh(); assert.equal(h.last.catalog, null); assert.equal(h.last.checkedHash, null);
  for (const patch of [{ current: id('beta') }, { candidate: null }, { checkable: false },
    { current: { channel: '__proto__', version: 'x', sha256: 'd'.repeat(64) } }]) {
    const x = harness(); x.next = catalog(patch); await x.flow.refresh(); assert.equal(await x.flow.check(), false);
    assert.deepEqual(x.calls, [['read']]);
  }
});
async function ready() { const h = harness(); await h.flow.refresh(); await h.flow.check(); h.calls.length = 0; return h; }
test('apply requires credential and dependencies; external hashes are rejected', async () => {
  const h = harness(); assert.equal(h.flow.apply.length, 0);
  assert.equal(await h.flow.apply(), false); await h.flow.refresh(); assert.equal(await h.flow.apply(), false);
  await h.flow.check(); h.calls.length = 0;
  assert.equal(await h.flow.apply(pins.beta.sha256), false); assert.deepEqual(h.calls, []);
  const applyCore = h.bridge.applyCore;
  h.bridge.applyCore = null; assert.equal(await h.flow.apply(), false); assert.deepEqual(h.calls, []);
  h.bridge.applyCore = applyCore;
  for (const missing of ['confirm', 'readService']) {
    const options = { bridge: h.bridge, pins, active: () => true, render: () => {}, confirm: () => true, readService: async () => 'on' };
    options[missing] = undefined;
    const f = h.window.StudioCoreWorkflow.create(options); await f.refresh(); await f.check();
    h.calls.length = 0; assert.equal(await f.apply(), false); assert.deepEqual(h.calls, []);
  }
});
test('apply on/off success uses captured hash once and consumes credential before any await', async () => {
  for (const was of ['on', 'off']) {
    const h = await ready(), d = deferred(); h.read = () => d.promise;
    const p = h.flow.apply(); assert.equal(h.last.checkedHash, null);
    assert.equal(await h.flow.apply(), false); assert.equal(await h.flow.check(), false);
    h.apply = hash => { h.next = catalog({ current: id('beta'), candidate: null, checkable: false }); h.read = null; return { sha256: hash, was }; };
    h.service = async () => was;
    d.resolve(catalog()); assert.equal(await p, true);
    assert.deepEqual(h.calls.map(c => c[0]), ['read', 'confirm', 'apply', 'read', 'service']);
    assert.deepEqual(h.calls.find(c => c[0] === 'apply'), ['apply', pins.beta.sha256]);
    const text = h.calls.find(c => c[0] === 'confirm')[1];
    for (const part of ['2.0', '3.0', pins.beta.sha256, '短暂停止', '中断网络', '只检查已保存配置']) assert.ok(text.includes(part));
    assert.equal(h.last.notice, '核心切换成功。'); assert.equal(h.last.checkedHash, null);
    assert.equal(await h.flow.apply(), false);
  }
});
test('apply preflight identity changes, read failure and non-true confirmations never write', async () => {
  for (const mode of ['current', 'candidate', 'checkable', 'read', false, undefined, 1, 'true', 'throw']) {
    const h = await ready();
    if (mode === 'current') h.next = catalog({ current: id('stable') });
    if (mode === 'candidate') h.next = catalog({ candidate: id('stable') });
    if (mode === 'checkable') h.next = catalog({ checkable: false });
    if (mode === 'read') h.read = () => Promise.reject(new Error('SECRET'));
    h.confirm = () => { if (mode === 'throw') throw new Error('SECRET'); return mode; };
    assert.equal(await h.flow.apply(), false); assert.ok(!h.calls.some(c => c[0] === 'apply'));
    assert.equal(h.last.checkedHash, null);
    if (['current', 'candidate', 'checkable', 'read'].includes(mode)) assert.ok(!h.calls.some(c => c[0] === 'confirm'));
    if (mode === 'read') assert.equal(h.last.catalog, null);
    assert.ok(!JSON.stringify(h.views).includes('SECRET'));
  }
});
test('apply guarded rejections never reconcile or retry; unknown errors reconcile without claiming outcome', async () => {
  for (const code of ['version.blocked', 'bridge.invalid', 'bridge.unavailable', 'core.apply.uncertain', 'timeout', undefined]) {
    const h = await ready(); h.apply = () => { throw Object.assign(new Error('SECRET'), { code }); };
    assert.equal(await h.flow.apply(), false);
    const rejected = ['version.blocked', 'bridge.invalid', 'bridge.unavailable'].includes(code);
    assert.deepEqual(h.calls.map(c => c[0]), rejected ? ['read', 'confirm', 'apply'] : ['read', 'confirm', 'apply', 'read', 'service']);
    assert.equal(h.last.notice, ''); assert.equal(h.last.checkedHash, null);
    if (!rejected) assert.ok(h.last.error.includes('结果未确认'));
    assert.ok(!JSON.stringify(h.views).includes('SECRET'));
  }
});
test('apply requires trusted receipt, exact identity and strict service; failed reads are independent', async () => {
  for (const mode of ['receipt', 'was', 'identity', 'version', 'service', 'unknown', 'object', 'catalogRead', 'serviceRead']) {
    const h = await ready();
    h.apply = hash => {
      h.next = catalog({ current: mode === 'identity' ? id('stable') : mode === 'version' ? { ...id('beta'), version: 'wrong' } : id('beta') });
      if (mode === 'catalogRead') h.read = () => Promise.reject(new Error('SECRET'));
      return { sha256: mode === 'receipt' ? pins.stable.sha256 : hash, was: mode === 'was' ? 'unknown' : 'on' };
    };
    h.service = async () => {
      if (mode === 'serviceRead') throw new Error('SECRET');
      return mode === 'service' ? 'off' : mode === 'unknown' ? undefined : mode === 'object' ? { state: 'on' } : 'on';
    };
    assert.equal(await h.flow.apply(), false); assert.ok(h.last.error.includes('结果未确认'));
    assert.equal(h.last.notice, ''); assert.equal(h.last.checkedHash, null);
    assert.equal(h.calls.filter(c => c[0] === 'service').length, 1);
    if (mode === 'catalogRead') assert.equal(h.last.catalog, null);
    else {
      assert.ok(h.last.catalog);
      assert.equal(h.last.catalog.current.channel, mode === 'identity' ? 'stable' : 'beta');
    }
    assert.ok(!JSON.stringify(h.views).includes('SECRET'));
  }
});
test('apply confirmation reentry and synchronous leave cannot write', async () => {
  for (const mode of ['invalidate', 'destroy', 'inactive', 'reentry']) {
    const h = await ready(); let reentry;
    h.confirm = () => {
      if (mode === 'inactive') h.active = () => false;
      else if (mode === 'reentry') { reentry = h.flow.apply(); return false; }
      else h.flow[mode]();
      return true;
    };
    assert.equal(await h.flow.apply(), false); if (reentry) assert.equal(await reentry, false);
    assert.ok(!h.calls.some(c => c[0] === 'apply'));
  }
});
test('apply asynchronous navigation/destroy suppresses late confirmation, reconciliation and success', async () => {
  for (const stage of ['preflight', 'write', 'catalog', 'service']) {
    for (const exit of ['invalidate', 'destroy', 'inactive']) {
      const h = await ready(), d = deferred(), reached = deferred();
      const pending = () => { reached.resolve(); return d.promise; };
      if (stage === 'preflight') h.read = pending;
      h.apply = hash => {
        h.next = catalog({ current: id('beta') });
        if (stage === 'catalog') h.read = pending;
        if (stage === 'service') h.service = pending;
        return stage === 'write' ? pending() : { sha256: hash, was: 'on' };
      };
      const p = h.flow.apply(); await reached.promise;
      if (exit === 'inactive') h.active = () => false; else h.flow[exit]();
      const calls = h.calls.length, views = h.views.length;
      d.resolve(stage === 'write' ? { sha256: pins.beta.sha256, was: 'on' } : stage === 'service' ? 'on' : catalog({ current: id('beta') }));
      assert.equal(await p, false); assert.equal(h.calls.length, calls);
      if (exit === 'destroy') assert.equal(h.views.length, views);
      assert.notEqual(h.last.notice, '核心切换成功。');
    }
  }
});

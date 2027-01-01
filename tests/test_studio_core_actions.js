'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');
const read = name => fs.readFileSync(path.join(__dirname, '../src/webui/' + name + '.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../test-module-src/webroot/index.html'), 'utf8').match(/<section id="core-management-panel"[\s\S]*?<\/section>/)[0];
const pins = { stable: { version: '1.0', sha256: 'a'.repeat(64), tarSize: 1 }, beta: { version: '3.0', sha256: 'b'.repeat(64), tarSize: 2 }, builtin: { version: '2.0', sha256: 'c'.repeat(64) } };
const id = channel => ({ channel, version: pins[channel].version, sha256: pins[channel].sha256 });
const catalog = patch => ({ current: id('builtin'), candidate: { ...id('beta'), relation: 'upgrade' }, previous: id('stable'), saved: id('builtin'), available: [], checkable: true, ...patch });
const tick = () => new Promise(r => setTimeout(r, 5));
function fixture({ missing, applied } = {}) {
  const window = new Window(), doc = window.document, calls = [];
  doc.body.innerHTML = html;
  for (const name of ['core-workflow', 'service-state', 'core-actions']) window.eval(read(name));
  const el = name => doc.getElementById('core-' + name), panel = doc.getElementById('core-management-panel');
  let next = catalog(), readHook, applyHook, checkHook;
  const bridge = {
    readCoreCatalog() { calls.push('read'); return readHook ? readHook() : next; },
    prepareCore(s) { calls.push('prepare:' + s); return { source: s, version: next.candidate.version }; },
    checkCore() { calls.push('check'); return checkHook ? checkHook() : { mode: 'built', channel: 'beta', version: '3.0' }; },
    applyCore(hash) { calls.push('apply'); if (applyHook) return applyHook(hash); next = catalog({ current: id('beta'), candidate: null, checkable: false }); return { sha256: hash, was: 'on' }; },
    read(key) { calls.push(key); return { service: 'on', status: 'running', elapsedMs: 0, selectedComplete: true, fallbackEmpty: false, source: 'complete', providerCount: 0, panelPort: 0, hasSecret: false }; }
  };
  const options = { bridge, pins, confirm: text => { calls.push('confirm'); assert.ok(text.includes(pins.beta.sha256)); return true; }, onApplied: applied || (() => calls.push('notified')) };
  if (missing === 'node') el('check').remove();
  if (missing === 'dependency') window.StudioServiceState = undefined;
  const controller = window.StudioCoreActions.mount(doc, options);
  return { window, doc, el, panel, calls, bridge, options, controller,
    set next(v) { next = v; }, set read(v) { readHook = v; }, set apply(v) { applyHook = v; }, set check(v) { checkHook = v; },
    async enter() { panel.hidden = false; panel.dispatchEvent(new window.Event('studio:enter')); await tick(); },
    async click(name) { el(name).click(); await tick(); },
    async close() { if (controller) controller.destroy(); await window.happyDOM.close(); } };
}
test('real section mounts lazily once; classic API and controller frozen; missing dependencies remain hidden', async () => {
  const h = fixture();
  assert.deepEqual(h.calls, []); assert.ok(Object.isFrozen(h.controller));
  assert.deepEqual(Object.keys(h.controller), ['destroy']);
  const api = h.window.StudioCoreActions; h.window.eval(read('core-actions'));
  assert.equal(h.window.StudioCoreActions, api); assert.ok(Object.isFrozen(api));
  assert.equal(api.mount(h.doc, h.options), h.controller);
  await h.enter(); assert.deepEqual(h.calls, ['read']); assert.equal(h.el('apply').disabled, true);
  assert.ok(h.el('candidate').textContent.includes('测试版 3.0（升级）'));
  assert.equal(h.el('candidate-hash').textContent, pins.beta.sha256);
  await h.close();
  for (const missing of ['node', 'dependency']) { const f = fixture({ missing }); assert.equal(f.controller, null); assert.equal(f.el('actions').hidden, true); assert.deepEqual(f.calls, []); await f.close(); }
});
test('prepare → check → confirmation → apply → independent fresh service read; only explicit reads', async () => {
  const h = fixture(); await h.enter(); h.el('source').value = 'beta';
  await h.click('stage'); assert.match(h.el('feedback').textContent, /准备成功/);
  await h.click('check'); assert.equal(h.el('apply').disabled, false);
  await h.click('apply');
  assert.deepEqual(h.calls, ['read', 'prepare:beta', 'read', 'check', 'read', 'read', 'confirm', 'apply', 'notified', 'read', 'service.status']);
  assert.match(h.el('feedback').textContent, /切换成功/); assert.equal(h.el('apply').disabled, true);
  await h.close();
});
test('no catalog clears old values; unavailable local sources disabled; unknown/missing explicit', async () => {
  const h = fixture(); h.next = catalog({ saved: id('stable'), previous: { channel: 'unknown' }, current: null, candidate: null, checkable: false });
  await h.enter();
  assert.equal(h.el('current').textContent, '缺失'); assert.equal(h.el('candidate').textContent, '缺失');
  for (const name of ['builtin', 'previous']) assert.equal(h.el('source').querySelector('[value="' + name + '"]').disabled, true);
  assert.equal(h.el('check').disabled, true); h.read = () => { throw Error('SECRET /private/path'); };
  await h.click('refresh'); assert.equal(h.el('candidate-hash').textContent, '尚未读取');
  for (const name of ['source', 'stage', 'check', 'apply']) assert.equal(h.el(name).disabled, true);
  assert.equal(h.el('refresh').disabled, false); assert.ok(!h.el('actions').textContent.includes('SECRET'));
  await h.close();
});
test('changing source revokes credential and performs only read', async () => {
  const h = fixture(); await h.enter(); await h.click('check'); h.calls.length = 0;
  h.el('source').value = 'stable'; h.el('source').dispatchEvent(new h.window.Event('change'));
  assert.equal(h.el('apply').disabled, true); await tick(); assert.deepEqual(h.calls, ['read']); await h.close();
});
for (const exit of ['hidden', 'inert', 'ancestor', 'batch', 'document', 'destroy']) test('late receipts cannot revive after ' + exit, async () => {
  const h = fixture(); await h.enter(); await h.click('check');
  let resolve; h.read = () => new Promise(r => { resolve = r; });
  h.el('refresh').click();
  if (exit === 'destroy') h.controller.destroy();
  else if (exit === 'document') { Object.defineProperty(h.doc, 'hidden', { value: true, configurable: true }); h.doc.dispatchEvent(new h.window.Event('visibilitychange')); }
  else if (exit === 'inert') h.panel.inert = true;
  else if (exit === 'ancestor') h.doc.body.hidden = true;
  else { h.panel.hidden = true; if (exit === 'batch') h.panel.hidden = false; }
  // Synchronous action must drain pending navigation records, not trust old DOM.
  h.el('apply').dispatchEvent(new h.window.Event('click')); await tick();
  assert.equal(h.el('apply').disabled, true); assert.equal(h.el('candidate-hash').textContent, '尚未读取');
  resolve(catalog()); await tick(); assert.equal(h.el('candidate-hash').textContent, '尚未读取');
  assert.ok(!h.calls.includes('apply'));
  if (exit !== 'destroy') {
    h.panel.hidden = false; h.panel.inert = false; h.doc.body.hidden = false;
    if (exit === 'document') Object.defineProperty(h.doc, 'hidden', { value: false, configurable: true });
    h.read = null; await h.enter(); await h.click('refresh'); assert.equal(h.el('check').disabled, false);
  } else { assert.equal(h.el('actions').hidden, true); }
  await h.close();
});
test('notification exactly once on actual apply, including sync errors; exceptions sanitized and callback isolated', async () => {
  for (const mode of ['sync', 'reject', 'callback']) {
    let notified = 0;
    const h = fixture({ applied() { notified++; if (mode === 'callback') throw Error('SECRET'); } });
    await h.enter(); await h.click('check');
    if (mode !== 'callback') h.apply = () => { if (mode === 'sync') throw Error('SECRET'); return Promise.reject(Error('SECRET')); };
    await h.click('apply'); assert.equal(notified, 1); assert.ok(!h.el('actions').textContent.includes('SECRET'));
    assert.match(h.el('feedback').textContent, mode === 'callback' ? /切换成功/ : /结果未确认/);
    await h.click('apply'); assert.equal(notified, 1); await h.close();
  }
});
function setBackground(h, hidden) {
  Object.defineProperty(h.doc, 'hidden', { value: hidden, configurable: true });
  h.doc.dispatchEvent(new h.window.Event('visibilitychange'));
}
for (const mode of ['document', 'batch', 'ancestor']) {
  for (const timing of ['idle', 'settled-hidden', 'settled-visible']) {
    test('manual-only recovery without enter: ' + mode + ', ' + timing, async () => {
      const h = fixture(); await h.enter(); await h.click('check');
      assert.equal(h.el('apply').disabled, false);
      let resolve;
      if (timing !== 'idle') {
        h.read = () => new Promise(r => { resolve = r; });
        h.el('refresh').click();
        assert.equal(h.el('refresh').disabled, true);
      }
      const calls = h.calls.slice();
      const hide = value => {
        if (mode === 'document') setBackground(h, value);
        else if (mode === 'ancestor') h.doc.body.hidden = value;
        else h.panel.hidden = value;
      };
      hide(true);
      if (timing === 'settled-hidden') {
        await tick(); resolve(catalog()); await tick();
        assert.equal(h.el('refresh').disabled, true);
      }
      // In batch mode idle/settled-visible deliberately hide and show in one
      // mutation batch, with no studio:enter or manual lifecycle simulation.
      hide(false); await tick();
      assert.equal(h.el('candidate-hash').textContent, '尚未读取');
      for (const name of ['source', 'stage', 'check', 'apply']) assert.equal(h.el(name).disabled, true);
      if (timing === 'settled-visible') {
        assert.equal(h.el('refresh').disabled, true);
        await h.click('refresh'); assert.deepEqual(h.calls, calls);
        resolve(catalog()); await tick();
      }
      assert.equal(h.el('refresh').disabled, false);
      assert.deepEqual(h.calls, calls); // Restoring visibility never reads.
      h.el('apply').dispatchEvent(new h.window.Event('click'));
      assert.deepEqual(h.calls, calls);
      h.read = null;
      await h.click('refresh');
      assert.deepEqual(h.calls, [...calls, 'read']);
      assert.equal(h.el('candidate-hash').textContent, pins.beta.sha256);
      assert.equal(h.el('check').disabled, false);
      assert.equal(h.el('apply').disabled, true); // Old credential stays dead.
      await h.close();
    });
  }
}
test('source option wording matches network notice; harmless visibility/feedback mutations keep valid catalog', async () => {
  const h = fixture(); await h.enter(); await h.click('check');
  const expected = ['下载稳定版：1.0', '下载测试版：3.0', '使用内置快照：2.0', '使用上一版本：1.0'];
  assert.deepEqual(Array.from(h.el('source').options, o => o.textContent), expected);
  const calls = h.calls.slice();
  setBackground(h, false);
  h.el('feedback').hidden = true; h.el('feedback').hidden = false;
  await tick();
  assert.deepEqual(h.calls, calls);
  assert.equal(h.el('apply').disabled, false);
  assert.equal(h.el('candidate-hash').textContent, pins.beta.sha256);
  h.next = catalog({ previous: null, saved: null }); await h.click('refresh');
  assert.equal(h.el('source').querySelector('[value="builtin"]').textContent, '使用内置快照：不可用');
  assert.equal(h.el('source').querySelector('[value="previous"]').textContent, '使用上一版本：不可用');
  await h.close();
});

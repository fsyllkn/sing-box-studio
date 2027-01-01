// Explicit, DOM-free core workflow. Applies only with a consumed check credential.
(function (global) {
  'use strict';
  if (global.StudioCoreWorkflow) return;
  const channels = ['stable', 'beta', 'builtin'];
  function create({ bridge, pins, active, render, confirm, readService }) {
    let generation = 0, dead = false, locked = false, probing = false, rendering = false;
    let catalog = null, checkedHash = null, notice = '', error = '';
    function clear() { catalog = null; checkedHash = null; notice = ''; error = ''; }
    // active is caller code: it can synchronously invalidate this instance.
    function valid(token) {
      if (dead || token !== generation || probing) return false;
      let yes = false;
      probing = true;
      try { yes = active() === true; } catch (_) { /* fail closed */ }
      finally { probing = false; }
      if (!yes && token === generation && !dead) { generation++; clear(); }
      return yes && !dead && token === generation;
    }
    function publish(token) {
      if (rendering || !valid(token)) return;
      rendering = true;
      try {
        render(Object.freeze({ catalog: catalog, busy: locked, checkedHash: checkedHash,
          notice: notice, error: error }));
      } finally { rendering = false; }
    }
    function trusted(id) {
      return !!id && channels.includes(id.channel) &&
        id.version === pins[id.channel].version && id.sha256 === pins[id.channel].sha256;
    }
    function same(a, b) {
      return !!a && !!b && a.channel === b.channel && a.version === b.version && a.sha256 === b.sha256;
    }
    function checkable(value) {
      return !!value && value.checkable === true && trusted(value.current) && trusted(value.candidate) &&
        value.current.sha256 !== value.candidate.sha256;
    }
    // Keep the physical single-flight lock until even an invalidated bridge
    // request settles. A navigation invalidation never cancels a real write.
    async function run(work) {
      const token = generation;
      if (locked || !valid(token)) return false;
      locked = true;
      checkedHash = null; notice = ''; error = '';
      try {
        publish(token);
        if (!valid(token)) return false;
        return await work(token);
      } finally {
        locked = false;
        // Also publish unlocked state after invalidation, but never stale data.
        publish(generation);
      }
    }
    async function read(token) {
      if (!valid(token)) return null;
      const pending = bridge.readCoreCatalog();
      const afterCall = valid(token);
      const value = await pending;
      if (!valid(token) || !afterCall) return null;
      return value;
    }
    function refresh() {
      return run(async token => {
        try {
          const value = await read(token);
          if (!valid(token)) return false;
          catalog = value;
          return true;
        } catch (_) {
          if (valid(token)) { catalog = null; error = '核心目录读取失败，请刷新重试。'; }
          return false;
        }
      });
    }
    function prepare(source) {
      const token = generation;
      if (locked || !valid(token) || !catalog || typeof source !== 'string' ||
          !['stable', 'beta', 'builtin', 'previous'].includes(source)) return Promise.resolve(false);
      let target;
      if (source === 'previous') target = catalog.previous;
      else if (source === 'builtin') target = catalog.saved;
      else target = { channel: source, version: pins[source].version, sha256: pins[source].sha256 };
      if (!trusted(target) || (source === 'builtin' && target.channel !== 'builtin')) return Promise.resolve(false);
      return run(async epoch => {
        let receipt = null, uncertain = false;
        try {
          if (!valid(epoch)) return false;
          const pending = bridge.prepareCore(source);
          const afterCall = valid(epoch);
          receipt = await pending;
          if (!valid(epoch) || !afterCall) return false;
        } catch (failure) {
          if (!valid(epoch)) return false;
          uncertain = !!failure && failure.code === 'core.prepare.uncertain';
          if (!uncertain) { error = '核心候选准备未执行或失败，请刷新确认。'; return false; }
        }
        try {
          const value = await read(epoch);
          if (!valid(epoch)) return false;
          catalog = value;
          if (!uncertain && receipt && receipt.source === source && receipt.version === target.version &&
              value && same(value.candidate, target)) {
            notice = '核心候选准备成功。'; return true;
          }
          error = '核心候选准备结果无法确认，请刷新确认。';
        } catch (_) {
          if (valid(epoch)) { catalog = null; error = '核心目录复核失败，请刷新重试。'; }
        }
        return false;
      });
    }
    function check() {
      const token = generation;
      if (locked || !valid(token) || !checkable(catalog)) return Promise.resolve(false);
      const before = catalog;
      return run(async epoch => {
        try {
          if (!valid(epoch)) return false;
          const pending = bridge.checkCore(before.candidate.sha256);
          const afterCall = valid(epoch);
          const receipt = await pending;
          if (!valid(epoch) || !afterCall) return false;
          if (!receipt || !['built', 'complete'].includes(receipt.mode) ||
              receipt.channel !== before.candidate.channel || receipt.version !== before.candidate.version) {
            error = '核心候选检查回执不匹配，请刷新重试。'; return false;
          }
          let value;
          try { value = await read(epoch); }
          catch (_) {
            if (valid(epoch)) { catalog = null; error = '核心目录复核失败，请刷新重试。'; }
            return false;
          }
          if (!valid(epoch)) return false;
          catalog = value;
          if (checkable(value) && same(value.current, before.current) && same(value.candidate, before.candidate)) {
            checkedHash = before.candidate.sha256; notice = '核心候选检查通过。'; return true;
          }
          error = '核心身份已变化，请重新检查。';
        } catch (_) {
          if (valid(epoch)) error = '核心候选检查失败，请刷新重试。';
        }
        return false;
      });
    }
    function apply() {
      const token = generation;
      if (arguments.length || locked || !valid(token) || !checkable(catalog) ||
          checkedHash !== catalog.candidate.sha256 || typeof confirm !== 'function' ||
          typeof readService !== 'function' || !bridge || typeof bridge.applyCore !== 'function') return Promise.resolve(false);
      const before = { current: { ...catalog.current }, candidate: { ...catalog.candidate } };
      const hash = before.candidate.sha256;
      return run(async epoch => {
        const unknown = '核心切换结果未确认，请重新读取目录和服务状态，并重新检查。';
        let value;
        try { value = await read(epoch); }
        catch (_) {
          if (valid(epoch)) { catalog = null; error = '核心目录读取失败，请重新读取并重新检查。'; }
          return false;
        }
        if (!valid(epoch)) return false;
        catalog = value;
        if (!checkable(value) || !same(value.current, before.current) || !same(value.candidate, before.candidate)) {
          error = '核心身份已变化，请重新读取并重新检查。'; return false;
        }
        let accepted = false;
        try {
          accepted = confirm('确认将核心从 ' + before.current.version + ' 切换至 ' + before.candidate.version +
            '？\n目标 SHA256：' + hash + '\n运行服务会短暂停止，可能中断网络；只检查已保存配置。') === true;
        } catch (_) { /* caller errors are never displayed */ }
        if (!valid(epoch)) return false;
        if (!accepted) { notice = '已取消核心切换，请重新检查。'; return false; }
        let receipt = null;
        try {
          if (!valid(epoch) || !locked) return false;
          const pending = bridge.applyCore(hash);
          const afterCall = valid(epoch);
          receipt = await pending;
          if (!valid(epoch) || !afterCall) return false;
        } catch (failure) {
          if (!valid(epoch)) return false;
          if (failure && ['version.blocked', 'bridge.invalid', 'bridge.unavailable'].includes(failure.code)) {
            error = '核心切换执行前被拒绝，请重新读取并重新检查。'; return false;
          }
        }
        // Independent read-only checks: a catalog failure must not skip service.
        let latest = null, service;
        try { latest = await read(epoch); }
        catch (_) { /* clear the old directory below */ }
        if (!valid(epoch)) return false;
        catalog = latest;
        try {
          if (!valid(epoch)) return false;
          const pending = readService();
          const afterCall = valid(epoch);
          const state = await pending;
          if (!valid(epoch) || !afterCall) return false;
          if (state === 'on' || state === 'off') service = state;
        } catch (_) { /* unknown service state */ }
        if (!valid(epoch)) return false;
        if (receipt && receipt.sha256 === hash && (receipt.was === 'on' || receipt.was === 'off') &&
            latest && same(latest.current, before.candidate) && service === receipt.was) {
          notice = '核心切换成功。'; return true;
        }
        error = unknown;
        return false;
      });
    }
    function invalidate() {
      if (dead) return;
      generation++; clear(); publish(generation);
    }
    function destroy() { if (!dead) { dead = true; generation++; clear(); } }
    return Object.freeze({ refresh: refresh, prepare: prepare, check: check, apply: apply, invalidate: invalidate, destroy: destroy });
  }
  global.StudioCoreWorkflow = Object.freeze({ create: create });
})(typeof window !== 'undefined' ? window : globalThis);

// Read-only core identity view. Never executes a core or writes settings.
(function (global) {
  'use strict';
  if (global.StudioCoreView) return;
  const FAILURE = '核心身份读取失败，请刷新重试。';
  const instances = new WeakMap();
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const keys = (value, expected) => object(value) && Object.keys(value).sort().join(',') === expected.slice().sort().join(',');
  const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const version = value => typeof value === 'string' && value.length > 0 && !/\s/u.test(value);
  function parse(data) {
    const invalid = () => { throw new Error(FAILURE); };
    if (!keys(data, ['builtin', 'current']) || !keys(data.builtin, ['version', 'sha256']) ||
        !version(data.builtin.version) || !hash(data.builtin.sha256) || !object(data.current)) invalid();
    const b = data.builtin, c = data.current;
    let current;
    if (c.state === 'missing' && keys(c, ['state'])) current = '未安装';
    else if (c.state === 'unknown' && keys(c, ['state', 'sha256']) && hash(c.sha256) && c.sha256 !== b.sha256) current = '未知版本';
    else if (c.state === 'builtin' && keys(c, ['state', 'version', 'sha256']) &&
        c.version === b.version && c.sha256 === b.sha256) current = '已识别内置版本：' + b.version;
    else invalid();
    return Object.freeze({current, builtin: b.version});
  }
  function create(options) {
    const {panel, current, builtin, hint, refresh, document: doc, read} = options;
    const Observer = options.MutationObserver || global.MutationObserver;
    let destroyed = false, generation = 0, pending = null;
    function active() {
      if (destroyed || doc.hidden) return false;
      for (let el = panel; el; el = el.parentElement) if (el.hidden || el.inert) return false;
      return true;
    }
    function clear(text) {
      current.textContent = text;
      builtin.textContent = '尚未读取';
      hint.textContent = '';
      hint.hidden = true;
    }
    function invalidate() {
      if (destroyed) return;
      generation++;
      clear('未确认，请刷新。');
    }
    function observed(records) {
      if (destroyed) return;
      // Catch a hide/unhide in one mutation batch as well as a lasting hide.
      if (records.some(record => (record.target === panel || record.target.contains(panel)) &&
          (!active() || record.oldValue === null))) invalidate();
    }
    const observer = new Observer(observed);
    observer.observe(doc.documentElement, {subtree:true, attributes:true, attributeFilter:['hidden', 'inert'], attributeOldValue:true});
    function visibility() { if (!active()) invalidate(); }
    function request() {
      // Navigation mutations preceding this entry belong to the previous view.
      // Consume them before capturing the new request generation.
      observed(observer.takeRecords());
      if (!active()) return Promise.resolve();
      if (pending) return pending;
      const token = generation;
      clear('正在读取…');
      refresh.disabled = true;
      pending = Promise.resolve().then(() => {
        observed(observer.takeRecords());
        if (!active() || token !== generation) return;
        return read('core.status');
      }).then(data => {
        observed(observer.takeRecords());
        if (!active() || token !== generation) return;
        const view = parse(data);
        current.textContent = view.current;
        builtin.textContent = view.builtin;
      }).catch(() => {
        observed(observer.takeRecords());
        if (!active() || token !== generation) return;
        clear('未确认');
        hint.textContent = FAILURE;
        hint.hidden = false;
      }).finally(() => {
        pending = null;
        if (!destroyed) refresh.disabled = false;
      });
      return pending;
    }
    clear('尚未读取');
    panel.addEventListener('studio:enter', request);
    refresh.addEventListener('click', request);
    doc.addEventListener('visibilitychange', visibility);
    // For onApplied callbacks: revoke identity without starting another read.
    return Object.freeze({enter:request, refresh:request, invalidate, destroy() {
      if (destroyed) return;
      invalidate();
      destroyed = true;
      observer.disconnect();
      panel.removeEventListener('studio:enter', request);
      refresh.removeEventListener('click', request);
      doc.removeEventListener('visibilitychange', visibility);
    }});
  }
  function mount(doc, read) {
    const panel = doc.getElementById('core-management-panel');
    if (!panel) return null;
    if (instances.has(panel)) return instances.get(panel);
    const controller = create({panel, document:doc, read,
      current:doc.getElementById('core-identity-current'), builtin:doc.getElementById('core-identity-builtin'),
      hint:doc.getElementById('core-identity-hint'), refresh:doc.getElementById('core-identity-refresh')});
    instances.set(panel, controller);
    return controller;
  }
  global.StudioCoreView = Object.freeze({parse, create, mount});
})(window);

// Classic, lazy DOM adapter. All core operations belong to CoreWorkflow.
(function (global) {
  'use strict';
  if (global.StudioCoreActions) return;
  const instances = new WeakMap();
  const channels = ['stable', 'beta', 'builtin'];
  const names = { stable: '稳定版', beta: '测试版', builtin: '内置版', previous: '上一版本' };
  const sources = { stable: '下载稳定版', beta: '下载测试版', builtin: '使用内置快照', previous: '使用上一版本' };
  const relations = { upgrade: '升级', downgrade: '降级', same: '相同版本', unknown: '关系未知' };
  function mount(doc, options = {}) {
    const panel = doc.getElementById('core-management-panel');
    if (!panel) return null;
    if (instances.has(panel)) return instances.get(panel);
    const el = id => doc.getElementById('core-' + id);
    const area = el('actions'), select = el('source'), refresh = el('refresh');
    const stage = el('stage'), check = el('check'), apply = el('apply');
    const current = el('current'), candidate = el('candidate'), hash = el('candidate-hash'), feedback = el('feedback');
    const { bridge, pins, confirm, onApplied } = options;
    if (!area || !select || !refresh || !stage || !check || !apply || !current || !candidate || !hash || !feedback ||
        !global.StudioCoreWorkflow || typeof global.StudioCoreWorkflow.create !== 'function' ||
        !global.StudioServiceState || typeof global.StudioServiceState.readFresh !== 'function' ||
        typeof global.MutationObserver !== 'function' || typeof confirm !== 'function' ||
        !bridge || !['read', 'readCoreCatalog', 'prepareCore', 'checkCore', 'applyCore'].every(k => typeof bridge[k] === 'function') ||
        !pins || !channels.every(k => pins[k] && typeof pins[k].version === 'string' && /^[a-f0-9]{64}$/.test(pins[k].sha256))) return null;
    const opts = ['stable', 'beta', 'builtin', 'previous'].map(k => Array.from(select.options).find(o => o.value === k));
    if (opts.some(o => !o)) return null;
    let dead = false, invalidating = false, pending = 0, flow, observer;
    let state = { catalog: null, busy: false, checkedHash: null, notice: '', error: '' };
    function visible() {
      if (dead || doc.hidden) return false;
      for (let node = area; node; node = node.parentElement) if (node.hidden || node.inert) return false;
      return true;
    }
    const trusted = value => !!value && channels.includes(value.channel) &&
      value.version === pins[value.channel].version && value.sha256 === pins[value.channel].sha256;
    function identity(value) { return !value ? '缺失' : trusted(value) ? names[value.channel] + ' ' + value.version : '未知版本'; }
    function paint(value) {
      state = value;
      const c = value.catalog, enabled = visible() && !value.busy;
      current.textContent = c ? identity(c.current) : '未确认，请刷新。';
      candidate.textContent = c ? identity(c.candidate) + (c.candidate ? '（' + (relations[c.candidate.relation] || '关系未知') + '）' : '') : '未确认，请刷新。';
      hash.textContent = c && c.candidate && /^[a-f0-9]{64}$/.test(c.candidate.sha256) ? c.candidate.sha256 : c ? '缺失' : '尚未读取';
      opts.forEach(o => {
        const k = o.value;
        const target = !c ? null : k === 'previous' ? c.previous : k === 'builtin' ? c.saved : pins[k];
        const allowed = !!c && (k === 'stable' || k === 'beta' || (trusted(target) && (k !== 'builtin' || target.channel === 'builtin')));
        o.textContent = sources[k] + '：' + (allowed ? target.version : '不可用');
        o.disabled = !enabled || !allowed;
      });
      refresh.disabled = !enabled;
      select.disabled = !enabled || !c;
      stage.disabled = !enabled || !c || !opts.some(o => o.value === select.value && !o.disabled);
      check.disabled = !enabled || !c || c.checkable !== true;
      apply.disabled = check.disabled || !c.candidate || !value.checkedHash || value.checkedHash !== c.candidate.sha256;
      feedback.textContent = value.error || value.notice || '';
      feedback.className = value.error ? 'notice error' : 'notice';
      feedback.hidden = !feedback.textContent;
    }
    function invalidate() {
      if (dead || invalidating) return;
      invalidating = true;
      paint({ catalog: null, busy: pending > 0, checkedHash: null, notice: '', error: '' });
      // Hidden views must disable even the refresh button immediately.
      [refresh, select, stage, check, apply].forEach(node => { node.disabled = true; });
      try { flow.invalidate(); } finally { invalidating = false; }
    }
    function recover() {
      if (dead || invalidating || !visible()) return;
      // A hidden workflow does not publish its unlock. Track the lifetime of
      // explicit workflow calls independently; never recover an old catalog.
      if (!state.catalog) paint({ ...state, busy: pending > 0 });
    }
    function observed(records) {
      const relevant = records.filter(r => r.target === area || r.target.contains(area));
      const changed = relevant.some(r => !visible() || r.oldValue === null);
      if (changed) invalidate();
      if (relevant.length) recover();
      return changed;
    }
    function active() {
      if (dead || invalidating) return false;
      const changed = observer && observed(observer.takeRecords());
      if (!visible()) { invalidate(); return false; }
      return !changed;
    }
    const wrapped = {
      readCoreCatalog: () => bridge.readCoreCatalog(), prepareCore: s => bridge.prepareCore(s),
      checkCore: h => bridge.checkCore(h),
      async applyCore(h) {
        try { return await bridge.applyCore(h); }
        finally { try { if (typeof onApplied === 'function') onApplied(); } catch (_) { /* caller notification is isolated */ } }
      }
    };
    flow = global.StudioCoreWorkflow.create({ bridge: wrapped, pins, active,
      render: value => { if (active()) paint(value); }, confirm,
      readService: async () => { const value = await global.StudioServiceState.readFresh(bridge); return value && value.service; } });
    observer = new global.MutationObserver(observed);
    // Reveal before observing: our own initialization is not navigation.
    area.hidden = false;
    observer.observe(doc.documentElement, { subtree: true, attributes: true, attributeFilter: ['hidden', 'inert'], attributeOldValue: true });
    paint(state);
    async function run(work) {
      pending++;
      try { return await work(); }
      finally { pending--; recover(); }
    }
    function request() {
      observed(observer.takeRecords());
      if (active()) return run(() => flow.refresh());
    }
    function action(button, work) { return () => { if (active() && !button.disabled) return work(); }; }
    const prepareClick = action(stage, () => run(() => flow.prepare(select.value)));
    const checkClick = action(check, () => run(() => flow.check()));
    const applyClick = action(apply, () => run(() => flow.apply()));
    const refreshClick = action(refresh, request);
    function change() {
      if (!active() || select.disabled) return;
      if (state.checkedHash) { flow.invalidate(); run(() => flow.refresh()); }
      else paint(state);
    }
    function visibility() { if (!visible()) invalidate(); else recover(); }
    panel.addEventListener('studio:enter', request);
    refresh.addEventListener('click', refreshClick);
    stage.addEventListener('click', prepareClick);
    check.addEventListener('click', checkClick);
    apply.addEventListener('click', applyClick);
    select.addEventListener('change', change);
    doc.addEventListener('visibilitychange', visibility);
    const controller = Object.freeze({ destroy() {
      if (dead) return;
      invalidate(); dead = true; flow.destroy(); observer.disconnect();
      panel.removeEventListener('studio:enter', request);
      refresh.removeEventListener('click', refreshClick);
      stage.removeEventListener('click', prepareClick);
      check.removeEventListener('click', checkClick);
      apply.removeEventListener('click', applyClick);
      select.removeEventListener('change', change);
      doc.removeEventListener('visibilitychange', visibility);
      area.hidden = true;
    } });
    instances.set(panel, controller);
    return controller;
  }
  global.StudioCoreActions = Object.freeze({ mount });
})(window);

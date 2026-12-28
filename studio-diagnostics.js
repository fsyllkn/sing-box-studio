  // Studio runtime diagnostics: the collapsed "运行诊断" panel under the
  // groups proxy bar. Nothing is read until the panel is expanded - the
  // first open runs one serial pass over the six allowlisted inspect kinds
  // (connections, rules, ruleProviders, proxyProviders, version, configs),
  // one request at a time so the root bridge never sees overlapping calls.
  // There is no polling and no bulk close: the connections view is a manual
  // snapshot (刷新 re-runs the pass), and closing the panel, leaving the
  // groups page, hiding the page or going busy/dirty drops the generation
  // and clears every section - the DOM keeps none of the connection data.
  // A disconnect only ever happens for one UUID after an explicit second
  // click on that row's own button, and it re-checks the generation, page,
  // blocked/dirty state, open panel and the snapshot itself after the
  // async openApi() hop and right before the delete; a failed disconnect
  // clears the armed confirmation so one stray click never deletes. While
  // a pass runs, the filter controls are disabled; a pass that was
  // invalidated mid-flight (collapse, page switch) finishes quietly and
  // its finally tick resumes a fresh read exactly once - stale results are
  // dropped, nothing is retried in a loop. A missing metadata object or
  // field degrades to placeholders, an empty chain never claims 直连, and
  // a zero or absent memory simply hides the line. All text goes through
  // textContent, nothing is logged or stored, and inspect/disconnect
  // failures only ever show fixed Chinese messages - a raw error message
  // (which may quote bridge JSON) never reaches the page.
  window.createStudioDiagnostics = function (deps) {
    const context = deps.context, openApi = deps.openApi;
    const PAGE = 20;
    const READ_FAIL = '读取失败，请点击刷新重试。';
    const CLOSE_FAIL = '断开失败，请重试。';
    const $ = id => document.getElementById(id);
    const el = (tag, text, cls) => {
      const item = document.createElement(tag);
      if (text != null) item.textContent = text;
      if (cls) item.className = cls;
      return item;
    };
    let gen = 0, busy = false, loaded = false, snapshotAt = 0;
    let conns = null, rules = null, ruleSets = null, provs = null, version = null, configs = null;
    const errors = {};               // section -> last error message
    const view = {query: '', group: '', limit: PAGE};
    const expanded = new Set();      // connection ids whose detail is open
    const state = () => { const ctx = context ? context() : null; return ctx && typeof ctx === 'object' ? ctx : {}; };
    function status(text) { const box = $('diag-status'); if (box) box.textContent = text; }
    const operable = mine => mine === gen && state().visible && !state().blocked && !state().dirty
      && !!$('studio-diag')?.open;  // re-checked after every async hop
    const bodyOf = id => $(id)?.querySelector('.studio-diag-body') || null;

    function invalidate() {  // closed, away, hidden, busy or dirty: nothing stays behind
      conns = rules = ruleSets = provs = version = configs = null;
      errors.connections = errors.rules = errors.ruleProviders = errors.proxyProviders = errors.version = errors.configs = null;
      view.query = ''; view.group = ''; view.limit = PAGE;
      expanded.clear();
      loaded = false;  // the next expansion reads fresh again
      const search = $('diag-search'), select = $('diag-group');
      if (search) search.value = '';
      if (select) select.value = '';
      renderAll();
      gen++;
      status('');
    }
    function setBusy(on) {  // while a pass runs, the filter controls lock
      busy = on;
      const root = $('studio-diag');
      root?.classList.toggle('studio-diag-busy', on);
      const search = $('diag-search'), select = $('diag-group');
      if (search) search.disabled = on;
      if (select) select.disabled = on;
    }
    // ---- plain formatting: every helper degrades instead of throwing ----
    const fmtBytes = n => !Number.isFinite(n) || n < 0 ? '—'
      : n < 1024 ? Math.round(n) + ' B'
      : n < 1048576 ? (n / 1024).toFixed(1) + ' KB'
      : n < 1073741824 ? (n / 1048576).toFixed(2) + ' MB'
      : (n / 1073741824).toFixed(2) + ' GB';
    const fmtDur = ms => !Number.isFinite(ms) || ms < 0 ? '—'
      : ms < 1000 ? Math.round(ms) + ' 毫秒'
      : ms < 60000 ? Math.round(ms / 1000) + ' 秒'
      : ms < 3600000 ? Math.floor(ms / 60000) + ' 分 ' + Math.round(ms % 60000 / 1000) + ' 秒'
      : Math.floor(ms / 3600000) + ' 时 ' + Math.round(ms % 3600000 / 60000) + ' 分';

    function groupNames() {  // the page's own group cards feed the exact filter
      const names = [...document.querySelectorAll('#groups article.studio-group, #builtins article.studio-group')]
        .map(card => card.dataset.tag).filter(tag => typeof tag === 'string' && !!tag);
      // The fixed direct outbound renders no card (see renderBuiltins): the
      // #builtins flag carries its existence instead - added exactly once
      // where its card sat, never invented, never duplicated.
      const builtins = document.getElementById('builtins');
      if (builtins && builtins.dataset.hiddenDirect === '1' && !names.includes('direct'))
        names.splice([...builtins.querySelectorAll('article.studio-group')].length, 0, 'direct');
      return names;
    }
    const metaOf = c => (c && c.metadata && typeof c.metadata === 'object') ? c.metadata : {};  // metadata may be null
    function filtered() {
      if (!conns) return [];
      const query = view.query.trim().toLowerCase();
      return conns.connections.filter(c => {
        if (view.group && !c.chains.includes(view.group)) return false;  // exact tag, never a substring
        if (!query) return true;
        const m = metaOf(c);  // never dereference a null metadata
        const hay = [m.host, m.sniffHost, m.destinationIP, m.sourceIP, c.rule, c.rulePayload, c.chains.join(' ')].join(' ');
        return hay.toLowerCase().includes(query);
      });
    }
    function note(box, text, cls) { box.append(el('small', text, cls || 'studio-diag-note')); }
    function empty(box) { note(box, '暂无数据'); }

    // ---- sections ----
    function renderConnections() {
      const box = bodyOf('diag-connections');
      if (!box) return;
      box.replaceChildren();
      if (errors.connections) { note(box, errors.connections, 'studio-diag-err'); return; }
      if (!conns) { note(box, '展开后读取，点击刷新更新快照。'); return; }
      const list = filtered();
      let header = conns.connections.length + ' 条连接 · ↓' + fmtBytes(conns.downloadTotal)
        + ' ↑' + fmtBytes(conns.uploadTotal);
      if (Number.isFinite(conns.memory) && conns.memory > 0) header += ' · 内存 ' + fmtBytes(conns.memory);
      note(box, header);
      if (!conns.connections.length) { empty(box); return; }
      if (!list.length) { note(box, '没有匹配的连接'); return; }
      const shown = list.slice(0, view.limit);
      for (const c of shown) box.append(connRow(c));
      if (list.length > shown.length) {
        const more = el('button', `显示更多（${shown.length}/${list.length}）`, 'studio-diag-more');
        more.type = 'button';
        more.addEventListener('click', () => { view.limit += PAGE; renderConnections(); });
        box.append(more);
      }
    }
    function connRow(c) {
      const row = el('div', null, 'studio-diag-row' + (expanded.has(c.id) ? ' open' : ''));
      const head = el('button', null, 'studio-diag-rowhead');
      head.type = 'button';
      const m = metaOf(c);  // a null metadata renders placeholders, never throws
      const host = m.sniffHost || m.host || m.destinationIP || '未知目标';
      const chainTail = [...c.chains].reverse().find(name => !!name);
      head.append(el('span', host, 'studio-diag-host'),
        el('span', chainTail || '未知链路', 'studio-diag-chain'),  // an empty chain never claims 直连
        el('span', '↓' + fmtBytes(c.download), 'studio-diag-traffic'));
      head.addEventListener('click', () => {
        if (busy) return;
        if (expanded.has(c.id)) expanded.delete(c.id); else expanded.add(c.id);
        renderConnections();
      });
      row.append(head);
      if (!expanded.has(c.id)) return row;
      const detail = el('dl', null, 'studio-diag-detail');
      const field = (name, value) => {
        const line = el('div', null, null);
        line.append(el('dt', name), el('dd', value));
        detail.append(line);
      };
      field('目标', m.host || '—');
      field('嗅探域名', m.sniffHost || '—');
      field('目标端口', m.destinationPort || '—');
      field('来源', (m.sourceIP || '—') + (m.sourcePort ? ':' + m.sourcePort : ''));
      field('网络 / 协议', (m.network || '—') + ' / ' + (m.type || '—'));
      field('目标 IP', m.destinationIP || '—');
      field('上行 / 下行', fmtBytes(c.upload) + ' / ' + fmtBytes(c.download));
      field('已持续', fmtDur(snapshotAt - Date.parse(c.start)));
      field('规则命中', c.rule + (c.rulePayload ? ': ' + c.rulePayload : ''));
      field('链路', c.chains.slice().reverse().join(' → ') || '—');  // a reversed copy, never the live array
      field('连接 ID', c.id);
      const close = el('button', '断开', 'studio-diag-close');
      close.type = 'button';
      close.addEventListener('click', () => closeConn(c, close));
      detail.append(close);
      row.append(detail);
      return row;
    }
    async function closeConn(conn, button) {
      if (busy) return;
      if (button.dataset.arm !== conn.id) {  // first click only arms this exact UUID
        button.dataset.arm = conn.id;
        button.textContent = '确认断开';
        return;
      }
      const mine = gen, id = conn.id;
      setBusy(true);                       // second click: one UUID, confirmed twice
      button.disabled = true;
      button.textContent = '断开中…';
      try {
        const proxies = await openApi();
        // after the async hop: stale generations, a closed panel, a busy/dirty
        // state or a vanished row all cancel the delete - never a stale close
        if (mine !== gen || !operable(mine) || !conns || !conns.connections.some(c => c.id === id)) {
          status('状态已变化，未断开。');
          renderConnections();
          return;
        }
        await proxies.disconnect(id);
        if (mine !== gen || !operable(mine)) { status('状态已变化，断开结果未确认，请刷新。'); return; }
        status('已断开连接，正在刷新…');
        await reload(mine, proxies);
      } catch (error) {
        // the raw message (bridge JSON, HTTP text) never reaches the page
        if (mine === gen) status(CLOSE_FAIL);
      } finally {
        setBusy(false);
        delete button.dataset.arm;  // a finished or failed close always re-arms from scratch
        button.disabled = false;
        button.textContent = '断开';
        if (mine !== gen) tick();    // invalidated mid-flight: resume once, never loop
      }
    }
    function renderRules() {
      const box = bodyOf('diag-rules');
      if (!box) return;
      box.replaceChildren();
      if (errors.rules) { note(box, errors.rules, 'studio-diag-err'); return; }
      if (!rules) { note(box, '展开后读取。'); return; }
      note(box, rules.rules.length + ' 条规则，显示前 ' + Math.min(50, rules.rules.length) + ' 条');
      if (!rules.rules.length) { empty(box); return; }
      for (const r of rules.rules.slice(0, 50))
        note(box, (r.type + (r.payload ? ': ' + r.payload : '') + ' → ' + (r.proxy || '—')));
    }
    function renderRuleSets() {
      const box = bodyOf('diag-rulesets');
      if (!box) return;
      box.replaceChildren();
      if (errors.ruleProviders) { note(box, errors.ruleProviders, 'studio-diag-err'); return; }
      if (!ruleSets) { note(box, '展开后读取。'); return; }
      const names = Object.keys(ruleSets.providers);
      if (!names.length) { empty(box); return; }
      for (const name of names) {
        const p = ruleSets.providers[name];
        note(box, name + ' · ' + (p.behavior || '—') + ' · ' + p.ruleCount + ' 条规则 · 更新于 ' + (p.updatedAt || '—'));
      }
    }
    function renderProviders() {
      const box = bodyOf('diag-providers');
      if (!box) return;
      box.replaceChildren();
      if (errors.proxyProviders) { note(box, errors.proxyProviders, 'studio-diag-err'); return; }
      if (!provs) { note(box, '展开后读取。'); return; }
      const names = Object.keys(provs.providers);
      if (!names.length) { empty(box); return; }
      for (const name of names) {
        const p = provs.providers[name];
        note(box, name + ' · ' + (p.vehicleType || p.type || '—') + ' · ' + p.nodeCount + ' 个节点 · 更新于 ' + (p.updatedAt || '—'));
      }
    }
    function renderCore() {
      const box = bodyOf('diag-core');
      if (!box) return;
      box.replaceChildren();
      if (errors.version && errors.configs) { note(box, errors.version, 'studio-diag-err'); return; }
      if (version) note(box, '核心版本 ' + version.version + (version.meta ? '（Meta）' : ''));
      else if (errors.version) note(box, errors.version, 'studio-diag-err');
      if (configs) note(box, '运行模式 ' + configs.mode);
      else if (errors.configs) note(box, errors.configs, 'studio-diag-err');
      if (!version && !configs && !errors.version && !errors.configs) note(box, '展开后读取。');
    }
    function renderGroupOptions() {
      const select = $('diag-group');
      if (!select) return;
      const names = groupNames();
      if (!names.includes(view.group)) view.group = '';
      select.replaceChildren();
      const all = el('option', '全部分组');
      all.value = '';
      select.append(all);
      for (const name of names) {
        const option = el('option', name);
        option.value = name;
        select.append(option);
      }
      select.value = view.group;
    }
    function renderAll() {
      renderGroupOptions();
      renderConnections();
      renderRules();
      renderRuleSets();
      renderProviders();
      renderCore();
    }

    // ---- the diagnostics snapshot pass: serial, progressive, fixed errors ----
    async function reload(mine, proxies) {
      const run = async (kind, keep) => {
        try {
          const data = await proxies.inspect(kind);  // one call at a time
          if (mine !== gen || !operable(mine)) return false;
          keep(data);
          return true;
        } catch (error) {
          if (mine !== gen) return false;
          errors[kind] = READ_FAIL;  // fixed text only - the raw message may quote bridge JSON
          return void 0;
        }
      };
      errors.connections = errors.rules = errors.ruleProviders = errors.proxyProviders = errors.version = errors.configs = null;
      let bad = 0;
      for (const [kind, keep] of [
        ['connections', data => { conns = data; snapshotAt = Date.now(); }],
        ['rules', data => { rules = data; }],
        ['ruleProviders', data => { ruleSets = data; }],
        ['proxyProviders', data => { provs = data; }],
        ['version', data => { version = data; }],
        ['configs', data => { configs = data; }]]) {
        const ok = await run(kind, keep);
        if (ok === false) return;   // invalidated mid-pass: drop everything quietly
        if (ok !== true) bad++;
        renderAll();  // progressive: every finished section shows up at once
      }
      loaded = true;
      status(bad ? `诊断已更新（${bad} 项读取失败），点击刷新重试。` : '诊断已更新 ' + new Date().toLocaleTimeString());
    }
    async function load() {
      const mine = gen;
      setBusy(true);
      try {
        const proxies = await openApi();
        if (mine !== gen || !operable(mine)) { status('状态已变化，诊断未读取。'); return; }
        await reload(mine, proxies);
      } catch (error) {
        if (mine === gen) status((error && error.message) || '诊断读取失败');
      } finally {
        setBusy(false);
        if (mine !== gen) tick();  // an invalidation arrived while busy: resume once, never loop
      }
    }

    // ---- the panel chrome: bound once, every handler re-checks state ----
    function bindChrome() {
      const root = $('studio-diag');
      if (!root || root.dataset.diag) return;
      root.dataset.diag = '1';
      const summary = root.querySelector('summary');
      root.addEventListener('toggle', () => tick());           // expanded or collapsed
      summary?.addEventListener('click', () => queueMicrotask(tick));  // engines that queue toggle late
      const search = $('diag-search');
      search?.addEventListener('input', () => {
        if (busy) return;  // the control is disabled while busy; this is a second guard
        view.query = search.value; view.limit = PAGE; renderConnections();
      });
      $('diag-group')?.addEventListener('change', event => {
        if (busy) return;
        view.group = event.target.value; view.limit = PAGE; renderConnections();
      });
      $('diag-refresh')?.addEventListener('click', () => { if (!busy) load(); });
    }
    function tick() {
      bindChrome();
      const root = $('studio-diag');
      if (!root) return;
      const ctx = state();
      if (!ctx.visible || ctx.blocked || ctx.dirty) { invalidate(); return; }
      if (!root.open) { invalidate(); return; }  // collapsed: no data, no requests
      if (!loaded && !busy) load();              // expanded: one serial pass on demand
    }
    return {tick};
  };

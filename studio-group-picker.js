  // Studio runtime node picker: the interaction controller above the compact
  // group cards. It reads the raw proxies dictionary when the groups page
  // becomes visible - auto on the first tick, never on a timer - and leaves
  // the cache behind whenever the page is hidden, blocked or left: the next
  // visible tick reads fresh again (a request that arrives while an
  // operation is busy is queued, never dropped). All of its state stays out
  // of the policy draft: switching is only allowed for a legal member of a
  // running Selector while no groups draft is pending, and every operation
  // re-checks the generation, page, blocked, draft and card again after the
  // async api() hop and right before it sends. Single-node and whole-group
  // delay tests never change the selection; "Policy Studio · 阻断" and the
  // core's "Compatible" fallback are not nodes - they are never counted,
  // tested or selectable, and a Compatible current means the group matched no
  // node and the core falls back to compatible direct (never shown as an
  // unmatched group) - and every non-Selector group (URLTest, ...) is
  // read-only.
  // A failed read drops the stale dictionary. One group is open at a time
  // (a real accordion, aria-expanded kept in sync); failed nodes sort after
  // tested ones, fresh delays recolor every summary and reorder rows, and a
  // group test only records current members. All external text is rendered
  // through textContent only and every dictionary access goes through an
  // own-property check. The UI only updates after the confirmed readback; a
  // switch that was not confirmed tells the user to refresh.
  // The compact summary is split into count / current node / colored delay
  // spans (the delay is never squeezed out on narrow screens), and every
  // node card carries its own protocol chip, a check mark when selected and
  // one right-side delay control: untested it offers 测延迟, a fresh value
  // (its own test or a group batch) shows the colored delay and re-tests on
  // click, and a failure keeps offering a clickable 重试.
  // The title itself is chrome, zashboard's mobile group header in plain
  // DOM: an explicit expand arrow (aria-expanded already drives it), a
  // runtime type chip (Selector 手动 / URLTest 自动 / ...) beside the name
  // and an independent delay preview inside the title - every group gets
  // one colored dot per node in list order with the current node ringed,
  // in a single no-wrap row: the shown dot count fits the measured
  // content width with the remaining-count span's width always reserved
  // (the ringed current node replaces the last dot over the cap), and a
  // box with no measurable layout falls back to the fixed 48-dot cap. A
  // single ResizeObserver repaints just the dots whenever the box itself
  // resizes - the node list, an open search and the panel requests are
  // never touched, and replaced cards are dropped from the observer. The
  // accessible tier-count description counts every member, displayed or
  // not - and the expanded node list carries no delay legend at all. The
  // preview only ever reads already-known data: no
  // request, no timer; switches, single/batch tests and refreshes repaint
  // it through populate(), and no data / a disabled card / zero matches /
  // an invalidated page leave it cleared.
  window.createStudioGroupPicker = function (deps) {
    const context = deps.context, openApi = deps.openApi;
    const BLOCK = 'Policy Studio · 阻断', COMPATIBLE = 'Compatible', PAGE = 20;
    const PREVIEW_DOTS = 48;   // a large group caps at this many dots; the rest is a count
    const PREVIEW_ITEM = 11;   // one dot (8px) plus its 3px gap - the fixed per-node cost
    const TYPE_LABEL = {Selector: '手动', URLTest: '自动', Fallback: '回退', LoadBalance: '负载均衡'};
    const PROTOCOL_SHORT = {shadowsocks: 'SS', shadowsocksr: 'SSR', hysteria: 'HY', hysteria2: 'HY2', wireguard: 'WG'};
    const $ = id => document.getElementById(id);
    const own = (map, key) => !!map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, key);
    const el = (tag, text, cls) => {
      const item = document.createElement(tag);
      if (text != null) item.textContent = text;
      if (cls) item.className = cls;
      return item;
    };
    let dict = null, loadedOnce = false, busy = false, gen = 0;
    let pendingLoad = false, pendingForce = false;  // a reload that arrived while busy
    let openTag = null;                              // real accordion: at most one open group
    const ui = new Map();                            // tag -> {query, sort, limit}
    const viewOf = tag => {
      let view = ui.get(tag);
      if (!view) { view = {query: '', sort: false, limit: PAGE}; ui.set(tag, view); }
      return view;
    };
    const isOpen = tag => openTag === tag;
    const state = () => { const ctx = context ? context() : null; return ctx && typeof ctx === 'object' ? ctx : {}; };
    function status(text) { const box = $('proxy-status'); if (box) box.textContent = text; }
    async function api() {
      if (typeof openApi !== 'function') throw Error('节点切换组件未就绪，请刷新页面。');
      return openApi();
    }
    function entryOf(tag) { return own(dict, tag) && dict[tag] && typeof dict[tag] === 'object' ? dict[tag] : null; }
    function membersOf(entry) { return Array.isArray(entry.all) ? entry.all.filter(name => typeof name === 'string' && name !== BLOCK && name !== COMPATIBLE) : null; }
    function delayOf(name) {
      const history = entryOf(name)?.history;
      const last = Array.isArray(history) && history.length ? history[history.length - 1] : null;
      // A non-positive delay is no data, never a ranking or display value.
      return last && Number.isFinite(last.delay) && last.delay > 0 ? last.delay : Infinity;
    }
    function testText(name) {  // the single control doubles as the readout
      if (failed.has(name)) return '重试';
      const delay = delayOf(name);
      return Number.isFinite(delay) ? delay + 'ms' : '测延迟';
    }
    function testAria(name) {  // the action the control performs right now
      if (failed.has(name)) return '重试延迟测试';
      return Number.isFinite(delayOf(name)) ? '重新测试延迟' : '测试延迟';
    }
    function paintTest(button, name) {  // offer, colored value or retry - one control
      const cls = metaClass(name);
      button.textContent = testText(name);
      button.className = 'studio-node-test' + (cls ? ' ' + cls : '');
      button.setAttribute('aria-label', testAria(name));
    }
    function metaClass(name) {  // fresh-delay coloring: <=200 / <400 / <800 / >=800
      if (failed.has(name)) return 'fail';
      const delay = delayOf(name);
      return Number.isFinite(delay)
        ? (delay <= 200 ? 'fast' : delay < 400 ? 'mid' : delay < 800 ? 'slow' : 'high') : '';
    }
    function tierOf(name) { return metaClass(name) || 'none'; }  // '' (no fresh delay) is the neutral tier
    function tierCounts(members) {
      const counts = {fast: 0, mid: 0, slow: 0, high: 0, none: 0, fail: 0};
      for (const name of members) counts[tierOf(name)]++;
      return counts;
    }
    let resizeObserver = null;               // one observer serves every preview
    const previewWidths = new WeakMap();     // the box width each preview was last painted at
    const observedPreviews = new Set();
    function watchPreview(preview) {
      if (!preview || typeof ResizeObserver !== 'function' || observedPreviews.has(preview)) return;
      if (!resizeObserver)
        resizeObserver = new ResizeObserver(entries => {
          // A resize repaints just the dots: the node list, an open search
          // and the panel requests are never touched, and a width equal to
          // the one already painted (the probe spans never change the box)
          // is ignored, so the observer can never loop.
          for (const entry of entries) {
            const box = entry.target;
            if (!observedPreviews.has(box) || !box.isConnected) continue;
            const card = box.closest('article.studio-group');
            const data = card ? entryOf(card.dataset.tag) : null;
            const members = data ? membersOf(data) : null;
            if (!members || !members.length || card.dataset.enabled === 'false') continue;  // only with data
            const width = box.clientWidth;  // the same metric renderPreview paints at
            if (width <= 0 || width === previewWidths.get(box)) continue;  // only a real change
            renderPreview(box, data, members);
          }
        });
      for (const stale of observedPreviews) if (!stale.isConnected) {  // replaced cards never leak the observer
        resizeObserver.unobserve(stale);
        observedPreviews.delete(stale);
      }
      observedPreviews.add(preview);
      resizeObserver.observe(preview);
    }
    function renderPreview(preview, entry, members) {
      // The in-title delay preview, zashboard's ProxyPreview in plain DOM.
      // It is a pure function of the cached dictionary - cleared (not
      // faked) whenever there is nothing to show, never a new request.
      preview.replaceChildren();
      preview.removeAttribute('title');
      preview.removeAttribute('aria-label');
      if (!members || !members.length) return;
      const now = typeof entry.now === 'string' ? entry.now : '';
      const counts = tierCounts(members);  // the statistics count every member, displayed or not
      const label = `延迟分布：快 ${counts.fast}、中 ${counts.mid}、慢 ${counts.slow}、高 ${counts.high}、未测 ${counts.none}、失败 ${counts.fail}`;
      preview.title = label;                              // the accessible tier-count description
      preview.setAttribute('aria-label', label);
      // The counter probe shows the widest text it can ever carry (the
      // full member count) and keeps the box non-empty - :empty would hide
      // the preview and a hidden box measures zero - so the reserved
      // counter width and the available box width are read while it is
      // still in place, then the probe leaves again.
      const probe = el('span', '+' + members.length, 'studio-group-rest');
      preview.append(probe);
      const restWidth = Math.ceil(probe.getBoundingClientRect().width);
      const width = preview.clientWidth;
      previewWidths.set(preview, width);   // what a later resize is compared against
      probe.remove();
      // A zero width means no measurable layout (detached card, hidden
      // page, a DOM without layout): the fixed cap keeps the row stable.
      let shown;
      if (width > 0) {
        const content = width - 6;                        // the 3px side padding each
        if (members.length <= PREVIEW_DOTS && content >= members.length * PREVIEW_ITEM - 3) shown = members.slice();
        else shown = members.slice(0, Math.max(0, Math.min(Math.floor((content - restWidth) / PREVIEW_ITEM), PREVIEW_DOTS)));
      } else shown = members.slice(0, PREVIEW_DOTS);
      if (shown.length && members.length > shown.length && now && members.includes(now) && !shown.includes(now))
        shown[shown.length - 1] = now;                    // over the cap the ringed current node never falls off screen
      for (const name of shown) {
        const delay = failed.has(name) ? '延迟测试失败'
          : Number.isFinite(delayOf(name)) ? delayOf(name) + 'ms' : '未测';
        const dot = el('i', null, 'studio-group-dot t-' + tierOf(name) + (name === now ? ' current' : ''));
        dot.title = `${name} · ${delay}`;                // per-node readout: name plus value
        preview.append(dot);
      }
      const rest = members.length - shown.length;
      if (rest > 0) {
        const more = el('span', '+' + rest, 'studio-group-rest');
        more.title = `其余 ${rest} 个节点`;               // the capped remainder rides as a count
        preview.append(more);
      }
    }
    const failed = new Set();  // node tags whose last delay test failed
    function remember(name, ms) {  // cache the fresh delay; defineProperty keeps "__proto__" own
      const entry = entryOf(name);
      if (entry) {
        if (!Array.isArray(entry.history)) entry.history = [];
        entry.history.push({time: Date.now(), delay: ms});
      } else if (dict) Object.defineProperty(dict, name,
        {value: {name, history: [{time: Date.now(), delay: ms}]}, enumerable: true, writable: true, configurable: true});
    }
    const cards = () => [...document.querySelectorAll('#groups article.studio-group, #builtins article.studio-group')];
    const cardOf = tag => cards().find(card => card.dataset.tag === tag) || null;
    const testingButtons = new WeakSet();  // the buttons whose batch run is in flight
    // The single authority on the header 组测速 button's disabled state:
    // the latest valid members, the card's enabled flag and an in-flight
    // run all count - a repaint mid-run or a dictionary dropped by
    // invalidate() can never blindly re-enable it.
    function syncTestButton(card) {
      const testButton = card && card.querySelector('.studio-group-test');
      if (!testButton) return;
      const entry = entryOf(card.dataset.tag);
      const members = entry ? membersOf(entry) : null;
      testButton.disabled = testingButtons.has(testButton)
        || card.dataset.enabled === 'false' || !members || !members.length;
    }
    function populate() { for (const card of cards()) renderCard(card); }
    function renderCard(card) {
      const tag = card.dataset.tag, view = viewOf(tag);
      const entry = entryOf(tag);
      const members = entry ? membersOf(entry) : null;
      const typeChip = card.querySelector('.studio-group-type');
      if (typeChip) {  // the runtime type chip rides beside the name; the summary stays plain
        const type = entry && typeof entry.type === 'string' && card.dataset.enabled !== 'false' ? entry.type : '';
        if (type) { typeChip.textContent = TYPE_LABEL[type] || type; typeChip.title = type; typeChip.hidden = false; }
        else typeChip.hidden = true;
      }
      const preview = card.querySelector('.studio-group-preview');
      if (preview) {
        renderPreview(preview, entry, card.dataset.enabled !== 'false' && members && members.length ? members : null);
        watchPreview(preview);
      }
      const summary = card.querySelector('.studio-group-summary');
      if (summary) {
        // The summary line is split into real elements: the count, the
        // current node and the delay keep their own spans, so a narrow
        // screen truncates the node name but never crowds the colored delay
        // out. The concatenated textContent stays identical to the old
        // single string - the delay keeps the fresh-delay coloring classes.
        const parts = list => { summary.replaceChildren(); summary.append(...list); };
        const span = (cls, text) => el('span', text, cls);
        if (card.dataset.enabled === 'false') parts([span(null, '已停用')]);
        else if (!dict) parts([span(null, '未读取')]);
        else if (!entry) parts([span(null, '运行配置中无此组')]);
        else {
          if (!members) parts([span(null, entry.type || '无节点')]);
          else {
            const now = typeof entry.now === 'string' ? entry.now : '';
            const list = [span('sg-count', members.length + ' 个节点')];
            if (now === BLOCK) list.push(span(null, ' · '), span('sg-now', '已阻断'));  // the placeholder is never a usable current node
            else if (now === COMPATIBLE) list.push(span(null, ' · '), span('sg-now sg-wrap', '无匹配 · 兼容直连（不走代理）'));
            else if (now) {
              list.push(span(null, ' · '), span('sg-now', '当前 ' + now), span(null, ' '));
              if (failed.has(now)) list.push(span('sg-delay fail', '延迟测试失败'));
              else if (Number.isFinite(delayOf(now))) list.push(span('sg-delay ' + metaClass(now), delayOf(now) + 'ms'));
              else list.push(span('sg-delay', '未测'));
            } else list.push(span(null, ' · '), span('sg-now', '未指定当前节点'));
            if (entry.type !== 'Selector') list.push(span(null, ' · '), span('sg-flag', '只读'));
            parts(list);
          }
        }
      }
      const title = card.querySelector('.studio-group-title');
      if (title) title.setAttribute('aria-expanded', String(isOpen(tag)));
      // The header test button lives on collapsed cards too, so its state
      // is settled before the collapsed early-return - through the single
      // sync that also covers an in-flight run.
      syncTestButton(card);
      const holder = card.querySelector('.studio-group-nodes');
      if (!holder) return;
      if (!isOpen(tag)) { holder.hidden = true; holder.replaceChildren(); return; }
      holder.hidden = false;
      holder.replaceChildren();
      if (!dict) { holder.append(el('small', '分组数据未读取，请刷新。', 'studio-node-note')); return; }
      if (!entry) { holder.append(el('small', '运行配置中未找到该分组，不能切换。', 'studio-node-note')); return; }
      if (!members) { holder.append(el('small', '该分组没有可列出的节点，仅查看。', 'studio-node-note')); return; }
      if (!members.length) {
        // A Compatible current is the core's no-match fallback (compatible
        // direct), not an unmatched group: say so instead of hiding it.
        if (entry.now === COMPATIBLE) holder.append(el('small', '该分组没有匹配的节点，核心已按 Compatible 兼容直连（不走代理）。', 'studio-node-note'));
        else holder.append(el('small', '该分组没有可列出的节点，仅查看。', 'studio-node-note'));
        return;
      }
      const isSelector = entry.type === 'Selector' && Array.isArray(entry.all);
      const tools = el('div', null, 'studio-node-tools');
      const count = el('small', null, 'studio-node-count');  // only the filtered subset: the title already carries the total
      const search = el('input', null, 'studio-node-search');
      search.type = 'search'; search.placeholder = '搜索节点'; search.value = view.query;
      const sort = el('button', view.sort ? '默认顺序' : '延迟优先', 'studio-node-sort'); sort.type = 'button';
      const list = el('div', null, 'studio-node-list');
      const more = el('div', null, 'studio-node-more');
      const rank = name => failed.has(name) ? 2 : Number.isFinite(delayOf(name)) ? 0 : 1;  // failed sorts last
      const drawRows = () => {
        // Compile once per draw through the shared filter library: compile
        // returns the match(name) -> bool function itself (cached by query
        // text), so an unchanged query reuses the same matcher and no
        // per-row work is repeated. An empty or whitespace-only query
        // compiles to a match-all, keeping the unfiltered full list.
        const matcher = window.StudioNodeFilter.compile(view.query);
        let names = members.filter(name => matcher(name));
        if (view.sort) names = [...names].sort((a, b) => rank(a) - rank(b) || delayOf(a) - delayOf(b) || a.localeCompare(b));
        const shown = names.slice(0, view.limit);
        count.textContent = view.query.trim() ? `筛选 ${names.length}/${members.length}` : '';  // the filtered count, only while filtering
        list.replaceChildren();
        for (const name of shown) list.append(nodeRow(entry, name, isSelector));
        more.replaceChildren();
        if (names.length > shown.length) {
          const extra = el('button', `显示更多（${shown.length}/${names.length}）`, 'studio-node-morebtn');
          extra.type = 'button';
          extra.addEventListener('click', () => { view.limit += PAGE; drawRows(); });
          more.append(extra);
        }
        if (!names.length) list.append(el('small', '没有匹配的节点', 'studio-node-note'));
      };
      search.addEventListener('input', () => { view.query = search.value; view.limit = PAGE; drawRows(); });
      sort.addEventListener('click', () => {
        view.sort = !view.sort; sort.textContent = view.sort ? '默认顺序' : '延迟优先'; view.limit = PAGE; drawRows();
      });
      tools.append(count, search);
      if (members.length > 1) tools.append(sort);
      drawRows();
      holder.append(tools, list, more);  // no delay legend: the dot titles and the preview label carry the tiers
    }
    function nodeRow(entry, name, isSelector) {
      const current = entry.now === name;
      const row = el('div', null, 'studio-node' + (current ? ' current' : ''));
      row.dataset.name = name;
      // The name sits in its own head row: the selected check mark stays out
      // of the pick button (its label must remain the plain node name).
      const head = el('div', null, 'studio-node-head');
      if (current) head.append(el('span', '✓', 'studio-node-check'));
      let pick;
      if (isSelector) {
        pick = el('button', name, 'studio-node-pick');
        pick.type = 'button'; pick.title = name;
        pick.addEventListener('click', () => switchTo(row, name));
      } else pick = el('span', name, 'studio-node-pick');
      head.append(pick);
      // The single right-side control doubles as the delay readout: untested
      // it offers 测延迟, a fresh value (its own test or a group batch) shows
      // the colored delay and re-tests on click, a failure keeps offering a
      // clickable 重试. The protocol chip may ellipsize; the value never
      // overflows even the narrowest card.
      const test = el('button', null, 'studio-node-test');
      test.type = 'button';
      paintTest(test, name);
      test.addEventListener('click', () => testNode(row, name, test));
      const foot = el('div', null, 'studio-node-foot');
      const type = entryOf(name)?.type;  // the node's own protocol, if the core reports one
      if (typeof type === 'string' && type) {
        // Long protocol names abbreviate (Shadowsocks→SS, Hysteria2→HY2,
        // WireGuard→WG, ...); the full name stays one tap away in the title.
        const chip = el('small', PROTOCOL_SHORT[type.toLowerCase()] || type, 'studio-node-protocol');
        chip.title = type;
        foot.append(chip);
      }
      foot.append(test);
      row.append(head, foot);
      return row;
    }
    const operable = mine => mine === gen && state().visible && !state().blocked && !state().dirty;  // re-checked after the api() hop
    async function switchTo(row, name) {
      if (busy) return;
      const card = row.closest('article.studio-group'), tag = card?.dataset.tag;
      const ctx = state(), entry = tag != null ? entryOf(tag) : null;
      if (ctx.blocked) { status('当前不可切换，请稍后再试。'); return; }
      if (ctx.dirty) { status('分组草稿未保存，请先保存草稿后再切换节点。'); return; }
      if (!card || card.dataset.enabled === 'false') { status('该分组已停用，不能切换。'); return; }
      if (!entry || entry.type !== 'Selector' || !Array.isArray(entry.all) || !entry.all.includes(name) || name === BLOCK || name === COMPATIBLE) {
        status('仅支持切换运行中分组的合法成员。'); return;
      }
      busy = true;
      const mine = gen;
      card.classList.add('studio-group-busy');
      try {
        const proxies = await api();
        if (!operable(mine) || !card.isConnected) { status('状态已变化，未切换。'); return; }
        const next = await proxies.select(tag, name);  // readback-confirmed dictionary
        if (mine !== gen || !card.isConnected || !state().visible || state().blocked || state().dirty) {
          status('切换未确认，请刷新后重试。'); return;
        }
        dict = next; failed.clear();
        status('已切换到 ' + name);
        populate();
      } catch (error) {
        if (mine !== gen || !card.isConnected) return;
        const message = (error && error.message) || '切换失败';
        status(message === '切换未确认' ? '切换未确认，请刷新后重试。' : message);
      } finally {
        busy = false;
        card.classList.remove('studio-group-busy');
        flushPending();
      }
    }
    async function testNode(row, name, button) {
      if (busy) return;
      const card = row.closest('article.studio-group');
      busy = true;
      const mine = gen;
      button.disabled = true;  // the same control, in place, reports the run
      button.textContent = '测试中…'; button.className = 'studio-node-test';
      button.setAttribute('aria-label', '正在测试延迟');
      try {
        const proxies = await api();
        if (!operable(mine) || !card?.isConnected) { status('状态已变化，延迟测试已取消。'); return; }
        const ms = await proxies.delay(name);
        if (mine !== gen || !card.isConnected) return;
        failed.delete(name); remember(name, ms);
        status('延迟测试完成：' + ms + 'ms');
        populate();  // every summary, color and the sort order follow the fresh delay
      } catch (error) {
        if (mine !== gen || !card?.isConnected) return;
        failed.add(name);
        status('延迟测试失败或超时，请稍后重试。');
        populate();
      } finally {
        busy = false;
        button.disabled = false;
        if (button.textContent === '测试中…') paintTest(button, name);  // a cancelled run restores the readout
        flushPending();
      }
    }
    async function testGroup(card, tag, button, members) {
      if (busy) return;
      busy = true;
      const mine = gen, label = button.textContent;
      testingButtons.add(button);   // repaints keep the button down for the whole run
      button.disabled = true; button.textContent = '测速中';
      try {
        const proxies = await api();
        if (!operable(mine) || !card.isConnected) { status('状态已变化，本组延迟测试已取消。'); return; }
        const result = await proxies.batch(tag);
        if (mine !== gen || !card.isConnected) return;
        let ok = 0;
        for (const name of Object.keys(result)) {
          if (!members.includes(name)) continue;  // only current members are ever recorded
          const ms = result[name];
          if (Number.isInteger(ms) && ms > 0) { failed.delete(name); remember(name, ms); ok++; }
        }
        for (const name of members) if (!own(result, name)) failed.add(name);
        status(`本组延迟测试完成：${ok} 个节点返回延迟` + (members.length > ok ? `，${members.length - ok} 个失败或超时。` : '。'));
        populate();
      } catch (error) {
        if (mine !== gen || !card.isConnected) return;
        status('本组延迟测试失败或超时，请稍后重试。');
      } finally {
        busy = false;
        testingButtons.delete(button);
        syncTestButton(card);   // the latest dictionary decides, never a blind re-enable
        button.textContent = label;
        flushPending();
      }
    }
    function flushPending() {  // a queued reload is never dropped, even while busy
      if (!pendingLoad) return;
      const force = pendingForce;
      pendingLoad = pendingForce = false;
      load(force);
    }
    async function load(force) {
      const first = state();
      if (!first.visible || first.blocked) return;
      if (busy) { pendingLoad = true; if (force) pendingForce = true; return; }  // 防忙时漏重入
      if (!force && loadedOnce) return;
      busy = true;
      const mine = gen;
      try {
        const proxies = await api();
        if (mine !== gen || !state().visible || state().blocked) return;
        const next = await proxies.read();
        if (mine !== gen || !state().visible || state().blocked) return;
        dict = next; failed.clear(); loadedOnce = true;
        status('已更新 ' + new Date().toLocaleTimeString());
        populate();
      } catch (error) {
        if (mine !== gen) return;
        dict = null; loadedOnce = false;  // a failed read never leaves stale data behind
        status((error && error.message) || '分组读取失败');
        populate();
      } finally {
        busy = false;
        flushPending();
      }
    }
    function invalidate() {  // hidden, blocked or away: drop the cache and any in-flight result
      if (dict !== null || loadedOnce || openTag !== null) {
        dict = null; loadedOnce = false; openTag = null;
        populate();
      }
      gen++;
    }
    function bindCard(card) {
      const title = card.querySelector('.studio-group-title');
      if (!title || title.dataset.picker) return;  // a surviving card keeps its one handler
      title.dataset.picker = '1';
      // One set of title chrome per card, rebuilt with the card: the
      // explicit expand arrow (aria-expanded on the title drives it), the
      // runtime type chip and the independent preview holder. Grid placement
      // in style.css positions them; renderCard only repaints their content.
      const arrow = el('span', '▸', 'studio-group-arrow');
      arrow.setAttribute('aria-hidden', 'true');
      title.prepend(arrow);
      const typeChip = el('span', null, 'studio-group-type');
      typeChip.hidden = true;  // nothing before the first confirmed read
      const preview = el('div', null, 'studio-group-preview');
      preview.setAttribute('role', 'img');  // the tier counts ride in its aria-label
      title.append(typeChip, preview);
      // The header's right side becomes a button stack, built once with the
      // card: the group delay test rides above the untouched edit/detail
      // toggle (its own listener and behavior stay exactly as they were).
      // renderCard only flips the test button's disabled state; the click
      // re-reads the dictionary so it always tests the latest members -
      // busy/operable are gated here and re-checked in flight by testGroup.
      const toggle = card.querySelector('.studio-group-toggle');
      if (toggle) {
        const buttons = el('div', null, 'studio-group-buttons');
        const test = el('button', '组测速', 'studio-group-test');
        test.type = 'button';
        test.disabled = true;   // nothing to test until a confirmed read renders it operable
        test.addEventListener('click', () => {
          if (busy) return;
          const ctx = state();
          if (!ctx.visible || ctx.blocked || ctx.dirty) return;
          const entry = entryOf(card.dataset.tag);   // the latest dictionary at click time
          const members = entry ? membersOf(entry) : null;
          if (card.dataset.enabled === 'false' || !members || !members.length) return;
          testGroup(card, card.dataset.tag, test, members);
        });
        toggle.replaceWith(buttons);
        buttons.append(test, toggle);
      }
      title.addEventListener('click', () => {
        if (busy) return;
        const tag = card.dataset.tag;
        if (card.dataset.enabled === 'false') { status('该分组已停用，不能切换。'); return; }  // no node operations
        if (openTag && openTag !== tag) {  // real accordion: only one group stays open
          const previous = cardOf(openTag);
          openTag = null;
          if (previous) renderCard(previous);
        }
        openTag = openTag === tag ? null : tag;
        renderCard(card);
      });
      renderCard(card);  // restore from cache: no request, no duplicate
    }
    function bindChrome() {
      const button = $('proxy-refresh');
      if (button && !button.dataset.picker) {
        button.dataset.picker = '1';
        button.addEventListener('click', () => { refresh(); });
      }
    }
    document.addEventListener('studio-groups-rendered', event => {
      gen++;  // anything still in flight for replaced cards is now invalid
      for (const root of [event.detail?.groups, event.detail?.builtins]) {
        if (!root || typeof root.querySelectorAll !== 'function') continue;
        for (const card of root.querySelectorAll('article.studio-group')) bindCard(card);
      }
    });
    for (const card of cards()) bindCard(card);
    function tick() {
      bindChrome();
      const ctx = state();
      if (!ctx.visible || ctx.blocked) { invalidate(); status(''); return; }  // hints only while operable
      load(false);
    }
    async function refresh() { failed.clear(); await load(true); }
    return {tick, refresh};
  };

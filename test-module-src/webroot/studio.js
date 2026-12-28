/* Draft editor. All external text, including node names, is rendered as text. */
window.createStudio = function (changed, appDirectory, readAppRoutes, homeRefs) {
  'use strict';
  if (typeof homeRefs !== 'function') homeRefs = () => null;
  const $ = id => document.getElementById(id);
  const types = {domain_suffix:'域名后缀', package_name:'指定 App', domain:'完整域名', domain_keyword:'域名关键词',
    domain_regex:'域名正则', ip_cidr:'IP 网段 · IPv4 / IPv6', rule_set:'已有规则集'};
  const clone = x => JSON.parse(JSON.stringify(x));
  const uid = () => 'p' + Array.from(crypto.getRandomValues(new Uint32Array(4)), x => x.toString(16).padStart(8,'0')).join('');
  const empty = () => ({version:1, enabled:true, apps:[], groups:[], rules:[]});
  let policy = empty(), original = empty(), catalog;
  const node = (type, text, style) => {
    const el = document.createElement(type);
    if (text != null) el.textContent = text;
    if (style) el.className = style;
    return el;
  };
  function button(label, fn) {
    const el = node('button', label);
    el.type = 'button'; el.addEventListener('click', fn); return el;
  }
  function field(id, title, el) {
    const wrap = node('label', null, 'field');
    el.id = id; wrap.append(node('span', title), el); $('fields').append(wrap); return el;
  }
  function input(id, title, value, multiline = false) {
    const el = node(multiline ? 'textarea' : 'input');
    el.spellcheck = false;
    if (multiline) el.rows = 3; else el.maxLength = 100;
    el.value = value; return field(id, title, el);
  }
  function toggle(id, title, checked) {
    const el = node('input'); el.type = 'checkbox'; el.checked = checked;
    return field(id, title, el);
  }
  function select(id, title, options, value) {
    const el = node('select');
    for (const [v, text] of options) {
      const option = node('option', text); option.value = v; el.append(option);
    }
    if (value != null) el.value = value;
    return field(id, title, el);
  }
  function lines(el) {
    return [...new Set(el.value.split(/\r?\n/).filter(v => v.trim()))];
  }
  const dialog = $('editor');
  function edit(title, setup) {
    $('editor-title').textContent = title;
    $('editor-error').textContent = ''; $('fields').replaceChildren();
    const accept = setup();
    $('accept').onclick = () => {
      try { accept(); } catch (error) { $('editor-error').textContent = error.message; return; }
      dialog.close(); refresh();
    };
    dialog.showModal(); dialog.scrollTop = 0;
  }
  $('cancel').onclick = () => dialog.close();
  const key = t => !t ? '' : t.kind === 'builtin' ? 'b:'+t.tag : t.kind === 'custom' ? 'c:'+t.id : 'reject';
  function describe(t) {
    if (!t) return '使用模板';
    if (t.kind === 'custom') return policy.groups.find(g => g.id === t.id)?.name || '失效分组';
    return t.kind === 'reject' ? '拒绝连接' : t.tag;
  }
  function targetPicker(current, omit) {
    const opts = [['','请选择目标']];
    for (const g of policy.groups) if (g.enabled && g.id !== omit) opts.push(['c:'+g.id, '自定义 · '+g.name]);
    for (const g of catalog.groups) opts.push(['b:'+g.tag, '内置 · '+g.tag]);
    opts.push(['reject','拒绝连接']);
    const value = key(current);
    const el = select('target-choice', '出站', opts, value);
    return () => {
      const v = el.value;
      if (!v) throw Error('请重新选择有效出站');
      return v === 'reject' ? {kind:'reject'} : v.startsWith('b:') ? {kind:'builtin',tag:v.slice(2)} : {kind:'custom',id:v.slice(2)};
    };
  }
  function nameField(value) {
    const el = input('entry-name', '名称', value || '');
    return () => {
      if (!el.value.trim() || el.value.length > 100) throw Error('请填写 1–100 字名称');
      return el.value.trim();
    };
  }
  // The indexes describe unconditional package rules only, not a connection trace.
  function routeIndex(rows) {
    const index = new Map();
    for (const row of rows) for (const pkg of row.packages) {
      if (!index.has(pkg)) index.set(pkg,row.outbound);
    }
    return index;
  }
  // Shared read-only template projection (app-routes.sh) for the app-page
  // FakeIP markers: fetched once per loaded revision, and only the
  // template field ever feeds the markers - runtime data is for the app
  // picker's live comparison, never for the markers, which state a
  // configuration expectation instead of proof of the running core.
  let routeShare = null, routeEpoch = 0, templateIndex = null;
  function readRoutes() {
    if (!routeShare) {
      const epoch = routeEpoch;
      routeShare = readAppRoutes().then(data => {
        if (epoch === routeEpoch) templateIndex = routeIndex(data.template.rules);
        return data;
      }, error => {
        if (epoch === routeEpoch) routeShare = null;
        throw error;
      });
    }
    return routeShare;
  }
  function assignments(data, template) {
    const result = new Map();
    const target = t => t.kind === 'custom' ? data.groups.find(g=>g.id===t.id)?.name || '失效分组' : t.kind === 'reject' ? null : t.tag;
    if (data.enabled) {
      for (const r of data.rules) if (r.enabled && r.type === 'package_name') {
        const entry = {out:target(r.target),source:'自定义',name:r.name};
        for (const pkg of r.values) if (!result.has(pkg)) result.set(pkg,entry);
      }
      for (const a of data.apps) if (!result.has(a.package)) {
        result.set(a.package,{out:a.mode === 'follow' ? undefined : target(a.target),source:'旧版'});
      }
    }
    for (const [pkg,out] of template) if (!result.has(pkg)) result.set(pkg,{out,source:'模板'});
    return result;
  }
  function appPicker(container, initial, editing) {
    const {apps,intercepted} = appDirectory();
    const directory = new Map(apps.filter(app => intercepted.has(app.packageName)).map(app => [app.packageName,app]));
    const picked = new Set(initial);
    for (const pkg of picked) if (!directory.has(pkg)) directory.set(pkg,{packageName:pkg,label:pkg,installed:false,searchKey:pkg.toLowerCase()});
    const search = node('input'); search.id = 'rule-app-search'; search.type = 'search';
    search.placeholder = '搜索白名单中的应用名或包名'; search.setAttribute('aria-label',search.placeholder);
    const bar = node('div',null,'toolbar'), total = node('small'), list = node('div');
    list.id = 'rule-app-list';
    let onlyPicked = false, limit = 40, saved, draft, runtime, included, template;
    const info = node('small','正在读取已有出站…'); info.id = 'rule-app-info';
    const scope = node('select'); scope.id = 'rule-app-filter'; scope.setAttribute('aria-label','按已保存的 App 出站筛选');
    for (const [v,title] of [['all','全部'],['assigned','已指定'],['other','未指定']]) {
      const item = node('option',title); item.value = v; scope.append(item);
    }
    scope.disabled = true;
    const filter = button('只看已选', () => { onlyPicked = !onlyPicked; search.value=''; scope.value='all'; reset(); });
    const earlier = new Map();
    for (const rule of policy.rules) {
      if (rule === editing) break;
      if (rule.enabled && rule.type === 'package_name') for (const pkg of rule.values) if (!earlier.has(pkg)) earlier.set(pkg,rule.name);
    }
    function label(out) { return out === undefined ? '跟随分流' : out === null ? '拒绝连接' : out; }
    function annotate(text,pkg) {
      if (!saved || !intercepted.has(pkg)) return;
      const rule = saved.get(pkg), out = rule?.out, next = draft.get(pkg);
      if (rule) text.append(node('small',`${label(out)} · ${rule.source}${rule.name ? '「'+rule.name+'」' : ''}`,'app-out'));
      else text.append(node('small','跟随分流'));
      if (template.has(pkg) && rule?.source !== '模板') text.append(node('small','原模板 → '+label(template.get(pkg))));
      if (next?.out !== out || next?.source !== rule?.source) text.append(node('small','未保存草稿 → '+label(next?.out),'warning'));
      if (!runtime) return;
      if (!included.has(pkg)) text.append(node('small','运行配置未接管','warning'));
      else if (runtime.get(pkg) !== out) text.append(node('small',`运行配置 → ${label(runtime.get(pkg))} · 与保存值不同`,'warning'));
      else if (out !== undefined) text.append(node('small','与运行配置一致'));
    }
    const hint = node('small');
    function update() {
      total.textContent = `白名单 ${intercepted.size} 个 · 本规则已选 ${picked.size} 个`;
      const missing = [...picked].filter(pkg => !intercepted.has(pkg)).length;
      const overlaps = [...picked].filter(pkg => earlier.has(pkg));
      hint.className = missing || overlaps.length ? 'warning' : '';
      const warnings = [];
      if (missing) warnings.push(`原规则中有 ${missing} 个已移出白名单，取消勾选可从规则中移除。`);
      if (overlaps.length) warnings.push(`${overlaps.length} 个已选 App 有更靠前的规则（如「${earlier.get(overlaps[0])}」），请编辑原规则或调整顺序。`);
      hint.textContent = warnings.join(' ') || '勾选仅用于本条规则。找不到应用？请先在应用页勾选并保存。';
    }
    function render() {
      filter.textContent = onlyPicked ? '显示全部' : '只看已选';
      const q = search.value.trim().toLowerCase();
      const matches = [...directory.values()].filter(app => {
        const pkg = app.packageName;
        if (!app.searchKey.includes(q)) return false;
        if (onlyPicked || !intercepted.has(pkg)) return picked.has(pkg);
        return scope.value === 'all' || (scope.value === 'assigned') === (saved?.get(pkg)?.out !== undefined);
      });
      list.replaceChildren();
      for (const app of matches.slice(0,limit)) {
        const pkg = app.packageName, row = node('label'), box = node('input'), text = node('span');
        box.type = 'checkbox'; box.value = pkg; box.checked = picked.has(pkg);
        box.onchange = () => {
          if (box.checked) picked.add(pkg); else picked.delete(pkg);
          if (onlyPicked || !intercepted.has(pkg)) render(); else update();
        };
        const state = !intercepted.has(pkg) ? '已移出白名单' : !app.installed ? '未找到' : '';
        text.append(node('strong',app.label));
        const subtitle = [app.label === pkg ? '' : pkg,state].filter(Boolean).join(' · ');
        if (subtitle) text.append(node('small',subtitle));
        annotate(text,pkg);
        row.append(box,text); list.append(row);
      }
      if (matches.length > limit) list.append(button(`显示更多（${limit}/${matches.length}）`,()=>{limit+=40;render();}));
      if (!matches.length) list.append(node('small',!intercepted.size ? '白名单为空，请先在应用页勾选并保存。' : '没有匹配的应用'));
      update();
    }
    function reset() { limit=40; render(); list.scrollTop=0; }
    search.oninput = reset;
    scope.onchange = () => { onlyPicked=false; reset(); };
    const tools = node('div',null,'filters'); tools.append(search,scope);
    bar.append(total,filter); container.append(tools,bar,info,list,hint); render();
    readAppRoutes().then(data => {
      if ($('rule-app-picker') !== container) return;
      template = routeIndex(data.template.rules);
      saved = assignments(original,template); draft = assignments(policy,template);
      if (data.state === 'running') {
        runtime = routeIndex(data.runtime.rules); included = new Set(data.runtime.included);
      }
      const count = [...intercepted].filter(pkg=>saved.get(pkg)?.out !== undefined).length;
      scope.options[1].textContent = '已指定 '+count;
      scope.options[2].textContent = '未指定 '+(intercepted.size-count);
      scope.disabled = false;
      info.textContent = (original.enabled ? '' : '总开关已关 · ') + '已保存的纯包名规则 · ' +
        (runtime ? '已对照运行配置' : data.state === 'other' ? '运行中的是另一模板' : '运行配置不可用');
      render();
    }).catch(() => { info.textContent='已有出站读取失败，仍可选择应用。'; });
    return () => {
      const packages = [...picked];
      if (!packages.length) throw Error('请至少选择一个 App');
      const first = directory.get(packages[0]).label.replace(/[\x00-\x1f\x7f]/g,'').trim() || packages[0];
      const label = Array.from(first).slice(0,42).join('');
      return {packages,label:packages.length > 1 ? `${label} 等 ${packages.length} 个 App` : label};
    };
  }
  function ruleEditor(r, copy = false) {
    edit(!r ? '添加规则' : copy ? '复制规则' : '编辑规则', () => {
      const name = nameField(copy ? r.name+' 副本' : r?.name);
      const type = select('rule-type','匹配类型',Object.entries(types),r?.type);
      const wasApp = r?.type === 'package_name';
      const values = input('rule-values','匹配值 · 每行一个，任一命中', wasApp ? '' : r?.values.join('\n') || '', true);
      const picker = node('div'); picker.id = 'rule-app-picker'; $('fields').append(picker);
      let readApps;
      const sets = node('div',null,'chips');
      for (const tag of catalog.ruleSets) sets.append(button(tag, () => { values.value = [...new Set([...lines(values),tag])].join('\n'); }));
      if (!catalog.ruleSets.length) sets.textContent = '模板中没有可用规则集';
      $('fields').append(sets);
      const hint = () => {
        const byApp = type.value === 'package_name';
        values.parentElement.hidden = byApp;
        priority.parentElement.hidden = byApp;
        picker.hidden = !byApp;
        $('entry-name').placeholder = byApp ? '可留空，自动使用应用名' : '';
        if (byApp && !readApps) readApps = appPicker(picker,wasApp ? r.values.filter(pkg => !copy || appDirectory().intercepted.has(pkg)) : [],copy ? null : r);
        sets.hidden = type.value !== 'rule_set';
        values.placeholder = ({domain:'www.example.com',domain_suffix:'example.com',domain_keyword:'example',domain_regex:'^www[.]example[.]com$',ip_cidr:'192.0.2.0/24',rule_set:'点击下方标签添加'})[type.value];
      };
      const target = targetPicker(r?.target);
      const priority = select('priority','优先级',[['normal','普通 · 在应用之后'],['high','高 · 在应用之前']],wasApp ? 'normal' : r?.priority);
      type.onchange = hint; hint();
      const enabled = toggle('entry-enabled','启用规则',r?.enabled ?? true);
      return () => {
        const selection = type.value === 'package_name' ? readApps() : null;
        const list = selection ? selection.packages : lines(values);
        if (!list.length) throw Error('至少填写一个匹配值');
        if (type.value === 'rule_set' && list.some(v => !catalog.ruleSets.includes(v))) throw Error('存在未知规则集');
        if (['domain','domain_suffix'].includes(type.value) && list.some(v => /[\s/:*?#]/.test(v))) throw Error('请仅填写域名，不带协议、路径或通配符');
        const result = {name:selection && !$('entry-name').value.trim() ? selection.label : name(),enabled:enabled.checked,type:type.value,values:list,target:target(),priority:selection ? 'high' : priority.value};
        if (!r || copy) policy.rules.push({id:uid(),...result}); else Object.assign(r,result);
      };
    });
  }
  const references = g => [...policy.rules,...policy.apps].filter(r => r.target?.kind === 'custom' && r.target.id === g.id);
  function groupEditor(g, copy = false, builtin = false) {
    edit(builtin ? '编辑内置组 · '+g.tag : !g ? '创建 Selector' : copy ? '复制为 Selector' : '编辑 Selector', () => {
      const name = !builtin && nameField(copy ? g.name+' 副本' : g?.name);
      const all = builtin && toggle('all-sources','全部来源（含未来新增来源）',g.sources==='all');
      const sources = node('div',null,'chips');
      $('fields').append(node('small','Test 节点来源 · 可多选'),sources);
      const choices = [];
      for (const p of catalog.providers) {
        const label = node('label'), box = node('input'); box.type = 'checkbox';
        box.disabled = !p.enabled || p.tag.includes('/') || catalog.providers.filter(q => q.tag === p.tag).length !== 1;
        box.checked = !box.disabled && (g?.sources==='all' || !!g?.sources.includes(p.tag));
        label.append(box,node('span',p.tag+(box.disabled ? ' · 不可用' : ''))); sources.append(label); choices.push([p.tag,box]);
      }
      if (builtin) {
        all.onchange = () => { sources.hidden = all.checked; };
        all.onchange();
      }
      const filter = builtin ? g : g?.filter;
      const mode = select('filter-mode','筛选方式',[['keyword','关键词 · 节点名'],['regex','Go 正则 · 来源/节点名']],filter?.mode);
      const include = input('include','包含任一 · 每行一个'+(builtin?' · 留空不限':''),filter?.include.join('\n') || '',true);
      const exclude = input('exclude','排除任一 · 可留空',filter?.exclude.join('\n') || '',true);
      const ignore = toggle('ignore-case','忽略大小写',filter?.ignore_case ?? true);
      const interrupt = toggle('interrupt','切换节点时中断已有连接',g?.interrupt_exist_connections ?? true);
      const enabled = !builtin && toggle('entry-enabled','启用分组',g?.enabled ?? true);
      return () => {
        const selected = choices.filter(([,box]) => box.checked).map(([tag]) => tag);
        if (builtin) {
          if (!all.checked && !selected.length) throw Error('请选择至少一个来源');
          const next = {tag:g.tag,sources:all.checked?'all':selected,mode:mode.value,ignore_case:ignore.checked,
            include:lines(include),exclude:lines(exclude),interrupt_exist_connections:interrupt.checked};
          policy.builtins = [...(policy.builtins||[]).filter(b=>b.tag!==g.tag),next];
          return;
        }
        const title = name();
        if (title.includes('|') || ['Compatible','Policy Studio · 阻断'].includes(title) || catalog.groups.some(b => b.tag === title) || policy.groups.some(b => b.name === title && (copy || b !== g))) throw Error('名称重复或为保留名称');
        if ((enabled.checked && !selected.length) || !lines(include).length) throw Error('请填写包含条件，启用前需选择来源');
        // Rename or disable needs Home route knowledge; null means still unknown, not "no references".
        const renaming = g && !copy && title !== g.name;
        const disabling = g && !copy && g.enabled && !enabled.checked;
        const homeRoutes = renaming || disabling ? homeRefs(g.name) : [];
        if (homeRoutes === null) throw Error('回家路由尚未载入，请先到规则页重新读取后再修改分组。');
        if (renaming && homeRoutes.length) throw Error('该分组仍被回家路由引用，请先在规则页删除对应路由或更换出站并保存，再修改名称。');
        if (disabling && (references(g).length || homeRoutes.length)) throw Error('分组仍被规则、应用或回家路由引用，请先更换对应出站或删除回家路由。');
        const result = {type:'selector',name:title,sources:selected,enabled:enabled.checked,interrupt_exist_connections:interrupt.checked,
          filter:{mode:mode.value,match:'any',ignore_case:ignore.checked,include:lines(include),exclude:lines(exclude)}};
        if (!g || copy) policy.groups.push({id:uid(),...result}); else Object.assign(g,result);
      };
    });
  }
  function removeGroup(g) {
    const routes = homeRefs(g.name);
    if (!routes) { changed('回家路由尚未载入，请先到规则页重新读取后再删除分组。'); return; }
    if (routes.length) {
      edit('先解除回家路由引用', () => {
        $('fields').append(node('small',`「${g.name}」仍被回家路由引用：${routes.join('、')}。请先到规则页 → 回家与内网，删除对应路由或更换出站，点击「保存路由」后再删除分组。`),
          button('前往规则页',()=>{ dialog.close(); $('rules-tab').click(); }));
        return () => {};
      });
      return;
    }
    const refs = references(g);
    const remove = () => policy.groups.splice(policy.groups.indexOf(g),1);
    const linked = ['apps','rules'].filter(k => original[k].some(r => key(r.target) === 'c:'+g.id));
    const saveFirst = '请先保存规则页的出站修改，再删除分组。';
    if (!refs.length) {
      if (linked.length) { changed(saveFirst); return; }
      if (confirm('从草稿删除分组「'+g.name+'」？')) { remove(); refresh(); }
      return;
    }
    edit(linked.length ? '先替换已保存的引用' : '替换引用并删除分组', () => {
      $('fields').append(node('small',`${refs.length} 处引用：`+refs.map(r => r.name || r.package).join('、')));
      if (linked.length) $('fields').append(node('small',saveFirst));
      const target = targetPicker(null,g.id);
      return () => { const next = target(); for (const ref of refs) ref.target = next; if (!linked.length) remove(); };
    });
  }
  function card(parent, title, detail, buttons, warning) {
    const box = node('article'); box.append(node('strong',title),node('small',detail));
    if (warning) box.append(node('small',warning,'warning'));
    if (buttons.length) { const actions = node('div',null,'actions'); actions.append(...buttons); box.append(actions); }
    parent.append(box);
  }
  let compactSeq = 0;
  // Compact runtime card for builds that carry the proxies layer: one header
  // row - the title button (group name plus a runtime summary line, reserved
  // for the switcher controller) and a single collapse entry on the right.
  // The original detail and actions only appear after expanding; the hidden
  // .studio-group-nodes container is the runtime switcher's mount point.
  function compactCard(parent, tag, enabled, kind, summary, detail, actions, readonly = false) {
    const box = node('article', null, readonly ? 'studio-group studio-group-readonly' : 'studio-group');
    box.dataset.tag = tag; box.dataset.enabled = enabled; box.dataset.kind = kind;
    const title = node('button', null, 'studio-group-title');
    title.type = 'button';
    title.append(node('span', tag, 'studio-group-name'), node('small', summary, 'studio-group-summary'));
    const body = node('div', null, 'studio-group-body');
    body.id = 'studio-group-body-' + (++compactSeq);
    body.hidden = true;
    const toggle = node('button', readonly ? '详情' : '编辑', 'studio-group-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', body.id);
    toggle.addEventListener('click', () => {
      body.hidden = !body.hidden;
      toggle.setAttribute('aria-expanded', String(!body.hidden));
    });
    const head = node('div', null, 'studio-group-head');
    head.append(title, toggle);
    body.append(node('small', detail, 'studio-group-detail'));
    if (actions.length) { const row = node('div', null, 'actions'); row.append(...actions); body.append(row); }
    const nodes = node('div', null, 'studio-group-nodes');
    nodes.hidden = true;
    box.append(head, body, nodes);
    parent.append(box);
  }
  function renderGroups() {
    const compact = typeof window.createStudioProxies === 'function';
    $('groups').replaceChildren();
    for (const g of policy.groups) {
      const routes = homeRefs(g.name);
      const ruleCount = references(g).length;
      // Keep rule/app references visible while Home references are still unknown.
      const count = routes ? `${ruleCount + routes.length} 处引用`
        : (ruleCount ? `${ruleCount} 处规则/应用引用 · 回家引用待确认` : '回家引用待确认');
      const detail = `${g.sources.join('、') || '待选择来源'} · ${count}\n${g.filter.mode==='regex'?'正则':'包含'}：${g.filter.include.join('、')}`+(g.filter.exclude.length?'\n排除：'+g.filter.exclude.join('、'):'');
      const actions = [button(compact ? '编辑配置' : '编辑',()=>groupEditor(g)),button('复制',()=>groupEditor(g,true)),button('删除',()=>removeGroup(g))];
      if (compact) compactCard($('groups'), g.name, String(g.enabled), 'custom', g.enabled ? '未读取' : '已停用', detail, actions);
      else card($('groups'),g.name+(g.enabled?'':' · 已停用'),detail,actions);
    }
    if (!policy.groups.length) $('groups').append(node('small','可新建分组，或复制内置筛选条件。'));
    if (compact)  // the runtime switcher re-binds its handlers after every re-render
      document.dispatchEvent(new CustomEvent('studio-groups-rendered', {detail: {groups: $('groups'), builtins: $('builtins')}}));
  }
  function refresh() {
    renderBuiltins();
    $('matches').replaceChildren(); $('rules').replaceChildren();
    $('policy-enabled').checked = policy.enabled;
    const seen = new Map();
    const {apps,intercepted} = appDirectory();
    const labels = new Map(apps.map(app => [app.packageName,app.label]));
    const part = (title,count) => {
      const head = node('div',null,'rule-part');
      head.append(node('strong',title),node('span',`共 ${count} 条`,'rule-count'));
      $('rules').append(head);
    };
    // Outbound state classes: a gone custom group is broken, a disabled one
    // is paused; both stay readable as plain text elsewhere.
    const outState = t => {
      if (t?.kind === 'reject') return ' reject';
      if (t?.kind !== 'custom') return '';
      const g = policy.groups.find(g => g.id === t.id);
      return g ? (g.enabled ? '' : ' paused') : ' broken';
    };
    const outSpan = t => {
      const el = node('span',describe(t),'rule-out'+outState(t));
      if (el.classList.contains('broken')) el.title = '分组已不存在，请重新选择出站';
      if (el.classList.contains('paused')) el.title = '分组已停用，保存规则前需先启用分组';
      return el;
    };
    const ruleLine = (type,t) => {
      const line = node('small',null,'rule-line');
      line.append(node('span',type,'rule-type'),node('span',' → ','rule-arrow'),outSpan(t));
      return line;
    };
    const moreToggle = extra => {
      const more = button('更多',() => {
        extra.hidden = !extra.hidden;
        more.textContent = extra.hidden ? '更多' : '收起';
        more.setAttribute('aria-expanded',String(!extra.hidden));
      });
      more.setAttribute('aria-expanded','false');
      return more;
    };
    // One card per rule: name plus enable state, the type → outbound line
    // with live status chips, and the same warnings as before. Edit and the
    // enable toggle stay visible; copy, same-tier moves and delete fold
    // behind the 更多 toggle.
    const ruleCard = (r,index,rows) => {
      const box = node('article',null,'rule-card'+(r.enabled?'':' rule-off'));
      box.append(node('strong',r.name+(r.enabled?'':' · 已停用'),'rule-name'));
      box.append(ruleLine(types[r.type],r.target));
      const detail = r.type === 'package_name' ? `${r.values.length} 个 App` : r.values.join('、');
      box.append(node('small',detail,'rule-detail'));
      let conflict = '';
      if (r.enabled) for (const value of r.values) {
        const k = r.type+':'+value;
        if (seen.has(k)) conflict = '有相同匹配值，先命中「'+seen.get(k)+'」'; else seen.set(k,r.name);
      }
      if (r.type === 'package_name' && r.enabled && r.values.some(pkg=>!intercepted.has(pkg))) conflict += ' 有未接管的 App，请在应用页勾选并保存。';
      if (conflict) box.append(node('small',conflict,'warning'));
      const extra = node('div',null,'actions rule-extra'); extra.hidden = true;
      extra.append(button('复制',()=>ruleEditor(r,true)));
      for (const [delta, text] of [[-1,'上移'],[1,'下移']]) {
        const next = rows[index+delta]; if (!next) continue;
        extra.append(button(text,()=>{
          const a = policy.rules.indexOf(r), b = policy.rules.indexOf(next);
          [policy.rules[a],policy.rules[b]] = [next,r]; refresh();
        }));
      }
      extra.append(button('删除',()=>{ if (confirm('删除「'+r.name+'」？')) { policy.rules.splice(policy.rules.indexOf(r),1); refresh(); } }));
      const bar = node('div',null,'actions rule-actions');
      bar.append(button('编辑',()=>ruleEditor(r)),button(r.enabled?'停用':'启用',()=>{r.enabled=!r.enabled;refresh();}),moreToggle(extra));
      box.append(bar,extra);
      return box;
    };
    for (const [priority,title] of [['high','高优先级 · 含指定 App'],['normal','普通自定义规则']]) {
      const rows = policy.rules.filter(r => r.priority === priority);
      part(title,rows.length);
      rows.forEach((r,index)=>$('rules').append(ruleCard(r,index,rows)));
    }
    part('旧版应用出站',policy.apps.length);
    for (const a of policy.apps) {
      const box = node('article',null,'rule-card rule-legacy');
      box.append(node('strong',labels.get(a.package) || a.package,'rule-name'));
      const line = node('small',null,'rule-line');
      line.append(node('span',a.package,'rule-type'),node('span',' → ','rule-arrow'),
        node('span',a.mode==='follow'?'跟随普通分流':describe(a.target),'rule-out'+(a.mode==='follow'?'':outState(a.target))));
      box.append(line);
      const extra = node('div',null,'actions rule-extra'); extra.hidden = true;
      extra.append(button('删除',()=>{
        if (confirm(`删除「${a.package}」的旧版出站设置？`)) { policy.apps.splice(policy.apps.indexOf(a),1); refresh(); }
      }));
      const bar = node('div',null,'actions rule-actions');
      bar.append(moreToggle(extra));
      box.append(bar,extra);
      $('rules').append(box);
    }
    if (!policy.rules.length && !policy.apps.length) $('rules').append(node('small','尚无自定义规则，当前沿用模板分流。'));
    renderGroups();
    changed();
  }
  function reset(data, directory) {
    policy = data || empty(); original = clone(policy);
    // A new revision (switch, reload, restore) invalidates the template
    // projection; a still-in-flight fetch from the previous revision must
    // never land in the new one.
    routeShare = null; templateIndex = null; routeEpoch++;
    directoryChanged(directory);
  }
  function directoryChanged(directory) {
    catalog = directory;
    $('matches').replaceChildren();
    $('backups').replaceChildren();
    refresh();
  }
  function renderBuiltins() {
    const compact = typeof window.createStudioProxies === 'function';
    $('builtins').replaceChildren();
    delete $('builtins').dataset.hiddenDirect;  // the flag follows every redraw
    for (const b of catalog?.groups || []) {
      const base = catalog.builtins?.find(x=>x.tag===b.tag);
      if (base) {
        const g = policy.builtins?.find(x=>x.tag===b.tag) || base;
        const actions = [button(compact ? '编辑配置' : '编辑',()=>groupEditor(g,false,true))];
        if (g!==base) actions.push(button('恢复默认',()=>{
          policy.builtins = policy.builtins.filter(x=>x.tag!==b.tag);
          if (!policy.builtins.length && !original.builtins) delete policy.builtins;
          refresh();
        }));
        const sources = g.sources==='all'?'全部来源':g.sources.join('、')||'未绑定';
        const detail = `${sources} · ${g.mode==='regex'?'正则':'关键词'}\n包含：${g.include.join('、')||'不限'}\n排除：${g.exclude.join('、')||'无'}`;
        if (compact) compactCard($('builtins'), g.tag, 'true', 'builtin', '未读取', detail, actions);
        else card($('builtins'),g.tag,detail,actions);
        continue;
      }
      // The fixed direct outbound never gets a standalone card: it is plain
      // direct with no knobs, and its slot would say nothing new. The
      // #builtins flag carries its existence instead, so the runtime
      // diagnostics keep it filterable.
      if (b.tag === 'direct' && b.type === 'direct') { $('builtins').dataset.hiddenDirect = '1'; continue; }
      const sources = b.sources === 'all' ? catalog.providers.filter(p => p.enabled).map(p => p.tag) : b.sources;
      const actions = sources?.length ? [button('复制筛选条件',()=>groupEditor({name:b.tag,sources,
        filter:{mode:'regex',include:b.include?[b.include]:[],exclude:b.exclude?[b.exclude]:[],ignore_case:false}},true))] : [];
      const members = b.members?.length ? '可选出站：'+b.members.join('、') : '';
      const detail = [b.type,sources?.join('、'),b.include].filter(Boolean).join(' · ');
      const full = [detail,members,b.default && '默认：'+b.default].filter(Boolean).join('\n');
      if (compact) compactCard($('builtins'), b.tag, 'true', 'builtin', '未读取', full, actions, true);
      else card($('builtins'),b.tag,full,actions);
    }
  }
  function preview(results) {
    const states = {pending:'远程缓存尚未初始化',missing:'本地缓存缺失',unreadable:'无法解析缓存'};
    $('matches').replaceChildren();
    for (const g of results) {
      if (g.sources.every(s=>s.state==='ready' && !s.count)) card($('matches'),g.tag,'',[],'没有匹配节点，该组将按核心 Compatible 兼容直连（不走代理），可能直接访问当前网络同地址设备，请检查来源与筛选条件。');
      for (const s of g.sources) {
      const ready = s.state === 'ready';
      card($('matches'),g.tag+' · '+s.source,ready ? `匹配 ${s.count} 个${s.count>100?' · 仅列前 100 个':''}\n${s.names.join('、')}` : states[s.state],[],ready && !s.count ? '该来源没有匹配节点' : '');
      }
    }
  }
  // Each page owns exactly its own fields and never reports another page's
  // draft. The overview (network) owns ip_strategy alone; the rules page
  // owns policy.rules and the legacy apps records (their shape and very
  // existence); the apps page owns the LAN state only - the independent
  // network.lan_packages list plus the legacy apps[].lan flags (including
  // clearing an old flag) - while the takeover list lives in whitelist.js.
  function dirty(section) {
    if (section==='groups' && JSON.stringify(policy.builtins)!==JSON.stringify(original.builtins)) return true;
    if (section === 'network')
      return JSON.stringify(policy.network?.ip_strategy || null) !== JSON.stringify(original.network?.ip_strategy || null);
    if (section === 'apps') {
      // Records deleted by a rules-page draft are the rules page's change:
      // compare the LAN flag only for records still standing in the draft.
      const draftLan = new Map(policy.apps.map(a => [a.package, a.lan === true]));
      return JSON.stringify(policy.network?.lan_packages || []) !== JSON.stringify(original.network?.lan_packages || []) ||
        original.apps.some(a => draftLan.has(a.package) && draftLan.get(a.package) !== (a.lan === true));
    }
    if (section === 'rules')
      return JSON.stringify(policy.rules) !== JSON.stringify(original.rules) ||
        JSON.stringify(policy.apps.map(a => [a.package, a.mode, a.target])) !== JSON.stringify(original.apps.map(a => [a.package, a.mode, a.target]));
    return JSON.stringify(policy[section]) !== JSON.stringify(original[section]);
  }
  // Overlay exactly one section on the last committed revision. A draft on
  // another page never rides the request, even when it is malformed:
  // - network: the strategy draft plus the committed LAN list; restoring
  //   inheritance deletes the strategy field only, and an unsaved LAN draft
  //   stays home.
  // - rules: the rule draft plus the legacy record edits with the LAN flags
  //   reset to their committed values.
  // - apps: the LAN draft only - the records keep their committed shape
  //   (a rules-page edit or deletion never travels) - paired with the
  //   committed strategy.
  function candidate(section) {
    const lanOf = list => new Map(list.map(a => [a.package, a.lan === true]));
    if (section === 'network') {
      const next = {...original};
      const strategy = policy.network?.ip_strategy;
      const lan = original.network?.lan_packages;
      if (strategy || lan?.length) next.network = {...(strategy ? {ip_strategy: strategy} : {}), ...(lan?.length ? {lan_packages: lan} : {})};
      else delete next.network;
      return next;
    }
    const next = {...original, [section]:policy[section]};
    if (section==='groups' && policy.builtins) next.builtins = policy.builtins;
    if (section === 'rules') {
      const committedLan = lanOf(original.apps);
      next.apps = policy.apps.map(a => {
        const copy = {...a};
        if (committedLan.get(a.package)) copy.lan = true; else delete copy.lan;
        return copy;
      });
    }
    if (section === 'apps') {
      // The LAN draft applies only to records still standing in the draft;
      // one deleted by a rules-page edit keeps its committed shape.
      const draftLan = new Map(policy.apps.map(a => [a.package, a.lan === true]));
      next.apps = original.apps.map(a => {
        if (!draftLan.has(a.package)) return {...a};
        const copy = {...a};
        if (draftLan.get(a.package)) copy.lan = true; else delete copy.lan;
        return copy;
      });
      const strategy = original.network?.ip_strategy;
      const lan = policy.network?.lan_packages;
      if (strategy || lan?.length) next.network = {...(strategy ? {ip_strategy: strategy} : {}), ...(lan?.length ? {lan_packages: lan} : {})};
      else delete next.network;
    }
    for (const k of ['apps','rules']) for (const item of next[k]) {
      if (item.target?.kind !== 'custom') continue;
      const g = next.groups.find(g => g.id === item.target.id);
      if (g && (g.enabled || item.enabled === false)) continue;
      if (section === 'groups') throw Error('请先在规则页更换「'+(item.name || item.package)+'」的出站并保存。');
      const draft = policy.groups.find(g => g.id === item.target.id);
      throw Error('请先到分组页启用并保存「'+(draft?.name || '引用的分组')+'」，再保存本页。');
    }
    return next;
  }
  function committed(section, saved) {
    original = clone(saved);
    if (section==='groups') policy.builtins = saved.builtins;
    if (section === 'network') {
      // Only the strategy commits here: an unsaved LAN draft keeps riding
      // the draft policy untouched, exactly as it was.
      const lan = policy.network?.lan_packages;
      const strategy = saved.network?.ip_strategy;
      if (strategy || lan?.length) policy.network = {...(strategy ? {ip_strategy: strategy} : {}), ...(lan?.length ? {lan_packages: lan} : {})};
      else delete policy.network;
    } else if (section === 'rules') {
      // The rule draft and the legacy record edits commit; the LAN drafts
      // stay unsaved on top of the saved records.
      const draftLan = new Map(policy.apps.map(a => [a.package, a.lan === true]));
      policy.apps = saved.apps.map(a => {
        const copy = {...a};
        if (draftLan.get(a.package)) copy.lan = true; else delete copy.lan;
        return copy;
      });
      policy.rules = saved.rules;
    } else if (section !== 'packages') policy[section] = saved[section];
    $('backups').replaceChildren(); refresh();
  }
  // Draft setters for the overview strategy select and the per-app LAN
  // switches: mutate the draft, then re-render so the shared dirty markers
  // and controls update. The LAN restriction exists for managed apps whose
  // traffic goes through a proxy - follow apps, selector overrides and the
  // independent marker path alike - never for unmanaged packages or
  // direct/reject targets, and the independent store never creates policy
  // app records or changes any outbound. Clearing the last entry leaves an
  // empty network behind only when a strategy draft still exists.
  function setNetwork(strategy) {
    const lan = policy.network?.lan_packages;
    if (strategy || lan?.length) policy.network = {...(strategy ? {ip_strategy: strategy} : {}), ...(lan?.length ? {lan_packages: lan} : {})};
    else delete policy.network;
    refresh();
  }
  function setLan(pkg, restricted) {
    const a = policy.apps.find(x => x.package === pkg);
    if (a) { if (restricted) a.lan = true; else delete a.lan; }
    const list = policy.network?.lan_packages || [];
    const has = list.includes(pkg);
    if (restricted && !a && !has) (policy.network ||= {}).lan_packages = [...list, pkg];
    else if (!restricted && has) {
      const next = list.filter(x => x !== pkg);
      if (next.length) policy.network.lan_packages = next;
      else { delete policy.network.lan_packages; if (!policy.network.ip_strategy) delete policy.network; }
    }
    refresh();
    return true;
  }
  // FakeIP forcing mirrors the assembled route order of policy-routes.sh:
  // high-priority rules, then legacy overrides, then the template (with
  // every policy app - follow included - stripped from it), then normal
  // rules. The first unconditional package rule wins, so an earlier direct
  // or reject hit preempts every later selector and the package never
  // falls through; only after that first hit is the effective outbound
  // checked against the live selectors (an enabled custom group or a
  // built-in selector). A disabled custom group never builds at all, so it
  // never marks, and the master switch off leaves the plain template and
  // marks nothing. This states a configuration expectation, never proof of
  // the running core.
  const UNBUILT = Symbol('unbuilt');
  function outboundTag(t) {
    if (t.kind === 'custom') {
      const g = policy.groups.find(g => g.id === t.id);
      return g?.enabled === true ? g.name : UNBUILT;
    }
    return t.kind === 'reject' ? null : t.tag;
  }
  function resolveOutbound(pkg) {
    if (!policy.enabled) return undefined;
    let hit;
    const take = out => { if (hit === undefined) hit = out; };
    for (const r of policy.rules) {
      if (hit !== undefined) break;
      if (r.priority === 'high' && r.enabled && r.type === 'package_name' && r.values.includes(pkg)) take(outboundTag(r.target));
    }
    for (const a of policy.apps) {
      if (a.mode === 'override' && a.package === pkg) { take(outboundTag(a.target)); break; }
    }
    if (hit === undefined && templateIndex && !policy.apps.some(a => a.package === pkg))
      take(templateIndex.get(pkg));
    for (const r of policy.rules) {
      if (hit !== undefined) break;
      if (r.priority !== 'high' && r.enabled && r.type === 'package_name' && r.values.includes(pkg)) take(outboundTag(r.target));
    }
    return hit;
  }
  function selectorLive(tag) {
    return tag != null && ((catalog?.groups || []).some(g => g.tag === tag && g.type === 'selector') ||
      policy.groups.some(g => g.enabled === true && g.name === tag));
  }
  function appNetwork(pkg) {
    const a = policy.apps.find(x => x.package === pkg);
    // The LAN switch follows the first pure package rule like the FakeIP
    // marker, but with a weaker bar: any hit except an explicit direct or
    // reject allows the restriction - no rule at all (a plain managed
    // package riding the default outbound, apps and rules empty and no
    // template hit included) allows it too. Which packages actually get
    // the switch is gated by the takeover list in the app page, so an
    // unmanaged legacy follow app never shows one.
    const out = resolveOutbound(pkg);
    const direct = out != null && out !== UNBUILT &&
      (catalog?.groups || []).some(g => g.tag === out && g.type === 'direct');
    return {mode:a?.mode, forced:selectorLive(out),
      lan:(a?.lan === true) || (policy.network?.lan_packages || []).includes(pkg),
      lanAllowed:out !== null && !direct};
  }
  $('add-rule').onclick = () => ruleEditor(); $('add-group').onclick = () => groupEditor();
  for (const {group} of window.studioPresets || []) {
    $('group-presets').hidden = false;
    $('group-presets').append(button('＋ '+group.name, () => {
      if ($('add-group').disabled || !catalog) return;
      if (policy.groups.some(g => g.name === group.name) || catalog.groups.some(g => g.tag === group.name)) {
        alert('已存在同名分组，请直接编辑。'); return;
      }
      if (policy.groups.length >= 128) { alert('最多 128 个分组'); return; }
      policy.groups.push({...clone(group), id:uid()}); refresh();
    }));
  }
  return {reset, directoryChanged, preview, dirty, candidate, committed, renderGroups, setNetwork, setLan, appNetwork, readRoutes,
    get policy(){return policy;},
    get modified(){return ['enabled','rules','groups','network','apps'].some(dirty);} };
};

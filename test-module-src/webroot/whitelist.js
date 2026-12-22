(function () {
  'use strict';
  const core = window.TestWhitelist;
  const $ = id => document.getElementById(id);
  const scripts = '/data/adb/modules/A_sh_singbox_copy_test/scripts/';
  let catalog, page = 'overview';
  const home = window.testHome;
  const sections = {enabled:'enabled', apps:'packages', rules:'rules', groups:'groups'};
  const titles = {apps:'应用', rules:'规则', groups:'分组'};
  const pages = ['overview','groups','rules','apps','subscriptions','logs'];
  let selected = new Set(), original = new Set(), apps = [], revision = '', loadedTarget = '', busy = false, callbackId = 0;
  const changes = new Set();
  const scroll = $('app-scroll'), list = $('apps');
  const rows = new Map(), rowHeight = 58, overscan = 5;
  let inventory, visible = [], framePending = false, searchPending = false;
  const studio = window.createStudio(hint => {
    updateControls();
    if (!busy) message(hint || '', !!hint);
  }, () => ({apps, intercepted:original}), async () => {
    const output = await rootExec('/system/bin/sh ' + core.shellQuote(scripts+'app-routes.sh') + ' ' + core.shellQuote(loadedTarget));
    return JSON.parse(output);
  }, name => home.references(name));
  let standalone=false;
  const paused=id=>standalone && loadedTarget==='custom' && ['apps','rules','groups'].includes(id);
  function showMode(active) {
    standalone=active;
    $('complete-hint').hidden=!paused(page);
    for (const id of ['apps','rules','groups']) {
      $(id+'-panel').inert=busy || paused(id);
      $(id+'-panel').hidden=page!==id || paused(id);
    }
  }
  const subs = window.createSubscriptions(rootExec, scripts, setBusy, async () => {
    catalog = JSON.parse(await rpc('catalog',loadedTarget));
    studio.directoryChanged(catalog);
  }, showMode);
  let mirrorState, mirrorRead;
  const mirrorInput=$('mirror-prefix');
  const mirrorDirty=()=>!!mirrorState && mirrorInput.value!==mirrorState.prefix;
  const dirty = () => changes.size > 0 || studio.modified || subs.dirty || mirrorDirty();
  const pageDirty = id => id === 'apps' ? changes.size > 0 : studio.dirty(sections[id]);
  function message(text, error = false) { $('message').textContent = text; $('message').className = error ? 'notice error' : 'notice'; }
  function rootExec(command, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!window.ksu || typeof window.ksu.exec !== 'function') {
        reject(new Error('当前页面没有管理器 root 桥接。请从 KSU/APatch 的模块 WebUI 入口打开，普通浏览器不能读写配置。')); return;
      }
      const callback = '__copy_test_exec_' + (++callbackId);
      const timeout = setTimeout(() => { delete window[callback]; reject(new Error('管理器命令超时，请刷新确认状态。')); }, timeoutMs);
      window[callback] = (errno, stdout, stderr) => {
        clearTimeout(timeout); delete window[callback];
        if (Number(errno) !== 0) reject(new Error(String(stderr || stdout || `命令失败 (${errno})`)));
        else resolve(String(stdout || ''));
      };
      try { window.ksu.exec(command, '{}', callback); }
      catch (error) { clearTimeout(timeout); delete window[callback]; reject(error); }
    });
  }
  function rpc(op, target, request) {
    const args = op==='shared' || op==='set-shared'
      ? [scripts+'shared-settings.sh', op==='shared'?'read':'save']
      : [scripts + (['mirror','set-mirror'].includes(op) ? 'subscriptions.sh' : ['status','list'].includes(op) ? 'app-whitelist.sh' : 'policy-settings.sh'), op];
    if (target) args.push(target);
    if (request) {
      const bytes = new TextEncoder().encode(JSON.stringify(request));
      const encoded = btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
      if (encoded.length > 120000) throw new Error('草稿过大，超出安全命令长度，请减少条目。');
      args.push(encoded);
    }
    return rootExec('/system/bin/sh ' + args.map(core.shellQuote).join(' '));
  }
  function showMirror(data, saved=false) {
    if (typeof data.prefix!=='string' || !/^[0-9a-f]{64}$/.test(data.revision)) throw Error('代理设置读取失败');
    mirrorState=data; mirrorInput.value=data.prefix;
    mirrorInput.disabled=$('mirror-save').disabled=$('mirror-clear').disabled=false;
    $('mirror-status').textContent=saved?'已保存，请在总览启动或重启核心。':data.prefix?'已设置加速站':'使用原始地址';
    updateControls();
  }
  $('rule-mirror').ontoggle=async()=>{
    if (!$('rule-mirror').open || mirrorState || mirrorRead) return;
    $('mirror-status').textContent='读取中…';
    const read=mirrorRead=rpc('mirror',loadedTarget);
    try { const raw=await read; if (read===mirrorRead) showMirror(JSON.parse(raw)); }
    catch (_) { if (read===mirrorRead) $('mirror-status').textContent='读取失败，请重新展开。'; }
    finally { if (read===mirrorRead) mirrorRead=null; }
  };
  mirrorInput.oninput=()=>{ $('mirror-status').textContent=mirrorDirty()?'尚未保存':''; updateControls(); };
  $('mirror-clear').onclick=()=>{ mirrorInput.value=''; mirrorInput.oninput(); };
  $('mirror-save').onclick=async()=>{
    if (busy || !mirrorState || page!=='rules' || loadedTarget!==$('target').value) return;
    let prefix=mirrorInput.value.trim();
    if (prefix && !prefix.endsWith('/')) prefix+='/';
    if (prefix && !/^https:\/\/[a-zA-Z0-9.-]+(:[1-9]\d{0,4})?\/$/.test(prefix)) {
      $('mirror-status').textContent='请填写 HTTPS 加速站根地址。'; return;
    }
    setBusy(true);
    try { showMirror(JSON.parse(await rpc('set-mirror',loadedTarget,{revision:mirrorState.revision,prefix})),true); }
    catch (_) { $('mirror-status').textContent='保存失败，请检查地址或重新读取配置。'; }
    finally { setBusy(false); }
  };
  let sharedState=null, sharedRead=0;
  const sharedInput=$('shared-enabled');
  const sharedHelp=$('shared-hint').textContent;
  function syncShared() {
    sharedInput.disabled = busy || switching || !sharedState || (standalone && loadedTarget==='custom');
  }
  async function loadShared() {
    if (busy) return;
    sharedState=null; syncShared();
    const request=++sharedRead;
    try {
      const data=JSON.parse(await rpc('shared',loadedTarget));
      if (request!==sharedRead) return;
      if (typeof data.enabled!=='boolean' || !/^[0-9a-f]{64}$/.test(data.revision)) throw Error('bad shape');
      sharedState=data;
      sharedInput.checked=data.enabled;
      $('shared-hint').textContent=sharedHelp;
    } catch (_) {
      if (request!==sharedRead) return;
      sharedState=null; sharedInput.checked=false;
      $('shared-hint').textContent=standalone && loadedTarget==='custom'?'完整配置模式下无法编辑共享代理。':'共享代理状态读取失败，请刷新状态。';
    }
    syncShared();
  }
  sharedInput.addEventListener('change', async () => {
    if (!sharedState || sharedInput.checked===sharedState.enabled || sharedInput.disabled || loadedTarget!==$('target').value) { sharedInput.checked=!!sharedState?.enabled; return; }
    const enabled=sharedInput.checked;
    setBusy(true);
    try {
      const saved=JSON.parse(await rpc('set-shared',loadedTarget,{revision:sharedState.revision,enabled}));
      if (saved?.enabled!==enabled || !/^[0-9a-f]{64}$/.test(saved.revision)) throw Error('请刷新确认共享代理状态。');
      sharedState=saved;
      sharedInput.checked=sharedState.enabled;
      message((enabled?'热点代理已开启':'热点代理已关闭')+' · 待应用，请在总览启动或重启核心。');
    } catch (error) {
      sharedInput.checked=sharedState.enabled;
      message(error.message,true);
    } finally { setBusy(false); }
  });
  function managerPm() {
    if (!window.ksu) return null;
    try {
      if (typeof window.ksu.pm === 'function') {
        const pm = window.ksu.pm();
        if (pm && typeof pm.listPackages === 'function') return pm;
      }
    } catch (_) { /* older managers expose methods directly */ }
    return typeof window.ksu.listPackages === 'function' ? window.ksu : null;
  }
  const serviceSwitch = $('service-enabled');
  let serviceState = 'unknown', statusRequest = 0, switching = false;
  // Studio overview traffic: the loopback panel port plus whether the running
  // config sets an API secret (a boolean only - the secret never reaches here).
  let trafficPanel = {port: 0, secret: false};
  function serviceRpc(op) {
    return rootExec('/system/bin/sh ' + core.shellQuote(scripts+'service-control.sh')+' '+core.shellQuote(op),['start','restart'].includes(op) ? 195000 : 30000);
  }
  const events={try_user:'开始尝试用户模板',try_fallback:'回退：默认模板 + 用户节点',try_default:'回退：完整默认配置',
    building:'构建中',starting:'启动核心',preparing:'修复规则缓存',running:'启动成功 · 用户配置',running_default_providers:'启动成功 · 用户模板 + 默认节点',
    fallback:'启动成功 · 默认模板 + 用户节点',default:'启动成功 · 完整默认配置',setup:'初始化模式 · 代理分组已阻断',
    error:'启动失败',exited:'核心退出',stopped:'已停止',readiness_timeout:'20 秒内未确认就绪',cgroup_error:'无法加入 cgroup',
    invalid_primary:'主清单异常，尝试默认节点',blocked:'默认分组无可用节点，拒绝启动',launch_failed:'核心启动失败',repair_failed:'规则缓存修复失败',
    build_failed_user:'用户模板构建失败',build_failed_fallback:'混合配置构建失败',build_failed_default:'默认配置构建失败',
    nodes_user:'已选择用户节点',nodes_default:'已选择默认节点',nodes_setup:'双方节点为空'};
  let logData;
  function renderLogs() {
    const coreView=$('logs-kind').value==='core';
    $('logs-panel').classList.toggle('core-view',coreView);
    $('logs-events').hidden=coreView;
    $('logs-heading').textContent=coreView?'内核错误与警告':'错误与警告';
    $('logs-note').textContent=coreView?'core.log 最近 64 KiB 的脱敏原文片段与解释。核心日志关闭或另存时可能缺少信息。':'各文件最近 64 KiB 的脱敏原文片段与解释，可能包含此前启动记录。';
    if (!logData) return;
    const {history,errors,kernel,time}=logData;
    $('logs-events').textContent=history || '暂无启动记录';
    $('logs-errors').textContent=(coreView?kernel:errors) || '暂无可识别的错误或警告';
    $('logs-status').textContent=(coreView?'':'最新在前 · 最多 100 条 · ')+'更新于 '+time;
  }
  $('logs-kind').onchange=renderLogs;
  async function showLogs() {
    if ($('logs-refresh').disabled) return;
    $('logs-refresh').disabled=true;
    $('logs-status').textContent='正在读取…';
    try {
      const history=[], errors=[], kernel=[];
      for (const line of (await serviceRpc('logs')).trim().split('\n')) {
        const [date,time,key]=line.split(' ');
        const diagnostic=line.replace('  ↳ 解释：','\n  ↳ 解释：');
        if (Object.hasOwn(events,key)) history.push(date+' '+time+'  '+events[key]);
        else if (line.startsWith('core.log · ')) kernel.push(diagnostic.slice('core.log · '.length));
        else if (line) errors.push(diagnostic);
      }
      logData={history:history.reverse().join('\n'), errors:errors.join('\n\n'), kernel:kernel.join('\n\n'), time:new Date().toLocaleTimeString()};
      renderLogs();
    } catch (_) { $('logs-status').textContent='日志读取失败，请刷新重试。'; }
    finally { $('logs-refresh').disabled=false; }
  }
  $('logs-refresh').onclick=showLogs;
  function syncSwitch() {
    serviceSwitch.checked = ['on','recovering','stopping'].includes(serviceState) && serviceSwitch.getAttribute('aria-busy')!=='true';
    serviceSwitch.disabled = busy || switching || !['on','off','recovering'].includes(serviceState);
    $('refresh-status').disabled = busy || switching;
    $('service-restart').disabled = busy || switching || serviceState!=='on';
    syncShared();
  }
  async function showStatus() {
    const request = ++statusRequest;
    const labels = {setup:'初始化模式 · 代理分组已阻断',running:'用户配置', running_default_providers:'用户配置 · 默认节点', fallback:'默认配置 · 用户节点',
      default:'完整默认配置', building:'构建中', starting:'启动中', preparing:'修复缓存', error:'启动失败', exited:'核心退出', stopped:'已停止'};
    try {
      const fields = (await serviceRpc('state')).trim().split(/\s+/);
      const [state, status, cost, build, launch, repair] = fields;
      if (request !== statusRequest) return;
      serviceState = state;
      showMode(fields.includes('selected=complete'));
      const port = Number(fields.find(s => /^panel=\d{1,5}$/.test(s))?.slice(6));
      trafficPanel = {port: port > 0 && port <= 65535 ? port : 0, secret: fields.includes('secret=1')};
      $('core-panel').href = `http://127.0.0.1:${port > 0 && port <= 65535 ? port : 9999}/ui/`;
      const hint = $('fallback-hint');
      hint.hidden = state !== 'on' || (status !== 'setup' && !fields.includes('fallback=empty'));
      hint.textContent = hint.hidden ? '' : status === 'setup'
        ? '⚠️ 请先配置兜底节点。顶部切换到「默认模板」→「订阅」，添加来源后在总览启动或重启核心。若 providers.json 已声明来源，请先补全对应节点或将清单改为 []。确认兜底可用后，再调整用户配置。'
        : '⚠️ 当前使用用户节点，尚未配置兜底。建议切换到「默认模板」→「订阅」添加来源。';
      if (fields.includes('source=complete')) labels.running='完整 Sing-box 配置';
      const text = {on:'运行中 · '+labels[status],off:status==='error'?'已停止 · 上次启动失败':'已停止',
        blocked:'请确认 Test 已启用、安装已完成且原模块已停用',recovering:'守护进程运行中 · '+(labels[status] || '恢复中'),stopping:'正在停止…'};
      $('runtime').textContent = (text[state] || '无法确认进程身份，请刷新状态') + (Number(cost) > 0 ? `\n上次启动耗时 ${(cost/10).toFixed(1)} 秒` : '');
      if (state==='on' && fields.includes('selected=complete') && !fields.includes('source=complete')) $('runtime').textContent+='\n完整配置未在运行，若已重启请查看日志。';
      const source=fields.map(f=>/^source=(web|primary):(\d+)$/.exec(f)).find(Boolean);
      if (state==='on' && source) $('runtime').textContent+='\n节点来源：'+(source[1]==='web'?'订阅页':'自定义清单')+' · 已加载 '+source[2]+' 个';
      if ([build, launch, repair].every(n => /^\d+$/.test(n))) {
        $('runtime').textContent += ` · 构建与检查 ${(build/10).toFixed(1)} 秒 · 启动 ${(launch/10).toFixed(1)} 秒` + (Number(repair) ? ` · 修复 ${(repair/10).toFixed(1)} 秒` : '');
      }
    } catch (_) {
      if (request !== statusRequest) return;
      $('fallback-hint').hidden = true;
      serviceState = 'unknown'; $('runtime').textContent = '服务状态读取失败，请刷新状态。';
    }
    syncSwitch();
  }
  $('refresh-status').onclick = () => { if (!busy && !switching) { showStatus(); loadShared(); } };
  serviceSwitch.onchange = () => changeService(serviceSwitch.checked?'start':'stop');
  $('service-restart').onclick = () => changeService('restart');
  async function changeService(op) {
    const start=op==='start', restart=op==='restart';
    if (busy || switching || (home.busy && !home.reading) || page !== 'overview' || serviceSwitch.disabled ||
        (restart ? serviceState!=='on' : start !== (serviceState === 'off'))) { syncSwitch(); return; }
    switching = true; ++statusRequest;
    if (start) serviceSwitch.setAttribute('aria-busy','true');
    setBusy(true); message('');
    $('fallback-hint').hidden=true;
    $('runtime').textContent = restart ? '正在重启 Sing-box 核心，应用已保存配置…' : start ? 'sing box启动中' : '正在停止 Sing-box…';
    // Let WebView paint the locked switch before entering the manager bridge.
    if (start || restart) await new Promise(resolve=>{
      const fallback=setTimeout(resolve,64);
      window.requestAnimationFrame(()=>{ clearTimeout(fallback); setTimeout(resolve,0); });
    });
    let failure = '';
    try { await serviceRpc(op); }
    catch (error) { failure = error.message; }
    await showStatus();
    serviceSwitch.removeAttribute('aria-busy');
    switching = false; setBusy(false);
    if (failure) message(failure,true);
    else if (serviceState !== (op==='stop' ? 'off' : 'on')) message('服务状态尚未确认，请刷新状态。',true);
    else if (restart) message('核心已重启，已加载保存的配置。');
  }
  async function listApps() {
    const pm = managerPm();
    if (pm) {
      try {
        const listed = JSON.parse(pm.listPackages('all'));
        if (!Array.isArray(listed) || listed.some(p => typeof p !== 'string')) throw new Error('Invalid package list');
        const details = [];
        if (typeof pm.getPackagesInfo === 'function') {
          for (let i = 0; i < listed.length; i += 80) {
            const batch = JSON.parse(pm.getPackagesInfo(JSON.stringify(listed.slice(i, i + 80))));
            if (!Array.isArray(batch)) throw new Error('Invalid package details');
            details.push(...batch);
            if (i + 80 < listed.length) await new Promise(resolve => setTimeout(resolve, 0));
          }
        }
        return { names: listed, infos: details, source: details.length ? '管理器包管理 API（应用名 + 包名，按包名合并多用户条目）' : '管理器包管理 API（包名列表，无应用详情）' };
      } catch (_) { /* use Android pm without guessing app labels */ }
    }
    const output = await rpc('list');
    return { names: output.trim().split(/\r?\n/).filter(Boolean), infos: [], source: '兼容模式：Android pm，主用户包名列表（管理器包管理 API 不可用）' };
  }
  function setBusy(value) {
    busy = window.policyBusy = value;
    syncSwitch();
    $('target').disabled = $('reload').disabled = value || home.busy;
    for (const id of pages) $(id+'-panel').inert = value || paused(id);
    for (const id of pages) $(id+'-tab').disabled = value;
    for (const row of rows.values()) row.input.disabled = value;
    updateControls();
    syncShared();
  }
  function updateControls() {
    const counts = {apps:visible.length === apps.length ? '应用白名单' : `筛选结果 ${visible.length} 项`,
      rules:`${studio.policy.rules.length} 条规则`, groups:`${studio.policy.groups.length} 个自定义分组`};
    for (const id of Object.keys(counts)) {
      if (id !== 'apps' && !studio.policy.enabled) counts[id]+=' · 自定义策略已关闭';
      const pending = pageDirty(id);
      if (id !== 'apps') $(id+'-check').disabled = busy || !revision;
      $(id+'-save').disabled = busy || !revision || !pending;
      $(id+'-dirty').hidden = !pending && !(id==='rules' && mirrorDirty());
      const count = $(id === 'apps' ? 'count' : id+'-count');
      count.className = pending ? 'pending' : '';
      count.textContent = revision ? counts[id]+(pending ? ' · 未保存' : '') : '未载入';
    }
    for (const id of ['policy-enabled','add-rule','add-group']) $(id).disabled = busy || !revision;
    $('preview').disabled = busy || !revision || (!catalog?.builtins?.length && !studio.policy.groups.some(g => g.enabled));
    $('history').disabled = busy;
    $('select-visible').disabled = $('clear-visible').disabled = busy || !revision || !visible.length;
    $('visible-count').textContent = revision ? `已勾选 ${selected.size} / ${apps.length}` : '未载入';
  }
  function choose(name, value) {
    if (value) selected.add(name); else selected.delete(name);
    if (original.has(name) === value) changes.delete(name); else changes.add(name);
  }
  function createRow(app) {
      const label = document.createElement('label'); label.className = 'app';
      label.style.height = `${rowHeight}px`;
      const input = document.createElement('input'); input.type = 'checkbox'; input.checked = selected.has(app.packageName); input.disabled = busy;
      input.addEventListener('change', () => {
        if (busy || !revision) { input.checked = selected.has(app.packageName); return; }
        choose(app.packageName, input.checked);
        message('');
        if ($('filter').value === 'selected') filterApps(false); else updateControls();
      });
      const text = document.createElement('span'); text.className = 'app-text';
      const title = document.createElement('strong'); title.textContent = app.label;
      const pkg = document.createElement('small'); pkg.textContent = app.packageName;
      const badge = document.createElement('span'); badge.className = 'app-badge';
      badge.textContent = !app.installed ? '未找到' : app.isSystem === true ? '系统' : app.isSystem === false ? '用户' : '';
      label.title = app.packageName + (app.users.length ? ' · Android 用户 ' + app.users.join('、') : '') + (!app.installed ? ' · 保留原选择，可手动取消' : '');
      const icon = document.createElement('img'); icon.className = 'app-icon'; icon.alt = ''; icon.width = 32; icon.height = 32;
      icon.loading = 'lazy'; icon.decoding = 'async';
      icon.src = app.installed && window.ksu ? 'ksu://icon/' + encodeURIComponent(app.packageName) : 'app-placeholder.svg';
      icon.addEventListener('error', () => { if (!icon.src.endsWith('app-placeholder.svg')) icon.src = 'app-placeholder.svg'; });
      input.setAttribute('aria-label','接管 '+app.label);
      title.append(badge); text.append(title, pkg); label.append(input, text, icon);
      return { label, input };
  }
  // Only attach the visible rows and a short buffer. Retain overlapping rows and their icons.
  function paintRows() {
    if ($('apps-panel').hidden) return;
    const height = scroll.clientHeight;
    const top = Math.max(0, Math.min(scroll.scrollTop, visible.length * rowHeight - height));
    const first = Math.max(0, Math.floor(top / rowHeight) - overscan);
    const end = Math.min(visible.length, Math.ceil((top + height) / rowHeight) + overscan);
    for (const [app, row] of rows) {
      if (row.index < first || row.index >= end || visible[row.index] !== app) {
        row.label.remove(); rows.delete(app);
      }
    }
    let next = null;
    for (let i = end - 1; i >= first; i--) {
      const app = visible[i];
      let row = rows.get(app);
      if (!row) {
        row = createRow(app); row.index = i; rows.set(app, row);
        row.label.style.top = `${i * rowHeight}px`;
        list.insertBefore(row.label, next);
      }
      next = row.label;
    }
  }
  function filterApps(resetScroll = true) {
    searchPending = false;
    const query = $('search').value, filter = $('filter').value;
    visible = !query && filter === 'all' ? apps : apps.filter(core.predicate(query, filter, selected));
    list.style.height = `${visible.length * rowHeight}px`;
    if (resetScroll) scroll.scrollTop = 0;
    $('empty').hidden = !revision || visible.length !== 0;
    paintRows(); updateControls();
  }
  function schedulePaint() {
    if (framePending) return;
    framePending = true;
    window.requestAnimationFrame(() => {
      framePending = false;
      if (searchPending) filterApps(); else paintRows();
    });
  }
  function install(state, scope) {
    core.validatePackages(state.packages);
    if (!/^[0-9a-f]{64}$/.test(state.revision) || state.policy?.version !== 1) throw new Error('无效的配置版本，请重新读取');
    revision = state.revision;
    if (!scope || scope === 'apps') {
      original = new Set(state.packages); selected = new Set(original); changes.clear();
      apps = core.mergeApps(inventory.names, inventory.infos, selected);
    }
    if (scope) studio.committed(sections[scope],state.policy);
    else studio.reset(state.policy, catalog);
    // Custom policy groups are selectable home outbounds; keep catalogs fresh
    // after a policy save, switch or restore without touching home drafts.
    if (!scope || scope === 'groups' || scope === 'enabled') home.refreshOutbounds();
    if (!scope || scope === 'apps') filterApps(false);
  }
  async function load(refresh = false) {
    if (busy || home.busy) { $('target').value = loadedTarget; return; }
    if ((dirty() || home.dirty) && !confirm('重新读取会放弃所有页面未保存的修改，继续吗？')) { $('target').value = loadedTarget; return; }
    const target = $('target').value;
    loadedTarget = target;
    ++sharedRead; sharedState=null; sharedInput.checked=false;
    showMode(standalone);
    mirrorState=mirrorRead=null; $('rule-mirror').open=false; mirrorInput.value='';
    mirrorInput.disabled=$('mirror-save').disabled=$('mirror-clear').disabled=true;
    $('mirror-status').textContent='';
    if (!inventory || refresh) showStatus();
    revision = ''; changes.clear(); selected = new Set(); original = new Set(); apps = [];
    setBusy(true); filterApps(); studio.reset(null,null); message('正在读取策略和应用…');
    catalog = null;
    const resetHome = home.reset(target);
    resetHome.then(() => { if (loadedTarget === target) studio.renderGroups(); });
    subs.reset(target);
    if (refresh) inventory = null;
    $('source').textContent = '读取中……'; $('path').textContent = '';
    try {
      if (!inventory) {
        try { inventory = await listApps(); }
        catch (_) { inventory = {names:[],infos:[],source:'无法获取已安装应用，仅列出配置中的包名。'}; }
      }
      await resetHome;
      catalog = JSON.parse(await rpc('catalog', target));
      install(JSON.parse(await rpc('read', target)));
      const classified = apps.some(app => typeof app.isSystem === 'boolean');
      $('filter-system').disabled = $('filter-user').disabled = !classified;
      if (!classified && ['user','system'].includes($('filter').value)) $('filter').value = 'all';
      $('source').textContent = inventory.source;
      $('path').textContent = target === 'custom' ? '/data/adb/sh_singbox_test/config/include-packages.json' : '/data/adb/sh_singbox_test/defaults/config/include-packages.json';
      message('');
    } catch (error) { apps = []; revision = ''; selected = new Set(); original = new Set(); $('source').textContent = '未载入'; message(error.message, true); }
    finally { setBusy(false); filterApps(); if (page === 'subscriptions') await subs.open(); if (page === 'overview') loadShared(); }
  }
  async function directSave(scope) {
    const toggle = scope === 'rules';
    const control = $('policy-enabled');
    const enabled = control.checked;
    if (busy || scope !== page || !revision || $('target').value !== loadedTarget) {
      if (toggle) control.checked = studio.policy.enabled;
      return;
    }
    const request = {revision};
    if (toggle) {
      if (enabled === studio.policy.enabled) return;
      request.enabled = enabled;
    } else {
      if (!pageDirty('apps')) return;
      if (!selected.size && !confirm('白名单为空会关闭本机 App 的 eBPF 接管；共享网络接管不受影响。确认保存空名单？')) return;
      request.packages = [...selected].sort();
    }
    setBusy(true); message(toggle ? '正在保存自定义策略开关…' : '正在保存白名单…');
    try {
      const saved = JSON.parse(await rpc(toggle ? 'toggle' : 'save-apps', loadedTarget, request));
      if (toggle && saved.policy?.enabled !== enabled) throw Error('未确认开关状态，请重新读取。');
      // The switch commits only enabled, never the rules draft.
      install(saved,toggle ? 'enabled' : scope);
      const result = toggle ? `自定义规则与分组已${enabled ? '开启' : '关闭'}并保存` :
        `白名单已更新，共 ${selected.size} 个应用`;
      message(result+' · 请在总览启动或重启核心。'+(dirty() || home.dirty ? '其他页草稿已保留。' : ''));
    } catch (error) {
      if (toggle) control.checked = studio.policy.enabled;
      message((toggle ? '开关保存未确认，请重新读取。' : '')+error.message,true);
    } finally { setBusy(false); }
  }
  async function submit(scope, op) {
    if (busy || home.busy || scope !== page || !revision || (op === 'save' && !pageDirty(scope))) return;
    if ($('target').value !== loadedTarget) { message('配置目标已改变，请重新读取。', true); return; }
    const title = titles[scope];
    setBusy(true); message(op === 'preview' ? '正在读取本地节点名称…' : `正在检查${title}…`);
    try {
      const request = {revision, policy:studio.candidate(sections[scope])};
      if (op === 'preview') {
        studio.preview(JSON.parse(await rpc('preview',loadedTarget,request)));
        message('已预览启用组的本地缓存，每个来源最多显示 100 个名称。'); return;
      }
      const report = JSON.parse(await rpc('check',loadedTarget,request));
      if (typeof report.warning !== 'boolean') throw Error('候选检查未返回有效结果');
      const off = !request.policy.enabled ? '总开关已关闭，核心检查不包含自定义分组、规则和应用出站。' : '';
      const note = (report.warning ? '候选配置通过检查，但有来源或回退警告。' : (off ? '候选配置' : title)+'通过核心检查。') + off;
      if (op === 'check' || (report.warning && !confirm(note+'仍要保存？'))) { message(note+'未写入配置。'); return; }
      message('检查通过，正在保存…');
      install(JSON.parse(await rpc('save',loadedTarget,request)),scope);
      message(`${title}已保存 · 待应用，请在总览启动或重启核心。` + off + (dirty() || home.dirty ? '其他页草稿已保留。' : ''));
    } catch (error) { message(error.message, true); }
    finally { setBusy(false); }
  }
  $('reload').addEventListener('click', () => load(true));
  $('target').addEventListener('change', () => load());
  $('policy-enabled').addEventListener('change', () => directSave('rules'));
  $('apps-save').addEventListener('click', () => directSave('apps'));
  for (const scope of ['rules','groups']) for (const op of ['save','check']) {
    $(scope+'-'+op).addEventListener('click', () => submit(scope,op));
  }
  $('preview').addEventListener('click', () => submit('groups','preview'));
  $('history').onclick = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const data = JSON.parse(await rpc('history',loadedTarget));
      if (revision && data.revision !== revision) throw Error('配置已变化，请重新读取后查看历史');
      const box = $('backups'); box.replaceChildren();
      if (!data.backups.length) box.textContent = '此模板暂无历史';
      for (const backup of data.backups) {
        const btn = document.createElement('button'); btn.textContent = '恢复 '+backup.slice(0,15)+' · '+backup.slice(-6);
        btn.onclick = async () => {
          if (busy) return;
          if (!catalog) { message('模板目录不可用，请先重新读取。',true); return; }
          if (!confirm('恢复此模板的自定义策略开关、应用、规则和分组？相关草稿将被替换，服务状态和回家路由不受影响。恢复前会备份现有文件。')) return;
          setBusy(true);
          try {
            install(JSON.parse(await rpc('restore',loadedTarget,{revision:data.revision,backup})));
            message('已恢复策略与名单，请检查后在总览启动或重启核心。');
          } catch (error) { message(error.message,true); }
          finally { setBusy(false); }
        };
        box.append(btn);
      }
    } catch (error) { message(error.message,true); }
    finally { setBusy(false); }
  };
  $('search').addEventListener('input', () => { searchPending = true; schedulePaint(); });
  $('filter').addEventListener('change', () => filterApps());
  scroll.addEventListener('scroll', schedulePaint, { passive: true });
  window.addEventListener('resize', schedulePaint);
  window.addEventListener('pageshow', event => { if (event.persisted && !switching) showStatus(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && page === 'overview' && !switching) showStatus(); });
  for (const [id, value] of [['select-visible', true], ['clear-visible', false]]) {
    $(id).addEventListener('click', () => {
      if (busy || !revision) return;
      if (searchPending) filterApps();
      for (const app of visible) choose(app.packageName, value);
      message('');
      for (const row of rows.values()) row.input.checked = value;
      if ($('filter').value === 'selected') filterApps(false); else updateControls();
    });
  }
  const offsets=new Map();
  let animation, gesture;
  const swipeBlocked=()=>busy || switching || (home.busy && !home.reading) || document.querySelector('dialog[open]');
  document.addEventListener('touchstart',event=>{
    gesture=null;
    if (event.touches.length!==1 || swipeBlocked() ||
        event.target.closest('input,textarea,select,button,a,summary,[contenteditable],dialog')) return;
    const {clientX:x,clientY:y}=event.touches[0];
    if (x<24 || x>window.innerWidth-24) return;
    gesture={x,y,page};
  },{passive:true});
  document.addEventListener('touchmove',event=>{
    if (!gesture) return;
    const point=event.touches[0];
    const dy=Math.abs(point.clientY-gesture.y);
    if (event.touches.length!==1 || (dy>12 && dy>Math.abs(point.clientX-gesture.x))) gesture=null;
  },{passive:true});
  document.addEventListener('touchcancel',()=>{gesture=null;},{passive:true});
  document.addEventListener('touchend',event=>{
    const start=gesture; gesture=null;
    if (!start || start.page!==page || event.touches.length || swipeBlocked() || !window.getSelection().isCollapsed) return;
    const point=event.changedTouches[0], dx=point.clientX-start.x;
    if (Math.abs(dx)<Math.max(52,Math.min(84,window.innerWidth*0.15)) || Math.abs(dx)<1.8*Math.abs(point.clientY-start.y)) return;
    const next=pages[pages.indexOf(page)-Math.sign(dx)];
    if (next) $(next+'-tab').click();
  },{passive:true});
  for (const id of pages) {
    $(id+'-tab').addEventListener('click', () => {
      const direction=Math.sign(pages.indexOf(id)-pages.indexOf(page));
      offsets.set(page,window.scrollY);
      page = id;
      for (const p of pages) {
        $(p+'-panel').hidden = page !== p;
        $(p+'-tab').setAttribute('aria-pressed',String(page === p));
      }
      showMode(standalone);
      $('message').hidden = page === 'subscriptions' || page === 'logs';
      $('target').parentElement.hidden = $('reload').hidden = page === 'logs';
      $('logs-title').hidden = $('logs-refresh').hidden = page !== 'logs';
      if (page === 'logs') showLogs();
      $('overview-help').hidden = page !== 'overview';
      if (page === 'overview' && !switching) { showStatus(); loadShared(); }
      if (revision || paused(page)) message('');
      if (page==='subscriptions') subs.open();
      if (page === 'apps') paintRows();
      if (page === 'groups') studio.renderGroups();
      if (direction) {
        animation?.finish();
        window.scrollTo(0,offsets.get(page)||0);
        const panel=$(page+'-panel');
        if (panel.animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          // Stay inside the narrowest page gutter, including on small phones.
          const shift=8;
          animation=panel.animate([{transform:`translateX(${direction*shift}px)`,opacity:0.82},
            {transform:'translateX(0)',opacity:1}],{duration:175,easing:'cubic-bezier(.2,.75,.25,1)'});
        }
      }
    });
  }
  window.addEventListener('beforeunload', event => { if (dirty() || $('editor').open) { event.preventDefault(); event.returnValue = ''; } });
  load();
})();

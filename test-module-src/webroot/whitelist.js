(function () {
  'use strict';
  const core = window.TestWhitelist;
  // Capture at load: removing a stamped identity later cannot downgrade writes.
  const strictBuildIdentity = !!document.querySelector('meta[name="studio-build-id"]');
  const $ = id => document.getElementById(id);
  const scripts = '/data/adb/modules/A_sh_singbox_copy_test/scripts/';
  let catalog, page = 'overview';
  const home = window.testHome;
  const sections = {enabled:'enabled', apps:'packages', rules:'rules', groups:'groups', network:'network'};
  const titles = {apps:'应用', rules:'规则', groups:'分组'};
  // Only panels with a dedicated entry participate. core-panel is the external dashboard link.
  const layout = window.StudioLayout.compile(window.StudioLayout.pages);
  const tabs = layout.tabs.map(tab => tab.id);
  const topPage = id => layout.page(id).parent || id;
  const pages = layout.pages.filter(item => $(item.id+'-tab')).map(item => item.id);
  const panelFor = id => $($(id+'-tab').getAttribute('aria-controls'));
  const bar = document.querySelector('nav'), menu = $('settings-menu');
  for (const id of tabs) bar.appendChild($(id+'-tab'));
  for (const id of pages) {
    if (layout.page(id).parent === 'settings') menu.appendChild($(id+'-tab'));
  }
  const back = $('settings-back');
  const navigation = [back, ...pages.map(id => $(id+'-tab'))];
  back.addEventListener('click', () => {
    const origin = $(page+'-tab');
    $('settings-tab').click();
    if (page === 'settings') origin.focus({preventScroll:true});
  });
  for (const component of layout.page('overview').shortcuts) {
    const target = layout.owner(component);
    if (!pages.includes(target.id)) continue;
    const shortcut = document.createElement('button');
    shortcut.type = 'button';
    shortcut.dataset.open = component;
    shortcut.textContent = target.title;
    shortcut.setAttribute('aria-controls', panelFor(target.id).id);
    shortcut.addEventListener('click', () => $(target.id+'-tab').click());
    $('overview-shortcuts').appendChild(shortcut);
    navigation.push(shortcut);
  }
  // The policy and home editors update their own independent indicators.
  new MutationObserver(() => {
    $('settings-dirty').hidden = !menu.querySelector('i:not([hidden])');
  }).observe(menu, {subtree:true, attributes:true, attributeFilter:['hidden']});
  let selected = new Set(), original = new Set(), apps = [], revision = '', loadedTarget = '', busy = false, callbackId = 0;
  const changes = new Set();
  const scroll = $('app-scroll'), list = $('apps');
  const rows = new Map(), rowHeight = 58, overscan = 5;
  let inventory, visible = [], framePending = false, searchPending = false;
  const studio = window.createStudio(hint => {
    updateControls();
    if (!busy) message(hint || '', !!hint);
  }, () => ({apps, intercepted:original, createAppIcon}), async () => {
    const output = await rootExec('/system/bin/sh ' + core.shellQuote(scripts+'app-routes.sh') + ' ' + core.shellQuote(loadedTarget));
    return JSON.parse(output);
  }, name => home.references(name));
  let standalone=false;
  const splitPages = ['apps','rules','home','groups'];
  const paused=id=>standalone && loadedTarget==='custom' && splitPages.includes(id);
  function showMode(active) {
    standalone=active;
    $('complete-hint').hidden=!(paused(page) || (page==='network' && networkLocked()));
    syncNetwork();
    for (const id of splitPages) {
      panelFor(id).inert=busy || paused(id);
      panelFor(id).hidden=page!==id || paused(id);
    }
  }
  const subs = window.createSubscriptions(rootExec, scripts, setBusy, async () => {
    catalog = JSON.parse(await rpc('catalog',loadedTarget));
    studio.directoryChanged(catalog);
  }, showMode, () => { if (!switching) showStatus(); });
  let mirrorState, mirrorRead;
  const mirrorInput=$('mirror-prefix');
  const mirrorDirty=()=>!!mirrorState && mirrorInput.value!==mirrorState.prefix;
  const dirty = () => changes.size > 0 || studio.modified || subs.dirty || mirrorDirty();
  const pageDirty = id => id === 'apps' ? changes.size > 0 || studio.dirty('apps') : studio.dirty(sections[id]);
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
    // A mismatch (or unconfirmed stamped build) freezes configuration writes; reads,
    // checks and service/panel actions stay untouched. The shared guard is
    // defined in the version block below and exposed on window for the
    // independent scripts (home, subscriptions) to reuse.
    if (['save','toggle','save-apps','set-shared','set-mirror','restore'].includes(op))
      window.__studioGuardConfigWrite?.({save:'保存配置', toggle:'保存开关', 'save-apps':'保存白名单',
        'set-shared':'保存共享设置', 'set-mirror':'保存加速设置', restore:'恢复历史配置'}[op]);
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
  function networkLocked() { return standalone && loadedTarget === 'custom'; }
  function networkAvailable() {
    return page === 'network' && !panelFor('network').hidden && !networkLocked() && loadedTarget === $('target').value;
  }
  function networkActive() { return networkAvailable() && !panelFor('network').inert; }
  function showMirror(data, saved=false) {
    if (typeof data.prefix!=='string' || !/^[0-9a-f]{64}$/.test(data.revision)) throw Error('代理设置读取失败');
    mirrorState=data; mirrorInput.value=data.prefix;
    $('mirror-status').textContent=saved?'已保存，请在总览启动或重启核心。':data.prefix?'已设置加速站':'使用原始地址';
    updateControls();
  }
  $('rule-mirror').ontoggle=async()=>{
    if (!networkActive() || !$('rule-mirror').open || mirrorState || mirrorRead) return;
    $('mirror-status').textContent='读取中…';
    const read=mirrorRead=rpc('mirror',loadedTarget);
    try { const raw=await read; if (read===mirrorRead) showMirror(JSON.parse(raw)); }
    catch (_) { if (read===mirrorRead) $('mirror-status').textContent='读取失败，请重新展开。'; }
    finally { if (read===mirrorRead) mirrorRead=null; }
  };
  mirrorInput.oninput=()=>{ $('mirror-status').textContent=mirrorDirty()?'尚未保存':''; updateControls(); };
  $('mirror-clear').onclick=()=>{
    if (!networkActive() || mirrorInput.disabled) return;
    mirrorInput.value=''; mirrorInput.oninput();
  };
  $('mirror-save').onclick=async()=>{
    if (busy || !networkActive() || mirrorInput.disabled || !mirrorDirty()) return;
    let prefix=mirrorInput.value.trim();
    if (prefix && !prefix.endsWith('/')) prefix+='/';
    if (prefix && !/^https:\/\/[a-zA-Z0-9.-]+(:[1-9]\d{0,4})?\/$/.test(prefix)) {
      $('mirror-status').textContent='请填写 HTTPS 加速站根地址。'; return;
    }
    setBusy(true);
    try {
      const saved=JSON.parse(await rpc('set-mirror',loadedTarget,{revision:mirrorState.revision,prefix}));
      if (saved.prefix !== prefix) throw Error('加速站保存结果不一致');
      showMirror(saved,true);
    }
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
  // Whitelisted, desensitized event vocabulary: label, kind (ok/bad/warn/info)
  // and an optional safe-operation tip shown under failure lines. Raw watcher
  // keys outside this map are never echoed back to the page.
  const events={try_user:{t:'开始尝试用户模板',k:'info'},try_fallback:{t:'回退：默认模板 + 用户节点',k:'info'},
    try_default:{t:'回退：完整默认配置',k:'info'},building:{t:'构建中',k:'info'},starting:{t:'启动核心',k:'info'},
    preparing:{t:'修复规则缓存',k:'info'},running:{t:'启动成功 · 用户配置',k:'ok'},
    running_default_providers:{t:'启动成功 · 用户模板 + 默认节点',k:'ok'},fallback:{t:'启动成功 · 默认模板 + 用户节点',k:'ok'},
    default:{t:'启动成功 · 完整默认配置',k:'ok'},setup:{t:'初始化模式 · 代理分组已阻断',k:'warn',
      a:'双方节点均为空。请切到「默认模板」，在「订阅」添加来源后重启核心。'},
    error:{t:'启动失败',k:'bad',a:'查看下方错误摘要中的文件与行列，修正后点「重启 Sing-box 核心」。'},
    exited:{t:'核心退出',k:'bad',a:'请查看下方错误摘要；频繁退出时检查节点文件与内核日志。'},
    stopped:{t:'已停止',k:'info'},readiness_timeout:{t:'20 秒内未确认就绪',k:'bad',
      a:'核心可能仍在启动，请回总览点「刷新状态」确认；长时间未就绪请重启核心。'},
    cgroup_error:{t:'无法加入 cgroup',k:'bad',a:'核心无法进入独立 cgroup，请重启设备后再试；仍失败请携带日志反馈。'},
    supervisor_cgroup_failed:{t:'守护进程无法进入独立 cgroup',k:'bad',
      a:'守护进程未通过身份检查，已停止保护。请重启设备后再试；仍失败请携带日志反馈。'},
    invalid_primary:{t:'主清单异常，尝试默认节点',k:'warn',a:'providers.json 无法使用，请到「订阅」检查主清单或改用订阅来源。'},
    blocked:{t:'默认分组无可用节点，拒绝启动',k:'bad',a:'请切到「默认模板」，在「订阅」添加可用来源并保存，再重启核心。'},
    launch_failed:{t:'核心启动失败',k:'bad',a:'常见为端口被占用或配置无法执行，请对照下方错误摘要处理。'},
    repair_failed:{t:'规则缓存修复失败',k:'bad',a:'下次启动会自动重试；仍失败请重新读取配置后重启核心。'},
    build_failed_user:{t:'用户模板构建失败',k:'bad',a:'下方错误摘要会指明文件与行列，修正用户配置后重启核心。'},
    build_failed_fallback:{t:'混合配置构建失败',k:'bad',a:'请查看下方错误摘要，或在「订阅」检查用户节点来源。'},
    build_failed_default:{t:'默认配置构建失败',k:'bad',a:'默认模板也构建失败，请按下方错误摘要修复基础配置。'},
    nodes_user:{t:'已选择用户节点',k:'info'},nodes_default:{t:'已选择默认节点',k:'info'},
    nodes_setup:{t:'双方节点为空',k:'warn',a:'代理分组已阻断，请先在默认模板配置兜底来源。'}};
  const marks={ok:'✓',bad:'✕',warn:'⚠',info:'·'};
  // service-control.sh CONFIG_DIAG vocabulary: the exact whitelisted template
  // paths and parse reasons the backend may emit, mirrored so those already
  // desensitized lines are all kept verbatim while anything else is dropped.
  const configDiag=/^(?:(?:defaults\/)?config\/(?:subscriptions\/template\/)?(?:config|base|route|dns|groups|providers|home-network|policy|include-packages)\.json|生成配置（非原文件）)(?: 第\d+行第\d+列)? · (?:文件缺失或路径不安全|来源校验失败，请检查类型、路径、地址、启用状态及节点文件|重复的 JSON 键|键名后缺少冒号|缺少逗号或结束括号|结束括号前多了逗号|括号不匹配|键名必须使用双引号|字符串缺少结束引号|非法转义|字符串含未转义控制字符|缺少值或值格式错误|根元素后存在多余内容|文件为空或内容未结束|根元素必须是数组|根元素必须是对象|嵌套过深|字段类型错误|核心不支持该字段|标签重复或为空)$/;
  let logData;
  // Each rendered line is one span carrying a severity class, so the service
  // event stream and the error/warn diagnostics stay visually distinct in
  // both themes; only already-desensitized server text is ever displayed.
  function paintLog(pre, entries, emptyText, gap='\n') {
    if (!entries.length) { pre.textContent=emptyText; return; }
    pre.replaceChildren();
    for (let i=0;i<entries.length;i++) {
      if (i) pre.append(document.createTextNode(gap));
      pre.append(entries[i]);
    }
  }
  function renderLogs() {
    const coreView=$('logs-kind').value==='core';
    $('logs-panel').classList.toggle('core-view',coreView);
    for (const id of ['logs-events','logs-events-heading','logs-events-note']) $(id).hidden=coreView;
    $('logs-heading').textContent=coreView?'内核错误与警告':'错误与警告';
    $('logs-note').textContent=coreView?'核心日志最近 64 KiB 的脱敏摘要，关闭或另存时可能不全。'
      :'最近 64 KiB 脱敏诊断，可能包含旧记录。';
    $('logs-raw-heading').textContent=coreView?'内核日志原文':'服务日志原文';
    if (!logData) return;
    const {history,errors,kernel,counts,latest,time}=logData;
    paintLog($('logs-events'),history,'暂无启动记录 · 在总览开启或重启服务后，这里按时间列出每次尝试与回退。');
    paintLog($('logs-errors'),coreView?kernel:errors,
      coreView?'暂无内核错误或警告 · 核心日志被关闭或另存到其他文件时，可能没有记录。'
        :'暂无可识别的错误或警告 · 构建或启动失败时，这里会列出文件、行列与解释。','\n\n');
    $('logs-status').textContent=coreView
      ?`已载入内核记录 ${counts.kernel} 条 · 更新于 ${time}`
      :`最新在前 · 启动 ${counts.events} 条 · 诊断 ${counts.errors} 条 · 最近记录 ${latest||'—'} · 更新于 ${time}`;
  }
  $('logs-kind').onchange=()=>{ renderLogs(); $('logs-raw-tools').open=false; loadRawLogs(); };
  // On-device raw log view (log plan A): read-only, never desensitized. The
  // raw text is rendered only via textContent in a wrapping, height-capped
  // pre that is deliberately not copyable, never stored and never sent
  // anywhere. A request token invalidates on kind switch, page leave and
  // backgrounding, so a late reply can never backfill a cleared view. Only
  // the currently visible successful text can ever be shared, and raw
  // sharing always goes through an explicit risk confirmation.
  const logKind=()=>$('logs-kind').value==='core'?'core':'service';
  const rawRefused='原文暂不可用（可能正在读取、读取失败或已切换类型），请刷新后重试。';
  let rawReady=false, rawToken=0;
  const rawUsable=()=>rawReady && page==='logs' && !document.hidden;
  const rawView=window.StudioLogsView.create({
    async logs(kind) {
      const rawText=await serviceRpc(kind==='core'?'logs-raw-core':'logs-raw-module');
      return {kind,rawText,status:'loaded'};
    },
    render(model) {
      rawReady=model.status==='loaded' && !!model.rawText;
      $('logs-raw').textContent=model.status==='loaded'
        ? model.rawText || '暂无日志原文 · 核心未运行或日志已另存时可能为空。' : '';
    },
    toast() { $('logs-raw').textContent='原文读取失败，请刷新重试；下方脱敏摘要不受影响。'; },
    confirm(risk) { return confirm(risk) && rawUsable(); },
    writeClipboard(text) {
      const token=rawToken;
      return copyText($('logs-copy-raw'),text,()=>token===rawToken && rawUsable());
    },
    download(_,text) {
      $('logs-status').textContent=exportText(text,'singbox-logs-raw')
        ? '已发起原文导出（本地 txt，未脱敏）：请妥善保管文件；若未弹出保存，请改用「复制原文」。'
        : '原文导出不可用，可能浏览器不支持下载，请改用「复制原文」。';
    }
  });
  function clearRawLogs() {
    rawToken++;
    rawView.reset();
    $('logs-raw-tools').open=false;
  }
  function loadRawLogs() {
    if (page!=='logs' || document.hidden) return;
    // Reset even on same-kind refresh so a failure cannot expose the old model.
    rawToken++;
    rawView.reset();
    rawView.toggleKind(logKind());
    $('logs-raw').textContent='正在读取原文…';
    return rawView.refresh();
  }
  // True only while the sanitized entries on screen come from a read that
  // finished successfully: while a read is running or the last one failed,
  // stale or placeholder text must never be shared.
  let logsReady=false;
  async function showLogs() {
    if ($('logs-refresh').disabled) return;
    $('logs-refresh').disabled=true;
    logsReady=false;
    logData=null;
    $('logs-events').replaceChildren();
    $('logs-errors').replaceChildren();
    $('logs-status').textContent='正在读取日志…';
    loadRawLogs();
    try {
      const history=[], errors=[], kernel=[];
      for (const line of (await serviceRpc('logs')).trim().split('\n')) {
        const watched=/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (\S+)$/.exec(line);
        if (watched) {
          // Own properties only: a key like "constructor" must never resolve.
          if (Object.hasOwn(events,watched[2])) history.push({stamp:watched[1],event:events[watched[2]]});
          continue;
        }
        // CONFIG_DIAG lines carry no log prefix and no explanation marker;
        // the backend whitelist above already fully desensitized them.
        if (configDiag.test(line)) {
          const span=document.createElement('span');
          span.className='log-bad copyable';
          span.tabIndex=0;
          span.textContent=line;
          errors.push(span);
          continue;
        }
        const diagnostic=/^(watcher|build|fallback-build|default-build|rule-prepare|error|core)\.log · /.exec(line);
        if (diagnostic && line.includes('  ↳ 解释：')) {
          const rest=line.slice(diagnostic[0].length).replace('  ↳ 解释：','\n  ↳ 解释：');
          const severe=/^(?:\d{4}-\d{2}-\d{2} [\d:.]+ )?(ERROR|WARN|FATAL|PANIC)(?:\[[^\]]*\])? · /.exec(rest);
          const span=document.createElement('span');
          span.className=(severe && severe[1]!=='WARN' ? 'log-bad' : 'log-warn')+' copyable';
          span.tabIndex=0;
          span.textContent=rest;
          (diagnostic[1]==='core'?kernel:errors).push(span);
        }
        // Any other line shape is dropped instead of echoed back.
      }
      history.reverse();
      logData={history:history.map(e=>{
        const span=document.createElement('span');
        span.className='log-'+e.event.k+' copyable';
        span.tabIndex=0;
        span.textContent=`${e.stamp} ${marks[e.event.k]} ${e.event.t}`+(e.event.a?`\n  ↳ 建议：${e.event.a}`:'');
        return span;
      }),errors,kernel,counts:{events:history.length,errors:errors.length,kernel:kernel.length},
        latest:history[0]?.stamp,time:new Date().toLocaleTimeString()};
      logsReady=true;
      renderLogs();
    } catch (_) { $('logs-status').textContent='日志读取失败，请刷新重试。'; }
    finally { $('logs-refresh').disabled=false; }
  }
  $('logs-refresh').onclick=showLogs;
  // Summary and raw sharing (log plan A step 3). The summary buttons share
  // only recognized, already desensitized entries of the current kind - never
  // the raw text and never stale data from a read that is running or failed.
  function summaryText() {
    if (!logsReady || !logData) return '';
    const texts=entries=>entries.map(span=>span.textContent);
    return window.StudioLogsView.summaryText({kind:logKind(),history:texts(logData.history),
      errors:texts(logData.errors),kernel:texts(logData.kernel)});
  }
  function summaryRefused() {
    $('logs-status').textContent=logsReady?'当前类型没有可复制的脱敏摘要，也不会改用原文。'
      :'日志尚未就绪或上次读取失败，暂不提供摘要，请刷新后重试。';
  }
  // A local txt download. The page only reports that the download was
  // started - a WebView may not support downloads at all and nothing here
  // can confirm the file was actually saved.
  function exportText(text, base) {
    let url='';
    try {
      const stamp=new Date(), pad=n=>String(n).padStart(2,'0');
      const name=`${base}-${stamp.getFullYear()}${pad(stamp.getMonth()+1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.txt`;
      const blob=new Blob(['\ufeff'+text],{type:'text/plain;charset=utf-8'});
      url=URL.createObjectURL(blob);
      const a=document.createElement('a');
      a.href=url; a.download=name;
      document.body.append(a); a.click(); a.remove();
    } catch (_) {
      try { if (url) URL.revokeObjectURL(url); } catch (_) {}
      return false;
    }
    setTimeout(()=>{ try { URL.revokeObjectURL(url); } catch (_) {} },0);
    return true;
  }
  $('logs-copy-summary').onclick=async()=>{
    const text=summaryText();
    if (!text) { summaryRefused(); return; }
    const snapshot=logData, kind=logKind();
    await copyText($('logs-copy-summary'),text,()=>logsReady && logData===snapshot && logKind()===kind && page==='logs' && !document.hidden);
  };
  $('logs-export-summary').onclick=()=>{
    const text=summaryText();
    if (!text) { summaryRefused(); return; }
    $('logs-status').textContent=exportText(text,'singbox-logs-summary')
      ? '已发起摘要导出（本地 txt）；若未弹出保存，请改用「复制脱敏摘要」。'
      : '导出不可用，可能浏览器不支持下载，请改用「复制脱敏摘要」。';
  };
  $('logs-copy-raw').onclick=()=>{
    if (!rawUsable()) { $('logs-status').textContent=rawRefused; return; }
    return rawView.copyRaw();
  };
  $('logs-export-raw').onclick=()=>{
    if (!rawUsable()) { $('logs-status').textContent=rawRefused; return; }
    rawView.exportRaw();
  };
  // One-tap copy: the top status notices and every rendered log entry copy
  // exactly the desensitized text already on screen - no request, no
  // storage. Long-press text selection and keyboard focus stay available,
  // and the original textContent and hidden state are never modified.
  const copyPick='#message,#sub-message,#home-message,#logs-status,.copyable';
  // One feedback timer per element: re-tapping the same element resets its
  // own countdown, so flags on other entries never linger past 1.6s.
  const copyTimers=new WeakMap();
  function copyFlash(el,ok) {
    el.classList.remove('copy-ok','copy-fail');
    el.classList.add(ok?'copy-ok':'copy-fail');
    clearTimeout(copyTimers.get(el));
    copyTimers.set(el,setTimeout(() => { el.classList.remove('copy-ok','copy-fail'); copyTimers.delete(el); },1600));
  }
  // text lets button handlers share assembled text (the summary) or the
  // captured raw string; guard, when given, is re-checked after an async
  // clipboard failure - if it no longer passes (the user left the page or
  // backgrounded), the textarea fallback must not paste the text.
  async function copyText(el, text, guard) {
    if (text===undefined) text=el.textContent;
    if (!text.trim()) return;
    let ok=false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText==='function') {
      try { await navigator.clipboard.writeText(text); ok=true; }
      catch (_) { ok=false; }
    }
    if (!ok && guard && !guard()) { copyFlash(el,false); return; }
    if (!ok) {
      // WebViews without the async clipboard API (or without the grant):
      // copy through a temporary off-screen textarea, then clean it up and
      // hand focus back to whatever the reader was doing.
      const active=document.activeElement;
      const box=document.createElement('textarea');
      box.value=text;
      box.setAttribute('aria-hidden','true');
      box.style.cssText='position:fixed;left:-9999px;top:0';
      document.body.append(box);
      box.select();
      try { ok=typeof document.execCommand==='function' && document.execCommand('copy'); }
      catch (_) { ok=false; }
      box.remove();
      if (active && typeof active.focus==='function') active.focus();
    }
    copyFlash(el,ok);
  }
  // A live text selection (long-press) always wins over the copy tap.
  const copyTarget=event => {
    const el=event.target && event.target.closest ? event.target.closest(copyPick) : null;
    if (!el || !el.textContent.trim()) return null;
    const selection=window.getSelection();
    return selection && !selection.isCollapsed && selection.anchorNode && el.contains(selection.anchorNode) ? null : el;
  };
  document.addEventListener('click',event => { const el=copyTarget(event); if (el) copyText(el); });
  document.addEventListener('keydown',event => {
    if (event.key!=='Enter' && event.key!==' ' && event.key!=='Spacebar') return;
    const el=copyTarget(event);
    if (!el) return;
    event.preventDefault();
    copyText(el);
  });
  function syncSwitch() {
    serviceSwitch.checked = ['on','recovering','stopping'].includes(serviceState) && serviceSwitch.getAttribute('aria-busy')!=='true';
    serviceSwitch.disabled = busy || switching || !['on','off','recovering'].includes(serviceState);
    $('refresh-status').disabled = busy || switching;
    $('service-restart').disabled = busy || switching || serviceState!=='on';
    syncShared();
    // A complete-config state read also pauses the network strategy editor.
    syncNetwork();
  }
  // #runtime renders through safe DOM calls only - the state reply is plain
  // text inside textContent nodes, never markup. The regular reply is three
  // block lines: the status plus the last-start duration on one flex row
  // (the duration pushed to the right edge), then the node source line, then
  // the build/start/repair timing line.
  function renderRuntime(main, duration, lines) {
    const box = $('runtime');
    box.replaceChildren();
    const row = document.createElement('div');
    row.className = 'rt-row';
    const label = document.createElement('span');
    label.className = 'rt-main';
    label.textContent = main;
    row.append(label);
    if (duration) {
      const right = document.createElement('span');
      right.className = 'rt-cost';
      right.textContent = duration;
      row.append(' ', right);
    }
    box.append(row);
    for (const [cls, text] of lines || []) {
      box.append('\n');
      const line = document.createElement('div');
      line.className = cls;
      line.textContent = text;
      box.append(line);
    }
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
      const policyFields=fields.filter(field=>field.startsWith('policy='));
      if (state==='on' && !fields.includes('source=complete') &&
          ['running','running_default_providers'].includes(status) && policyFields.length===1 &&
          ['policy=builtin','policy=user'].includes(policyFields[0])) {
        text.on='运行中 · '+(policyFields[0]==='policy=builtin'?'内置策略规则':'用户策略规则')+
          ' · '+(status==='running'?'用户节点':'兜底节点');
      }
      const source=fields.map(f=>/^source=(web|primary):(\d+)$/.exec(f)).find(Boolean);
      // Every extra line keeps its original condition: a reply without a
      // source, without numeric timings or without the complete-config
      // mismatch simply renders fewer lines.
      const lines=[];
      if (state==='on' && fields.includes('selected=complete') && !fields.includes('source=complete')) lines.push(['rt-warn','完整配置未在运行，若已重启请查看日志。']);
      if (state==='on' && source) lines.push(['rt-source','节点来源：'+(source[1]==='web'?'订阅页':'自定义清单')+' · 已加载 '+source[2]+' 个']);
      if ([build, launch, repair].every(n => /^\d+$/.test(n))) lines.push(['rt-build',`构建与检查 ${(build/10).toFixed(1)} 秒 · 启动 ${(launch/10).toFixed(1)} 秒` + (Number(repair) ? ` · 修复 ${(repair/10).toFixed(1)} 秒` : '')]);
      renderRuntime(text[state] || '无法确认进程身份，请刷新状态', Number(cost) > 0 ? `上次启动耗时 ${(cost/10).toFixed(1)} 秒` : '', lines);
      // The subscriptions title leads with the effective providers. The tier
      // words name the template/node mix, the parenthetical the source and
      // count - both strictly from fields this same reply already carried,
      // never inferred, so a missing field states nothing it cannot prove.
      let live;
      if (fields.includes('source=complete')) live='完整配置 · 不与散装配置和订阅叠加';
      else if (state!=='on') live={off:'核心已停止，无生效来源',blocked:'服务被阻断，无生效来源',
        recovering:'守护进程恢复中，生效来源待确认',stopping:'正在停止，无生效来源'}[state]||'状态未确认，请刷新';
      else if (status==='setup') live='初始化模式 · 代理分组已阻断，无生效来源';
      else {
        const tier={running:'用户模板 · 用户节点',running_default_providers:'用户模板 · 默认节点兜底',
          fallback:'默认模板 · 用户节点',default:'默认模板 · 默认节点'}[status]||labels[status]||'状态未确认';
        live=tier+(source?`（${source[1]==='web'?'订阅页导入':'providers.json'} ${source[2]} 个）`:'');
      }
      $('sub-live').textContent='当前生效的 Providers：'+live;
    } catch (_) {
      if (request !== statusRequest) return;
      $('fallback-hint').hidden = true;
      serviceState = 'unknown'; renderRuntime('服务状态读取失败，请刷新状态。');
      // A failed state read leaves the effective providers unknown - never
      // a guess and never the previous line.
      $('sub-live').textContent = '当前生效的 Providers：未知 · 状态读取失败，请刷新。';
    }
    syncSwitch();
  }
  $('refresh-status').onclick = () => { if (!busy && !switching) { showStatus(); loadShared(); } };
  serviceSwitch.onchange = () => changeService(serviceSwitch.checked?'start':'stop');
  $('service-restart').onclick = () => changeService('restart');
  // Let WebView paint locked controls before a manager-bridge call: rAF plus
  // the next task, with the 64ms timeout as the fallback when no frame ever
  // arrives - never a fixed sleep.
  function nextPaint() {
    return new Promise(resolve=>{
      const fallback=setTimeout(resolve,64);
      window.requestAnimationFrame(()=>{ clearTimeout(fallback); setTimeout(resolve,0); });
    });
  }
  async function changeService(op) {
    const start=op==='start', restart=op==='restart';
    if (busy || switching || (home.busy && !home.reading) || page !== 'overview' || serviceSwitch.disabled ||
        (restart ? serviceState!=='on' : start !== (serviceState === 'off'))) { syncSwitch(); return; }
    switching = true; ++statusRequest;
    if (start) serviceSwitch.setAttribute('aria-busy','true');
    setBusy(true); message('');
    $('fallback-hint').hidden=true;
    renderRuntime(restart ? '正在重启 Sing-box 核心，应用已保存配置…' : start ? 'sing box启动中' : '正在停止 Sing-box…');
    // Let WebView paint the locked switch before entering the manager bridge.
    if (start || restart) await nextPaint();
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
  function syncNavigation() {
    for (const button of navigation) button.disabled = busy || home.navigationLocked;
  }
  home.onNavigationChange = syncNavigation;
  function setBusy(value) {
    busy = window.policyBusy = value;
    syncSwitch();
    $('target').disabled = $('reload').disabled = value || home.busy;
    for (const id of pages) panelFor(id).inert = value || paused(id);
    syncNavigation();
    for (const row of rows.values()) row.input.disabled = value;
    updateControls();
    syncShared();
  }
  // Network strategy: a draft select plus an explicit save button,
  // mirroring the rules/groups model. Only the user-profile build ever stacks
  // the strategy, so a complete-config profile or the defaults template locks
  // the control with an explanation instead of a silent no-op.
  const strategyInput = $('network-strategy');
  // The hint stays short: every limit and risk rides in help-network-ip.
  // The normal state only says the restart note; a non-inherited choice
  // adds just the custom-template build rejection; a locked target or a
  // disabled policy states why the strategy cannot take effect.
  const networkBase = '保存后需重启核心。';
  function syncNetwork() {
    const saved = studio.policy.network?.ip_strategy || '';
    if (strategyInput.value !== saved) strategyInput.value = saved;
    const locked = networkLocked();
    $('network-dirty').hidden = !studio.dirty('network') && !mirrorDirty();
    $('rule-mirror').hidden = locked;
    if (locked) $('rule-mirror').open = false;
    mirrorInput.disabled = $('mirror-clear').disabled = busy || locked || !mirrorState;
    $('mirror-save').disabled = mirrorInput.disabled || !mirrorDirty();
    strategyInput.disabled = busy || !revision || locked || loadedTarget === 'defaults';
    $('network-save').disabled = busy || strategyInput.disabled || !revision || !studio.dirty('network');
    $('network-hint').textContent = locked ? '完整配置模式下网络策略不叠加，不可编辑。'
      : loadedTarget === 'defaults' ? '默认模板仅供兜底构建，此策略不会生效；请切回「用户配置」设置。'
      : !studio.policy.enabled ? '当前自定义策略总开关已关闭，此策略不会生效。'
      : (strategyInput.value ? '定制 DNS 或路由模板时构建会被拒绝。' : '') + networkBase;
  }
  strategyInput.addEventListener('change', () => {
    if (!networkActive() || strategyInput.disabled) { strategyInput.value = studio.policy.network?.ip_strategy || ''; return; }
    studio.setNetwork(strategyInput.value);
    message('全局 IP 策略草稿已更新，点「保存策略」写入。');
  });
  $('network-save').addEventListener('click', async () => {
    if (busy || !networkActive() || loadedTarget !== 'custom' || !revision || !studio.dirty('network')) return;
    setBusy(true); message('正在检查全局 IP 策略…');
    try {
      const request = {revision, policy:studio.candidate('network')};
      const report = JSON.parse(await rpc('check','custom',request));
      if (typeof report.warning !== 'boolean') throw Error('候选检查未返回有效结果');
      if (report.warning && !confirm('候选配置通过检查，但有来源或回退警告。仍要保存？')) { message('未写入配置。'); return; }
      // A service status reply can pause the user template while check is pending.
      if (!networkAvailable() || loadedTarget !== 'custom' || revision !== request.revision) {
        message('配置状态已变化，未写入配置。'); return;
      }
      message('检查通过，正在保存…');
      const saved = JSON.parse(await rpc('save','custom',request));
      if (saved.policy?.network?.ip_strategy !== request.policy.network?.ip_strategy) throw Error('策略保存结果不一致，请重新读取。');
      install(saved,'network');
      message('全局 IP 策略已保存 · 需在总览重启核心生效。' + (dirty() || home.dirty ? '其他页草稿已保留。' : ''));
    } catch (error) { message(error.message, true); }
    finally { setBusy(false); }
  });
  function updateControls() {
    // The count line states the scope of the bulk buttons: they act on every
    // matched result, painted or not; the flowing-light strip marks an active
    // search or category so the two never read as "all apps".
    const filtered = visible.length !== apps.length;
    const counts = {apps: changes.size ? `已选 ${selected.size} / ${apps.length} · 未保存 ${changes.size} 项`
      : studio.dirty('apps') ? `已选 ${selected.size} / ${apps.length} · 内网限制未保存`
      : filtered ? `匹配 ${visible.length} 项 · 已选 ${selected.size}` : `已选 ${selected.size} / ${apps.length}`,
      rules:`${studio.policy.rules.length} 条规则`, groups:`${studio.policy.groups.length} 个自定义分组`};
    for (const id of Object.keys(counts)) {
      if (id !== 'apps' && !studio.policy.enabled) counts[id]+=' · 自定义策略已关闭';
      const pending = pageDirty(id);
      if (id !== 'apps') $(id+'-check').disabled = busy || !revision;
      $(id+'-save').disabled = busy || !revision || !pending;
      $(id+'-dirty').hidden = !pending;
      const count = $(id === 'apps' ? 'count' : id+'-count');
      count.className = pending ? 'pending' : '';
      count.textContent = revision ? (id === 'apps' ? counts[id] : counts[id]+(pending ? ' · 未保存' : '')) : '未载入';
    }
    for (const id of ['policy-enabled','add-rule','add-group']) $(id).disabled = busy || !revision;
    $('preview').disabled = busy || !revision || (!catalog?.builtins?.length && !studio.policy.groups.some(g => g.enabled));
    $('history').disabled = busy;
    $('select-visible').disabled = $('clear-visible').disabled = busy || !revision || !visible.length;
    $('visible-count').textContent = !revision ? '未载入'
      : filtered ? `匹配 ${visible.length} 项 · 已选 ${selected.size} / ${apps.length}` : `已选 ${selected.size} / ${apps.length}`;
    $('apps-bulk').classList.toggle('filtered', revision && filtered);
    syncNetwork();
  }
  function choose(name, value) {
    if (value) selected.add(name); else selected.delete(name);
    if (original.has(name) === value) changes.delete(name); else changes.add(name);
  }
  function createAppIcon(app) {
      const icon = document.createElement('img'); icon.className = 'app-icon'; icon.alt = ''; icon.width = 32; icon.height = 32;
      icon.loading = 'lazy'; icon.decoding = 'async';
      icon.src = app.installed && window.ksu ? 'ksu://icon/' + encodeURIComponent(app.packageName) : 'app-placeholder.svg';
      icon.addEventListener('error', () => { if (!icon.src.endsWith('app-placeholder.svg')) icon.src = 'app-placeholder.svg'; });
      return icon;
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
      // Name rows are flex lines: the name itself sits in a shrinkable
      // span, the badges stay flex:none beside it - never squeezed by a
      // long name nor clipped by the parents' ellipsis.
      const title = document.createElement('strong');
      const name = document.createElement('span'); name.className = 'app-name'; name.textContent = app.label;
      const pkg = document.createElement('small');
      const pkgText = document.createElement('span'); pkgText.className = 'app-pkg'; pkgText.textContent = app.packageName;
      const badge = document.createElement('span'); badge.className = 'app-badge';
      badge.textContent = !app.installed ? '未找到' : app.isSystem === true ? '系统' : app.isSystem === false ? '用户' : '';
      // Managed-app markers, mirroring the network layer. The FakeIP marker
      // states a configuration expectation, never proof of the running
      // core: the package is currently taken over (the saved include
      // list), a user split file is loaded, the custom policy is enabled
      // and the first pure package rule lands on a live selector. A
      // fallback or complete-config target, an unmanaged package, a
      // disabled policy and a direct or reject first hit never mark. The
      // LAN switch below keeps its own rule: taken over, and the first
      // pure package rule is not an explicit direct or reject hit.
      const nx = studio.appNetwork(app.packageName);
      const stacks = loadedTarget === 'custom' && !standalone;
      const managed = original.has(app.packageName);
      const forced = nx?.forced && stacks && managed;
      if (forced) {
        const fake = document.createElement('span'); fake.className = 'app-badge app-fakeip';
        fake.textContent = 'FakeIP';
        title.append(fake);
      }
      label.title = app.packageName + (app.users.length ? ' · Android 用户 ' + app.users.join('、') : '') + (!app.installed ? ' · 保留原选择，可手动取消' : '')
        + (forced ? ' · 按当前配置预期自动经 FakeIP 解析，非运行时证明' : '');
      // The switch exists only for packages the core actually takes over
      // (the saved include list) in a user split file, and only when the
      // first pure package rule is not an explicit direct or reject hit - a
      // plain managed package with no rule at all keeps it too. An
      // unmanaged legacy follow app never shows one.
      let lan = null;
      if (nx?.lanAllowed && stacks && managed) {
        // A span, never a nested label: one tap anywhere in the cell
        // toggles only this restriction - the row's takeover checkbox
        // stays untouched - and the box's aria-label says plainly that
        // checking it means restricting LAN access. Works for legacy
        // apps[].lan and the independent network.lan_packages store alike.
        lan = document.createElement('span'); lan.className = 'app-lan' + (nx?.lan ? ' on' : '');
        const box = document.createElement('input'); box.type = 'checkbox'; box.checked = nx?.lan === true;
        box.setAttribute('aria-label','限制 '+app.label+' 访问局域网');
        box.addEventListener('change', () => {
          if (busy || !revision) { box.checked = !!studio.appNetwork(app.packageName)?.lan; return; }
          if (!studio.setLan(app.packageName, box.checked)) { box.checked = false; return; }
          lan.classList.toggle('on', box.checked);
          message('内网限制草稿已更新，点「保存」写入。');
        });
        lan.addEventListener('click', event => {
          // Tapping the checkbox itself already toggled it natively and
          // fired one change: never flip it a second time, just keep the
          // tap from reaching the row's takeover label. Tapping elsewhere
          // in the cell has no native toggle, so it flips the box by hand.
          if (event.target === box) { event.stopPropagation(); return; }
          event.preventDefault(); event.stopPropagation();
          box.checked = !box.checked;
          box.dispatchEvent(new window.Event('change'));
        });
        // The cell carries no visible text: the header's 禁内网 column
        // already names it, the box keeps its own aria-label.
        lan.append(box);
      }
      const icon = createAppIcon(app);
      input.setAttribute('aria-label','接管 '+app.label);
      // The status badge (系统/用户/未找到) rides the package line beside
      // the name text, keeping the title row for the app name and FakeIP
      // marker. Same two lines, same fixed rowHeight.
      title.append(name); pkg.append(pkgText, badge); text.append(title, pkg);
      // The icon keeps its DOM slot before the LAN switch: the visual
      // order comes from the shared grid (the icon claims column 1), so
      // untouched row-shape consumers keep working.
      label.append(input, text, icon);
      if (lan) label.append(lan);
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
  // Drop every painted row so the next paint recomputes the app-page
  // markers from the current revision; the scroll position stays.
  function rebuildRows() {
    for (const row of rows.values()) row.label.remove();
    rows.clear();
    filterApps(false);
  }
  // The FakeIP markers need the stock template projection: fetch it once
  // per loaded revision and repaint when it lands. A missing projection
  // only leaves the template tier out, never blocking the page.
  function loadRoutes() {
    studio.readRoutes().then(() => { if (loadedTarget === $('target').value) rebuildRows(); }, () => {});
  }
  function filterApps(resetScroll = true) {
    searchPending = false;
    const query = $('search').value, filter = $('filter').value;
    const narrowed = query.trim() !== '' || filter !== 'all';
    visible = !query && filter === 'all' ? apps : apps.filter(core.predicate(query, filter, selected));
    list.style.height = `${visible.length * rowHeight}px`;
    if (resetScroll) scroll.scrollTop = 0;
    // Empty state: distinguish "no match" (offer a local reset) from "no apps".
    const empty = revision && visible.length === 0;
    $('empty').hidden = !empty;
    if (empty) {
      $('empty-title').textContent = narrowed ? '没有匹配的应用' : '应用列表为空';
      $('empty-hint').textContent = narrowed ? '请更换关键词或分类，或清除搜索与分类查看全部。' : '未发现可显示的应用；配置中保留的包名也会列在这里。';
      $('reset-filters').hidden = !narrowed;
    }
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
    clearHistory();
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
    // Every commit can move the app-page markers - rules, legacy apps or
    // the master switch - so the virtualized rows always rebuild from the
    // committed revision instead of keeping stale badges.
    rebuildRows();
  }
  async function load(refresh = false) {
    if (busy || home.busy) { $('target').value = loadedTarget; return; }
    if ((dirty() || home.dirty) && !confirm('重新读取会放弃所有页面未保存的修改，继续吗？')) { $('target').value = loadedTarget; return; }
    const target = $('target').value;
    clearHistory();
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
    finally { setBusy(false); filterApps(); if (page === 'apps') loadRoutes(); if (page === 'subscriptions') await subs.open(); if (page === 'overview') loadShared(); }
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
    let mode = toggle ? 'toggle' : 'save-apps';
    if (toggle) {
      if (enabled === studio.policy.enabled) return;
      request.enabled = enabled;
    } else {
      if (!pageDirty('apps')) return;
      if (!selected.size && !confirm('白名单为空会关闭本机 App 的 eBPF 接管；共享网络接管不受影响。确认保存空名单？')) return;
      request.packages = [...selected].sort();
      // A LAN switch draft travels inside the policy: the selection-only
      // save-apps op merges nothing but packages, so whenever the apps
      // section is dirty (a LAN draft, never a rules-page edit) the
      // selection plus the LAN flags - and nothing else - go through the
      // validated save op instead.
      if (studio.dirty('apps')) { mode = 'save'; request.policy = studio.candidate('apps'); }
    }
    setBusy(true); message(toggle ? '正在保存自定义策略开关…' : '正在保存白名单…');
    try {
      const saved = JSON.parse(await rpc(mode, loadedTarget, request));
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
    const target = loadedTarget, originalRevision = revision, panel = panelFor(scope);
    const refused = () => { message('页面状态或编辑模板已变化，未写入配置。请核对后重试。', true); return false; };
    // setBusy makes the editor inert while this operation owns it. Check an
    // external inert state at entry, then track visibility, pause and identity
    // across every wait before issuing the write.
    const canSave = () => (scope === page && !panel.hidden && !paused(scope) && !home.busy &&
      loadedTarget === target && $('target').value === target && revision === originalRevision) || refused();
    if (panel.hidden || panel.inert || paused(scope)) { if (op === 'save') refused(); return; }
    if ($('target').value !== target) {
      if (op === 'save') refused(); else message('配置目标已改变，请重新读取。', true);
      return;
    }
    const title = titles[scope];
    // The rules save stays visibly busy through the whole check + write:
    // the label names the running phase, native disabled plus aria-busy
    // state the wait for assistive tech, and the finally block restores
    // the label and re-derives disabled from the surviving draft, so a
    // repeat tap mid-flight can never queue a second request.
    const button = scope === 'rules' && op === 'save' ? $('rules-save') : null;
    const label = button?.textContent;
    // The rules save paints each phase before its bridge call: the busy
    // relabel above lands on screen before the (heavy) candidate build and
    // the check, the write-phase relabel before the save itself - so the
    // user never waits a beat on a silent button.
    if (button) { button.disabled = true; button.setAttribute('aria-busy','true'); button.textContent = '检查中…'; }
    setBusy(true); message(op === 'preview' ? '正在读取本地节点名称…' : `正在检查${title}…`);
    try {
      if (button) { await nextPaint(); if (!canSave()) return; }
      const request = {revision:originalRevision, policy:studio.candidate(sections[scope])};
      if (op === 'preview') {
        studio.preview(JSON.parse(await rpc('preview',target,request)));
        message('已预览启用组的本地缓存，每个来源最多显示 100 个名称。'); return;
      }
      const report = JSON.parse(await rpc('check',target,request));
      if (typeof report.warning !== 'boolean') throw Error('候选检查未返回有效结果');
      const off = !request.policy.enabled ? '总开关已关闭，核心检查不包含自定义分组、规则和应用出站。' : '';
      const note = (report.warning ? '候选配置通过检查，但有来源或回退警告。' : (off ? '候选配置' : title)+'通过核心检查。') + off;
      if (op === 'check') { message(note+'未写入配置。'); return; }
      if (!canSave()) return;
      if (report.warning) {
        if (!confirm(note+'仍要保存？')) { message(note+'未写入配置。'); return; }
        if (!canSave()) return;
      }
      message('检查通过，正在保存…');
      if (button) { button.textContent = '保存中…'; await nextPaint(); }
      if (!canSave()) return;
      install(JSON.parse(await rpc('save',target,request)),scope);
      message(`${title}已保存 · 待应用，请在总览启动或重启核心。` + off + (dirty() || home.dirty ? '其他页草稿已保留。' : ''));
    } catch (error) { message(error.message, true); }
    finally {
      if (button) { button.textContent = label; button.removeAttribute('aria-busy'); }
      setBusy(false);
    }
  }
  $('reload').addEventListener('click', () => load(true));
  $('target').addEventListener('change', () => load());
  $('policy-enabled').addEventListener('change', () => directSave('rules'));
  $('apps-save').addEventListener('click', () => directSave('apps'));
  for (const scope of ['rules','groups']) for (const op of ['save','check']) {
    $(scope+'-'+op).addEventListener('click', () => submit(scope,op));
  }
  $('preview').addEventListener('click', () => submit('groups','preview'));
  let historyGeneration = 0;
  function clearHistory() {
    historyGeneration++;
    for (const button of $('backups').querySelectorAll('button')) button.disabled = true;
    $('backups').replaceChildren();
  }
  const historyVisible = () => page === 'history' && !panelFor('history').hidden;
  const historyActive = () => historyVisible() && !panelFor('history').inert;
  $('history').onclick = async () => {
    if (busy || home.busy || !historyActive() || !loadedTarget || $('target').value !== loadedTarget) return;
    clearHistory();
    const generation = historyGeneration, target = loadedTarget, originalRevision = revision;
    // setBusy makes this panel inert during the list read; visibility, target
    // and generation still decide whether its pending reply belongs here.
    const current = () => historyVisible() && generation === historyGeneration && revision === originalRevision &&
      loadedTarget === target && $('target').value === target;
    setBusy(true);
    try {
      const reply = await rpc('history',target);
      if (!current()) return;
      // A damaged policy can still be recovered using the list's revision.
      const view = window.StudioHistoryView.parse(reply, revision);
      const box = $('backups');
      if (!view.entries.length) box.textContent = view.emptyText;
      for (const entry of view.entries) {
        const btn = document.createElement('button'); btn.textContent = entry.label;
        btn.onclick = async () => {
          if (busy || home.busy || !historyActive() || !current()) return;
          try {
            const plan = window.StudioHistoryView.planRestore(view, entry.id, !!catalog, revision);
            if (plan.blocked) { message(plan.blocked,true); return; }
            if (!confirm(plan.confirmText) || busy || home.busy || !historyActive() || !current()) return;
            setBusy(true);
            try {
              install(JSON.parse(await rpc('restore',target,plan.request)));
              message(plan.successText);
            } finally { setBusy(false); }
          } catch (error) { message(error.message,true); }
        };
        box.append(btn);
      }
    } catch (error) { if (current()) message(error.message,true); }
    finally { setBusy(false); }
  };
  $('search').addEventListener('input', () => { searchPending = true; schedulePaint(); });
  $('filter').addEventListener('change', () => filterApps());
  // Local-only reset: clears the search and category without any shell call.
  $('reset-filters').addEventListener('click', () => {
    if (busy) return;
    $('search').value = ''; $('filter').value = 'all';
    filterApps();
  });
  scroll.addEventListener('scroll', schedulePaint, { passive: true });
  window.addEventListener('resize', schedulePaint);
  window.addEventListener('pageshow', event => { if (event.persisted && !switching) showStatus(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && page === 'overview' && !switching) showStatus(); });
  // Backgrounding must drop the raw text (it is for on-screen debugging only);
  // coming back to the foreground while the logs page is open re-reads it.
  document.addEventListener('visibilitychange', () => {
    if (page !== 'logs') return;
    if (document.hidden) clearRawLogs();
    else loadRawLogs();
  });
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
    const next=tabs[tabs.indexOf(topPage(page))-Math.sign(dx)];
    if (next) $(next+'-tab').click();
  },{passive:true});
  let flashNode = null, flashTimer = 0;
  const flashHelp = target => {
    if (flashTimer) { clearTimeout(flashTimer); flashTimer = 0; }
    flashNode?.classList.remove('help-flash');
    flashNode = target;
    if (target instanceof HTMLDetailsElement) {
      for (const child of target.children) if (child.tagName === 'SUMMARY') { flashNode = child; break; }
    }
    flashNode.classList.add('help-flash');
    flashTimer = setTimeout(() => {
      flashNode.classList.remove('help-flash');
      flashNode = null; flashTimer = 0;
    }, 1500);
  };
  const revealHelp = (id, root) => {
    if (typeof id !== 'string' || !/^help-[A-Za-z0-9_-]+$/.test(id) || !root) return null;
    const target = root.querySelector('#' + id);
    if (!target) return null;
    root.open = true;
    for (let node = target; node && node !== root; node = node.parentElement) {
      if (node instanceof HTMLDetailsElement) node.open = true;
    }
    target.scrollIntoView({block:'start'});
    flashHelp(target);
    return target;
  };
  // 方案A：帮助就在每页底部展开；仅首次跳转快照，点「返回原位置」原样恢复。
  let helpJump = null;
  const helpBack = $('help-back');
  const mainEl = document.querySelector('main');
  const helpSpace = on => { if (mainEl) mainEl.style.paddingBottom = on ? '72px' : ''; };
  const dismissHelp = restore => {
    if (helpJump) {
      if (restore) {
        const details = [helpJump.root, ...helpJump.root.querySelectorAll('details')];
        if (Array.isArray(helpJump.opened) && helpJump.opened.length === details.length) {
          details.forEach((d, i) => { d.open = helpJump.opened[i]; });
        }
      }
      helpJump = null;
    }
    helpSpace(false);
    if (helpBack) helpBack.hidden = true;
  };
  document.addEventListener('click', event => {
    const trigger = event.target.closest('button[data-help]');
    if (!trigger) return;
    const id = trigger.getAttribute('data-help');
    const root = $(page + '-help');
    if (typeof id !== 'string' || !/^help-[A-Za-z0-9_-]+$/.test(id) || !root || root.hidden || !root.querySelector('#' + id)) return;
    if (!helpJump) {
      helpJump = {
        trigger,
        root,
        opened: [root, ...root.querySelectorAll('details')].map(d => d.open),
        y: window.scrollY,
        top: scroll.scrollTop,
      };
    }
    // The fixed back button can cover the last lines: add scroll room before
    // scrollIntoView, and every cleanup path (back or page switch) removes it.
    helpSpace(true);
    revealHelp(id, root);
    helpBack.hidden = false;
  });
  if (helpBack) helpBack.addEventListener('click', () => {
    if (!helpJump) return;
    const {trigger, y, top} = helpJump;
    dismissHelp(true);
    window.scrollTo(0, y);
    scroll.scrollTop = top;
    trigger?.focus({preventScroll: true});
  });
  for (const id of pages) {
    $(id+'-tab').addEventListener('click', () => {
      if (busy || home.navigationLocked) return;
      const direction=Math.sign(tabs.indexOf(topPage(id))-tabs.indexOf(topPage(page))) ||
        Math.sign(pages.indexOf(id)-pages.indexOf(page));
      offsets.set(page, helpJump ? helpJump.y : window.scrollY);
      dismissHelp(true);
      if (page === 'history' && id !== page) clearHistory();
      page = id;
      for (const p of pages) {
        panelFor(p).hidden = page !== p;
        const help = $(p+'-help');
        if (help) help.hidden = page !== p;
      }
      for (const tab of tabs) $(tab+'-tab').setAttribute('aria-pressed',String(topPage(page) === tab));
      back.hidden = !layout.page(page).parent;
      if (!back.hidden) back.focus({preventScroll:true});
      showMode(standalone);
      if (!paused(page)) panelFor(page).dispatchEvent(new Event('studio:enter'));
      $('message').hidden = page === 'subscriptions' || page === 'logs' || page === 'about';
      $('profile-toolbar').hidden = page === 'about';
      $('target').parentElement.hidden = $('reload').hidden = page === 'logs';
      $('logs-title').hidden = $('logs-refresh').hidden = page !== 'logs';
      if (page === 'logs') showLogs();
      else clearRawLogs();
      if (page === 'overview' && !switching) { showStatus(); loadShared(); }
      if (revision || paused(page)) message('');
      if (page==='subscriptions') { subs.open(); if (!switching) showStatus(); }
      if (page === 'apps') { loadRoutes(); paintRows(); }
      if (page === 'groups') studio.renderGroups();
      if (direction) {
        animation?.finish();
        window.scrollTo(0,offsets.get(page)||0);
        const panel=panelFor(page);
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
  // Version sanity between the built page (the head meta the build injects)
  // and the installed module. Purely observational: one read-only sed via
  // rootExec, never blocking load, never refreshing, never writing. Only
  // the three-state status reaches the DOM for tests; the parsed numbers
  // stay internal for later diagnostics. Any deviation - missing or
  // duplicated lines, malformed values, bridge failure - collapses to
  // unknown without exposing any command output. About and diagnostics
  // share the validated version projection below.
  const versionState = { status: 'unknown', meta: null, module: null };
  let versionReadPending = false;
  const versionAlert = $('version-alert'), versionWarn = $('version-warn');
  // About works without the optional, build-injected diagnostics panel.
  // Both version lines project the same state; neither starts a read.
  const diagVersionLine = document.getElementById('diag-version');
  const aboutVersionLine = $('about-version');
  const diagInstallLine = document.getElementById('diag-install');
  const renderDiagVersion = () => {
    let text;
    if ((versionState.status === 'match' || versionState.status === 'mismatch')
        && versionState.meta && versionState.module) {
      const m = versionState.meta, d = versionState.module;
      text = `WebUI ${m.version}（${m.code}）· 模块 ${d.version}（${d.code}）· ${versionState.status === 'match' ? '一致' : '不一致'}`;
    } else if (versionState.meta) {
      text = `WebUI ${versionState.meta.version}（${versionState.meta.code}）· 模块未确认`;
    } else {
      text = '版本未确认';
    }
    for (const line of [diagVersionLine, aboutVersionLine]) {
      if (line) line.textContent = text;
    }
  };
  // One read-only cat per open/refresh, never polled. Only the three exact
  // fixed texts the install scripts write are mapped; anything else -
  // including a failure or unexpected content - stays 未确认 without
  // exposing command output. The path uses the source id and is rewritten
  // to the Studio data directory at build time, like every other script
  // reference.
  const hotInstallTexts = {
    'failed: previous version restored': '上次热安装失败：已回退到先前版本。',
    'ready: no reboot required; core not started': '上次热安装完成：无需重启，安装时未启动核心。',
    'pending: awaiting module activation': '上次热安装记录：等待激活。',
  };
  let hotInstallPending = false;
  const readHotInstall = async () => {
    if (!diagInstallLine || hotInstallPending) return;
    hotInstallPending = true;
    try {
      const output = await rootExec('/system/bin/cat '
        + core.shellQuote('/data/adb/sh_singbox_test/runtime/hot-install.status'), 3000);
      const text = output.trim();
      diagInstallLine.textContent = Object.prototype.hasOwnProperty.call(hotInstallTexts, text)
        ? hotInstallTexts[text] : '上次安装记录：未确认。';
    } catch (_) { diagInstallLine.textContent = '上次安装记录：未确认。'; }
    finally { hotInstallPending = false; }
  };
  const readModuleVersion = async () => {
    if (!strictBuildIdentity && !document.querySelector('meta[name="studio-version"]')) return;
    if (versionReadPending) return;
    versionReadPending = true;
    try {
      // The head metas come from the build: exactly one of each, validated
      // and stored before the module read so a failing probe cannot lose
      // the known frontend version. Codes must be positive safe integers
      // on both sides - 0 or anything past Number.MAX_SAFE_INTEGER stays
      // unknown instead of silently comparing rounded numbers.
      const metaVersionTags = document.querySelectorAll('meta[name="studio-version"]');
      const metaCodeTags = document.querySelectorAll('meta[name="studio-version-code"]');
      if (metaVersionTags.length !== 1 || metaCodeTags.length !== 1) throw Error('meta not unique');
      const metaVersionText = metaVersionTags[0].content;
      const metaCodeText = metaCodeTags[0].content;
      const metaCode = Number(metaCodeText);
      versionState.meta = null;
      if (!/^\d+\.\d+\.\d+$/.test(metaVersionText) || !/^\d+$/.test(metaCodeText)
        || !Number.isSafeInteger(metaCode) || metaCode < 1) throw Error('bad meta value');
      versionState.meta = { version: metaVersionText, code: metaCode };
      let metaBuild = '';
      if (strictBuildIdentity) {
        const tags = document.querySelectorAll('meta[name="studio-build-id"]');
        if (tags.length !== 1 || !/^[0-9a-f]{64}$/.test(tags[0].content)) throw Error('bad build meta');
        metaBuild = tags[0].content;
      }
      versionState.module = null;
      const prop = scripts.replace(/scripts\/$/, '') + 'module.prop';
      const output = await rootExec('/system/bin/sh -c ' + core.shellQuote(
        "sed -n '/^version=/p;/^versionCode=/p" + (strictBuildIdentity ? ';/^studioBuildId=/p' : '') + "' " + core.shellQuote(prop)), 3000);
      const versionLines = output.split('\n').filter(l => l.startsWith('version='));
      const codeLines = output.split('\n').filter(l => l.startsWith('versionCode='));
      if (versionLines.length !== 1 || codeLines.length !== 1) throw Error('not unique');
      const version = versionLines[0].slice(8);
      const codeText = codeLines[0].slice(12);
      const code = Number(codeText);
      if (!/^\d+\.\d+\.\d+$/.test(version) || !/^\d+$/.test(codeText)
        || !Number.isSafeInteger(code) || code < 1) throw Error('bad module value');
      let moduleBuild = '';
      if (strictBuildIdentity) {
        const lines = output.split('\n').filter(l => l.startsWith('studioBuildId='));
        if (lines.length > 1 || (lines.length === 1 && !/^studioBuildId=[0-9a-f]{64}$/.test(lines[0])))
          throw Error('bad module build');
        if (lines.length === 1) moduleBuild = lines[0].slice(14);
      }
      versionState.module = { version, code };
      versionState.status = versionState.meta.version === version && versionState.meta.code === code
        && (!strictBuildIdentity || metaBuild === moduleBuild)
        ? 'match' : 'mismatch';
    } catch (_) { versionState.status = 'unknown'; versionState.module = null; }
    finally {
      document.documentElement.dataset.studioVersionStatus = versionState.status;
      // The warning banner remains reserved for a confirmed mismatch.
      versionAlert.hidden = versionState.status !== 'mismatch';
      versionWarn.hidden = true;
      renderDiagVersion();
      versionReadPending = false;
    }
  };
  // Strictly manual single reload: the click re-checks every risk - probe
  // in flight, busy, switching, home busy, drafts, any open dialog - and
  // blocks with "record your drafts elsewhere / finish first" wording,
  // never suggesting a save and never leaving the button stuck. A safe
  // click reloads once via location.replace, tagging studioReload with
  // the module code while keeping the current query and hash; if that
  // marker already matches, no second reload - the banner asks to re-enter
  // the manager instead. No restart, no cache clearing, no auto navigation.
  const versionWarnText = text => { versionWarn.textContent = text; versionWarn.hidden = false; };
  // Shared configuration-write guard: stamped builds require a confirmed
  // match and no pending re-check; legacy pages retain mismatch-only gating.
  // Both freeze every configuration write across all scripts. Blocked calls
  // fail with a Chinese message and the draft stays untouched. Reads,
  // checks and service/panel actions are never affected.
  window.__studioGuardConfigWrite = label => {
    if (strictBuildIdentity ? versionState.status === 'match' && !versionReadPending : versionState.status !== 'mismatch') return;
    // Frontend-generated only: the boolean marker lets callers (e.g. the
    // subscription update lane) tell this trusted error apart from backend
    // stderr without pattern-matching message text.
    const confirmedMismatch = versionState.status === 'mismatch' && (!strictBuildIdentity || !versionReadPending);
    const error = Error(confirmedMismatch
      ? `WebUI 与模块版本不一致，已阻止${label || '保存'}：请先在本地另行记录未保存的修改，再退出管理器重新打开。`
      : 'WebUI 与模块版本尚未确认，已阻止保存：请先在本地另行记录未保存的修改，再退出管理器重新打开。');
    error.studioVersionBlocked = true;
    throw error;
  };
  $('version-reload').addEventListener('click', () => {
    if (versionState.status !== 'mismatch') { versionWarnText('版本状态待核对，请稍候再点重新加载。'); return; }
    if (versionReadPending) { versionWarnText('正在核对版本：请先另行记录草稿或完成当前操作，稍后再点重新加载。'); return; }
    if (busy || switching || home.busy || document.querySelector('dialog[open]')) {
      versionWarnText('有操作正在进行或窗口已打开：请先另行记录草稿或完成操作，再点重新加载。'); return;
    }
    if (dirty() || home.dirty) { versionWarnText('存在未保存的草稿：请先另行记录草稿或完成操作，再点重新加载。'); return; }
    const code = versionState.module && versionState.module.code;
    if (!Number.isSafeInteger(code) || code < 1) { versionWarnText('模块版本号暂不可用，请稍候再点重新加载。'); return; }
    try {
      const target = new URL(window.location.href);
      if (target.searchParams.get('studioReload') === String(code)) {
        versionWarnText('已重载过此版本仍不一致：请退出管理器后再重新打开。');
        return;
      }
      target.searchParams.set('studioReload', String(code));
      window.location.replace(target.href);
    } catch (_) { versionWarnText('重载失败：请手动刷新页面，或退出管理器后再重新打开。'); }
  });
  // The diagnostics panel reads once per open or manual refresh - never
  // polled, and never when the panel is absent (dev source).
  const diagPanel = document.getElementById('studio-diag');
  if (diagPanel) diagPanel.addEventListener('toggle', () => {
    if (diagPanel.open) { renderDiagVersion(); readHotInstall(); }
  });
  const diagRefreshButton = document.getElementById('diag-refresh');
  if (diagRefreshButton) diagRefreshButton.addEventListener('click', () => { renderDiagVersion(); readHotInstall(); });
  renderDiagVersion();
  readModuleVersion();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) readModuleVersion(); });
  load();
})();

window.createSubscriptions = function (exec, scripts, setBusy, refreshCatalog, onComplete, syncStatus) {
  'use strict';
  const $ = id => document.getElementById('sub-'+id);
  const quote = window.TestWhitelist.shellQuote;
  const encode = bytes => btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
  const bytes = text => new TextEncoder().encode(text);
  const fields = ['name','uri','url','file','text'];
  let target, state, kind = 'local';
  let updatePending = false, updateSeq = 0;
  const edits=new Set();
  const dirty = () => edits.size>0 || fields.some(id => !!$(id).value);
  function track(box) {
    const touch=()=>{ edits.add(box); mark(); };
    box.addEventListener('input',touch);
    box.addEventListener('change',touch);
  }
  function discardExcept(box) {
    return ![...edits].some(other=>other!==box) || confirm('继续将放弃其他未保存的来源修改，是否继续？');
  }
  function mark() { document.getElementById('subscriptions-dirty').hidden = !dirty(); }
  function note(text, error=false) {
    $('message').textContent = text;
    $('message').className = error ? 'notice error' : 'notice';
  }
  // Version guard: with a confirmed WebUI/module mismatch only the
  // read-only and cleanup ops may run; every write - including the
  // timeout direct-exec update path - fails with the banner message.
  const READ_OPS = ['read','view','complete','cancel','mirror'];
  function rpc(op, ...args) {
    if (!READ_OPS.includes(op)) window.__studioGuardConfigWrite?.('修改订阅来源');
    const params = [scripts+'subscriptions.sh',op,target,...args];
    return exec('/system/bin/sh '+params.map(quote).join(' '));
  }
  async function request(op, data, timeout) {
    if (!READ_OPS.includes(op)) window.__studioGuardConfigWrite?.('修改订阅来源');
    const payload = encode(bytes(JSON.stringify({...data,revision:state.revision})));
    const command = '/system/bin/sh '+[scripts+'subscriptions.sh',op,target,payload].map(quote).join(' ');
    // The explicit timeout is only for the provider update: the backend curl
    // window is shorter, so the bridge still answers before the frontend gives up.
    const reply = await (timeout ? exec(command,timeout) : rpc(op,payload));
    return JSON.parse(reply);
  }
  async function operate(fn) {
    if (window.policyBusy) return;
    setBusy(true);
    try { await fn(); }
    catch (e) { note(e.message || '操作失败，请重读配置。',true); }
    finally { setBusy(false); }
  }
  async function view(item, primary) {
    const data=await request('view',primary?{primary:true,tag:item.tag}:{file:item.file});
    if (typeof data.content!=='string' || data.content.length>5592408 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data.content)) throw Error('配置内容无效。');
    $('view-title').textContent=item.tag;
    $('view-text').value=new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(data.content),c=>c.charCodeAt(0)));
    $('viewer').showModal();
  }
  function closeView() { $('viewer').close(); $('view-text').value=''; }
  function element(tag, text, cls) {
    const el=document.createElement(tag);
    if (text) el.textContent=text;
    if (cls) el.className=cls;
    return el;
  }
  function binding(group) {
    const box=element('details',null,'sub-more');
    const all=group.sources==='all';
    box.append(element('summary',group.tag+' · '+(all?'全部来源':'指定来源 '+group.sources.length)));
    const mode=element('select');
    for (const name of ['全部来源','指定来源']) mode.append(element('option',name));
    mode.selectedIndex=all?0:1;
    const choices=element('div',null,'chips');
    const checks=state.items.map(item=>{
      const label=element('label'), input=element('input'); input.type='checkbox';
      input.checked=all || group.sources.includes(item.tag);
      label.append(input,element('span',item.tag)); choices.append(label);
      return input;
    });
    mode.onchange=()=>{choices.hidden=mode.selectedIndex===0;}; mode.onchange();
    const home=['🇨🇦cahome','🏠home-lan'].includes(group.tag);
    const filters={};
    box.append(mode,choices);
    if (home) {
      mode.selectedIndex=1; mode.disabled=true; mode.onchange();
      box.append(element('small','仅勾选可信来源。正则匹配「来源/节点名」，可用 | 分隔多个条件，排除优先。'));
      for (const [key,title] of [['include','包含正则 · 必填'],['exclude','排除正则 · 可选']]) {
        const label=element('label',title), input=element('textarea');
        input.rows=2; input.maxLength=512; input.spellcheck=false;
        input.value=group[key]||''; filters[key]=input;
        label.append(input); box.append(label);
      }
    }
    const save=element('button',home?'保存来源与筛选':'保存来源','primary');
    save.onclick=()=>operate(async()=>{
      const sources=mode.selectedIndex===0?'all':state.items.filter((_,i)=>checks[i].checked).map(i=>i.tag);
      if (!sources.length) throw Error('请至少指定一个来源。');
      if (sources==='all' && !all && !confirm('让「'+group.tag+'」使用所有当前和未来来源？')) return;
      if (!discardExcept(box)) return;
      const data={tag:group.tag,sources};
      if (home) {
        data.include=filters.include.value.trim(); data.exclude=filters.exclude.value.trim();
        if (!data.include) throw Error('请填写包含正则。');
      }
      render(await request('bind',data)); await changed(home?'已保存来源与筛选':'已保存分组来源');
    });
    box.append(save); track(box); return box;
  }
  function row(item, primary) {
    const entry=element('div',null,'sub-entry');
    const el=element('div',null,'sub-row');
    const main=element('div',null,'sub-main');
    const interval=primary ? item.interval : item.update_interval;
    const remote=primary ? item.type==='remote' : !!interval;
    // A row leads with the name, then a wrapping chip line spelling out the
    // type (远程订阅/本地文件, plus the interval or the file format) and the
    // status (已加载/未加载/仅作备用/已停用). The subscription address or any
    // other credential never appears here - only the 更多操作 form asks for
    // a replacement URL, and it stays a masked password field.
    const standby=item.enabled!==false && state.mode!==(primary?'primary':'web');
    main.append(element('strong',item.tag,'sub-name'));
    const meta=element('div',null,'sub-meta');
    const chip=(text,cls)=>{ const c=element('span',text,'sub-chip'+(cls?' '+cls:'')); meta.append(c); return c; };
    chip(remote?'远程订阅':'本地文件','type');
    if (remote) { if (interval) chip(interval); }
    else if (!primary) chip(item.file.split('.').pop().toUpperCase());
    if (item.enabled===false) chip('已停用','off');
    else if (standby) chip('仅作备用','paused');
    else if (!primary) chip(item.loaded?'已加载':'未加载',item.loaded?'ok':'');
    main.append(meta);
    if (!primary) {
      const refs=(state.groups||[]).filter(g=>g.sources==='all'||g.sources.includes(item.tag));
      main.append(element('small',window.studioSelectors?'内置来源请到分组页查看':'内置组：'+(refs.map(g=>g.tag).join('、')||'未引用')));
    }
    el.append(main);
    function button(title, fn, cls='') {
      const b=element('button',title,cls);
      b.onclick=()=>operate(fn); el.append(b); return b;
    }
    if (remote) {
      // Provider updates run in their own lane: no global busy lock, a single
      // in-flight request, and a per-target sequence so a stale reply from the
      // previous page or profile can never overwrite the current one.
      const update=element('button','更新','primary');
      update.disabled=item.enabled===false || standby;
      if (update.disabled) update.title='该订阅未启用或仅作备用，请先应用对应配置。';
      update.onclick=()=>{
        if (updatePending || window.policyBusy || !state) return;
        updatePending=true; updateSeq++;
        const seq=updateSeq, mine=target, tag=item.tag;
        update.disabled=true; update.textContent='更新中…';
        note('正在向核心请求更新「'+tag+'」…可切换页面，完成后这里会给出结果。');
        request('update',{tag},30000)
          .then(()=>{ if (seq===updateSeq && mine===target) note('核心已更新「'+tag+'」。'); })
          .catch(error=>{
            if (seq!==updateSeq || mine!==target) return;
            // Strict enumeration of the exact backend die texts — a fake
            // "更新失败：" prefix must not smuggle anything through, and raw
            // stderr never reaches the UI. Only bounded numbers (timeout
            // seconds, HTTP status) vary. The "Test" word is rewritten to the
            // Studio brand at build time in both this file and the script,
            // so the literal stays in sync.
            const known=/^(更新失败：(控制器拒绝连接，核心可能未在运行。|等待控制器响应超时（\d+s）。|控制器地址无法解析。|无法连接控制器。|控制器鉴权失败。|控制器密钥配置无效。)|核心更新失败（HTTP \d{3}）。|核心没有该订阅（HTTP 404），请核对模板并在总览重启核心。|该订阅未加载，请核对模板并在总览重启核心。|控制器未在本机监听。|控制器地址无效，请在总览重启核心。|配置有变，请重新读取订阅。|请先启动 Test 并应用配置。|操作忙，请稍后重试。|管理器命令超时，请刷新确认状态。)$/;
            const message=(error.message||'').replace(/\s+$/,'');
            // Only the frontend guard's own boolean marker surfaces verbatim
            // (and without the log-page hint - nothing reached the backend).
            // Backend stderr must pass the strict enumeration or collapse to
            // the generic text; a forged message prefix never leaks.
            if (error && error.studioVersionBlocked === true) note(message,true);
            else note((known.test(message)?message:'更新失败，请重读配置。')+' · 可到「日志」页查看已记录的失败。',true);
          })
          .finally(()=>{
            updatePending=false;
            if (update.isConnected) { update.disabled=item.enabled===false || standby; update.textContent='更新'; }
          });
      };
      el.append(update);
    } else button('查看',()=>view(item,primary));
    entry.append(el);
    if (!primary) {
      const more=document.createElement('details'), summary=document.createElement('summary');
      more.className='sub-more'; summary.textContent='更多操作'; more.append(summary);
      const enabled=element('input'); enabled.type='checkbox'; enabled.checked=item.enabled!==false;
      const toggle=element('label'); toggle.append(enabled,element('span','启用来源')); more.append(toggle);
      const url=element('input'); url.type='password'; url.autocomplete='off'; url.placeholder='留空保留原订阅 URL';
      const period=$('interval').cloneNode(true); period.removeAttribute('id');
      if (remote) {
        period.value=interval;
        const address=element('label','替换订阅地址','field'), timing=element('label','自动更新周期','field');
        address.append(url); timing.append(period); more.append(address,timing);
      }
      const save=element('button','保存修改','primary');
      save.onclick=()=>operate(async()=>{
        const replacement=url.value.trim();
        if (replacement && !confirm('更换地址会使用新缓存。请确认新地址可信，原有自定义请求头会继续使用。')) return;
        if (!discardExcept(more)) return;
        render(await request('edit',{file:item.file,enabled:enabled.checked,url:replacement,interval:period.value}));
        await changed('已修改来源');
      });
      more.append(save); track(more);
      const del=document.createElement('button'); del.textContent='删除配置'; del.className='delete';
      del.onclick=()=>operate(async()=>{
        if (!confirm(`删除「${item.tag}」和对应的节点文件或缓存？`)) return;
        if (!discardExcept(more)) return;
        render(await request('delete',{file:item.file}));
        await changed('已删除');
      });
      more.append(del); entry.append(more);
    }
    return entry;
  }
  // The long mode rules fold behind a one-line statement of the edit target
  // and its priority. The leading word names the template being edited
  // (用户配置/默认模板, straight from the target select). A corrupted
  // manifest is the one case that never folds: it stays open and
  // warning-coloured until the file is fixed.
  function showMode(mode,count) {
    const detail={primary:'优先使用下方自定义配置（providers.json，清单只读）。这里新增的配置文件仅作备用，清单为空时才会使用；默认模板仍独立保存，可单独兜底。',
      invalid:'自定义配置清单 providers.json 格式异常：损坏不当作空清单，不会改用这里的配置文件。请检查原文件；默认模板仍可独立兜底。',
      web:(count?'自定义配置清单为空，在总览启动或重启核心即可应用这里的配置文件。运行中的远程订阅可直接更新；默认模板独立保存，可单独兜底。':'暂无配置文件。添加本地节点、单个节点或远程订阅后，在总览启动或重启核心；默认模板独立保存，可单独兜底。')}[mode];
    const targetName=target==='defaults'?'默认模板':'用户配置';
    const goal={primary:`编辑目标：${targetName}备用来源 · providers.json 优先，清单为空才使用本页`,
      invalid:'⚠ providers.json 格式异常 · 损坏不当作空清单，不会改用本页文件',
      web:`编辑目标：${targetName}订阅来源 · providers.json 为空时生效`}[mode];
    const box=$('mode');
    box.hidden=false; box.className='notice'+(mode==='web'?'':' warning');
    $('mode-summary').textContent=goal; $('mode-text').textContent=detail;
    box.open=mode==='invalid';
  }
  function render(data) {
    if (!/^[a-f0-9]{64}$/.test(data.revision) || !Array.isArray(data.items) || !Array.isArray(data.primary)) throw Error('请重读配置。');
    if (!state || !data.items.length) $('editor').open=dirty() || !data.items.length;
    edits.clear(); mark(); state=data;
    $('template').hidden=target!=='custom' || !['builtin','modified'].includes(data.templateType);
    $('template-title').textContent='基础模板 · '+(data.templateType==='builtin'?'内置':'用户自定义');
    showMode(data.mode,data.items.length);
    $('manifest').hidden=data.mode!=='primary';
    $('primary').replaceChildren(...data.primary.map(item=>row(item,true)));
    $('title').textContent='配置文件';
    $('part').hidden=!data.items.length;
    $('count').textContent=data.items.length+' 个来源';
    $('add').textContent=data.mode==='web'?'保存配置':'保存为备用';
    $('items').replaceChildren(...data.items.map(item=>row(item,false)));
    const bindings=(data.groups||[]).filter(g=>!window.studioSelectors || !['🚀proxy','🤖AI'].includes(g.tag));
    $('bindings').hidden=!bindings.length || data.mode!=='web';
    $('groups').replaceChildren(...bindings.map(binding));
    $('add').disabled=false;
  }
  async function changed(action) {
    if (state.mode!=='web') { note(action+' · 配置文件仅作备用。'); return; }
    try { await refreshCatalog(); }
    catch (_) { note(action+'，分组目录未刷新，请重新读取。',true); return; }
    note(action+' · 请在总览启动或重启核心。');
  }
  let pendingRead, complete;
  const fullSelected=()=>target==='custom' && kind==='local' && $('full').checked;
  const fragmentSelected=()=>target==='custom' && kind==='local' && $('fragment').checked && !fullSelected();
  const fragmentName=/^(providers|base|dns|route|groups|include-packages|home-network|policy)\.json$/;
  function syncFull() {
    const active=complete?.status==='active', full=fullSelected();
    $('full-field').hidden=target!=='custom'; $('full').disabled=active;
    $('full-help').hidden=!full; $('node-help').hidden=full;
    const fragment=fragmentSelected();
    $('fragment-field').hidden=target!=='custom' || active;
    $('fragment-help').hidden=!fragment; $('manual').hidden=fragment;
    if (fragment) { $('manual').open=false; $('node-help').hidden=true; }
    $('name-field').hidden=full || fragment; $('format').disabled=full;
    if (full) $('format').value='json';
    $('link').disabled=$('remote').disabled=active;
    $('location').textContent=full?'config/config.json':(target==='defaults'?'defaults/':'')+'config/subscriptions/';
    $('add').textContent=full?'校验并保存完整配置':state?.mode==='web'?'保存配置':'保存为备用';
    if (fragment) {
      const name=$('file').files[0]?.name;
      $('location').textContent=fragmentName.test(name) && name!=='providers.json' ? state?.fragmentDir || 'config/' : 'config/';
      $('add').textContent='校验并导入散件';
    }
    $('add').disabled=full?!complete:!state;
    if (active || !state) $('template').hidden=true;
    $('complete-info').hidden=!complete || complete.status==='none';
    $('complete-status').textContent=active?'完整配置已启用：优先检查 config/config.json，不与散装配置及订阅叠加。校验不通过时改用散装配置与订阅，实际来源见总览。':'完整配置已停用并保留（config.json.disabled），当前选择散装配置。';
    $('toggle-full').textContent=active?'切回散装配置':'重新启用完整配置';
  }
  function showComplete(data) {
    complete=data;
    if (target==='custom') onComplete(data?.status==='active');
    if (data?.status==='active') {
      state=null; $('mode').hidden=true; $('title').textContent='完整 Sing-box 配置';
      $('manifest').hidden=$('bindings').hidden=true; $('items').replaceChildren(); $('primary').replaceChildren(); $('groups').replaceChildren();
      $('part').hidden=true; $('count').textContent='';
      $('full').checked=true; select('local');
    }
    syncFull();
  }
  async function readPage() {
    const current=target;
    let data;
    try { data=JSON.parse(await rpc('read')); }
    catch (error) {
      if (target===current && current==='custom') {
        const meta=JSON.parse(await rpc('complete'));
        if (target!==current) return;
        state=null; showComplete(meta);
        note('散装配置读取失败，仍可导入完整 JSON 或恢复已停用的完整配置。',true);
        return;
      }
      throw error;
    }
    if (target!==current) return;
    showComplete(current==='custom'?data.complete:null);
    if (complete?.status!=='active') { render(data); syncFull(); }
    note('');
  }
  $('restore-template').onclick=()=>operate(async()=>{
    if (!state || target!=='custom' || $('template').hidden || !discardExcept()) return;
    if (!confirm('恢复内置基础配置、DNS、路由和分组，并重置内置分组来源？保留订阅、白名单及额外策略。')) return;
    note('正在校验内置模板…');
    await request('restore-builtin',{fragmentRevision:state.fragmentRevision});
    await readPage();
    try { await refreshCatalog(); } catch (_) {}
    note('已备份并恢复内置模板。请核对内网来源，回总览启动或重启核心。');
  });
  $('full').onchange=()=>{ $('fragment').checked=false; syncFull(); };
  $('fragment').onchange=()=>{ $('full').checked=false; syncFull(); };
  $('toggle-full').onclick=()=>operate(async()=>{
    if (!complete || !discardExcept() || !confirm('切换配置模式？保存后需在总览启动或重启核心。')) return;
    const data=JSON.parse(await rpc('toggle-full',complete.revision));
    $('full').checked=false; showComplete(data);
    if (data.status!=='active') await readPage();
    note('已切换，请在总览启动或重启核心。');
  });
  function open(force=false) {
    if ((state || complete?.status==='active') && !force) return;
    if (pendingRead) return pendingRead;
    if (force && !discardExcept()) return;
    if (!force) {
      note('正在读取配置…');
      const read=readPage().catch(()=>{
        if (pendingRead===read) note('读取失败，请重读配置。',true);
      }).finally(()=>{ if (pendingRead===read) pendingRead=null; });
      pendingRead=read;
      return read;
    }
    return operate(async()=>{
      note('正在读取配置…');
      await readPage();
      if (state) await refreshCatalog();
      // The manual re-read also refreshes the running state line; rejecting
      // the draft-discard confirm above returns before this point.
      if (typeof syncStatus==='function') syncStatus();
    });
  }
  async function save() {
    const full=fullSelected(), fragment=fragmentSelected();
    if ((full?!complete:!state) || !discardExcept()) return;
    if (full && complete.status!=='none' && !confirm('覆盖原有完整配置？校验通过后将替换已保存的完整文件。')) return;
    const tag=$('name').value.trim();
    if (!full && !fragment && (!tag || /[|/\x00-\x1f\x7f]/.test(tag))) throw Error('请填写配置名称，不能包含 / 或 |。');
    let data;
    if (kind==='remote') {
      const url=$('url').value.trim();
      try {
        if (!/^https?:\/\/[^\s]+$/.test(url) || !new URL(url).hostname) throw Error();
      } catch (_) { throw Error('请输入有效的 HTTP(S) 订阅地址。'); }
      data=await request('add',{tag,url,format:'cache',interval:$('interval').value});
      $('url').value='';
    } else {
      let format, content, name;
      if (kind==='link') {
        const uri=$('uri').value.trim();
        if (!/^[a-z0-9+.-]+:\/\/[^\r\n]+$/i.test(uri)) throw Error('请粘贴一条完整的节点链接。');
        content=bytes(uri+'\n'); format='txt';
      } else if ($('manual').open) {
        content=bytes($('text').value); format=$('format').value;
      } else {
        const file=$('file').files[0];
        if (!file || !/\.(ya?ml|txt|json)$/i.test(file.name)) throw Error('请选择 YAML、YML、TXT 或 JSON 文件。');
        name=file.name;
        if (fragment && !fragmentName.test(name)) throw Error('请选择支持的散装 JSON，保留原文件名。');
        if (fragment && !confirm(name==='providers.json'?'将替换 config/providers.json，非空主清单优先于订阅页。确认继续？':`校验后将替换 ${$('location').textContent}${name}。确认继续？`)) return;
        if (file.size>4194304) throw Error('文件超过 4 MiB。');
        format=file.name.split('.').pop().toLowerCase(); content=new Uint8Array(await file.arrayBuffer());
      }
      if (full && format!=='json') throw Error('完整配置请选择 JSON 文件。');
      if (!content.length || content.length>4194304) throw Error('内容不能为空或超过 4 MiB。');
      const token=(await rpc('begin')).trim();
      if (!/^[0-9a-f]{32}$/.test(token)) throw Error('无法开始上传。');
      try {
        for (let i=0;i<content.length;i+=49152) {
          note(`正在导入 ${Math.floor(i*100/content.length)}%…`);
          await rpc('chunk',token,String(i),encode(content.subarray(i,i+49152)));
        }
        if (fragment) {
          note('正在与当前模板一起校验…');
          await request('fragment',{name,token,size:content.length,fragmentRevision:state.fragmentRevision});
          state=null; await readPage();
          $('file').value=''; syncFull(); mark();
          note(`${name} 已导入。保存其他草稿后重读配置，再到总览启动或重启。`); return;
        }
        if (full) {
          note('正在使用 Sing-box 核心校验…');
          showComplete(JSON.parse(await rpc('install-full',complete.revision,token,String(content.length))));
          $($('manual').open?'text':'file').value=''; $('editor').open=false; edits.clear(); mark();
          note('完整配置已保存，请在总览启动或重启核心。'); return;
        }
        data=await request('add',{tag,format,token,size:content.length});
      } catch (e) { await rpc('cancel',token).catch(()=>{}); throw e; }
      $(kind==='link'?'uri':$('manual').open?'text':'file').value='';
    }
    $('name').value=''; mark(); render(data);
    $('editor').open=dirty();
    await changed('已保存「'+tag+'」');
  }
  function select(type) {
    kind=type; syncFull();
    for (const id of ['local','link','remote']) {
      $(id).setAttribute('aria-pressed',String(type===id));
      $(id+'-fields').hidden=type!==id;
    }
  }
  for (const id of ['local','link','remote']) $(id).onclick=()=>select(id);
  for (const id of fields) $(id).addEventListener('input',mark);
  $('file').onchange=()=>{ const file=$('file').files[0];
    if (file) {
      $('manual').open=false;
      if (target==='custom' && complete?.status!=='active' && (fragmentName.test(file.name) || file.name==='config.json')) {
        $('full').checked=file.name==='config.json'; $('fragment').checked=!$('full').checked;
      }
    }
    syncFull(); mark(); };
  $('refresh').onclick=()=>open(true);
  $('add').onclick=()=>operate(save);
  $('view-close').onclick=closeView;
  $('viewer').addEventListener('close',()=>{ $('view-text').value=''; });
  return {open,get dirty(){return dirty();},reset(next){
    closeView();
    pendingRead=null; edits.clear(); updateSeq++; target=next; state=null; complete=null; $('fragment').checked=$('full').checked=false; select('local');
    for (const id of fields) $(id).value='';
    $('interval').value='24h'; $('manual').open=false; mark();
    $('add').disabled=true; $('add').textContent='保存配置'; $('editor').open=false; $('manifest').hidden=true;
    $('bindings').hidden=true; $('groups').replaceChildren();
    $('items').replaceChildren(); $('primary').replaceChildren();
    $('mode').hidden=true; $('title').textContent='配置文件'; note('');
    $('part').hidden=true; $('count').textContent='';
    $('location').textContent=(next==='defaults'?'defaults/':'')+'config/subscriptions/';
  }};
};

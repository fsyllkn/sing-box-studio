(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const panel = $('home-panel');
  const active = () => !panel.hidden && !panel.inert && !window.policyBusy;
  const quote = window.TestWhitelist.shellQuote;
  let revision = '', routes = [], outbounds = [], busy = false, dirty = false, serial = 0, loadedTarget = '';
  let groupSources = new Map();
  let catalogGeneration = 0;
  let baseline = '';
  const settings = () => ({version:2, enabled:$('home-enabled').checked, routes});
  let hints = [];
  function network(text) {
    const parts = text.split('/');
    if (parts.length !== 2 || !/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(parts[1])) return null;
    const octets = parts[0].split('.');
    if (octets.length !== 4 || octets.some(n => !/^(?:0|[1-9][0-9]{0,2})$/.test(n) || Number(n) > 255)) return null;
    const size = 2 ** (32 - Number(parts[1]));
    const start = Math.floor(octets.reduce((ip, n) => ip * 256 + Number(n), 0) / size) * size;
    return {start, end:start + size};
  }
  function validate() {
    const seen = [];
    let first = '';
    // home 总开关门控目录：后端仅在 settings.enabled 时拒绝失效出站，
    // 总开关关闭时不传目录，纯函数字段校验全部委托 StudioHomeRoutes。
    const catalog = $('home-enabled').checked ? outbounds : null;
    routes.forEach((r, i) => {
      // 页面原语义是后赋值覆盖、每条路由只显示一个 error，且网段循环在
      // 首个非法网段处 break：模块按判定顺序收集全部错误，故数组含
      // 「无效 IPv4 网段」开头的错误时显示该首条无效错误，否则取最后
      // 一条 message。
      const messages = window.StudioHomeRoutes.validate(r, catalog);
      let error = '', hint = '';
      const invalid = messages.find(message => message.startsWith('无效 IPv4 网段'));
      if (invalid) error = invalid;
      else if (messages.length) error = messages[messages.length - 1];
      if (!r.ip_cidr.length && !r.enabled) hint = '草稿 · 填写网段后可启用';
      // 跨路由的网段覆盖提示是页面级 seen 数组（模块一次只看一条路由），
      // 循环同样在首个非法网段处停止，与原字段校验一致。
      for (const cidr of r.ip_cidr) {
        const n = network(cidr);
        if (!n) break;
        if (!r.enabled) continue;
        const earlier = seen.find(p => p.start <= n.start && p.end >= n.end);
        if (!invalid && seen.some(p => p.start === n.start && p.end === n.end)) error = `网段重复：${cidr}`;
        else if (earlier) hint = `${cidr} 已被路由 ${earlier.index} 覆盖，优先匹配时请上移`;
        seen.push({...n, index:i+1});
      }
      if (error && !first) first = `路由 ${i+1}：${error}`;
      hints[i].textContent = error || hint;
      hints[i].className = error ? 'route-hint error' : 'route-hint';
    });
    return first;
  }
  const note = (text, error = false) => { $('home-message').textContent = text; $('home-message').className = error ? 'notice error' : 'notice'; };
  function exec(op, request, target = $('home-target').value) {
    // Version guard: a confirmed WebUI/module mismatch blocks the write;
    // read and check (校验) keep working.
    if (op === 'save') window.__studioGuardConfigWrite?.('保存回家路由');
    return new Promise((resolve, reject) => {
      if (!window.ksu || typeof window.ksu.exec !== 'function') return reject(new Error('请从管理器 WebUI 入口打开，普通浏览器不能编辑。'));
      const args = ['/data/adb/modules/A_sh_singbox_copy_test/scripts/home-settings.sh', op, target];
      if (request) {
        const bytes = new TextEncoder().encode(JSON.stringify(request));
        const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
        if (encoded.length > 120000) return reject(new Error('设置内容过长'));
        args.push(encoded);
      }
      const callback = '__copy_test_home_' + (++serial);
      const timer = setTimeout(() => { delete window[callback]; reject(new Error('命令超时，请重新读取确认保存结果。')); }, 30000);
      window[callback] = (code, stdout, stderr) => {
        clearTimeout(timer); delete window[callback];
        if (Number(code)) reject(new Error(String(stderr || stdout)));
        else { try { resolve(JSON.parse(stdout)); } catch (_) { reject(new Error('无效返回，请重新读取')); } }
      };
      try { window.ksu.exec('/system/bin/sh ' + args.map(quote).join(' '), '{}', callback); }
      catch (error) { clearTimeout(timer); delete window[callback]; reject(error); }
    });
  }
  function status() {
    dirty = !!revision && JSON.stringify(settings()) !== baseline;
    $('home-save').disabled = busy || !revision || !dirty;
    $('home-dirty').hidden = !dirty;
    $('home-count').className = dirty ? 'pending' : '';
    $('home-count').textContent = revision ? `${routes.length} 条路由${dirty ? ' · 未保存' : ''}` : '未载入';
  }
  let reading=false;
  function controls(value, loading=false) {
    reading=loading;
    busy = value;
    $('home-reload').disabled = value;
    $('home-target').disabled = value;
    $('target').disabled = $('reload').disabled = value || window.policyBusy === true;
    window.testHome.onNavigationChange?.();
    $('home-enabled').disabled = value || !revision;
    $('home-add').disabled = value || !revision;
    $('home-check').disabled = value || !revision;
    status();
    $('home-routes').inert = value;
    for (const control of $('home-routes').querySelectorAll('input,textarea,select,button')) control.disabled = value;
  }
  function changed() {
    if (hints.length === routes.length) validate();
    status();
    note(dirty ? '本页只检查和保存回家路由及内网开关。' : '路由与已保存的设置一致。');
  }
  function field(parent, title, element) {
    const label = document.createElement('label'); label.className = 'field';
    const caption = document.createElement('span'); caption.textContent = title;
    label.append(caption, element); parent.append(label); return element;
  }
  function render() {
    hints = [];
    const fragment = document.createDocumentFragment();
    routes.forEach((route, index) => {
      const card = document.createElement('div'); card.className = 'home-route';
      const enabled = document.createElement('input'); enabled.type = 'checkbox'; enabled.checked = route.enabled;
      enabled.addEventListener('change', () => { route.enabled = enabled.checked; changed(); });
      field(card, `路由 ${String(index + 1).padStart(2, '0')}`, enabled);
      const name = document.createElement('input'); name.value = route.name;
      name.addEventListener('input', () => { route.name = name.value; changed(); }); field(card, '名称', name);
      const select = document.createElement('select');
      const sourceNote = document.createElement('small');
      function showSources() {
        const sources = route.sources || groupSources.get(route.outbound);
        const label = sources === 'all' ? '全部' : Array.isArray(sources) ? sources.join('、') : '';
        sourceNote.textContent = route.sources ? `Test 节点来源：${label}（保留原筛选器，更换分组后使用新分组）`
          : !outbounds.includes(route.outbound) ? '分组未启用或不存在，请先在分组页启用并保存，或更换出站。'
          : label ? `Test 节点来源：${label}` : '';
      }
      for (const tag of [...new Set([...outbounds, route.outbound])]) {
        const option = document.createElement('option'); option.value = tag; option.textContent = tag; select.append(option);
      }
      select.value = route.outbound;
      select.addEventListener('change', () => {
        route.outbound = select.value; delete route.sources; delete route.node_include; showSources(); changed();
      }); field(card, 'Test 出站 / 分组', select);
      for (const [key, title] of [['ip_cidr', '目标 IPv4 网段 · 每行一个'], ['direct_wifi_ssid', '直连 Wi-Fi · 每行一个']]) {
        const textarea = document.createElement('textarea'); textarea.rows = 2; textarea.value = route[key].join('\n'); textarea.spellcheck = false;
        textarea.placeholder = key === 'ip_cidr' ? '例如 10.0.0.0/24' : '留空时始终使用指定分组';
        textarea.addEventListener('input', () => {
          // SSID spaces are literal; CIDR syntax is validated, never silently trimmed.
          route[key] = textarea.value.split(/\r?\n/).filter(line => line.length > 0); changed();
        }); field(card, title, textarea);
      }
      // One action row per route: same-tier moves plus delete, replacing the
      // old floating delete button above the move row.
      const order = document.createElement('div'); order.className = 'route-order';
      for (const [delta, label] of [[-1, '↑ 上移'], [1, '↓ 下移']]) {
        const to = index + delta;
        if (to < 0 || to >= routes.length) continue;
        const move = document.createElement('button'); move.type = 'button'; move.textContent = label;
        move.addEventListener('click', () => {
          [routes[index], routes[to]] = [routes[to], routes[index]];
          changed(); render();
        });
        order.append(move);
      }
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '删除路由';
      remove.className = 'route-remove';
      remove.addEventListener('click', () => { routes.splice(index, 1); changed(); render(); });
      order.append(remove);
      const hint = document.createElement('div'); hints.push(hint);
      showSources(); card.append(order, hint, sourceNote);
      fragment.append(card);
    });
    $('home-routes').replaceChildren(fragment);
    validate();
  }
  async function load() {
    if (busy) return;
    if (dirty && !confirm('放弃未保存的回家设置并重新读取？')) { $('home-target').value = loadedTarget; return; }
    ++catalogGeneration;
    controls(true,true); note('读取回家路由设置……');
    try {
      const target = $('home-target').value;
      const state = await exec('read', undefined, target);
      if (!/^[0-9a-f]{64}$/.test(state.revision) || state.settings.version !== 2 || !Array.isArray(state.settings.routes) || !Array.isArray(state.outbounds)) throw new Error('设置格式不支持');
      revision = state.revision; routes = state.settings.routes; outbounds = state.outbounds;
      groupSources = new Map((state.groupSources || []).map(group => [group.tag, group.sources]));
      loadedTarget = target;
      $('home-enabled').checked = state.settings.enabled; baseline = JSON.stringify(settings()); render();
      note('连接指定 Wi-Fi 时直连目标网段，其他时候走所选分组。分组零匹配时按 Compatible 兼容直连，可能直接访问当前网络同地址设备，请检查分组来源与筛选。');
    } catch (error) { revision = ''; dirty = false; routes = []; $('home-enabled').checked = false; render(); note(error.message, true); }
    finally { controls(false); }
  }
  async function refreshOutbounds() {
    // Policy or group saves elsewhere may add or remove selectable outbounds.
    // Refresh only the catalogs; routes, revision and drafts stay untouched.
    if (busy || !revision) return;
    const generation = ++catalogGeneration;
    try {
      const state = await exec('read');
      if (generation !== catalogGeneration || !Array.isArray(state.outbounds)) return;
      outbounds = state.outbounds;
      groupSources = new Map((state.groupSources || []).map(group => [group.tag, group.sources]));
      const panel = $('home-routes'), active = document.activeElement;
      if (active && panel.contains && panel.contains(active)) validate();
      else render();
    } catch (_) { /* keep the previous catalogs */ }
  }
  async function submit(op) {
    if (busy || !active() || !revision || (op === 'save' && !dirty)) return;
    const target = loadedTarget;
    const sameTarget = () => loadedTarget === target && $('home-target').value === target && $('target').value === target;
    if (!sameTarget()) { note('目标已变更，请重新读取。', true); return; }
    const error = validate();
    if (error) { note(error, true); return; }
    controls(true); note('正在检查回家路由…');
    try {
      const request = {revision, settings:settings()};
      const report = await exec('check', request, target);
      if (typeof report.warning !== 'boolean') throw Error('未收到路由检查结果');
      const result = report.warning ? '路由检查通过，但有来源或回退警告。' : '回家路由通过核心检查。';
      if (op === 'check') { note(result+'未写入配置。'); return; }
      function canSave() {
        if (active() && sameTarget() && revision === request.revision) return true;
        note('页面状态或编辑模板已变化，未写入配置。请核对模板后重试。', true);
        return false;
      }
      if (!canSave()) return;
      if (report.warning) {
        if (!confirm(result+'仍要保存？')) { note(result+'未写入配置。'); return; }
        if (!canSave()) return;
      }
      note('检查通过，正在保存路由…');
      const state = await exec('save', request, target);
      if (!/^[0-9a-f]{64}$/.test(state.revision)) throw new Error('保存结果不完整，请重新读取');
      revision = state.revision; routes = state.settings.routes; baseline = JSON.stringify(settings()); render();
      note('回家路由已保存 · 待应用，请在总览启动或重启核心。');
    } catch (error) { note(error.message, true); }
    finally { controls(false); }
  }
  $('home-reload').addEventListener('click', () => active() && load());
  window.testHome = {
    references(outbound) {
      if (!revision || reading) return null;
      // Match the backend guard: only enabled routes of an enabled Home count,
      // both in the draft and in the still-saved baseline. The per-route
      // reference list comes from StudioHomeRoutes; generated routes (truthy
      // sources) reference their source tags there, so the page keeps its
      // own !sources gate for the outbound matching.
      const matching = (list, on) => on ? list.filter(r => !r.sources && window.StudioHomeRoutes.references(r).includes(outbound)).map(r => r.name || '未命名路由') : [];
      const names = matching(routes, $('home-enabled').checked);
      if (dirty) {
        const saved = JSON.parse(baseline);
        const pending = names.slice();
        for (const name of matching(saved.routes, saved.enabled)) {
          const i = pending.indexOf(name);
          if (i === -1) names.push(name+'（已保存）'); else pending.splice(i,1);
        }
      }
      return names;
    },
    get dirty() { return dirty; }, get busy() { return busy; }, get reading() { return reading; },
    // Re-reading a known revision locks navigation until group references settle.
    // A first read can keep navigation usable since unknown references fail closed.
    get navigationLocked() { return busy && (!reading || !!revision); },
    reset(target) {
      ++catalogGeneration;
      $('home-target').value = target;
      revision = ''; dirty = false; routes = []; render(); controls(false);
      return load();
    },
    refreshOutbounds
  };
  for (const op of ['check','save']) $('home-'+op).addEventListener('click', () => submit(op));
  $('home-enabled').addEventListener('change', changed);
  for (const {route} of window.studioPresets || []) {
    const add = document.createElement('button');
    add.type = 'button'; add.textContent = '＋ '+route.name;
    add.addEventListener('click', () => {
      if (busy || window.policyBusy || !revision) return;
      if (routes.length >= 32) { note('最多 32 条路由', true); return; }
      if (routes.some(r => r.name === route.name)) { note('已存在同名路由，请直接编辑。', true); return; }
      routes.push({...route, ip_cidr:[], direct_wifi_ssid:[]});
      changed(); render();
    });
    $('home-presets').hidden = false; $('home-presets').append(add);
  }
  $('home-add').addEventListener('click', () => {
    if (busy || !revision) return;
    if (routes.length >= 32) { note('最多 32 条路由', true); return; }
    routes.push({ name: '新路由', enabled: false, outbound: outbounds.find(tag => tag !== 'direct') || 'direct', ip_cidr: [], direct_wifi_ssid: [] });
    changed(); render();
  });
  window.addEventListener('beforeunload', event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
  panel.addEventListener('studio:enter', () => {
    if (active() && !revision && !busy) return load();
  });
})();

  // Studio overview traffic. Default: the WebView's native WebSocket talks
  // directly to the local core's fixed loopback traffic endpoint
  // (ws://127.0.0.1:<panel>/traffic) - no token, no root bridge, no
  // /connections. The core pushes aggregate {up,down} bytes/s about once a
  // second; the first frame renders at once, zero rates are kept and negative
  // or non-finite values are dropped. Only when the running config explicitly
  // sets a Clash API secret does the widget keep the older root-bridged
  // differencing snapshots (studio-traffic.sh); an ordinary WebSocket failure
  // never switches modes. A visible overview, service on and a known panel are
  // required to connect - never a blind attempt. Leaving the overview,
  // backgrounding or stopping disconnects, resuming reconnects, and a port or
  // mode change rebuilds the socket. Errors, timeouts and silence drop stale
  // numbers and retry with capped exponential backoff.
  // A toolbar switch (checkbox role=switch, master style) toggles the whole
  // widget: the namespaced localStorage preference (default on, with a
  // memory fallback when storage throws) is read once at init before
  // anything starts. Turning it off resets at once - history, timers, the
  // socket and any in-flight results are discarded, and shouldRun() gates
  // away every later collection attempt (page flips, refreshes, service
  // restarts). Turning it back on restarts under the original conditions.
  window.createStudioTraffic = function (deps) {
    const rootExec = deps.rootExec, scripts = deps.scripts;
    const state = deps.state, page = deps.page, hidden = deps.hidden, panel = deps.panel;
    const active = deps.active, readTotals = deps.readTotals;  // preferred successors of the trio above
    const interval = deps.interval || 2000, timeoutMs = deps.timeoutMs || 8000;
    const windowMs = deps.windowMs || 60000, keep = deps.points || 240, gapMs = deps.gapMs || 5000;
    const backoffBase = deps.backoffMs || 1000, backoffCap = deps.backoffCapMs || 30000;
    const lookup = deps.lookup;  // preferred element access: no global DOM reach when given
    const $ = lookup || (id => document.getElementById(id));
    let busy = false, timer = 0, run = 0, baseline = null, stale = true, points = [], failures = 0;
    let ws = null, silence = 0, retry = 0, target = '', enabled = true, destroyed = false;
    const prefKey = 'studio.traffic.enabled';
    let memPref = true;  // storage-less fallback so a throwing localStorage never breaks the toggle
    const readPref = () => {
      try {
        const raw = window.localStorage.getItem(prefKey);
        return raw === null ? true : raw === '1';
      } catch (_) { return memPref; }
    };
    const writePref = on => {
      memPref = on;
      try { window.localStorage.setItem(prefKey, on ? '1' : '0'); } catch (_) {}
    };
    const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    const fmtRate = n => {
      if (!Number.isFinite(n) || n < 0) return '—';
      let u = 0;
      while (n >= 1024 && u < 3) { n /= 1024; u++; }
      return (u ? (n >= 100 ? n.toFixed(0) : n.toFixed(1)) : Math.round(n)) + ' ' + units[u];
    };
    const shouldRun = () => enabled && (active ? active() : page() === 'overview' && !hidden()) && state() === 'on';
    function wsPort() {
      const info = panel ? panel() : null;
      if (!info || info.secret) return 0;
      return Number.isInteger(info.port) && info.port > 0 && info.port <= 65535 ? info.port : 0;
    }
    function stopTimers() {
      if (timer) { clearTimeout(timer); timer = 0; }
      if (silence) { clearTimeout(silence); silence = 0; }
      if (retry) { clearTimeout(retry); retry = 0; }
    }
    function closeSocket() {
      if (!ws) return;
      const socket = ws; ws = null;
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(); } catch (_) {}
    }
    function clearRate() {
      if (!$('traffic-up')) return;
      $('traffic-up').textContent = '—';
      $('traffic-down').textContent = '—';
      if ($('traffic-scale')) $('traffic-scale').textContent = '—';
    }
    function status(text) { if ($('traffic-status')) $('traffic-status').textContent = text; }
    function render(now) {
      if (!$('traffic-up')) return;
      now = Number.isFinite(now) ? now : performance.now();
      while (points.length && points[0].t < now - windowMs) points.shift();
      const last = points[points.length - 1];
      const peak = points.length ? Math.max(...points.map(p => Math.max(p.up, p.down))) : 0;
      const max = Math.max(1, peak);
      const path = key => points.map(p =>
        `${((1 - (now - p.t) / windowMs) * 240).toFixed(1)},${(52 - Math.min(p[key] / max, 1) * 48).toFixed(1)}`).join(' ');
      $('traffic-up').textContent = last ? fmtRate(last.up) : '—';
      $('traffic-down').textContent = last ? fmtRate(last.down) : '—';
      if ($('traffic-scale')) $('traffic-scale').textContent = points.length ? fmtRate(peak) : '—';
      $('traffic-up-line').setAttribute('points', path('up'));
      $('traffic-down-line').setAttribute('points', path('down'));
    }
    function pushPoint(up, down, now) {
      const last = points[points.length - 1];
      if (last && now - last.t > gapMs) points.length = 0;  // no virtual line across a long gap
      points.push({t: now, up, down});
      if (points.length > keep) points.splice(0, points.length - keep);
      render(now);
    }
    function reset(text) {  // the core stopped or restarted: history is meaningless
      stopTimers();
      closeSocket();
      run++;
      baseline = null; stale = true; points = []; failures = 0;
      render();
      status(text || '核心运行后自动更新');
    }
    function pause() {  // left the overview or backgrounded: keep history, stop probing
      stopTimers();
      closeSocket();
      run++;
      stale = true; baseline = null; failures = 0;
      clearRate();
    }
    function scheduleRetry() {
      if (destroyed || retry || ws || !shouldRun()) return;
      const mine = run;
      const delay = Math.min(backoffBase * Math.pow(2, Math.min(failures - 1, 5)), backoffCap);
      retry = setTimeout(() => {
        retry = 0;
        if (mine !== run) return;
        tick();
      }, Math.max(0, delay));
    }
    function fail(text) {  // timeout, silence or error: drop stale numbers, retry later
      failures++;
      if (silence) { clearTimeout(silence); silence = 0; }
      clearRate();
      status(text);
      scheduleRetry();
    }
    function connect() {  // the fixed loopback traffic endpoint, no token, no root bridge
      const port = wsPort();
      if (!port) return;
      const mine = run, socketUrl = 'ws://127.0.0.1:' + port + '/traffic';
      let socket = null;
      try { socket = new WebSocket(socketUrl); }
      catch (_) { fail('实时速率连接失败，稍后自动重试'); return; }
      ws = socket;
      status('正在连接实时速率…');
      const arm = () => {  // frames must keep arriving, or the connection is dead
        if (silence) clearTimeout(silence);
        silence = setTimeout(() => {
          if (mine !== run || socket !== ws) return;
          closeSocket();
          fail('实时速率超时，稍后自动重试');
        }, timeoutMs);
      };
      arm();
      socket.onopen = () => { if (mine !== run || socket !== ws) return; status('已连接，等待数据…'); arm(); };
      socket.onmessage = event => {
        if (mine !== run || socket !== ws) return;
        let data = null;
        try { data = JSON.parse(event.data); } catch (_) {}
        if (!data || !Number.isFinite(data.up) || !Number.isFinite(data.down) || data.up < 0 || data.down < 0) return;
        arm();
        failures = 0;
        pushPoint(data.up, data.down, performance.now());
        status('更新于 ' + new Date().toLocaleTimeString());
      };
      socket.onerror = () => {
        if (mine !== run || socket !== ws) return;
        closeSocket();
        fail('实时速率连接中断，稍后自动重试');
      };
      socket.onclose = () => {
        if (mine !== run || socket !== ws) return;
        closeSocket();
        fail('实时速率连接已断开，稍后自动重试');
      };
    }
    async function poll() {  // secret mode: differencing snapshots over the root bridge
      timer = 0;
      if (destroyed) return;
      if (!shouldRun()) { pause(); return; }
      busy = true;
      const mine = ++run;
      try {
        const data = readTotals ? await readTotals() : JSON.parse(await rootExec('/system/bin/sh ' + scripts + 'studio-traffic.sh', timeoutMs));
        if (!Number.isInteger(data.uploadTotal) || !Number.isInteger(data.downloadTotal) ||
            data.uploadTotal < 0 || data.downloadTotal < 0) throw new Error('bad shape');
        if (mine !== run) return;
        const now = performance.now();
        if (stale || !baseline || data.uploadTotal < baseline.up || data.downloadTotal < baseline.down) {
          if (baseline && (data.uploadTotal < baseline.up || data.downloadTotal < baseline.down)) {
            reset('核心已重启，重建流量统计');
          }
          baseline = {t: now, up: data.uploadTotal, down: data.downloadTotal};
          stale = false; failures = 0; clearRate();
          status('正在采样…');
          return;
        }
        const dt = (now - baseline.t) / 1000;
        if (dt <= 0) return;
        failures = 0;
        pushPoint((data.uploadTotal - baseline.up) / dt, (data.downloadTotal - baseline.down) / dt, now);
        baseline = {t: now, up: data.uploadTotal, down: data.downloadTotal};
        status('更新于 ' + new Date().toLocaleTimeString());
      } catch (_) {
        if (mine !== run) return;
        failures++;
        stale = true; baseline = null;  // a failure rebuilds the baseline
        clearRate();
        status(failures >= 2 ? '实时速率读取失败，稍后自动重试' : '正在采样…');
      } finally {
        busy = false;
        schedule();
      }
    }
    function schedule() {
      if (timer) { clearTimeout(timer); timer = 0; }
      if (!destroyed && shouldRun() && target === 'auth') timer = setTimeout(poll, interval);
    }
    function tick() {
      if (destroyed) return;  // destroyed: no collection attempt can ever restart
      if (!enabled) return;  // off: no collection attempt on any page flip, refresh or restart
      if (!shouldRun()) {
        if (state() !== 'on') reset();
        else pause();
        return;
      }
      const port = wsPort();
      const link = port ? 'ws:' + port : (panel && panel() && panel().secret ? 'auth' : '');
      if (link !== target) {  // port or mode changed: rebuild the connection
        stopTimers();
        closeSocket();
        run++;
        target = link;
        stale = true; baseline = null;
        clearRate();
      }
      if (!target) { status('核心运行中，等待面板端口'); return; }
      if (target === 'auth') {
        if (busy || timer) return;
        poll();
        return;
      }
      if (!ws && !retry) connect();
    }
    render();
    enabled = readPref();  // the stored preference decides whether anything starts at all
    const toggle = $('traffic-enabled');
    const onToggle = () => {  // named so destroy() can unbind it
      if (destroyed) return;
      enabled = !!toggle.checked;
      writePref(enabled);
      if ($('traffic-body')) $('traffic-body').hidden = !enabled;
      if (enabled) { status('核心运行后自动更新'); tick(); }
      else reset('已关闭');  // timers, socket, history and in-flight results are all dropped
    };
    if (toggle) {
      toggle.checked = enabled;
      toggle.addEventListener('change', onToggle);
    }
    if ($('traffic-body')) $('traffic-body').hidden = !enabled;
    if (!enabled) status('已关闭');
    function destroy() {  // teardown: unbind the toggle, stop collection, gate every later attempt
      if (destroyed) return;
      destroyed = true;
      if (toggle) toggle.removeEventListener('change', onToggle);
      stopTimers();
      closeSocket();
      run++;  // late frames and in-flight reads now fail their mine !== run check
      baseline = null; stale = true; points = []; failures = 0;
      render();
    }
    return { tick, stop: () => reset(), pause, destroy };
  };

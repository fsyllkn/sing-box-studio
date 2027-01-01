'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');

const webroot = path.join(__dirname, '../test-module-src/webroot');
const nativeSetTimeout = setTimeout;
const flush = () => new Promise(resolve => nativeSetTimeout(resolve, 1));
const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };
const ys = points => points.trim() ? points.trim().split(' ').map(p => Number(p.split(',')[1])) : [];
const count = points => points.trim() ? points.trim().split(' ').length : 0;

// Mirrors the build-time injection, then replaces timers, the clock and the
// WebSocket so one deterministic step drives connect, frames and backoff.
function fixture(panel = {port: 9090, secret: false}, options = {}) {
  const html = fs.readFileSync(path.join(webroot, 'index.html'), 'utf8');
  // Mirrors the build: the live-rate section lands at its own slot, the AI egress section right before the shared one;
  // only the rate widget is driven here.
  const trafficSlot = '      <!-- studio-traffic -->';
  const sharedSlot = '      <div class="ovs"><label class="master">热点与 USB 共享代理';
  for (const slot of [trafficSlot, sharedSlot]) assert.equal(html.split(slot).length, 2);
  const injected = html
    .replace(trafficSlot, fs.readFileSync(path.join(__dirname, '../studio-traffic.html'), 'utf8').trimEnd())
    .replace(sharedSlot, fs.readFileSync(path.join(__dirname, '../studio-link.html'), 'utf8').trimEnd() + '\n' + sharedSlot);
  assert.notEqual(injected, html);
  const window = new Window({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
  const document = window.document;
  document.body.innerHTML = injected.split('<body>')[1].split('</body>')[0];
  let clock = 1000;
  const timers = new Map(); let nextId = 1;
  window.performance = { now: () => clock };
  window.setTimeout = (fn, delay = 0) => { const id = nextId++; timers.set(id, {fn, due: clock + (Number(delay) || 0)}); return id; };
  window.clearTimeout = id => { timers.delete(id); };
  const sockets = [];
  class MockSocket {  // tests drive open/message/close/fail by hand
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(String(data)); }
    open() { if (this.readyState !== 0) return; this.readyState = 1; if (this.onopen) this.onopen({}); }
    message(data) { if (this.readyState !== 1) return; if (this.onmessage) this.onmessage({data: typeof data === 'string' ? data : JSON.stringify(data)}); }
    close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; if (this.onclose) this.onclose({code}); }
    fail() { if (this.readyState === 3) return; if (this.onerror) this.onerror({}); this.readyState = 3; if (this.onclose) this.onclose({code: 1006}); }
  }
  window.WebSocket = MockSocket;
  window.eval(fs.readFileSync(path.join(__dirname, '../studio-traffic.js'), 'utf8'));
  assert.equal(typeof window.createStudioTraffic, 'function');
  const elements = new Proxy({}, { get: (_, id) => document.getElementById(id) });
  const calls = [];
  const state = { service: 'on', page: 'overview', hidden: false };
  let respond = options.respond || (() => '{"uploadTotal":0,"downloadTotal":0}');
  if (options.pref !== undefined) window.localStorage.setItem('studio.traffic.enabled', options.pref);
  if (options.storage) Object.defineProperty(window, 'localStorage', { value: options.storage, configurable: true });
  const looked = [];  // proves the widget resolves elements through deps.lookup
  const deps = {
    state: () => state.service,
    panel: () => panel,
    interval: options.interval ?? 2000, timeoutMs: options.timeoutMs ?? 500,
    backoffMs: options.backoffMs ?? 1000, backoffCapMs: options.backoffCapMs ?? 30000,
  };
  if (options.modernDeps) {  // the new dependency set: no page, no hidden, no rootExec
    deps.active = options.active || (() => state.page === 'overview' && !state.hidden);
    deps.lookup = id => { looked.push(id); return document.getElementById(id); };
    if (options.readTotals) deps.readTotals = options.readTotals;
  } else {
    deps.rootExec = async (command, timeoutMs) => {
      calls.push([command, timeoutMs]);
      const value = await respond();
      return value;
    };
    deps.scripts = '/data/adb/modules/A_sh_singbox_studio/scripts/';
    deps.page = () => state.page;
    deps.hidden = () => state.hidden;
  }
  const widget = window.createStudioTraffic(deps);
  const fire = async () => {
    for (let guard = 0; guard < 64; guard++) {
      const due = [...timers.entries()].filter(([, t]) => t.due <= clock).sort((a, b) => a[1].due - b[1].due);
      if (!due.length) return;
      for (const [id, t] of due) { timers.delete(id); t.fn(); await settle(); }
    }
    assert.fail('timer storm: backoff never settles');
  };
  return {
    elements, calls, looked, state, widget, panel, sockets, window,
    setRespond: fn => { respond = fn; },
    pending: () => timers.size,
    async step(ms) { clock += ms; await fire(); },
    shift(ms) { clock += ms; },  // move time without firing timers (frame gaps)
    async start() { widget.tick(); await settle(); },
    async flip(on) {  // the toolbar switch: a real change event, then let handlers settle
      const box = document.getElementById('traffic-enabled');
      box.checked = on;
      await box.dispatchEvent(new window.Event('change'));
      await settle();
    },
  };
}

test('first frame renders at once, zeros are kept, no root bridge is used', async () => {
  const f = fixture();
  try {
    await f.start();
    assert.equal(f.sockets.length, 1);
    assert.equal(f.sockets[0].url, 'ws://127.0.0.1:9090/traffic');
    assert.deepEqual(f.sockets[0].sent, []);  // nothing is ever sent: no token
    f.sockets[0].open();
    assert.equal(f.elements['traffic-status'].textContent, '已连接，等待数据…');
    assert.equal(f.elements['traffic-up'].textContent, '—');  // waiting for data, no stale guess
    f.sockets[0].message({up: 409600, down: 819200});
    assert.equal(f.elements['traffic-up'].textContent, '400 KB/s');  // no timer had to fire
    assert.equal(f.elements['traffic-down'].textContent, '800 KB/s');
    assert.equal(f.elements['traffic-scale'].textContent, '800 KB/s');
    const high = ys(f.elements['traffic-up-line'].getAttribute('points')).at(-1);
    assert.ok(high < 50, `expected a visible high point, got ${high}`);
    f.sockets[0].message({up: 0, down: 0});  // a real zero is kept, not dropped
    assert.equal(f.elements['traffic-up'].textContent, '0 B/s');
    const zero = ys(f.elements['traffic-up-line'].getAttribute('points')).at(-1);
    assert.ok(zero >= 51.9, `expected a bottom point, got ${zero}`);
    f.sockets[0].message({up: 102400, down: 204800});
    assert.equal(f.elements['traffic-up'].textContent, '100 KB/s');
    assert.ok(ys(f.elements['traffic-up-line'].getAttribute('points')).at(-1) < zero);
    assert.match(f.elements['traffic-status'].textContent, /更新于 /);
    assert.equal(f.calls.length, 0);  // WS mode never touches the root bridge
    assert.equal(f.pending(), 1);  // exactly one silence watchdog, no poll chain
  } finally { f.widget.stop(); }
});

test('malformed and negative frames are ignored, finite floats are accepted', async () => {
  const f = fixture();
  try {
    await f.start();
    f.sockets[0].open();
    f.sockets[0].message({up: 1536, down: 0});
    assert.equal(f.elements['traffic-up'].textContent, '1.5 KB/s');
    for (const bad of ['not json', 'null', '{"up":-5,"down":10}', '{"up":"x","down":10}',
                       '{"down":10}', '{"up":1e999,"down":0}', '[1,2]', '123']) {
      f.sockets[0].message(bad);
      assert.equal(f.elements['traffic-up'].textContent, '1.5 KB/s', bad);
    }
    assert.equal(count(f.elements['traffic-up-line'].getAttribute('points')), 1);  // no new points
  } finally { f.widget.stop(); }
});

test('silence times out, clears stale numbers and retries with backoff', async () => {
  const f = fixture();
  try {
    await f.start();
    f.sockets[0].open();
    f.sockets[0].message({up: 102400, down: 204800});
    assert.equal(f.elements['traffic-up'].textContent, '100 KB/s');
    await f.step(8000);  // the watchdog fires with no frames arriving
    assert.equal(f.elements['traffic-up'].textContent, '—');  // stale values cleared
    assert.equal(f.elements['traffic-scale'].textContent, '—');
    assert.equal(f.elements['traffic-status'].textContent, '实时速率超时，稍后自动重试');
    assert.equal(f.sockets.length, 1);  // no immediate second connection
    assert.equal(f.calls.length, 0);  // a WS failure never falls back to the root bridge
    await f.step(999);
    assert.equal(f.sockets.length, 1);  // backoff window still open
    await f.step(1);
    assert.equal(f.sockets.length, 2);  // first backoff elapsed: reconnect
    f.sockets[1].open();
    f.sockets[1].message({up: 51200, down: 0});
    assert.equal(f.elements['traffic-up'].textContent, '50.0 KB/s');
    assert.match(f.elements['traffic-status'].textContent, /更新于 /);
    await f.step(4000);  // healthy again: nothing retries while frames flow
    assert.equal(f.sockets.length, 2);
  } finally { f.widget.stop(); }
});

test('connection errors clear values and back off progressively', async () => {
  const f = fixture();
  try {
    await f.start();
    f.sockets[0].open();
    f.sockets[0].message({up: 102400, down: 204800});
    f.sockets[0].fail();  // error, then close
    assert.equal(f.elements['traffic-up'].textContent, '—');
    assert.equal(f.elements['traffic-status'].textContent, '实时速率连接中断，稍后自动重试');
    assert.equal(f.calls.length, 0);
    await f.step(500);
    assert.equal(f.sockets.length, 1);  // 1 s backoff honored, no storm
    await f.step(500);
    assert.equal(f.sockets.length, 2);
    f.sockets[1].open();
    f.sockets[1].fail();
    await f.step(1000);
    assert.equal(f.sockets.length, 2);  // second failure backs off 2 s
    await f.step(1000);
    assert.equal(f.sockets.length, 3);
    f.sockets[2].close();  // a clean server close also retries
    await f.step(1000);
    assert.equal(f.sockets.length, 3);  // third failure backs off 4 s
    await f.step(3000);
    assert.equal(f.sockets.length, 4);
  } finally { f.widget.stop(); }
});

test('hiding or leaving the overview disconnects; resuming reconnects without a virtual line', async () => {
  const f = fixture();
  try {
    await f.start();
    f.sockets[0].open();
    f.sockets[0].message({up: 102400, down: 204800});
    f.sockets[0].message({up: 102400, down: 204800});
    assert.equal(count(f.elements['traffic-up-line'].getAttribute('points')), 2);
    f.state.hidden = true;
    f.widget.tick();  // backgrounded
    assert.equal(f.sockets[0].readyState, 3);  // actively closed
    assert.equal(f.pending(), 0);  // no retry scheduled in the background
    assert.equal(f.elements['traffic-up'].textContent, '—');
    f.shift(6000);  // stays hidden for a while
    f.state.hidden = false;
    f.widget.tick();  // visible again resumes
    assert.equal(f.sockets.length, 2);
    f.sockets[1].open();
    f.sockets[0].message({up: 999999, down: 999999});  // stale callback from the old socket
    assert.equal(f.elements['traffic-up'].textContent, '—');  // discarded
    f.sockets[1].message({up: 204800, down: 409600});
    assert.equal(f.elements['traffic-up'].textContent, '200 KB/s');
    assert.equal(count(f.elements['traffic-up-line'].getAttribute('points')), 1);  // long gap: line restarts, no bridge across
    f.state.page = 'apps';
    f.widget.tick();  // leaving the overview
    assert.equal(f.sockets[1].readyState, 3);
    assert.equal(f.pending(), 0);
    f.state.page = 'overview';
    await f.start();  // returning reconnects
    assert.equal(f.sockets.length, 3);
    f.sockets[2].open();
    f.sockets[2].message({up: 0, down: 0});
    assert.equal(f.elements['traffic-up'].textContent, '0 B/s');
  } finally { f.widget.stop(); }
});

test('a port change rebuilds the connection and discards the old socket frames', async () => {
  const f = fixture();
  try {
    await f.start();
    f.sockets[0].open();
    f.sockets[0].message({up: 102400, down: 204800});
    f.panel.port = 9440;
    f.widget.tick();  // showStatus reported a new panel port
    assert.equal(f.sockets[0].readyState, 3);  // old socket actively closed
    assert.equal(f.sockets.length, 2);
    assert.equal(f.sockets[1].url, 'ws://127.0.0.1:9440/traffic');
    assert.equal(f.elements['traffic-up'].textContent, '—');  // values from the old port are stale
    f.sockets[0].message({up: 999999, down: 999999});  // late frame on the old socket
    assert.equal(f.elements['traffic-up'].textContent, '—');  // discarded
    f.sockets[1].open();
    f.sockets[1].message({up: 409600, down: 819200});
    assert.equal(f.elements['traffic-up'].textContent, '400 KB/s');
  } finally { f.widget.stop(); }
});

test('a long in-stream gap restarts the line and the cache stays bounded', async () => {
  const f = fixture();
  try {
    await f.start();
    f.sockets[0].open();
    f.sockets[0].message({up: 102400, down: 204800});
    f.shift(3000);
    f.sockets[0].message({up: 102400, down: 204800});
    assert.equal(count(f.elements['traffic-up-line'].getAttribute('points')), 2);
    f.shift(6000);  // more than the 5 s gap threshold, less than the 8 s silence timeout
    f.sockets[0].message({up: 102400, down: 204800});
    assert.equal(count(f.elements['traffic-up-line'].getAttribute('points')), 1);  // no virtual bridge
    for (let i = 0; i < 70; i++) { f.shift(1000); f.sockets[0].message({up: 1024, down: 2048}); }
    const kept = count(f.elements['traffic-up-line'].getAttribute('points'));
    assert.ok(kept <= 61 && kept >= 55, `expected the 60 s window to bound the cache, got ${kept}`);
  } finally { f.widget.stop(); }
});

test('without a usable panel nothing connects and the root bridge stays untouched', async () => {
  for (const panel of [{port: 0, secret: false}, {port: 65536, secret: false}, {port: '9999', secret: false}, null]) {
    const f = fixture(panel);
    try {
      await f.start();
      assert.equal(f.sockets.length, 0);  // no blind connection
      assert.equal(f.calls.length, 0);
      assert.equal(f.elements['traffic-status'].textContent, '核心运行中，等待面板端口');
      f.state.service = 'off';
      f.widget.tick();  // service off: full reset, polling stops
      assert.equal(f.elements['traffic-status'].textContent, '核心运行后自动更新');
      assert.equal(f.elements['traffic-up'].textContent, '—');
      assert.equal(f.elements['traffic-up-line'].getAttribute('points'), '');
      await settle();
      assert.equal(f.pending(), 0);
      assert.equal(f.calls.length, 0);
    } finally { f.widget.stop(); }
  }
});

test('an explicit secret keeps the authenticated differencing snapshots, never a plain socket', async () => {
  const f = fixture({port: 9090, secret: true});
  try {
    const queue = ['{"uploadTotal":0,"downloadTotal":0}', '{"uploadTotal":409600,"downloadTotal":819200}',
                   '{"uploadTotal":409600,"downloadTotal":819200}', '{"uploadTotal":512,"downloadTotal":512}',
                   '{"uploadTotal":512,"downloadTotal":512}', '{"uploadTotal":358912,"downloadTotal":717824}'];
    f.setRespond(() => { const value = queue.shift(); if (value === undefined) throw new Error('bridge timeout'); return value; });
    await f.start();
    assert.equal(f.sockets.length, 0);  // a secret never means a token-less WebSocket
    assert.equal(f.elements['traffic-up'].textContent, '—');  // first sample only builds the baseline
    assert.equal(f.calls[0][0], '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-traffic.sh');
    assert.equal(f.calls[0][1], 500);
    await f.step(2000);
    assert.equal(f.elements['traffic-up'].textContent, '200 KB/s');
    assert.equal(f.elements['traffic-down'].textContent, '400 KB/s');
    await f.step(2000);
    assert.equal(f.elements['traffic-up'].textContent, '0 B/s');  // plateau: a real zero
    await f.step(2000);  // counters rolled back: the core restarted
    assert.equal(f.elements['traffic-up'].textContent, '—');  // core restarted: stale speeds cleared
    assert.equal(f.elements['traffic-up-line'].getAttribute('points'), '');
    assert.equal(f.elements['traffic-status'].textContent, '正在采样…');
    await f.step(2000);
    assert.equal(f.elements['traffic-up'].textContent, '0 B/s');  // identical snapshot: rate 0
    await f.step(2000);
    assert.equal(f.elements['traffic-up'].textContent, '175 KB/s');
    const stopped = f.calls.length;
    f.state.service = 'off';
    f.widget.tick();
    await settle();
    assert.equal(f.pending(), 0);
    assert.equal(f.calls.length, stopped);
  } finally { f.widget.stop(); }
});

test('authenticated differencing rebuilds its baseline after bridge failures', async () => {
  const f = fixture({port: 9090, secret: true});
  try {
    f.setRespond(() => Promise.reject(new Error('bridge timeout')));
    await f.start();
    assert.equal(f.elements['traffic-status'].textContent, '正在采样…');  // one failure is tolerated
    await f.step(2000);
    assert.ok(f.calls.length >= 2);  // still chained after failures
    assert.equal(f.elements['traffic-status'].textContent, '实时速率读取失败，稍后自动重试');
    assert.equal(f.elements['traffic-up'].textContent, '—');  // stale speed cleared
    assert.equal(f.sockets.length, 0);
    const queue = ['{"uploadTotal":0,"downloadTotal":0}', '{"uploadTotal":102400,"downloadTotal":204800}'];
    f.setRespond(() => queue.shift());
    await f.step(2000);  // baseline rebuilt from a good snapshot
    assert.equal(f.elements['traffic-up'].textContent, '—');
    await f.step(2000);
    assert.match(f.elements['traffic-status'].textContent, /更新于 /);
    assert.equal(f.elements['traffic-up'].textContent, '50.0 KB/s');
  } finally { f.widget.stop(); }
});

test('a stored off preference initializes disabled: zero sockets and zero bridge calls in either mode', async () => {
  for (const panel of [{port: 9090, secret: false}, {port: 9090, secret: true}]) {
    const f = fixture(panel, {pref: '0'});
    try {
      await f.start();
      assert.equal(f.sockets.length, 0);  // no WebSocket was ever built
      assert.equal(f.calls.length, 0);  // no root bridge polling either
      assert.equal(f.elements['traffic-status'].textContent, '已关闭');
      assert.ok(f.elements['traffic-body'].hidden);  // data and chart stay hidden
      assert.equal(f.elements['traffic-up'].textContent, '—');
      f.state.page = 'apps'; f.widget.tick(); f.state.page = 'overview'; f.widget.tick();
      f.state.service = 'off'; f.widget.tick();  // even the service reset path is gated
      await f.step(30000);  // a long while: no retry ever appears
      assert.equal(f.sockets.length, 0);
      assert.equal(f.calls.length, 0);
      assert.equal(f.pending(), 0);
      assert.equal(f.elements['traffic-status'].textContent, '已关闭');
    } finally { f.widget.stop(); }
  }
});

test('turning the switch off mid-run closes, clears and discards; turning it back on resumes', async () => {
  const f = fixture();
  try {
    await f.start();
    f.sockets[0].open();
    f.sockets[0].message({up: 102400, down: 204800});
    f.sockets[0].message({up: 102400, down: 204800});
    assert.equal(count(f.elements['traffic-up-line'].getAttribute('points')), 2);
    assert.equal(f.pending(), 1);  // the silence watchdog is armed
    await f.flip(false);  // the toolbar switch
    assert.equal(f.sockets[0].readyState, 3);  // actively closed at once
    assert.equal(f.pending(), 0);  // watchdog and any pending retry cleared
    assert.equal(f.elements['traffic-up'].textContent, '—');  // data cleared
    assert.equal(f.elements['traffic-up-line'].getAttribute('points'), '');  // history cleared
    assert.ok(f.elements['traffic-body'].hidden);
    assert.equal(f.elements['traffic-status'].textContent, '已关闭');
    f.sockets[0].message({up: 999999, down: 999999});  // a late frame from the discarded socket
    assert.equal(f.elements['traffic-up'].textContent, '—');
    f.state.page = 'apps'; f.widget.tick(); f.state.page = 'overview'; f.widget.tick();
    await f.step(30000);  // stays off: no reconnect is ever scheduled
    assert.equal(f.sockets.length, 1);
    assert.equal(f.elements['traffic-status'].textContent, '已关闭');
    await f.flip(true);
    assert.ok(!f.elements['traffic-body'].hidden);  // content is back
    assert.equal(f.sockets.length, 2);  // resumed under the original conditions
    f.sockets[1].open();
    f.sockets[1].message({up: 204800, down: 409600});
    assert.equal(f.elements['traffic-up'].textContent, '200 KB/s');
    assert.match(f.elements['traffic-status'].textContent, /更新于 /);
    assert.equal(f.pending(), 1);  // a fresh silence watchdog
  } finally { f.widget.stop(); }
});

test('a broken localStorage degrades to memory: the default stays on and the toggle still works', async () => {
  const storage = {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('blocked'); },
  };
  const f = fixture(undefined, {storage});
  try {
    await f.start();
    assert.equal(f.sockets.length, 1);  // a failing read falls back to the in-memory default: on
    f.sockets[0].open();
    f.sockets[0].message({up: 102400, down: 204800});
    assert.equal(f.elements['traffic-up'].textContent, '100 KB/s');
    await f.flip(false);  // a failing write must not break turning off in-session
    assert.equal(f.sockets[0].readyState, 3);
    assert.ok(f.elements['traffic-body'].hidden);
    assert.equal(f.elements['traffic-status'].textContent, '已关闭');
    await f.step(30000);  // the memory fallback keeps it off too
    assert.equal(f.sockets.length, 1);
    await f.flip(true);
    assert.equal(f.sockets.length, 2);  // and back on, still without storage
  } finally { f.widget.stop(); }
});

test('active/lookup deps replace page/hidden/rootExec; repeated ticks, pause and idempotent destroy', async () => {
  let visible = true;
  const reads = [];
  const f = fixture({port: 9090, secret: false}, {
    modernDeps: true,
    active: () => visible,
    readTotals: () => { reads.push(1); return {uploadTotal: 0, downloadTotal: 0}; },
  });
  try {
    await f.start();
    assert.equal(f.sockets.length, 1);  // connected through the new deps alone
    assert.ok(f.looked.includes('traffic-enabled'));  // every element came from deps.lookup
    f.widget.tick(); f.widget.tick(); f.widget.tick();  // repeated ticks never double-connect
    await settle();
    assert.equal(f.sockets.length, 1);
    assert.equal(f.pending(), 1);  // exactly one silence watchdog, no duplicates
    f.sockets[0].open();
    f.sockets[0].message({up: 102400, down: 204800});
    assert.equal(f.elements['traffic-up'].textContent, '100 KB/s');
    visible = false;  // the app went to the background
    f.widget.tick();
    assert.equal(f.sockets[0].readyState, 3);  // actively closed
    assert.equal(f.pending(), 0);
    assert.equal(f.elements['traffic-up'].textContent, '—');
    visible = true;  // back in the foreground: resuming reconnects
    f.widget.tick();
    assert.equal(f.sockets.length, 2);
    f.sockets[1].open();
    f.sockets[1].message({up: 204800, down: 409600});
    assert.equal(f.elements['traffic-up'].textContent, '200 KB/s');
    f.widget.pause();  // the exposed pause stops exactly like a visibility flip
    assert.equal(f.sockets[1].readyState, 3);
    assert.equal(f.pending(), 0);
    assert.equal(f.elements['traffic-up'].textContent, '—');
    f.widget.tick();  // and tick resumes again under the same conditions
    assert.equal(f.sockets.length, 3);
    f.sockets[2].open();
    f.sockets[2].message({up: 51200, down: 0});
    assert.equal(f.elements['traffic-up'].textContent, '50.0 KB/s');
    assert.equal(reads.length, 0);  // a token-less panel never touches readTotals
    f.widget.destroy();  // teardown
    assert.equal(f.sockets[2].readyState, 3);
    assert.equal(f.pending(), 0);
    assert.equal(f.elements['traffic-up'].textContent, '—');
    assert.equal(f.elements['traffic-up-line'].getAttribute('points'), '');
    f.sockets[2].message({up: 999999, down: 999999});  // a late frame from the dead socket
    assert.equal(f.elements['traffic-up'].textContent, '—');
    f.widget.tick();  // no reopen after destroy
    await f.flip(true);  // the unbound toggle change is a no-op
    await f.step(30000);  // nothing ever reconnects
    assert.equal(f.sockets.length, 3);
    assert.equal(reads.length, 0);
    f.widget.destroy();  // idempotent
    f.widget.destroy();
  } finally { f.widget.destroy(); }
});

test('secret mode readTotals: destroy while the read is in flight discards it and the chain', async () => {
  const reads = [];
  const f = fixture({port: 9090, secret: true}, {
    modernDeps: true,
    active: () => true,
    readTotals: () => new Promise(resolve => reads.push(resolve)),
  });
  try {
    await f.start();
    assert.equal(f.sockets.length, 0);  // a secret still never means a token-less socket
    assert.equal(reads.length, 1);  // the first snapshot went through deps.readTotals
    f.widget.destroy();  // destroyed while the read is still in flight
    reads[0]({uploadTotal: 409600, downloadTotal: 819200});  // the late result lands
    await settle();
    assert.equal(f.elements['traffic-up'].textContent, '—');  // discarded
    assert.equal(f.elements['traffic-up-line'].getAttribute('points'), '');
    assert.equal(f.pending(), 0);  // the poll chain never restarts
    f.widget.tick();  // tick after destroy must not reopen either
    await f.step(30000);
    assert.equal(reads.length, 1);  // no second read, ever
    f.widget.destroy();  // idempotent
  } finally { f.widget.destroy(); }
});

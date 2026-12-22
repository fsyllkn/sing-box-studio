'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');

const src = fs.readFileSync(path.join(__dirname, '../studio-proxies.js'), 'utf8');
const A = 'old*', B = 'AI "x" / 新', SLASH = '🈯斜杠/名称 🎉';
const SCRIPTS = '/data/adb/sh_singbox_studio/scripts/';
const QUERY = 'url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204&timeout=5000';
const PROXIES = {'🚀proxy': {now: B, all: [A, B, SLASH]}, [A]: {}, [B]: {}, [SLASH]: {}};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Loads the layer in a WebView-like window. Without a secret flag every call
// must use window.fetch; with one, every call must go through rootExec.
function fixture(options = {}) {
  const window = new Window({settings: {disableJavaScriptFileLoading: true, disableCSSFileLoading: true}});
  const fetches = [], execs = [];
  let respond = options.respond || (() => ({}));
  window.fetch = (url, init) => {
    fetches.push([String(url), init]);
    if (options.hang) return new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    const route = respond(String(url), init, fetches.length);
    return Promise.resolve({ok: !(route.status >= 400), status: route.status || 200, json: async () => route.body});
  };
  const rootExec = (command, timeoutMs) => {
    execs.push([command, timeoutMs]);
    return Promise.resolve(respond(command, null, execs.length).out);
  };
  window.eval(src);
  assert.equal(typeof window.createStudioProxies, 'function');
  const api = window.createStudioProxies({port: 'port' in options ? options.port : 9090, secret: !!options.secret,
    rootExec, scripts: SCRIPTS, limitMs: options.limitMs});
  return {window, api, fetches, execs, setRespond: fn => { respond = fn; }};
}

const proxiesDoc = () => ({body: {proxies: JSON.parse(JSON.stringify(PROXIES))}});
const bridgeDoc = () => ({out: JSON.stringify({proxies: PROXIES})});

test('no secret: fixed loopback origin, redirect error, abort signal, read shape', async () => {
  const f = fixture({respond: () => proxiesDoc()});
  const px = await f.api.read();
  assert.deepEqual(Object.keys(px).sort(), ['🚀proxy', A, B, SLASH].sort());
  assert.equal(f.fetches.length, 1);
  const [url, init] = f.fetches[0];
  assert.equal(url, 'http://127.0.0.1:9090/proxies');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal && typeof init.signal.addEventListener === 'function' && !init.signal.aborted);
  assert.equal(f.execs.length, 0);  // the root bridge is never used without a secret
});

test('no secret: select PUTs the encoded tag then confirms via the readback', async () => {
  const f = fixture();
  f.setRespond(url => url === 'http://127.0.0.1:9090/proxies' ? proxiesDoc()
    : {status: 204});  // the PUT answers with no body
  const px = await f.api.select('🚀proxy', B);
  assert.equal(px['🚀proxy'].now, B);
  assert.equal(f.fetches.length, 2);
  assert.equal(f.fetches[0][0], 'http://127.0.0.1:9090/proxies/' + encodeURIComponent('🚀proxy'));
  assert.equal(f.fetches[0][1].method, 'PUT');
  assert.equal(f.fetches[0][1].headers['Content-Type'], 'application/json');
  assert.equal(f.fetches[0][1].body, JSON.stringify({name: B}));
  assert.equal(f.fetches[1][0], 'http://127.0.0.1:9090/proxies');
});

test('no secret: select rejects when the readback does not confirm, or the PUT fails', async () => {
  const f = fixture({respond: () => proxiesDoc()});  // now stays B: the switch "did not take"
  await assert.rejects(f.api.select('🚀proxy', A), /切换未确认/);
  const f2 = fixture();
  f2.setRespond(url => url.endsWith('/proxies/' + encodeURIComponent('🚀proxy')) ? {status: 400} : proxiesDoc());
  await assert.rejects(f2.api.select('🚀proxy', A), /HTTP 400/);
});

test('no secret: delay and batch use the fixed gstatic URL and timeout 5000', async () => {
  const f = fixture();
  f.setRespond(url => url.includes('/delay?')
    ? {body: url.startsWith('http://127.0.0.1:9090/group/') ? {old: 11, [B]: 22} : {delay: 87}}
    : proxiesDoc());
  assert.equal(await f.api.delay('AI "x" / 新'), 87);
  assert.equal(f.fetches[0][0], 'http://127.0.0.1:9090/proxies/' + encodeURIComponent(B) + '/delay?' + QUERY);
  const group = await f.api.batch('🈯斜杠/名称 🎉');
  assert.deepEqual(JSON.parse(JSON.stringify(group)), {old: 11, [B]: 22});
  assert.equal(f.fetches[1][0], 'http://127.0.0.1:9090/group/' + encodeURIComponent(SLASH) + '/delay?' + QUERY);
});

test('no secret: non-positive or non-integer results are rejected', async () => {
  for (const [body, call] of [[{delay: 0}, api => api.delay('x')], [{delay: 12.5}, api => api.delay('x')],
                              [{delay: '87'}, api => api.delay('x')], [{}, api => api.delay('x')],
                              [null, api => api.delay('x')], [{a: 'fast'}, api => api.batch('g')],
                              [{a: 0}, api => api.batch('g')], [{a: -3}, api => api.batch('g')],
                              [[1, 2], api => api.batch('g')]]) {
    const f = fixture({respond: () => ({body})});
    await assert.rejects(call(f.api), /延迟测试失败|分组延迟测试数据无效/);
  }
});

test('no secret: an invalid or missing port never issues a request', async () => {
  for (const port of [0, -1, 65536, 90.5, '9090', undefined, null]) {
    const f = fixture({port, respond: () => proxiesDoc()});
    await assert.rejects(f.api.read(), /端口未知/);
    assert.equal(f.fetches.length, 0);
  }
});

test('no secret: bad tags are rejected before any request', async () => {
  for (const bad of ['', 0, null, {}, 'x'.repeat(513), ['a']]) {
    const f = fixture({respond: () => proxiesDoc()});
    await assert.rejects(f.api.select(bad, 'n'), /名称无效/);
    await assert.rejects(f.api.select('g', bad), /名称无效/);
    await assert.rejects(f.api.delay(bad), /名称无效/);
    await assert.rejects(f.api.batch(bad), /名称无效/);
    assert.equal(f.fetches.length, 0);
  }
});

test('no secret: a hanging fetch is aborted by the deadline', async () => {
  const f = fixture({hang: true, limitMs: 25});
  await assert.rejects(f.api.read(), {message: 'aborted'});
  await sleep(10);  // the deadline timer is always released
});

test('secret: every call goes through rootExec with the fixed script and action', async () => {
  const f = fixture({secret: true, respond: bridgeDoc});
  const px = await f.api.read();
  assert.equal(px['🚀proxy'].now, B);
  assert.deepEqual(f.execs, [['/system/bin/sh ' + SCRIPTS + 'studio-proxies.sh read', 10000]]);
  assert.equal(f.fetches.length, 0);  // no direct fetch in secret mode
  await f.api.select('🚀proxy', B);
  const arg = f.execs[1][0].split(' ')[3];
  assert.equal(Buffer.from(arg, 'base64').toString('utf8'), JSON.stringify({group: '🚀proxy', name: B}));
  assert.match(arg, /^[A-Za-z0-9+/=]+$/);  // shell-safe: never needs quoting
});

test('secret: delay, batch and confirmation use the bridge and keep shapes', async () => {
  const f = fixture({secret: true});
  f.setRespond(command => command.includes(' delay ')
    ? {out: '{"delay":87}\n'} : {out: JSON.stringify({[SLASH]: 11, [A]: 22})});
  assert.equal(await f.api.delay('AI "x" / 新'), 87);
  const batch = await f.api.batch('🈯斜杠/名称 🎉');
  assert.deepEqual(JSON.parse(JSON.stringify(batch)), {[SLASH]: 11, [A]: 22});
  const delayArg = f.execs[0][0].split(' ')[3], batchArg = f.execs[1][0].split(' ')[3];
  assert.equal(JSON.parse(Buffer.from(delayArg, 'base64').toString('utf8')).name, B);
  assert.equal(JSON.parse(Buffer.from(batchArg, 'base64').toString('utf8')).group, SLASH);
  const f2 = fixture({secret: true, respond: bridgeDoc});  // the readback that never confirms
  await assert.rejects(f2.api.select('🚀proxy', A), /切换未确认/);  // now is B in the fixture
});

test('secret: a missing bridge or bad bridge output rejects, never resolves garbage', async () => {
  const f = fixture({secret: true});
  f.setRespond(() => ({out: 'not json'}));
  await assert.rejects(f.api.read());
  await assert.rejects(f.api.delay('x'));
  const noBridge = fixture({secret: true, respond: () => ({out: '{}'})});
  const api2 = noBridge.window.createStudioProxies({secret: true, rootExec: undefined, scripts: ''});
  await assert.rejects(api2.read(), /root 桥接/);
  await assert.rejects(api2.delay('x'), /root 桥接/);
});

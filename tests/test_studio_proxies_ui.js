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

const UUID = '6a0527b0-e439-4e8a-bba2-8b47f052599c';
const b64 = o => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');

// kind -> [fixed path, raw controller answer, slimmed answer]; the raw docs
// deliberately carry sensitive values (subscription URLs, a local process
// path, full config ports) that must be filtered out of the result.
const INSPECT = {
  connections: ['/connections',
    {downloadTotal: 423, uploadTotal: 165, memory: 5038080, connections: [
      {id: UUID, chains: ['direct', 'grp-sel'], rule: 'rule_set=rs-probe => route(grp-sel)', rulePayload: '',
       start: '2026-12-23T20:18:53.344650634+08:00', upload: 55, download: 141,
       metadata: {destinationIP: '127.0.0.1', destinationPort: '40899', dnsMode: 'normal', host: '',
                  network: 'tcp', processPath: '/data/local/tmp/secret.bin', sniffHost: '',
                  sourceIP: '127.0.0.1', sourcePort: '37642', type: 'mixed/mixed-in'}}]},
    {downloadTotal: 423, uploadTotal: 165, memory: 5038080, connections: [
      {id: UUID, chains: ['direct', 'grp-sel'], rule: 'rule_set=rs-probe => route(grp-sel)', rulePayload: '',
       start: '2026-12-23T20:18:53.344650634+08:00', upload: 55, download: 141,
       metadata: {network: 'tcp', type: 'mixed/mixed-in', host: '', sniffHost: '', destinationIP: '127.0.0.1',
                  destinationPort: '40899', sourceIP: '127.0.0.1', sourcePort: '37642'}}]}],
  rules: ['/rules',
    {rules: [{type: 'default', payload: 'rule_set=rs-probe', proxy: 'route(grp-sel)',
              uuid: '8a51f8cc-6201-4c2a-b78a-905ed840c67e'}]},
    {rules: [{type: 'default', payload: 'rule_set=rs-probe', proxy: 'route(grp-sel)',
              uuid: '8a51f8cc-6201-4c2a-b78a-905ed840c67e'}]}],
  proxyProviders: ['/providers/proxies',
    {providers: {'prov-local': {type: 'Proxy', vehicleType: 'Local', name: 'prov-local',
      url: 'https://sub.example/feeds?token=SECRET-FEED', updatedAt: '2026-12-23T20:18:52.547859801+08:00',
      proxies: [{type: 'SOCKS', name: 'prov-local/prov-node-1', udp: true, history: []},
                {type: 'SOCKS', name: 'prov-local/prov-node-2', udp: true, history: []}]}}},
    {providers: {'prov-local': {name: 'prov-local', type: 'Proxy', vehicleType: 'Local',
      updatedAt: '2026-12-23T20:18:52.547859801+08:00', nodeCount: 2}}}],
  ruleProviders: ['/providers/rules',
    {providers: {'rs-probe': {name: 'rs-probe', type: 'Rule', vehicleType: 'LOCAL', behavior: 'SOURCE',
      ruleCount: 1, url: 'https://sub.example/ruleset?token=SECRET-FEED',
      updatedAt: '2026-12-23T20:18:52.547859801+08:00'}}},
    {providers: {'rs-probe': {name: 'rs-probe', type: 'Rule', behavior: 'SOURCE', vehicleType: 'LOCAL',
      updatedAt: '2026-12-23T20:18:52.547859801+08:00', ruleCount: 1}}}],
  version: ['/version',
    {meta: true, premium: true, version: 'sing-box 1.15.0-alpha.11-reF1nd'},
    {meta: true, premium: true, version: 'sing-box 1.15.0-alpha.11-reF1nd'}],
  configs: ['/configs',
    {port: 7890, 'socks-port': 7891, 'mixed-port': 39845, 'allow-lan': true, 'bind-address': '*',
     mode: 'rule', 'mode-list': ['rule'], modes: ['rule'], 'log-level': 'info', ipv6: false, tun: null},
    {mode: 'rule'}]
};

test('no secret: inspect maps every kind to its fixed path and slims the answer', async () => {
  const byPath = {};
  for (const kind of Object.keys(INSPECT)) byPath[INSPECT[kind][0]] = INSPECT[kind];
  const f = fixture();
  f.setRespond(url => ({body: (byPath[url.split('http://127.0.0.1:9090')[1]] || [])[1]}));
  for (const kind of Object.keys(INSPECT)) {
    const [path, , slimmed] = INSPECT[kind];
    assert.deepEqual(JSON.parse(JSON.stringify(await f.api.inspect(kind))), slimmed);  // window-realm objects: compare as JSON
    assert.equal(f.fetches.length, Object.keys(INSPECT).indexOf(kind) + 1);
    const [url, init] = f.fetches[f.fetches.length - 1];
    assert.equal(url, 'http://127.0.0.1:9090' + path);
    assert.equal(init.redirect, 'error');  // same fixed-origin, no-redirect channel as read()
    assert.ok(init.signal && typeof init.signal.addEventListener === 'function');
  }
  assert.equal(f.execs.length, 0);
});

test('no secret: inspect drops every sensitive field of the raw answers', async () => {
  const byPath = {};
  for (const kind of Object.keys(INSPECT)) byPath[INSPECT[kind][0]] = INSPECT[kind];
  const f = fixture();
  f.setRespond(url => ({body: (byPath[url.slice('http://127.0.0.1:9090'.length)] || [])[1]}));
  for (const kind of ['connections', 'proxyProviders', 'ruleProviders', 'configs']) {
    const out = JSON.stringify(await f.api.inspect(kind));
    for (const leak of ['SECRET-FEED', '/data/local/tmp/secret.bin', 'processPath', 'socks-port',
                        'bind-address', 'log-level', 'prov-node-1'])
      assert.ok(!out.includes(leak), kind + ' leaked ' + leak);
  }
});

test('no secret: inspect rejects unknown kinds before any request', async () => {
  const f = fixture({respond: () => proxiesDoc()});
  for (const bad of ['nope', '', 'CONNECTIONS', ' connections', '/connections', 'toString', 'constructor',
                     '__proto__', 0, null, {}, ['connections'], true, undefined]) {
    await assert.rejects(f.api.inspect(bad), /未知的信息类型/);
  }
  assert.equal(f.fetches.length, 0);
  assert.equal(f.execs.length, 0);
});

test('no secret: inspect rejects malformed answers', async () => {
  for (const [kind, body] of [
    ['connections', null], ['connections', {connections: 'x'}], ['connections', {connections: [{}]}],
    ['connections', {connections: [{id: 5}]}], ['connections', {downloadTotal: 'x', connections: []}],
    ['connections', {connections: [], memory: 'lots'}],
    ['rules', {}], ['rules', {rules: 'x'}], ['rules', {rules: [3]}],
    ['proxyProviders', {}], ['proxyProviders', {providers: []}], ['proxyProviders', {providers: {p: null}}],
    ['ruleProviders', {}], ['ruleProviders', {providers: 'x'}],
    ['version', {}], ['version', {version: ''}], ['version', {version: 3}],
    ['configs', {}], ['configs', {mode: ''}], ['configs', {mode: 'rule\u0001'}], ['configs', null]]) {
    const f = fixture({respond: () => ({body})});
    await assert.rejects(f.api.inspect(kind), /数据无效/);
  }
});

test('no secret: disconnect DELETEs the UUID path and only a 204 confirms', async () => {
  const f = fixture();
  f.setRespond((url, init) => ({status: init && init.method === 'DELETE' ? 204 : 200}));
  assert.equal(await f.api.disconnect(UUID), true);
  assert.equal(f.fetches.length, 1);  // one call, one request - no batch, no readback
  const [url, init] = f.fetches[0];
  assert.equal(url, 'http://127.0.0.1:9090/connections/' + UUID);
  assert.equal(init.method, 'DELETE');
  assert.equal(init.redirect, 'error');
  for (const status of [200, 400, 404]) {  // even a 2xx body is not a confirmed close
    const f2 = fixture();
    f2.setRespond(() => ({status}));
    await assert.rejects(f2.api.disconnect(UUID), new RegExp('HTTP ' + status));
  }
});

test('no secret: disconnect rejects anything but a strict lowercase UUID before any request', async () => {
  const f = fixture({respond: () => proxiesDoc()});
  for (const bad of ['', 'not-a-uuid', UUID.toUpperCase(), UUID.replace(/-/g, ''), UUID.slice(0, 35),
                      UUID + '/x', UUID + '?all=1', '../../etc/passwd', 42, null, {}, ['a'], undefined]) {
    await assert.rejects(f.api.disconnect(bad), /连接 ID 无效/);
  }
  assert.equal(f.fetches.length, 0);
  assert.equal(f.execs.length, 0);
});

test('secret: inspect uses the bridge action and stays slimmed through it', async () => {
  const f = fixture({secret: true});
  f.setRespond(command => {  // decode the action's base64 arg and answer its slimmed shape
    const arg = JSON.parse(Buffer.from(command.split(' ')[3], 'base64').toString('utf8'));
    return {out: JSON.stringify(INSPECT[arg.kind][2])};
  });
  for (const kind of Object.keys(INSPECT)) {
    assert.deepEqual(JSON.parse(JSON.stringify(await f.api.inspect(kind))), INSPECT[kind][2]);
    const [command, timeout] = f.execs[f.execs.length - 1];
    assert.equal(command, '/system/bin/sh ' + SCRIPTS + 'studio-proxies.sh inspect ' + b64({kind}));
    assert.equal(timeout, 10000);
    const arg = command.split(' ')[3];
    assert.equal(Buffer.from(arg, 'base64').toString('utf8'), JSON.stringify({kind}));
    assert.match(arg, /^[A-Za-z0-9+/=]+$/);  // shell-safe: never needs quoting
  }
  assert.equal(f.fetches.length, 0);  // no direct fetch in secret mode
});

test('secret: a fat or broken bridge answer is still validated and slimmed', async () => {
  const f = fixture({secret: true});
  f.setRespond(() => ({out: JSON.stringify(INSPECT.configs[1])}));  // the "fat" raw answer
  assert.deepEqual(JSON.parse(JSON.stringify(await f.api.inspect('configs'))), {mode: 'rule'});
  const f2 = fixture({secret: true});
  f2.setRespond(command => {  // decode the base64 arg: only proxyProviders answers, the rest break
    const kind = JSON.parse(Buffer.from(command.split(' ')[3], 'base64').toString('utf8')).kind;
    return kind === 'proxyProviders' ? {out: JSON.stringify(INSPECT.proxyProviders[2])} : {out: 'not json'};
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await f2.api.inspect('proxyProviders'))), INSPECT.proxyProviders[2]);
  await assert.rejects(f2.api.inspect('version'));  // the broken bridge answer
  const f3 = fixture({secret: true});
  f3.setRespond(() => ({out: 'not json'}));
  await assert.rejects(f3.api.inspect('connections'));
  const noBridge = fixture({secret: true, respond: () => ({out: '{}'})});
  const api2 = noBridge.window.createStudioProxies({secret: true, rootExec: undefined, scripts: ''});
  await assert.rejects(api2.inspect('version'), /root 桥接/);
  await assert.rejects(api2.disconnect(UUID), /root 桥接/);
});

test('secret: disconnect needs the confirmed close from the bridge', async () => {
  const f = fixture({secret: true});
  f.setRespond(() => ({out: '{"closed":true}\n'}));
  assert.equal(await f.api.disconnect(UUID), true);
  assert.deepEqual(f.execs, [['/system/bin/sh ' + SCRIPTS + 'studio-proxies.sh disconnect ' + b64({id: UUID}), 10000]]);
  assert.equal(f.fetches.length, 0);
  for (const out of ['not json', '{}', '{"closed":false}', 'null', '']) {
    const f2 = fixture({secret: true});
    f2.setRespond(() => ({out}));
    await assert.rejects(f2.api.disconnect(UUID), /断开未确认|Unexpected|JSON/);
  }
  const f3 = fixture({secret: true, respond: () => ({out: '{"closed":true}'})});
  await assert.rejects(f3.api.inspect('nope'), /未知的信息类型/);  // never even reaches the bridge
  await assert.rejects(f3.api.disconnect('NOT-A-UUID'), /连接 ID 无效/);
  assert.equal(f3.execs.length, 0);
});

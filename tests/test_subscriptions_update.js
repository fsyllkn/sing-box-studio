'use strict';
// Isolated subscription-update chain tests: a synthetic loopback "Clash API"
// runs in its own process (a synchronous spawnSync must not starve its event
// loop), so nothing touches a real module, config or network. The fixture
// rewrites lifecycle.sh paths to a private directory and pins yq from the
// repository assets (test-module-src/bin is not shipped).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.existsSync('/data/data/com.termux/files/usr/tmp/opencode')
  ? '/data/data/com.termux/files/usr/tmp/opencode' : os.tmpdir();
const TAG = '远程 1';

// A Clash-API-like loopback controller: PUT /providers/proxies/:name requires
// the bearer secret and records the raw (percent-encoded) path it received.
const SERVER = `
const http = require('node:http');
const fs = require('node:fs');
const [, , mode, portFile, seenFile, secret, status, delay] = process.argv;
if (mode === 'silent') {
  const net = require('node:net');
  const server = net.createServer(() => {});
  server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
} else {
  const server = http.createServer((request, response) => {
    fs.appendFileSync(seenFile, JSON.stringify({
      method: request.method, path: decodeURIComponent(request.url),
      rawPath: request.url, authorization: request.headers.authorization || '',
    }) + '\\n');
    setTimeout(() => {
      if (request.headers.authorization !== 'Bearer ' + secret) { response.writeHead(401); response.end(); return; }
      response.writeHead(Number(status) || 204); response.end();
    }, Number(delay) || 0);
  });
  server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
}
setInterval(() => {}, 60000);
`;

function makeFixture(t) {
  const base = fs.mkdtempSync(path.join(TMP, 'sub-update-test.'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, 'test-module-src/scripts'), path.join(base, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(base, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'assets/bin/yq'), path.join(base, 'bin/yq'));
  fs.mkdirSync(path.join(base, 'defaults/config'), { recursive: true });
  fs.mkdirSync(path.join(base, 'config/subscriptions'), { recursive: true });
  fs.mkdirSync(path.join(base, 'runtime'), { recursive: true });
  const life = path.join(base, 'scripts/lifecycle.sh');
  fs.writeFileSync(life, fs.readFileSync(life, 'utf8')
    .replaceAll('/data/adb/sh_singbox_test', base)
    .replaceAll('/data/adb/modules/A_sh_singbox_copy_test', base)
    .replaceAll('/data/adb/modules/A_sh_singbox', path.join(base, 'none'))
    // Stub only the process identity: the loopback controller stands in for
    // the core, no real service is touched.
    + '\nservice_state() { service=on; }\n');
  return base;
}

// The controller runs as a subprocess so spawnSync calls in the test cannot
// starve its event loop.
function makeController(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'sub-update-core.'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = path.join(dir, 'core.js');
  const portFile = path.join(dir, 'port');
  const seenFile = path.join(dir, 'seen');
  fs.writeFileSync(server, SERVER);
  const child = spawn(process.execPath, [server, options.mode || 'http', portFile, seenFile,
    options.secret || 'synthetic-secret', String(options.status || 204), String(options.delay || 0)],
    { stdio: 'ignore' });
  t.after(() => { child.kill(); });
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(portFile) && Date.now() < deadline) spawnSync('/system/bin/sleep', ['0.02']);
  if (!fs.existsSync(portFile)) throw new Error('loopback controller did not start');
  const port = Number(fs.readFileSync(portFile, 'utf8').trim());
  const seen = () => fs.existsSync(seenFile)
    ? fs.readFileSync(seenFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  return { port, seen, child };
}

function setupRuntime(base, port, secret = 'synthetic-secret') {
  const file = 'a'.repeat(32) + '.cache';
  const entry = { file, tag: TAG, url: 'http://127.0.0.1:1/subscription', update_interval: '24h' };
  fs.writeFileSync(path.join(base, 'config/subscriptions/index.json'), JSON.stringify([entry]));
  const runtime = {
    experimental: { clash_api: { external_controller: `127.0.0.1:${port}`, secret } },
    providers: [{ tag: TAG, type: 'remote', url: entry.url, path: path.join(base, 'config/subscriptions', file) }],
  };
  fs.writeFileSync(path.join(base, 'runtime/config.json'), JSON.stringify(runtime));
}

function rpc(base, op, payload, env = {}) {
  const args = [op, 'custom'];
  if (payload !== undefined) args.push(Buffer.from(JSON.stringify(payload)).toString('base64'));
  return spawnSync('/system/bin/sh', [path.join(base, 'scripts/subscriptions.sh'), ...args],
    { cwd: ROOT, env: { ...process.env, ...env }, timeout: 40000, encoding: 'utf8' });
}

function readRevision(base) {
  const result = rpc(base, 'read');
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function prepare(t, controllerOptions) {
  const base = makeFixture(t);
  const core = makeController(t, controllerOptions);
  setupRuntime(base, core.port);
  return { base, core };
}

test('update succeeds against a loopback controller without yq warnings', t => {
  const { base, core } = prepare(t);
  const state = readRevision(base);
  const result = rpc(base, 'update', { tag: TAG, revision: state.revision });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '{}');
  assert.equal(result.stderr, '');
  // The exact PUT the core received: UTF-8 tag percent-encoded, bearer auth.
  assert.deepEqual(core.seen(), [{ method: 'PUT', path: `/providers/proxies/${TAG}`,
    rawPath: '/providers/proxies/%E8%BF%9C%E7%A8%8B%201', authorization: 'Bearer synthetic-secret' }]);
  // Success never leaves a failure record behind.
  const errorLog = path.join(base, 'runtime/error.log');
  assert.ok(!fs.existsSync(errorLog) || !fs.readFileSync(errorLog, 'utf8').includes('provider update failed'));
});

test('update failure classes are distinct, logged and never leak the URL or secret', t => {
  const { base } = prepare(t, { secret: 'other-secret' });
  const state = readRevision(base);
  const result = rpc(base, 'update', { tag: TAG, revision: state.revision });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '更新失败：控制器鉴权失败。\n');
  const logged = fs.readFileSync(path.join(base, 'runtime/error.log'), 'utf8');
  assert.ok(logged.includes('provider update failed: auth rejected'));
  assert.ok(!logged.includes('subscription') && !logged.includes('synthetic'));
});

test('connection refused is reported separately from a timeout', t => {
  // Bind a port, then close it again: nothing is listening there anymore.
  const holder = makeController(t, { mode: 'silent' });
  holder.child.kill();
  spawnSync('/system/bin/sleep', ['0.2']);
  const base = makeFixture(t);
  setupRuntime(base, holder.port);
  const state = readRevision(base);
  const refused = rpc(base, 'update', { tag: TAG, revision: state.revision });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /拒绝连接/);
  assert.ok(fs.readFileSync(path.join(base, 'runtime/error.log'), 'utf8')
    .includes('provider update failed: connect refused'));
});

test('a listening controller that never answers gives up via the bounded total', t => {
  const { base } = prepare(t, { mode: 'silent' });
  // Only the fixture's private copy is shortened; the shipped script keeps 20s.
  const scriptPath = path.join(base, 'scripts/subscriptions.sh');
  const original = fs.readFileSync(scriptPath, 'utf8');
  assert.equal(original.split('total=20').length - 1, 1, 'total=20 must be unique in the shipped script');
  fs.writeFileSync(scriptPath, original.replace('total=20', 'total=2'));
  const state = readRevision(base);
  const started = Date.now();
  const result = rpc(base, 'update', { tag: TAG, revision: state.revision });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /超时/);
  assert.ok((Date.now() - started) / 1000 < 20, 'must give up via the bounded curl timeout');
  assert.ok(fs.readFileSync(path.join(base, 'runtime/error.log'), 'utf8')
    .includes('provider update failed: timeout'));
});

test('HTTP error statuses surface the numeric code and a fixed log line', t => {
  const { base } = prepare(t, { status: 503 });
  const state = readRevision(base);
  const result = rpc(base, 'update', { tag: TAG, revision: state.revision });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '核心更新失败（HTTP 503）。\n');
  assert.ok(fs.readFileSync(path.join(base, 'runtime/error.log'), 'utf8')
    .includes('provider update failed: http 503'));
});

test('a provider that is not loaded is rejected before any controller call', t => {
  const { base, core } = prepare(t);
  const state = readRevision(base);
  const result = rpc(base, 'update', { tag: '不存在的订阅', revision: state.revision });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /未加载/);
  assert.deepEqual(core.seen(), []);
  assert.ok(fs.readFileSync(path.join(base, 'runtime/error.log'), 'utf8')
    .includes('provider update failed: not loaded'));
  // Stale revision guard still applies to updates.
  const stale = rpc(base, 'update', { tag: TAG, revision: '0'.repeat(64) });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /重新读取订阅/);
  assert.deepEqual(core.seen(), []);
});

test('an invalid secret stops the update before any request', t => {
  const { base, core } = prepare(t);
  // A control character makes the stored secret unusable; the update must
  // refuse to run rather than send a broken or empty Authorization header.
  setupRuntime(base, core.port, 'bad\nsecret');
  const state = readRevision(base);
  const result = rpc(base, 'update', { tag: TAG, revision: state.revision });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '更新失败：控制器密钥配置无效。\n');
  assert.deepEqual(core.seen(), []);
  const logged = fs.readFileSync(path.join(base, 'runtime/error.log'), 'utf8');
  assert.ok(logged.includes('provider update failed: bad secret'));
  assert.ok(!logged.includes('bad\nsecret'));
});

test('a symlinked error.log is never appended to', t => {
  // Bind a port, then close it again: nothing is listening there anymore.
  const holder = makeController(t, { mode: 'silent' });
  holder.child.kill();
  spawnSync('/system/bin/sleep', ['0.2']);
  const base = makeFixture(t);
  setupRuntime(base, holder.port);
  const target = path.join(base, 'target.log');
  fs.writeFileSync(target, 'untouched\n');
  fs.symlinkSync(target, path.join(base, 'runtime/error.log'));
  const state = readRevision(base);
  const result = rpc(base, 'update', { tag: TAG, revision: state.revision });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /拒绝连接/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched\n');
});

// A realistic Clash export: comments and non-proxy sections (rules, groups)
// must ride along untouched - only the proxies list is ever consumed.
const CLASH = [
  '# Clash 订阅导出',
  'mixed-port: 7890',
  'mode: rule',
  'proxies:',
  '  - name: "us-east"',
  '    type: ss',
  '    server: 192.0.2.1',
  '    port: 8388',
  '    cipher: aes-256-gcm',
  '    password: "pass-word"',
  '  - {name: hk-01, type: socks5, server: 192.0.2.2, port: 1080}',
  'proxy-groups:',
  '  - name: auto',
  '    type: url-test',
  '    proxies: [us-east, hk-01]',
  'rules:',
  '  - DOMAIN-SUFFIX,example.com,auto',
  '  - MATCH,DIRECT',
  '',
].join('\n');

// Multi-argument RPC (chunk/begin take positional args, not one JSON payload).
function shellRpc(base, ...args) {
  return spawnSync('/system/bin/sh', [path.join(base, 'scripts/subscriptions.sh'), ...args],
    { cwd: ROOT, timeout: 40000, encoding: 'utf8' });
}

function importLocal(base, tag, format, data) {
  const state = readRevision(base);
  const begin = shellRpc(base, 'begin', 'custom');
  assert.equal(begin.status, 0, begin.stderr);
  const token = begin.stdout.trim();
  for (let offset = 0; offset < data.length; offset += 49152) {
    const chunk = shellRpc(base, 'chunk', 'custom', token, String(offset),
      Buffer.from(data.subarray(offset, offset + 49152)).toString('base64'));
    assert.equal(chunk.status, 0, chunk.stderr);
  }
  const payload = Buffer.from(JSON.stringify(
    { tag, format, token, size: data.length, revision: state.revision })).toString('base64');
  return { result: shellRpc(base, 'add', 'custom', payload), token };
}

test('real Clash YAML and YML imports survive the add chain byte-for-byte', t => {
  const base = makeFixture(t);
  const store = path.join(base, 'config/subscriptions');
  for (const ext of ['yaml', 'yml']) {
    const data = Buffer.from(CLASH, 'utf8');
    const { result } = importLocal(base, `Clash ${ext}`, ext, data);
    assert.equal(result.status, 0, result.stderr);
    const items = JSON.parse(result.stdout).items;
    const item = items.find(entry => entry.tag === `Clash ${ext}`);
    assert.ok(item, `the ${ext} source is listed`);
    assert.equal(item.file.split('.').pop(), ext);
    // Comments and the untouched rules/groups sections stay byte-for-byte.
    assert.equal(fs.readFileSync(path.join(store, item.file), 'utf8'), CLASH);
  }
  // The backend whitelist is unchanged: unknown extensions still refuse.
  const bad = importLocal(base, 'bad', 'exe', Buffer.from('x'));
  assert.equal(bad.result.status, 1);
  assert.equal(bad.result.stderr, '格式不支持。\n');
});

test('the log page whitelist turns update failures into fixed explanations', t => {
  const base = makeFixture(t);
  fs.writeFileSync(path.join(base, 'runtime/error.log'), [
    'provider update failed: connect refused',
    'provider update failed: timeout',
    'provider update failed: auth rejected',
    'provider update failed: not found',
    'provider update failed: not loaded',
    'provider update failed: connect error',
    'provider update failed: bad controller',
    'provider update failed: bad secret',
    'provider update failed: http 503',
    'provider update failed: anything unexpected',
    'https://user:token@host.example/subscription leaked?',
    'random stderr with secret synthetic-secret',
  ].join('\n') + '\n');
  const result = spawnSync('/system/bin/sh', [path.join(base, 'scripts/service-control.sh'), 'logs'],
    { cwd: ROOT, timeout: 40000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  const update = lines.filter(l => l.startsWith('error.log · ERROR · 订阅更新失败'));
  assert.equal(update.length, 9);
  assert.equal(update[0], 'error.log · ERROR · 订阅更新失败 · 控制器拒绝连接  ↳ 解释：核心可能未在运行，请到总览启动或重启核心。');
  assert.ok(update[6].includes('运行配置缺少有效的控制器地址'));
  assert.ok(update[7].includes('控制器密钥配置无效'));
  assert.ok(update[8].includes('核心返回 HTTP 503'));
  assert.ok(!update.some(l => l.includes('subscription') || l.includes('synthetic-secret') || l.includes('anything')));
  assert.ok(!result.stdout.includes('synthetic-secret') && !result.stdout.includes('user:token'));
});

'use strict';
// subscription-upload 的隔离单测：node:vm 注入假 window，假 rpc 只在内存中
// 记录每次调用的完整参数并用可控 Promise 手动驱动，encode/onProgress/
// finish 同样只记录与回放，绝不触达真实设备、模块路径或网络。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/subscription-upload.js'), 'utf8');

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'; // 32 位小写十六进制
const SENTINEL = { result: true };
const CHUNK_ERR = new Error('chunk boom /secret/path');
const BEGIN_ERR = new Error('begin boom /secret/path');
const ENCODE_ERR = new Error('encode boom /secret/path');
const PROGRESS_ERR = new Error('progress boom /secret/path');
const FINISH_ERR = new Error('finish boom /secret/path');
const CANCEL_ERR = new Error('cancel boom /secret/path');
const EMPTY_MSG = '内容不能为空或超过 4 MiB。';
const TOKEN_MSG = '无法开始上传。';

// 一个 macrotask 空翻：跨 realm 微任务链必然全部落定，便于确定性断言。
const tick = () => new Promise(function (r) { setTimeout(r, 0); });

// 与原实现一致的常量。
const CHUNK = 49152;
const LIMIT = 4194304;

// 确定性内容：字节随下标变化，便于验证分片边界与重组。
function makeContent(n) {
  const u = new Uint8Array(n);
  for (let i = 0; i < n; i++) u[i] = (i * 31 + 7) & 255;
  return u;
}

// 假上传器：rpc 记录每次调用的完整参数，manual 模式下由测试手动驱动
// Promise，否则按配置自动应答（可在指定 op 的第 at 次调用时拒绝）；
// encode 记录每片的点分字节串，onProgress 记录整数百分比，finish 记录
// (token,size) 并返回哨兵结果。
function harness(opts) {
  opts = opts || {};
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  const calls = [];
  const flights = [];
  const encoded = [];
  const progress = [];
  const finishCalls = [];
  const rpc = function () {
    const args = Array.prototype.slice.call(arguments);
    calls.push(args);
    if (opts.manual) {
      return new Promise(function (resolve, reject) {
        flights.push({ op: args[0], args: args, resolve: resolve, reject: reject });
      });
    }
    if (opts.fail && args[0] === opts.fail.op &&
      calls.filter(function (c) { return c[0] === opts.fail.op; }).length === opts.fail.at) {
      return Promise.reject(opts.fail.err);
    }
    if (args[0] === 'begin') return Promise.resolve(opts.token !== undefined ? opts.token : TOKEN);
    return Promise.resolve('ok');
  };
  const encode = function (bytes) {
    if (opts.encodeThrowAt && encoded.length + 1 === opts.encodeThrowAt) throw ENCODE_ERR;
    encoded.push(Array.from(bytes).join('.'));
    return 'e:' + (encoded.length - 1);
  };
  const onProgress = function (pct) {
    if (opts.progressThrowAt && progress.length + 1 === opts.progressThrowAt) throw PROGRESS_ERR;
    progress.push(pct);
  };
  const finish = function (token, size) {
    finishCalls.push([token, size]);
    if (opts.finishErr) throw FINISH_ERR;
    return SENTINEL;
  };
  return {
    window: window, calls: calls, flights: flights, encoded: encoded,
    progress: progress, finishCalls: finishCalls,
    ops: function () { return calls.map(function (args) { return args[0]; }); },
    run: function (content) {
      return window.StudioSubscriptionUpload.upload(rpc, content, encode, onProgress, finish);
    }
  };
}

// 固定中文校验错误的判定（vm 错误与宿主 Error 原型不同，不能用
// instanceof）。
const isFixed = function (message) {
  return function (e) { return !!e && typeof e === 'object' && e.message === message; };
};

// 把 encode 记录的点分字节串还原为单一 Uint8Array，验证字节重组。
function reassemble(encoded) {
  const flat = [];
  for (const s of encoded) for (const b of s.split('.')) flat.push(Number(b));
  return Uint8Array.from(flat);
}

test('repeated load keeps the frozen singleton with only upload', () => {
  const h = harness();
  const first = h.window.StudioSubscriptionUpload;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioSubscriptionUpload, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['upload']);
  assert.equal(typeof first.upload, 'function');
});

test('invalid content rejects with the original fixed error and zero rpc', async () => {
  const bad = [
    new Uint8Array(0),                       // 空
    new Uint8Array(LIMIT + 1),               // 超过 4 MiB
    'plain text',                            // 字符串
    new Uint16Array(4),                      // 其他类型数组
    new DataView(new ArrayBuffer(4)),        // 非 Uint8Array 的视图
    {}, null, undefined, 42, [],
  ];
  for (const content of bad) {
    const h = harness();
    await assert.rejects(h.run(content), isFixed(EMPTY_MSG));
    assert.deepEqual(h.calls, [], 'no rpc for ' + Object.prototype.toString.call(content));
  }
});

test('a Uint8Array from another realm is accepted (cross-realm)', async () => {
  const other = vm.createContext({});
  const content = vm.runInContext(
    '(function (n) { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (i * 31 + 7) & 255; return u; })',
    other)(98305);
  const h = harness();
  assert.equal(await h.run(content), SENTINEL);
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'chunk', 'chunk']);
  assert.deepEqual(h.finishCalls, [[TOKEN, 98305]]);
});

test('happy path: order, string offsets, progress and finish payload', async () => {
  const content = makeContent(98305); // 2*49152 + 1
  const h = harness();
  assert.equal(await h.run(content), SENTINEL);
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'chunk', 'chunk']);
  assert.deepEqual(h.calls[0], ['begin']);
  const offsets = h.calls.slice(1, 4).map(function (c) { return c[2]; });
  assert.deepEqual(offsets, ['0', '49152', '98304'], 'offsets are strings');
  assert.ok(h.calls.slice(1, 4).every(function (c, i) {
    return c.length === 4 && c[0] === 'chunk' && c[1] === TOKEN &&
      c[2] === String(i * CHUNK) && c[3] === 'e:' + i;
  }), 'chunk args are (op, token, string offset, encoded) in order');
  assert.deepEqual(h.progress, [0, 49, 99]);
  assert.ok(h.progress.every(function (p) { return Number.isInteger(p) && p >= 0 && p <= 100; }));
  assert.deepEqual(h.finishCalls, [[TOKEN, 98305]]);
  // 字节重组：全部编码串按序拼接后与原内容一致。
  assert.deepEqual(reassemble(h.encoded), content);
});

test('chunk boundaries: exact multiples, one byte over, single byte, and the 4 MiB cap', async () => {
  const one = harness();
  assert.equal(await one.run(makeContent(1)), SENTINEL);
  assert.deepEqual(one.ops(), ['begin', 'chunk']);
  assert.deepEqual(one.finishCalls, [[TOKEN, 1]]);
  assert.deepEqual(one.progress, [0]);
  assert.equal(one.encoded[0].split('.').length, 1);

  const exact = harness();
  assert.equal(await exact.run(makeContent(CHUNK)), SENTINEL);
  assert.deepEqual(exact.ops(), ['begin', 'chunk']);
  assert.deepEqual(exact.finishCalls, [[TOKEN, CHUNK]]);
  assert.equal(exact.encoded[0].split('.').length, CHUNK);

  const over = harness();
  assert.equal(await over.run(makeContent(CHUNK + 1)), SENTINEL);
  assert.deepEqual(over.ops(), ['begin', 'chunk', 'chunk']);
  assert.deepEqual(over.calls[2].slice(2, 3), ['49152']);
  assert.equal(over.encoded[1].split('.').length, 1);

  const cap = harness(); // 上限 4194304：85 个整片 + 26484 字节尾片。
  assert.equal(await cap.run(makeContent(LIMIT)), SENTINEL);
  assert.equal(cap.encoded.length, 86);
  assert.equal(cap.encoded[84].split('.').length, CHUNK);
  assert.equal(cap.encoded[85].split('.').length, LIMIT - 85 * CHUNK);
  assert.deepEqual(cap.progress[85], 99);
  assert.deepEqual(cap.finishCalls, [[TOKEN, LIMIT]]);
});

test('chunks are strictly serial: the next offset waits for the previous rpc', async () => {
  const content = makeContent(98305);
  const h = harness({ manual: true });
  const p = h.run(content);
  assert.deepEqual(h.ops(), ['begin']);
  h.flights[0].resolve('  ' + TOKEN + '\n'); // 同时验证 trim
  await tick();
  assert.deepEqual(h.ops(), ['begin', 'chunk']);
  assert.deepEqual(h.calls[1].slice(1), [TOKEN, '0', 'e:0']);
  assert.deepEqual(h.progress, [0]);
  await tick(); // 未应答第一个 chunk：绝不出现第二个。
  assert.deepEqual(h.ops(), ['begin', 'chunk']);
  h.flights[1].resolve('ok');
  await tick();
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'chunk']);
  assert.deepEqual(h.calls[2].slice(1), [TOKEN, '49152', 'e:1']);
  assert.deepEqual(h.progress, [0, 49]);
  h.flights[2].resolve('ok');
  await tick();
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'chunk', 'chunk']);
  h.flights[3].resolve('ok');
  await tick();
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'chunk', 'chunk']);
  assert.deepEqual(h.finishCalls, [[TOKEN, 98305]]);
  assert.equal(await p, SENTINEL);
});

test('invalid begin tokens reject with the original fixed error and never cancel', async () => {
  for (const token of ['', '  ', 'abc', 'A1B2C3D4E5F60718293A4B5C6D7E8F90',
    'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), 'a1b2c3d4e5f60718293a4b5c6d7e8f9g']) {
    const h = harness({ token: token });
    await assert.rejects(h.run(makeContent(4)), isFixed(TOKEN_MSG));
    assert.deepEqual(h.ops(), ['begin'], 'no chunk or cancel for ' + JSON.stringify(token));
    assert.deepEqual(h.finishCalls, []);
  }
});

test('a begin receipt that is not a string rejects without cancel', async () => {
  const h = harness({ token: 12345 });
  await assert.rejects(h.run(makeContent(4)));
  assert.deepEqual(h.ops(), ['begin']);
});

test('a failing begin propagates the original error without cancel', async () => {
  const h = harness({ fail: { op: 'begin', at: 1, err: BEGIN_ERR } });
  let caught;
  try { await h.run(makeContent(4)); } catch (e) { caught = e; }
  assert.equal(caught, BEGIN_ERR);
  assert.deepEqual(h.ops(), ['begin']);
  assert.deepEqual(h.encoded, []);
});

test('a failing chunk cancels exactly once with the token and rethrows the original error', async () => {
  const content = makeContent(98305); // 3 片：第 2 片失败。
  const h = harness({ fail: { op: 'chunk', at: 2, err: CHUNK_ERR } });
  let caught;
  try { await h.run(content); } catch (e) { caught = e; }
  assert.equal(caught, CHUNK_ERR, 'original error preserved');
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'chunk', 'cancel']);
  assert.deepEqual(h.calls[3], ['cancel', TOKEN]);
  // 第二片在 rpc 前已编码（与原实现一致的求值顺序），第三片绝不开始。
  assert.equal(h.encoded.length, 2, 'no third chunk after failure');
  assert.deepEqual(h.progress, [0, 49]);
  assert.deepEqual(h.finishCalls, [], 'finish never called');
});

test('a failing encode cancels exactly once before any chunk rpc', async () => {
  const h = harness({ encodeThrowAt: 1 });
  let caught;
  try { await h.run(makeContent(4)); } catch (e) { caught = e; }
  assert.equal(caught, ENCODE_ERR);
  assert.deepEqual(h.ops(), ['begin', 'cancel']);
  assert.deepEqual(h.calls[1], ['cancel', TOKEN]);
});

test('a later encode failure keeps earlier chunks and cancels once', async () => {
  const h = harness({ encodeThrowAt: 2 });
  let caught;
  try { await h.run(makeContent(CHUNK + 1)); } catch (e) { caught = e; }
  assert.equal(caught, ENCODE_ERR);
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'cancel']);
  assert.equal(h.encoded.length, 1);
});

test('a throwing onProgress cancels exactly once and rethrows the original error', async () => {
  const h = harness({ progressThrowAt: 2 });
  let caught;
  try { await h.run(makeContent(CHUNK + 1)); } catch (e) { caught = e; }
  assert.equal(caught, PROGRESS_ERR);
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'cancel']);
  assert.deepEqual(h.calls[2], ['cancel', TOKEN]);
  assert.equal(h.encoded.length, 1, 'second chunk never encoded or submitted');
});

test('a failing finish cancels exactly once and rethrows the original error', async () => {
  const h = harness({ finishErr: true });
  let caught;
  try { await h.run(makeContent(4)); } catch (e) { caught = e; }
  assert.equal(caught, FINISH_ERR);
  assert.deepEqual(h.ops(), ['begin', 'chunk', 'cancel']);
  assert.deepEqual(h.calls[2], ['cancel', TOKEN]);
  assert.deepEqual(h.finishCalls, [[TOKEN, 4]]);
});

test('a failing cancel still rethrows the original error with no retry', async () => {
  const m = harness({ manual: true });
  const p = m.run(makeContent(4));
  m.flights[0].resolve(TOKEN);
  await tick();
  m.flights[1].reject(CHUNK_ERR); // chunk 失败触发取消
  await tick();
  assert.deepEqual(m.ops(), ['begin', 'chunk', 'cancel']);
  m.flights[2].reject(CANCEL_ERR); // 取消自身也失败
  let caught;
  try { await p; } catch (e) { caught = e; }
  assert.equal(caught, CHUNK_ERR, 'cancel failure does not mask the original');
  assert.equal(m.ops().filter(function (op) { return op === 'cancel'; }).length, 1,
    'cancel attempted exactly once, never retried');
});

test('a synchronously throwing cancel does not mask a primary finish error', async () => {
  // 负责人复现：finish 抛 primary，普通非 async rpc 在 cancel 处同步抛
  // 清理错误——实际返回的必须是 primary，而不是 cleanup。
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  const calls = [];
  const rpc = function (op) {
    calls.push(Array.prototype.slice.call(arguments));
    if (op === 'begin') return Promise.resolve(TOKEN);
    if (op === 'cancel') throw CANCEL_ERR; // 同步抛错：catch 之前不会附加
    return Promise.resolve('ok');
  };
  const p = window.StudioSubscriptionUpload.upload(
    rpc, makeContent(4),
    function (bytes) { return Array.from(bytes).join('.'); },
    function () {},
    function () { throw FINISH_ERR; });
  let caught;
  try { await p; } catch (e) { caught = e; }
  assert.equal(caught, FINISH_ERR, 'primary finish error preserved over cleanup');
  assert.deepEqual(calls, [['begin'], ['chunk', TOKEN, '0', '7.38.69.100'], ['cancel', TOKEN]]);
  assert.equal(calls.filter(function (c) { return c[0] === 'cancel'; }).length, 1,
    'cancel attempted exactly once');
});

test('a synchronously throwing cancel does not mask a primary chunk error', async () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  let cancels = 0;
  const rpc = function (op) {
    if (op === 'begin') return Promise.resolve(TOKEN);
    if (op === 'cancel') { cancels += 1; throw CANCEL_ERR; }
    return Promise.reject(CHUNK_ERR); // chunk 失败：primary
  };
  const p = window.StudioSubscriptionUpload.upload(
    rpc, makeContent(4),
    function (bytes) { return Array.from(bytes).join('.'); },
    function () {},
    function () { return SENTINEL; });
  let caught;
  try { await p; } catch (e) { caught = e; }
  assert.equal(caught, CHUNK_ERR, 'primary chunk error preserved over sync cleanup');
  assert.equal(cancels, 1, 'cancel attempted exactly once');
});

test('a synchronous void cancel cleans up and still rethrows the primary error', async () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window }));
  let cancels = 0;
  const rpc = function (op) {
    if (op === 'begin') return Promise.resolve(TOKEN);
    if (op === 'cancel') { cancels += 1; return; } // 无返回值：清理照常完成
    return Promise.reject(CHUNK_ERR);
  };
  const p = window.StudioSubscriptionUpload.upload(
    rpc, makeContent(4),
    function (bytes) { return Array.from(bytes).join('.'); },
    function () {},
    function () { return SENTINEL; });
  let caught;
  try { await p; } catch (e) { caught = e; }
  assert.equal(caught, CHUNK_ERR);
  assert.equal(cancels, 1);
});

test('a successful upload never calls cancel and finish runs exactly once', async () => {
  const h = harness();
  const content = makeContent(CHUNK * 2);
  assert.equal(await h.run(content), SENTINEL);
  assert.equal(h.ops().filter(function (op) { return op === 'cancel'; }).length, 0);
  assert.equal(h.finishCalls.length, 1);
  // 每个偏移只提交一次：无重复提交。
  const offsets = h.calls.slice(1, -1).map(function (c) { return c[2]; });
  assert.equal(new Set(offsets).size, offsets.length);
  assert.deepEqual(reassemble(h.encoded), content);
});

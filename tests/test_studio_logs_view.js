'use strict';
// logs-view 的隔离单测：node:vm 注入假 window，六个 deps 全部为记录式假
// 实现，读取用可控 Promise 手动驱动，覆盖 kind 双向切换与原文作废、
// refresh 传 kind 与同代际同 kind 回执、过期回执静默不解锁、错类型按
// 失败、busy 忙锁忽略、reset、确认拒绝与确认时同步变化不输出、原文/
// 摘要路径分离、destroy 后调用安全、非函数 deps 抛错与固定文案脱敏，
// 绝不触达真实设备、网络或模块路径。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/logs-view.js'), 'utf8');

const LEAK = 'RAW-SECRET-xyz';

// 与 deps.logs 返回模型形态一致的合法样本：rawText 是唯一含敏感信息的
// 字段，history/errors/kernel 全部是已脱敏条目。
function model(overrides) {
  return Object.assign({
    kind: 'service', rawText: LEAK,
    history: ['2026-01-01 00:00:01 · 已选择用户节点'],
    errors: ['config/config.json · 键名后缺少冒号  ↳ 解释：请修正后重试'],
    kernel: ['core.log · FATAL · 内核退出'],
    status: '最新在前 · 启动 1 条 · 诊断 1 条'
  }, overrides || {});
}

function initialModel() {
  return { kind: 'service', rawText: '', history: [], errors: [], kernel: [], status: '' };
}

// vm 领域里的数组原型与宿主不同，strict deepEqual 必须先过 JSON 投影。
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// 固定中文文案：确认风险、失败 toast 与摘要标题，均不回显任何读取值。
const M = {
  copyRisk: '日志原文未经脱敏，可能包含服务器地址、账户、密钥等敏感信息。确定要复制原文吗？',
  exportRisk: '导出的 txt 文件会保留未脱敏的敏感信息（地址、账户、密钥等），并一直留在设备存储中，直到你手动删除。确定要导出吗？',
  opFailed: '日志操作失败，请重试。',
  loadFailed: '日志读取失败，请刷新重试。',
  historyHeading: '【服务启动记录】',
  errorsHeading: '【错误与警告】',
  kernelHeading: '【内核错误与警告】'
};

// 假 deps：每个成员都记录调用；logs 返回可控 Promise（记录请求时的
// kind），confirm 可挂同步钩子，writeClipboard 按 clipMode（ok 立即
// 成功 / fail 立即失败 / manual 手动驱动）分派。
function harness() {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  const kit = {
    window: window,
    renders: [],        // 每次 render 收到的模型（按引用记录）
    logsCalls: 0,
    logKinds: [],       // deps.logs 收到的 kind 参数
    logsRequests: [],   // 可控读取 Promise
    confirms: [],       // confirm 收到的风险文案
    confirmResult: true,
    confirmHook: null,  // confirm 内同步执行的钩子（模拟确认时切换等）
    clipboards: [],     // writeClipboard 收到的文本
    clipMode: 'ok',
    clipDeferreds: [],  // manual 模式下的可控剪贴板 Promise
    downloads: [],      // download 收到的 { name, text }
    downloadMode: 'ok', // ok | throw
    toasts: []          // toast 收到的 { text, error }
  };
  kit.deps = {
    logs: function (kind) {
      kit.logsCalls += 1;
      kit.logKinds.push(kind);
      return new Promise(function (resolve, reject) {
        kit.logsRequests.push({ resolve: resolve, reject: reject });
      });
    },
    render: function (m) { kit.renders.push(m); },
    confirm: function (text) {
      kit.confirms.push(text);
      if (kit.confirmHook) {
        const hook = kit.confirmHook;
        kit.confirmHook = null;
        hook();
      }
      return kit.confirmResult;
    },
    writeClipboard: function (text) {
      kit.clipboards.push(text);
      if (kit.clipMode === 'fail') return Promise.reject(new Error('clipboard boom ' + LEAK));
      if (kit.clipMode === 'manual') {
        return new Promise(function (resolve, reject) {
          kit.clipDeferreds.push({ resolve: resolve, reject: reject });
        });
      }
      return Promise.resolve();
    },
    download: function (name, text) {
      if (kit.downloadMode === 'throw') throw new Error('download boom ' + LEAK);
      kit.downloads.push({ name: name, text: text });
    },
    toast: function (text, error) { kit.toasts.push({ text: text, error: error }); }
  };
  kit.view = window.StudioLogsView.create(kit.deps);
  return kit;
}

// 先成功载入一次 service 原文，便于后续用例从“原文可用”状态出发。
async function loaded(overrides) {
  const h = harness();
  const p = h.view.refresh();
  h.logsRequests[0].resolve(model(overrides));
  await p;
  return h;
}

test('repeated load keeps the frozen instance and the API shape', () => {
  const h = harness();
  const first = h.window.StudioLogsView;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioLogsView, first);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first), ['create','summaryText']);
  assert.ok(Object.isFrozen(h.view));
  assert.deepEqual(Object.keys(h.view).sort(),
    ['copyRaw', 'copySummary', 'destroy', 'exportRaw', 'exportSummary', 'refresh', 'reset', 'toggleKind']);
  for (const key of Object.keys(h.view)) assert.equal(typeof h.view[key], 'function');
});

test('create throws a fixed sanitized error for non-function deps members', () => {
  const fields = ['logs', 'render', 'confirm', 'writeClipboard', 'download', 'toast'];
  for (const value of [null, undefined, 1, 'x', {}, []]) {
    for (const field of fields) {
      const window = {};
      vm.runInContext(SOURCE, vm.createContext({ window }));
      const deps = { logs: function () {}, render: function () {}, confirm: function () {},
        writeClipboard: function () {}, download: function () {}, toast: function () {} };
      deps[field] = value;
      assert.throws(function () { window.StudioLogsView.create(deps); },
        function (e) { return e.code === 'logs-view.invalid'; },
        field + ' = ' + String(value));
    }
  }
  for (const whole of [null, undefined, 'x', 1, [], function () {}]) {
    const window = {};
    vm.runInContext(SOURCE, vm.createContext({ window }));
    assert.throws(function () { window.StudioLogsView.create(whole); },
      function (e) { return e.code === 'logs-view.invalid'; });
  }
});

test('kind starts at service, toggles between the two values and renders synchronously', () => {
  const h = harness();
  assert.equal(h.renders.length, 0, 'create 不主动渲染');
  h.view.reset();
  assert.equal(h.renders.length, 1);
  assert.deepEqual(plain(h.renders[0]), initialModel());
  h.view.toggleKind('core');
  assert.equal(h.renders.length, 2);
  assert.equal(h.renders[1].kind, 'core');
  assert.equal(h.renders[1].rawText, '');
  h.view.toggleKind('service');
  assert.equal(h.renders.length, 3);
  assert.equal(h.renders[2].kind, 'service');
  // 同 kind 切换是无操作：不渲染、不作废在途操作。
  h.view.toggleKind('service');
  assert.equal(h.renders.length, 3);
  // 非法 kind 不改状态也不渲染。
  for (const bad of ['other', '', 'CORE', 1, null, undefined]) {
    h.view.toggleKind(bad);
    assert.equal(h.renders.length, 3, String(bad));
    assert.equal(h.renders[2].kind, 'service');
  }
});

test('switching kind clears rawText, keeps the sanitized summary and never auto-reads', async () => {
  const h = await loaded();
  const m = h.renders[0];
  h.view.toggleKind('core');
  assert.equal(h.logsCalls, 1, '切换本身不自动读取');
  assert.equal(h.renders.length, 2);
  const after = h.renders[1];
  assert.notEqual(after, m, '内部派生新副本');
  assert.equal(m.kind, 'service', '不改写调用方提供的模型对象');
  assert.equal(after.kind, 'core');
  assert.equal(after.rawText, '', '切换后原文立即清空');
  assert.equal(after.history, m.history, '脱敏摘要条目按引用保留');
  assert.equal(after.errors, m.errors);
  assert.equal(after.kernel, m.kernel);
  // 保留的摘要在 core 视图下仍然可用：只输出内核诊断。
  await h.view.copySummary();
  assert.equal(h.clipboards[0], [M.kernelHeading, 'core.log · FATAL · 内核退出'].join('\n'));
  assert.ok(!h.clipboards[0].includes(M.historyHeading));
  assert.ok(!h.clipboards[0].includes(LEAK));
});

test('refresh passes the current kind and replaces the model on a matching receipt', async () => {
  const h = harness();
  h.view.toggleKind('core');
  const m = model({ kind: 'core', rawText: 'raw-core' });
  const pending = h.view.refresh();
  assert.equal(h.logsCalls, 1);
  assert.deepEqual(h.logKinds, ['core'], '捕获当前 kind 传给 deps.logs');
  assert.equal(h.renders.length, 1, '读取在途时不渲染');
  h.logsRequests[0].resolve(m);
  await pending;
  assert.equal(h.renders.length, 2);
  assert.equal(h.renders[1], m, '同 kind 同代际的成功回执整体替换模型');
  assert.equal(h.renders[1].kind, 'core', '视图 kind 仍是切换后的值');
});

test('refresh ignores re-entrant calls while busy and serves them only afterwards', async () => {
  const h = harness();
  const p1 = h.view.refresh();
  const p2 = h.view.refresh();
  const p3 = h.view.refresh();
  assert.equal(h.logsCalls, 1, 'busy 期间再次 refresh 直接忽略');
  h.logsRequests[0].resolve(model());
  await Promise.all([p1, p2, p3]);
  assert.equal(h.logsCalls, 1);
  assert.deepEqual(h.logKinds, ['service']);
  assert.equal(h.renders.length, 1);
  // 锁在结束后释放：下一次 refresh 正常发起。
  const p4 = h.view.refresh();
  assert.equal(h.logsCalls, 2);
  h.logsRequests[1].resolve(model());
  await p4;
  assert.equal(h.renders.length, 2);
});

test('refresh keeps the old model on failure, malformed or wrong-kind receipts', async () => {
  const bad = [
    ['reject', function (kit) { kit.logsRequests[1].reject(new Error('logs boom ' + LEAK)); }],
    ['null', function (kit) { kit.logsRequests[1].resolve(null); }],
    ['string', function (kit) { kit.logsRequests[1].resolve('text'); }],
    ['array', function (kit) { kit.logsRequests[1].resolve([model()]); }],
    ['kind invalid', function (kit) { kit.logsRequests[1].resolve(model({ kind: 'other' })); }],
    ['wrong kind', function (kit) { kit.logsRequests[1].resolve(model({ kind: 'core', rawText: 'x' })); }],
    ['rawText missing', function (kit) { const m = model(); delete m.rawText; kit.logsRequests[1].resolve(m); }]
  ];
  for (const [label, drive] of bad) {
    const h = harness();
    const first = h.view.refresh();
    h.logsRequests[0].resolve(model({ rawText: 'old' }));
    await first;
    assert.equal(h.renders.length, 1, label);
    const before = h.renders[0];
    const p = h.view.refresh();
    drive(h);
    await p;
    assert.equal(h.renders.length, 1, label + '：失败不渲染');
    assert.equal(h.renders[0], before, label + '：旧模型保留');
    assert.deepEqual(h.toasts, [{ text: M.loadFailed, error: true }], label);
    assert.ok(!h.toasts[0].text.includes(LEAK), label);
    assert.equal(h.logsCalls, 2, label + '：失败后不重试');
    assert.equal(h.renders[0].kind, 'service', label + '：视图 kind 不被回执改变');
  }
});

test('reset clears busy and the model back to initial service with a single render', async () => {
  const h = await loaded({ rawText: LEAK });
  assert.equal(h.renders.length, 1);
  h.view.reset();
  assert.equal(h.renders.length, 2, 'reset 只 render 一次');
  assert.deepEqual(plain(h.renders[1]), initialModel());
  assert.equal(h.renders[1].rawText, '', 'reset 清空原文');
  // busy 已清空：reset 之后立刻可以再次读取。
  const p2 = h.view.refresh();
  assert.equal(h.logsCalls, 2);
  h.logsRequests[1].resolve(model());
  await p2;
  assert.equal(h.renders.length, 3);
  assert.equal(h.renders[2].kind, 'service');
});

test('reset during a pending read voids its result and never backfills the cleared model', async () => {
  const h = harness();
  const p = h.view.refresh();
  h.view.reset();
  assert.equal(h.renders.length, 1);
  assert.deepEqual(plain(h.renders[0]), initialModel());
  h.logsRequests[0].resolve(model({ rawText: LEAK }));
  await p;
  assert.equal(h.renders.length, 1, '晚到的读取绝不回填');
  assert.equal(h.renders[0].rawText, '');
  assert.equal(h.toasts.length, 0);
});

test('a receipt stale from a kind switch stays silent and never unlocks the new busy', async () => {
  const h = harness();
  const stale = h.view.refresh();                        // service 读取在途
  h.view.toggleKind('core');                             // 作废在途 + 释放旧 busy
  assert.equal(h.renders.length, 1);
  const fresh = h.view.refresh();                        // core 新周期，busy 上锁
  assert.equal(h.logsCalls, 2);
  assert.deepEqual(h.logKinds, ['service', 'core']);
  h.logsRequests[0].resolve(model({ rawText: 'stale' })); // 过期成功：静默
  await stale;
  assert.equal(h.renders.length, 1, '过期成功绝不回填');
  assert.equal(h.toasts.length, 0, '过期成功不提示');
  // 旧回执没有解开新周期的 busy：再次 refresh 仍被忽略。
  await h.view.refresh();
  assert.equal(h.logsCalls, 2, '新 busy 仍上锁');
  h.logsRequests[1].resolve(model({ kind: 'core', rawText: 'core-raw' }));
  await fresh;
  assert.equal(h.renders.length, 2);
  assert.equal(h.renders[1].kind, 'core');
  assert.equal(h.renders[1].rawText, 'core-raw');
});

test('a late failure after a kind switch stays silent and does not pollute the view', async () => {
  const h = harness();
  const p = h.view.refresh();
  h.view.toggleKind('core');
  h.logsRequests[0].reject(new Error('logs boom ' + LEAK));
  await p;
  assert.equal(h.toasts.length, 0, '过期失败不提示');
  assert.equal(h.renders.length, 1, '只有切换的那一次渲染');
  assert.equal(h.renders[0].kind, 'core');
  assert.equal(h.renders[0].rawText, '');
  // busy 已被切换释放：可以立刻发起新读取。
  const p2 = h.view.refresh();
  assert.equal(h.logsCalls, 2);
  h.logsRequests[1].resolve(model({ kind: 'core', rawText: 'ok' }));
  await p2;
  assert.equal(h.renders.length, 2);
  assert.equal(h.renders[1].rawText, 'ok');
});

test('toggling back to the previous kind does not revive its stale receipt', async () => {
  const h = harness();
  const stale = h.view.refresh();     // service 第一周期
  h.view.toggleKind('core');
  h.view.toggleKind('service');       // 双向切换后回到 service，代际已两次 +1
  assert.equal(h.renders.length, 2);
  assert.equal(h.renders[1].kind, 'service');
  assert.equal(h.renders[1].rawText, '');
  h.logsRequests[0].resolve(model({ rawText: 'stale' }));
  await stale;
  assert.equal(h.renders.length, 2, '切回旧 kind 不复活旧回执');
  assert.equal(h.renders[1].rawText, '');
  assert.equal(h.toasts.length, 0);
  // 同 kind 的新读取正常工作。
  const p = h.view.refresh();
  assert.deepEqual(h.logKinds, ['service', 'service']);
  h.logsRequests[1].resolve(model({ rawText: 'fresh' }));
  await p;
  assert.equal(h.renders.length, 3);
  assert.equal(h.renders[2].rawText, 'fresh');
});

test('raw copy and export never confirm or output while rawText is empty, busy or destroyed', async () => {
  const h = harness();
  // 初始（原文为空）：不确认也不输出。
  await h.view.copyRaw();
  h.view.exportRaw();
  assert.equal(h.confirms.length, 0);
  assert.equal(h.clipboards.length, 0);
  assert.equal(h.downloads.length, 0);
  // 载入成功后读取在途（busy）：同样不确认不输出。
  const busyRead = h.view.refresh();
  await h.view.copyRaw();
  h.view.exportRaw();
  assert.equal(h.confirms.length, 0, 'busy 期间不确认');
  assert.equal(h.clipboards.length, 0);
  assert.equal(h.downloads.length, 0);
  h.logsRequests[0].resolve(model());
  await busyRead;
  // 销毁后：不确认不输出。
  h.view.destroy();
  await h.view.copyRaw();
  h.view.exportRaw();
  assert.equal(h.confirms.length, 0);
  assert.equal(h.clipboards.length, 0);
  assert.equal(h.downloads.length, 0);
  // 切换后原文清空：同样不确认不输出。
  const h2 = await loaded();
  h2.view.toggleKind('core');
  await h2.view.copyRaw();
  h2.view.exportRaw();
  assert.equal(h2.confirms.length, 0, '原文为空时不确认');
  assert.equal(h2.clipboards.length, 0);
  assert.equal(h2.downloads.length, 0);
});

test('synchronous switch, reset, destroy or refresh during confirmation aborts raw output', async () => {
  const mutations = [
    ['switch', function (h) { h.view.toggleKind('core'); }],
    ['reset', function (h) { h.view.reset(); }],
    ['destroy', function (h) { h.view.destroy(); }],
    ['refresh', function (h) { h.view.refresh(); }]
  ];
  for (const [label, mutate] of mutations) {
    for (const op of ['copyRaw', 'exportRaw']) {
      const h = await loaded();
      h.confirmHook = function () { mutate(h); };
      const run = op === 'copyRaw' ? h.view.copyRaw() : Promise.resolve(h.view.exportRaw());
      await run;
      assert.equal(h.confirms.length, 1, label + '/' + op + '：恰好确认一次');
      assert.equal(h.clipboards.length, 0, label + '/' + op + '：确认后状态已变，不输出');
      assert.equal(h.downloads.length, 0, label + '/' + op);
      assert.equal(h.toasts.length, 0, label + '/' + op);
      if (label === 'refresh') h.logsRequests[1].resolve(model());
    }
  }
});

test('raw copy and export require an explicit confirmation and use the current rawText', async () => {
  const h = await loaded();
  // 拒绝确认：绝不触碰剪贴板，也绝不下载。
  h.confirmResult = false;
  await h.view.copyRaw();
  h.view.exportRaw();
  assert.deepEqual(h.confirms, [M.copyRisk, M.exportRisk]);
  assert.equal(h.clipboards.length, 0);
  assert.equal(h.downloads.length, 0);
  assert.equal(h.toasts.length, 0);
  // 同意确认：原文按当前 rawText 写剪贴板 / 下载到固定文件名。
  h.confirmResult = true;
  await h.view.copyRaw();
  assert.deepEqual(h.clipboards, [LEAK]);
  h.view.exportRaw();
  assert.deepEqual(h.downloads, [{ name: 'studio-logs.txt', text: LEAK }]);
});

test('a freshly loaded raw text is copied and exported only after confirmation', async () => {
  const h = harness();
  h.view.toggleKind('core');
  const p = h.view.refresh();
  assert.deepEqual(h.logKinds, ['core']);
  h.logsRequests[0].resolve(model({ kind: 'core', rawText: 'core-raw' }));
  await p;
  assert.equal(h.renders.length, 2);
  assert.equal(h.renders[1].rawText, 'core-raw');
  // 拒绝确认：不输出。
  h.confirmResult = false;
  await h.view.copyRaw();
  h.view.exportRaw();
  assert.equal(h.clipboards.length, 0);
  assert.equal(h.downloads.length, 0);
  // 同意确认：只输出新原文。
  h.confirmResult = true;
  await h.view.copyRaw();
  assert.deepEqual(h.clipboards, ['core-raw']);
  h.view.exportRaw();
  assert.deepEqual(h.downloads, [{ name: 'studio-logs.txt', text: 'core-raw' }]);
});

test('summary paths output directly with no confirmation and never include rawText', async () => {
  const h = await loaded();
  await h.view.copySummary();
  h.view.exportSummary();
  assert.deepEqual(h.confirms, [], '摘要路径不经确认');
  const expected = [M.historyHeading, '2026-01-01 00:00:01 · 已选择用户节点',
    M.errorsHeading, 'config/config.json · 键名后缺少冒号  ↳ 解释：请修正后重试'].join('\n');
  assert.deepEqual(h.clipboards, [expected]);
  assert.deepEqual(h.downloads, [{ name: 'studio-logs-summary.txt', text: expected }]);
  assert.ok(!expected.includes(LEAK));
  // core 视图：只输出内核诊断，绝不混入服务记录，也绝不混入原文。
  h.view.toggleKind('core');
  await h.view.copySummary();
  const coreExpected = [M.kernelHeading, 'core.log · FATAL · 内核退出'].join('\n');
  assert.equal(h.clipboards[1], coreExpected);
  assert.ok(!h.clipboards[1].includes(M.historyHeading));
  assert.ok(!h.clipboards[1].includes(LEAK));
});

test('copy or export failure toasts the fixed error text exactly once and never retries', async () => {
  // 复制原文失败。
  {
    const h = await loaded();
    h.clipMode = 'fail';
    await h.view.copyRaw();
    assert.deepEqual(h.toasts, [{ text: M.opFailed, error: true }]);
    assert.ok(!h.toasts[0].text.includes(LEAK));
    assert.equal(h.clipboards.length, 1, '不重试');
  }
  // 复制摘要失败。
  {
    const h = await loaded();
    h.clipMode = 'fail';
    await h.view.copySummary();
    assert.deepEqual(h.toasts, [{ text: M.opFailed, error: true }]);
    assert.equal(h.clipboards.length, 1, '不重试');
  }
  // 下载失败（同步抛错）。
  for (const op of ['exportRaw', 'exportSummary']) {
    const h = await loaded();
    h.downloadMode = 'throw';
    h.view[op]();
    assert.deepEqual(h.toasts, [{ text: M.opFailed, error: true }], op);
    assert.equal(h.downloads.length, 0, op);
  }
});

test('destroy makes every method a safe no-op and drops all closure references', async () => {
  const h = await loaded();
  assert.equal(h.renders.length, 1);
  h.view.destroy();
  // destroy 后所有方法可安全调用，且绝不触达任何注入回调。
  h.view.toggleKind('core');
  await h.view.refresh();
  h.view.reset();
  await h.view.copyRaw();
  h.view.exportRaw();
  await h.view.copySummary();
  h.view.exportSummary();
  h.view.destroy();
  assert.equal(h.renders.length, 1);
  assert.equal(h.logsCalls, 1);
  assert.equal(h.confirms.length, 0);
  assert.equal(h.clipboards.length, 0);
  assert.equal(h.downloads.length, 0);
  assert.equal(h.toasts.length, 0);
});

test('destroy during an in-flight clipboard write never touches the nulled deps', async () => {
  const h = await loaded();
  h.clipMode = 'manual';
  const copying = h.view.copyRaw();
  assert.equal(h.clipboards.length, 1);
  h.view.destroy();
  h.clipDeferreds[0].reject(new Error('clipboard boom ' + LEAK));
  await copying;
  assert.deepEqual(h.toasts, [], 'deps 已置空，绝不回调和抛错');
});

test('a stale asynchronous write failure never toasts', async () => {
  const h = await loaded();
  h.clipMode = 'manual';
  const copying = h.view.copyRaw();
  assert.equal(h.clipboards.length, 1);
  h.view.reset();  // 原文与代际一并作废：这次写入过期
  h.clipDeferreds[0].reject(new Error('clipboard boom ' + LEAK));
  await copying;
  assert.deepEqual(h.toasts, [], '过期写失败不提示');
});

test('destroy voids a pending read instead of letting it backfill', async () => {
  const h = harness();
  const p = h.view.refresh();
  h.view.destroy();
  h.logsRequests[0].resolve(model({ rawText: LEAK }));
  await p;
  assert.equal(h.renders.length, 0);
  assert.equal(h.toasts.length, 0);
});

test('module source never touches the DOM, storage or networking', () => {
  for (const banned of ['document', 'fetch(', 'XMLHttpRequest', 'WebSocket', 'localStorage', 'navigator', 'sessionStorage']) {
    assert.ok(!SOURCE.includes(banned), banned);
  }
});

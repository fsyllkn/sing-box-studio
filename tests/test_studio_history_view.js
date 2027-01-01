'use strict';
// history-view 的隔离单测：node:vm 注入假 window 加载冻结模块，覆盖
// history 回执解析（合法条目、服务端顺序、空列表固定文案）、非法回执
// 拒绝（非文本、坏 JSON、缺字段/多字段、坏类型、修订与备份 ID 的
// 字符集/长度越界、混入一条坏条目、错误文案不回显输入）、revision
// 不匹配拒绝（parse 与 planRestore 两侧及 truthy 门槛）、映射纯度
// （相同输入相等且互不共享的冻结结果、不修改输入）、planRestore 的
// 结构化确认预览（既有载荷、目录门阻断不给出 request、选择必须来自
// 已加载列表、非法 view 拒绝）、冻结暴露与重复加载。绝不触达真实
// 设备、网络或模块路径之外的数据。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/history-view.js'), 'utf8');

const window = {};
vm.runInContext(SOURCE, vm.createContext({ window }));
const H = window.StudioHistoryView;

// 与 policy-settings.sh / whitelist.js 一致的格式常量与固定中文文案。
const REV = 'a'.repeat(64);
const REV2 = 'b'.repeat(64);
const ID1 = '20261231-235959-4242-' + REV;
const ID2 = '20261230-120000-77-' + REV2;
const T = {
  stale: '配置已变化，请重新读取后查看历史',
  empty: '此模板暂无历史',
  noCatalog: '模板目录不可用，请先重新读取。',
  confirm: '恢复此模板的自定义策略开关、应用、规则、分组和全局 IP 策略？相关草稿将被替换，服务状态、回家路由和规则集下载加速地址不受影响。恢复前会备份现有文件。',
  restored: '已恢复策略与名单，请检查后在总览启动或重启核心。',
  invalid: '历史回执无效，请重试。',
  selection: '请从历史列表选择要恢复的条目。'
};
const LEAK = 'SECRET-LEAK-xyz';

// 模块在 vm 领域内新建对象，宿主 deepEqual 前先经 JSON 投影回本 realm。
const mirror = value => JSON.parse(JSON.stringify(value));
const same = (actual, expected) => assert.deepEqual(mirror(actual), mirror(expected));

const receipt = (backups, revision) =>
  JSON.stringify({ revision: revision || REV, backups: backups });

// vm 错误与宿主 Error 原型不同，不能用 instanceof，只认 code 与固定文案。
const isInvalid = e => !!e && typeof e === 'object' &&
  e.code === 'history-view.invalid' && e.message === T.invalid;
const isSelection = e => !!e && typeof e === 'object' &&
  e.code === 'history-view.invalid' && e.message === T.selection;
const isStale = e => !!e && typeof e === 'object' &&
  e.code === 'history-view.stale' && e.message === T.stale;

// ---------------------------------------------------------------------------
// 冻结暴露与重复加载

test('冻结的 StudioHistoryView 仅暴露 parse 与 planRestore', () => {
  assert.ok(Object.isFrozen(H));
  assert.deepEqual(Object.keys(H).sort(), ['parse', 'planRestore']);
  assert.equal(typeof H.parse, 'function');
  assert.equal(typeof H.planRestore, 'function');
});

test('重复加载保留首个实例，不覆盖、不重复注册', () => {
  // 同一 window 再加载一次：保留首个实例。
  vm.runInContext(SOURCE, vm.createContext({ window }));
  assert.equal(window.StudioHistoryView, H);
  assert.ok(Object.isFrozen(window.StudioHistoryView));
  // 全新 window 连续加载两次：同样保留首个实例。
  const second = {};
  const context = vm.createContext({ window: second });
  vm.runInContext(SOURCE, context);
  const first = second.StudioHistoryView;
  assert.ok(Object.isFrozen(first));
  vm.runInContext(SOURCE, context);
  assert.equal(second.StudioHistoryView, first);
});

// ---------------------------------------------------------------------------
// 回执解析

test('合法回执解析为冻结条目：时间与尾 6 位沿页面规则，保持服务端顺序', () => {
  const view = H.parse(receipt([ID2, ID1]), REV);
  assert.ok(Object.isFrozen(view));
  assert.equal(view.revision, REV);
  assert.equal(view.emptyText, T.empty);
  assert.ok(Object.isFrozen(view.entries));
  assert.equal(view.entries.length, 2);
  // 服务端 sort -r 最新在前，映射不改顺序。
  assert.equal(view.entries[0].id, ID2);
  assert.equal(view.entries[1].id, ID1);
  for (const item of view.entries) assert.ok(Object.isFrozen(item));
  same(view.entries, [
    { id: ID2, stamp: '20261230-120000', tail: REV2.slice(-6),
      label: '恢复 20261230-120000 · ' + REV2.slice(-6) },
    { id: ID1, stamp: '20261231-235959', tail: REV.slice(-6),
      label: '恢复 20261231-235959 · ' + REV.slice(-6) }
  ]);
});

test('空回执映射为固定空文案与空条目', () => {
  const view = H.parse(receipt([]), REV);
  assert.ok(Object.isFrozen(view));
  assert.equal(view.revision, REV);
  assert.equal(view.emptyText, T.empty);
  assert.deepEqual(mirror(view.entries), []);
});

test('非法回执一律以固定文案拒绝：非文本、坏 JSON、缺字段/多字段、坏类型、越界值', () => {
  const bad = [
    // 回执必须是 JSON 文本，非字符串输入一律拒绝。
    null, undefined, 0, 123, true, {}, [],
    // 坏 JSON 文本。
    '', '   ', '{{', 'not-json', LEAK,
    // JSON 合法但不是对象。
    'null', 'true', '5', '"x"', '[]',
    // 键不完整或多键（服务端只输出 revision 与 backups）。
    '{}', '{"revision":"' + REV + '"}', '{"backups":[]}',
    '{"revision":"' + REV + '","backups":[],"extra":1}',
    // revision 坏类型或越界（64 位小写十六进制之外）。
    '{"revision":123,"backups":[]}', '{"revision":null,"backups":[]}',
    '{"revision":true,"backups":[]}',
    '{"revision":"' + LEAK + '","backups":[]}',
    '{"revision":"","backups":[]}',
    '{"revision":"' + REV.slice(1) + '","backups":[]}',
    '{"revision":"' + REV + 'a","backups":[]}',
    '{"revision":"' + 'A'.repeat(64) + '","backups":[]}',
    // backups 坏类型。
    '{"revision":"' + REV + '","backups":{}}',
    '{"revision":"' + REV + '","backups":"x"}',
    '{"revision":"' + REV + '","backups":null}',
    '{"revision":"' + REV + '","backups":5}',
    // 条目坏类型或 ID 越界（8 位日期-6 位时分秒-序号-64 位修订之外）。
    '{"revision":"' + REV + '","backups":[1]}',
    '{"revision":"' + REV + '","backups":[null]}',
    '{"revision":"' + REV + '","backups":[{}]}',
    '{"revision":"' + REV + '","backups":[[]]}',
    '{"revision":"' + REV + '","backups":["' + LEAK + '"]}',
    '{"revision":"' + REV + '","backups":[""]}',
    '{"revision":"' + REV + '","backups":["abc"]}',
    '{"revision":"' + REV + '","backups":["' + REV + '"]}',
    '{"revision":"' + REV + '","backups":["2026123-235959-4242-' + REV + '"]}',
    '{"revision":"' + REV + '","backups":["20261231-23595-4242-' + REV + '"]}',
    '{"revision":"' + REV + '","backups":["20261231-235959-1a-' + REV + '"]}',
    '{"revision":"' + REV + '","backups":["20261231-235959-' + REV + '"]}',
    '{"revision":"' + REV + '","backups":["' + ID1 + 'x"]}',
    '{"revision":"' + REV + '","backups":["' + ID1.slice(0, -1) + '"]}',
    '{"revision":"' + REV + '","backups":["20261231-235959-4242-' + 'A'.repeat(64) + '"]}',
    // 混入一条坏条目也整体拒绝。
    '{"revision":"' + REV + '","backups":["' + ID1 + '",5]}',
    '{"revision":"' + REV + '","backups":["' + ID1 + '","bad"]}'
  ];
  for (const item of bad) {
    assert.throws(() => H.parse(item, REV), isInvalid, '应拒绝: ' + JSON.stringify(item));
  }
});

test('拒绝文案固定，不回显回执内容', () => {
  for (const text of ['{"revision":"' + LEAK + '","backups":[]}',
    '{"revision":"' + REV + '","backups":["' + LEAK + '"]}', LEAK]) {
    assert.throws(() => H.parse(text, REV), e => {
      assert.ok(isInvalid(e));
      assert.ok(!e.message.includes(LEAK), '错误文案不得包含回执内容');
      return true;
    });
  }
});

test('revision 不匹配按既有文案拒绝，truthy 门槛与页面一致', () => {
  assert.throws(() => H.parse(receipt([ID1]), REV2), isStale);
  const view = H.parse(receipt([ID1]), REV);
  assert.equal(view.revision, REV);
  // 页面 973 行是 revision && …：未载入（空串/未传）时不比对。
  for (const absent of ['', undefined, null]) {
    assert.equal(H.parse(receipt([ID1]), absent).revision, REV);
  }
});

// ---------------------------------------------------------------------------
// 映射纯度

test('映射纯度：相同输入给出相等且互不共享的冻结结果', () => {
  const text = receipt([ID1, ID2]);
  const a = H.parse(text, REV);
  const b = H.parse(text, REV);
  assert.ok(a !== b);
  same(a, b);
  // 输入文本未被改动。
  assert.equal(text, receipt([ID1, ID2]));
  // 不同顺序的回执映射为不同顺序的条目。
  const c = H.parse(receipt([ID2, ID1]), REV);
  assert.equal(c.entries[0].id, ID2);
  assert.ok(c.entries[0].id !== a.entries[0].id);
  // 条目数组与每个条目都是冻结的。
  assert.ok(Object.isFrozen(a.entries));
  for (const item of a.entries) assert.ok(Object.isFrozen(item));
});

// ---------------------------------------------------------------------------
// planRestore：结构化确认预览

test('就绪时给出既有载荷与逐字确认文案的结构化预览', () => {
  const view = H.parse(receipt([ID1, ID2]), REV);
  const plan = H.planRestore(view, ID1, true, REV);
  assert.ok(Object.isFrozen(plan));
  assert.equal(plan.blocked, null);
  assert.equal(plan.confirmText, T.confirm);
  same(plan.restores, ['自定义策略开关', '应用', '规则', '分组', '全局 IP 策略']);
  assert.equal(plan.replaces, '相关草稿');
  same(plan.keeps, ['服务状态', '回家路由', '规则集下载加速地址']);
  assert.equal(plan.backupFirst, '恢复前会备份现有文件');
  assert.ok(Object.isFrozen(plan.request));
  // 984 行既有载荷：{revision: 回执修订, backup: 所选条目}。
  same(plan.request, { revision: REV, backup: ID1 });
  assert.equal(plan.successText, T.restored);
});

test('目录不可用：沿既有文案阻断且不给出 request', () => {
  const view = H.parse(receipt([ID1]), REV);
  const plan = H.planRestore(view, ID1, false, REV);
  assert.ok(Object.isFrozen(plan));
  assert.equal(plan.blocked, T.noCatalog);
  assert.equal(plan.request, null);
  assert.equal(plan.confirmText, T.confirm);
  assert.equal(plan.successText, T.restored);
});

test('planRestore 的 revision 一致性复核：先于选择与目录门', () => {
  const view = H.parse(receipt([ID1]), REV);
  assert.throws(() => H.planRestore(view, ID1, true, REV2), isStale);
  // 复核先于目录门：目录不可用且修订不匹配时仍报既有 stale 文案。
  assert.throws(() => H.planRestore(view, ID1, false, REV2), isStale);
  assert.equal(H.planRestore(view, ID1, true, REV).request.backup, ID1);
  // 页面 truthy 门槛：未载入修订时不比对。
  for (const absent of ['', undefined, null]) {
    assert.equal(H.planRestore(view, ID1, true, absent).blocked, null);
  }
});

test('选择条目必须来自已加载列表', () => {
  const view = H.parse(receipt([ID1]), REV);
  // 格式合法但未列出、或根本不是合法条目，一律拒绝。
  for (const bad of [ID2, '20260101-000000-1-' + REV, 'zzz', '', 123, null, undefined, {}]) {
    assert.throws(() => H.planRestore(view, bad, true, REV), isSelection);
  }
  // 空列表同样无条目可选。
  const empty = H.parse(receipt([]), REV);
  assert.throws(() => H.planRestore(empty, ID1, true, REV), isSelection);
});

test('非法 view 一律以固定文案拒绝，结构相同的克隆可用', () => {
  const view = H.parse(receipt([ID1]), REV);
  const bad = [
    null, undefined, {}, [], 'x', 5,
    { revision: REV, entries: 'x' },
    { revision: REV, entries: {} },
    { revision: 'zz', entries: view.entries },
    { revision: REV, entries: [{}] },
    { revision: REV, entries: [{ id: 'bad' }] },
    { revision: REV, entries: [{ id: ID1, extra: 1 }, { id: ID2 }] }
  ];
  for (const item of bad) {
    assert.throws(() => H.planRestore(item, ID1, true, REV), isInvalid,
      '应拒绝: ' + JSON.stringify(item));
  }
  // 只认值不认引用：JSON 克隆的 view 同样可用。
  const clone = mirror(view);
  const plan = H.planRestore(clone, ID1, true, REV);
  same(plan.request, { revision: REV, backup: ID1 });
});

test('planRestore 纯度：相同输入给出相等结果，view 与条目不被修改', () => {
  const view = H.parse(receipt([ID1, ID2]), REV);
  const before = mirror(view);
  const a = H.planRestore(view, ID1, true, REV);
  const b = H.planRestore(view, ID1, true, REV);
  assert.ok(a !== b);
  same(a, b);
  same(view, before);
});

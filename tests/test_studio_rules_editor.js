'use strict';
// rules-editor 的隔离单测：node:vm 注入假 window 加载冻结模块（同窗加载
// policy-scope 作 diff 的对齐基准），用纯数据夹具覆盖 validate 判定矩阵
// （七种匹配类型的值域与既有文案）、annotate 的各提示分支（先命中的
// 求值顺序、未接管、失效/停用分组、先到分组页引用保护）、diff 的
// added/removed/changed 三分组与 moved/dirty 的分域对齐、冻结暴露与
// 重复加载，以及三函数绝不修改输入。绝不触达真实设备、网络或正式数据。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/rules-editor.js'), 'utf8');

const window = {};
const context = vm.createContext({ window });
vm.runInContext(SOURCE, context);
// diff 的 dirty 对齐基准：policy-scope 同窗加载，不做任何修改。
vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/webui/policy-scope.js'), 'utf8'), context);
const S = window.StudioRulesEditor;
const Scope = window.StudioPolicyScope;

// 与 studio.js / policy-scope.js 一致的固定中文文案。
const MSG = {
  apps: '请至少选择一个 App',
  values: '至少填写一个匹配值',
  ruleSet: '存在未知规则集',
  domain: '请仅填写域名，不带协议、路径或通配符',
  name: '请填写 1–100 字名称',
  target: '请重新选择有效出站',
  duplicate: prior => '有相同匹配值，先命中「' + prior + '」',
  takeover: '有未接管的 App，请在应用页勾选并保存。',
  broken: '分组已不存在，请重新选择出站',
  paused: '分组已停用，保存规则前需先启用分组',
  pending: group => '请先到分组页启用并保存「' + group + '」，再保存本页。'
};

const clone = value => JSON.parse(JSON.stringify(value));
// 模块在 vm 领域内新建对象，bun 的 deepStrictEqual 会因原型跨 realm 而
// 失败：先把实际值 mirror 回本 realm 再比较。
const mirror = value => clone(value);
const same = (actual, expected) => assert.deepEqual(mirror(actual), expected);

const snap = value => JSON.stringify(value);
// 纯度哨兵：执行 call 前后逐一快照比较 inputs，任何一处被改即失败。
function keepsInputs(call, inputs) {
  const before = inputs.map(snap);
  const result = call();
  inputs.forEach((input, i) => assert.equal(snap(input), before[i], '第 ' + i + ' 个输入被修改'));
  return result;
}

const catalog = { ruleSets: ['geosite-cn', 'geoip-private'] };

function rule(overrides) {
  return Object.assign({
    id: 'r1', name: '测试规则', enabled: true, priority: 'normal',
    type: 'domain_suffix', values: ['example.org'],
    target: { kind: 'builtin', tag: 'direct' }
  }, overrides);
}

// 最近已提交版本：g1 启用、g2 停用；r1 高优先级引用 g1、r2 普通与 r1
// 重复；一条 override 记录引用 g1。草稿 = 克隆后按用例改写。
function basePolicy() {
  return {
    version: 1, enabled: true,
    groups: [
      { id: 'g1', name: '启用组', enabled: true },
      { id: 'g2', name: '停用组', enabled: false }
    ],
    rules: [
      { id: 'r1', name: '高域名', enabled: true, priority: 'high', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'custom', id: 'g1' } },
      { id: 'r2', name: '普通域名', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } }
    ],
    apps: [ { package: 'com.a', mode: 'override', target: { kind: 'custom', id: 'g1' } } ]
  };
}

const byKind = (result, kind) => result.filter(f => f.kind === kind);
const messages = result => result.map(i => i.message);
const fields = result => result.map(i => i.field);

// ---------------------------------------------------------------------------
// 冻结暴露与重复加载

test('冻结的 StudioRulesEditor 仅暴露 validate/annotate/diff', () => {
  assert.ok(Object.isFrozen(S));
  assert.deepEqual(Object.keys(S).sort(), ['annotate', 'diff', 'validate']);
  ['validate', 'annotate', 'diff'].forEach(k => assert.equal(typeof S[k], 'function'));
});

test('重复加载保留首个实例，不覆盖、不重复注册', () => {
  const second = {};
  const repeated = vm.createContext({ window: second });
  vm.runInContext(SOURCE, repeated);
  const first = second.StudioRulesEditor;
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first).sort(), ['annotate', 'diff', 'validate']);
  vm.runInContext(SOURCE, repeated);
  assert.equal(second.StudioRulesEditor, first);
  assert.ok(Object.isFrozen(second.StudioRulesEditor));
});

test('三函数返回值均为冻结结构', () => {
  const issues = S.validate(rule({ name: '' }), catalog);
  assert.ok(Object.isFrozen(issues));
  issues.forEach(i => assert.ok(Object.isFrozen(i)));
  const findings = S.annotate(basePolicy(), basePolicy(), new Set());
  assert.ok(Object.isFrozen(findings));
  findings.forEach(f => assert.ok(Object.isFrozen(f)));
  const result = S.diff(basePolicy(), basePolicy());
  assert.ok(Object.isFrozen(result));
  ['added', 'removed', 'changed', 'moved'].forEach(k => {
    assert.ok(Object.isFrozen(result[k]));
    result[k].forEach(e => assert.ok(Object.isFrozen(e)));
  });
});

// ---------------------------------------------------------------------------
// validate 矩阵

test('validate：七种匹配类型的合法规则都无问题', () => {
  const cases = [
    ['domain', 'www.example.com'],
    ['domain_suffix', 'example.com'],
    ['domain_keyword', 'example'],
    ['domain_regex', '^www[.]example[.]com$'],
    ['ip_cidr', '192.0.2.0/24'],
    ['rule_set', 'geosite-cn'],
    ['package_name', 'com.example.app']
  ];
  for (const [type, value] of cases) {
    const r = rule({ type: type, values: [value], priority: type === 'package_name' ? 'high' : 'normal' });
    same(S.validate(r, catalog), []);
  }
  // 指定 App 规则名称可留空：保存时自动使用应用名（studio.js 261）。
  same(S.validate(rule({ type: 'package_name', values: ['com.example.app'], priority: 'high', name: '' }), catalog), []);
});

test('validate：匹配值为空按类型分别报既有文案', () => {
  same(S.validate(rule({ values: [] }), catalog), [{ field: 'values', message: MSG.values }]);
  same(S.validate(rule({ values: null }), catalog), [{ field: 'values', message: MSG.values }]);
  same(S.validate(rule({ type: 'package_name', values: [] }), catalog), [{ field: 'values', message: MSG.apps }]);
});

test('validate：rule_set 值必须在目录内，目录缺失一律未知', () => {
  same(S.validate(rule({ type: 'rule_set', values: ['geosite-cn', 'geoip-private'] }), catalog), []);
  same(S.validate(rule({ type: 'rule_set', values: ['geosite-cn', 'unknown-set'] }), catalog),
    [{ field: 'values', message: MSG.ruleSet }]);
  same(S.validate(rule({ type: 'rule_set', values: ['geosite-cn'] }), null),
    [{ field: 'values', message: MSG.ruleSet }]);
  // 非 rule_set 类型不依赖目录。
  same(S.validate(rule({ values: ['example.org'] }), null), []);
});

test('validate：domain/domain_suffix 不带协议、路径或通配符，其余类型不查该字符集', () => {
  for (const type of ['domain', 'domain_suffix']) {
    for (const bad of ['https://example.org', 'example.org:443', 'example.org/path', 'exa mple', 'exa*mple', 'example.org?q=1', 'example.org#top']) {
      same(S.validate(rule({ type: type, values: [bad] }), catalog), [{ field: 'values', message: MSG.domain }]);
    }
  }
  // 关键词、正则与 IP 段的深层值域由服务端校验，前端字符集检查只覆盖
  // 域名两类（accept 260）。
  same(S.validate(rule({ type: 'domain_keyword', values: ['two words'] }), catalog), []);
  same(S.validate(rule({ type: 'domain_regex', values: ['a b'] }), catalog), []);
  same(S.validate(rule({ type: 'ip_cidr', values: ['not-a-cidr'] }), catalog), []);
});

test('validate：名称 1–100 字，指定 App 规则留空自动用应用名', () => {
  same(S.validate(rule({ name: '' }), catalog), [{ field: 'name', message: MSG.name }]);
  same(S.validate(rule({ name: '   ' }), catalog), [{ field: 'name', message: MSG.name }]);
  same(S.validate(rule({ name: 'x'.repeat(101) }), catalog), [{ field: 'name', message: MSG.name }]);
  same(S.validate(rule({ name: 'x'.repeat(100) }), catalog), []);
  same(S.validate(rule({ type: 'package_name', values: ['com.example.app'], name: '   ' }), catalog), []);
  same(S.validate(rule({ type: 'package_name', values: ['com.example.app'], name: 'y'.repeat(101) }), catalog),
    [{ field: 'name', message: MSG.name }]);
});

test('validate：出站形状必须是 reject / builtin+tag / custom+id', () => {
  for (const target of [undefined, null, {}, { kind: 'other' }, { kind: 'builtin' }, { kind: 'builtin', tag: '' }, { kind: 'custom' }, { kind: 'custom', id: '' }]) {
    same(S.validate(rule({ target: target }), catalog), [{ field: 'target', message: MSG.target }]);
  }
  for (const target of [{ kind: 'reject' }, { kind: 'builtin', tag: 'direct' }, { kind: 'custom', id: 'g1' }]) {
    same(S.validate(rule({ target: target }), catalog), []);
  }
});

test('validate：按接受路径顺序累积问题，页面照旧只显示第一条', () => {
  const empty = S.validate(rule({ type: 'domain', values: [], name: '', target: null }), catalog);
  same(fields(empty), ['values', 'name', 'target']);
  same(messages(empty), [MSG.values, MSG.name, MSG.target]);
  const unknown = S.validate(rule({ type: 'rule_set', values: ['unknown-set'], name: '', target: null }), catalog);
  same(messages(unknown), [MSG.ruleSet, MSG.name, MSG.target]);
});

test('validate 边界：类型枚举与优先级配对由服务端校验，前端不伪造文案', () => {
  // 未知类型仍做空值/名称/出站检查，但前端无类型文案（编辑器选项只有
  // 七种；validate-policy.sh 48 负责枚举）。
  same(S.validate(rule({ type: 'mystery', values: ['x'] }), catalog), []);
  // package_name 规则 priority='high' 由编辑器保存时强制（studio.js 261）
  // 并由 validate-policy.sh 49 校验，前端无对应校验文案。
  same(S.validate(rule({ type: 'package_name', values: ['com.example.app'], priority: 'normal' }), catalog), []);
});

test('validate 是纯函数：不改传入的 rule 与 catalog', () => {
  const r = rule({ type: 'rule_set', values: ['geosite-cn'] });
  keepsInputs(() => S.validate(r, catalog), [r, catalog]);
});

// ---------------------------------------------------------------------------
// annotate 各提示分支

test('annotate：先命中按求值顺序——高优先级组先于普通组，同级按列表顺序', () => {
  const draft = basePolicy();
  const findings = S.annotate(draft, basePolicy(), new Set());
  assert.equal(byKind(findings, 'duplicate').length, 1);
  same(byKind(findings, 'duplicate')[0], {
    section: 'rules', index: 1, id: 'r2', name: '普通域名',
    kind: 'duplicate', value: 'dup.org', prior: '高域名',
    message: MSG.duplicate('高域名')
  });
  // 同级（两个普通规则）按列表顺序，先登记者命中。
  const flat = basePolicy();
  flat.rules = [
    { id: 'r1', name: '前一条', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } },
    { id: 'r2', name: '后一条', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } }
  ];
  const duplicates = byKind(S.annotate(flat, basePolicy(), new Set()), 'duplicate');
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].id, 'r2');
  assert.equal(duplicates[0].prior, '前一条');
  // 不同类型同值不算重复（seen 以 type:value 为键）。
  const mixed = basePolicy();
  mixed.rules = [
    { id: 'r1', name: '域名', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } },
    { id: 'r2', name: '关键词', enabled: true, priority: 'normal', type: 'domain_keyword', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } }
  ];
  assert.equal(byKind(S.annotate(mixed, basePolicy(), new Set()), 'duplicate').length, 0);
});

test('annotate：高优先级规则即使在列表后面也先登记', () => {
  const draft = basePolicy();
  draft.rules = [
    { id: 'r2', name: '普通域名', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } },
    { id: 'r1', name: '高域名', enabled: true, priority: 'high', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } }
  ];
  const duplicates = byKind(S.annotate(draft, basePolicy(), new Set()), 'duplicate');
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].id, 'r2');
  assert.equal(duplicates[0].prior, '高域名');
});

test('annotate：停用规则不登记也不报重复/未接管，但分组状态仍提示', () => {
  const draft = basePolicy();
  draft.rules = [
    { id: 'r1', name: '停用域名', enabled: false, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'custom', id: 'g2' } },
    { id: 'r2', name: '普通域名', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } }
  ];
  const findings = S.annotate(draft, basePolicy(), new Set());
  assert.equal(byKind(findings, 'duplicate').length, 0, '停用规则不登记，后一条不算重复');
  assert.equal(byKind(findings, 'takeover').length, 0);
  const paused = byKind(findings, 'paused');
  assert.equal(paused.length, 1);
  assert.equal(paused[0].id, 'r1');
  assert.equal(paused[0].label, '停用组');
  assert.equal(paused[0].message, MSG.paused);
});

test('annotate：未接管的 App 报既有文案并列出缺失包名', () => {
  const draft = basePolicy();
  draft.rules = [
    { id: 'r1', name: '应用规则', enabled: true, priority: 'high', type: 'package_name', values: ['com.a', 'com.b'], target: { kind: 'builtin', tag: 'direct' } }
  ];
  const takeover = byKind(S.annotate(draft, basePolicy(), new Set(['com.a'])), 'takeover');
  assert.equal(takeover.length, 1);
  same(takeover[0], {
    section: 'rules', index: 0, id: 'r1', name: '应用规则',
    kind: 'takeover', missing: ['com.b'], message: MSG.takeover
  });
  // 全部接管不提示。
  draft.rules[0].values = ['com.a'];
  assert.equal(byKind(S.annotate(draft, basePolicy(), new Set(['com.a'])), 'takeover').length, 0);
  // 规则停用不提示。
  draft.rules[0].values = ['com.x'];
  draft.rules[0].enabled = false;
  assert.equal(byKind(S.annotate(draft, basePolicy(), new Set(['com.a'])), 'takeover').length, 0);
  // 未提供名单时跳过未接管检查（页面恒有 appDirectory 的接管集合）。
  assert.equal(byKind(S.annotate(draft, basePolicy(), null), 'takeover').length, 0);
});

test('annotate：custom 出站指向缺失/停用分组分别报 broken/paused', () => {
  const draft = basePolicy();
  draft.rules = [
    { id: 'r1', name: '失效引用', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['a.org'], target: { kind: 'custom', id: 'gX' } },
    { id: 'r2', name: '停用引用', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['b.org'], target: { kind: 'custom', id: 'g2' } }
  ];
  const findings = S.annotate(draft, basePolicy(), new Set());
  const broken = byKind(findings, 'broken'), paused = byKind(findings, 'paused');
  assert.equal(broken.length, 1);
  assert.equal(broken[0].id, 'r1');
  assert.equal(broken[0].group, 'gX');
  assert.equal(broken[0].label, '失效分组');
  assert.equal(broken[0].message, MSG.broken);
  assert.equal(paused.length, 1);
  assert.equal(paused[0].id, 'r2');
  assert.equal(paused[0].group, 'g2');
  assert.equal(paused[0].label, '停用组');
  assert.equal(paused[0].message, MSG.paused);
  // builtin / reject 出站不检查。
  const plain = basePolicy();
  plain.rules = [
    { id: 'r1', name: '内置', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['a.org'], target: { kind: 'builtin', tag: 'direct' } },
    { id: 'r2', name: '拒绝', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['b.org'], target: { kind: 'reject' } }
  ];
  const states = S.annotate(plain, basePolicy(), new Set());
  assert.equal(byKind(states, 'broken').length, 0);
  assert.equal(byKind(states, 'paused').length, 0);
});

test('annotate：旧版 override 记录的 custom 出站同样检查，follow 记录不检查', () => {
  const draft = basePolicy();
  draft.apps = [
    { package: 'com.a', mode: 'override', target: { kind: 'custom', id: 'gX' } },
    { package: 'com.b', mode: 'follow' }
  ];
  const broken = byKind(S.annotate(draft, basePolicy(), new Set()), 'broken');
  assert.equal(broken.length, 1);
  same(broken[0], {
    section: 'apps', package: 'com.a', kind: 'broken', group: 'gX',
    message: MSG.broken, label: '失效分组'
  });
});

test('annotate：先到分组页——已提交分组缺失或停用都阻断，停用引用例外放行', () => {
  const committed = basePolicy();
  const draft = basePolicy();
  draft.groups = [...draft.groups, { id: 'g3', name: '新组', enabled: true }];
  draft.rules = [
    { id: 'r1', name: '引用新组', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['a.org'], target: { kind: 'custom', id: 'g3' } }
  ];
  draft.apps = [];
  // 未保存的组草稿不在已提交分组里：报草稿组名（test_whitelist_ui.js 1395）。
  let pending = byKind(S.annotate(draft, committed, new Set()), 'group-pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].groupName, '新组');
  assert.equal(pending[0].owner, '引用新组');
  assert.equal(pending[0].message, MSG.pending('新组'));
  // 两边都不存在：回退「引用的分组」。
  draft.rules[0].target = { kind: 'custom', id: 'gX' };
  pending = byKind(S.annotate(draft, committed, new Set()), 'group-pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, MSG.pending('引用的分组'));
  // 已提交分组启用：放行。
  draft.rules[0].target = { kind: 'custom', id: 'g1' };
  assert.equal(byKind(S.annotate(draft, committed, new Set()), 'group-pending').length, 0);
  // 已提交分组停用：启用规则阻断，停用规则放行（enabled === false 例外）。
  draft.rules[0].target = { kind: 'custom', id: 'g2' };
  assert.equal(byKind(S.annotate(draft, committed, new Set()), 'group-pending').length, 1);
  draft.rules[0].enabled = false;
  assert.equal(byKind(S.annotate(draft, committed, new Set()), 'group-pending').length, 0);
  // 旧版记录没有 enabled 字段：指向停用组仍阻断。
  draft.apps = [{ package: 'com.a', mode: 'override', target: { kind: 'custom', id: 'g2' } }];
  pending = byKind(S.annotate(draft, committed, new Set()), 'group-pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].section, 'apps');
  assert.equal(pending[0].owner, 'com.a');
  assert.equal(pending[0].message, MSG.pending('停用组'));
  // builtin / reject 出站不参与引用保护。
  draft.rules[0].target = { kind: 'builtin', tag: 'direct' };
  draft.apps = [];
  assert.equal(byKind(S.annotate(draft, committed, new Set()), 'group-pending').length, 0);
});

test('annotate 是纯函数：不改传入的 policy 与 committed', () => {
  const draft = basePolicy(), committed = basePolicy(), taken = new Set(['com.a']);
  keepsInputs(() => S.annotate(draft, committed, taken), [draft, committed]);
  // intercepted 是 Set，单独验证未变。
  assert.equal(taken.size, 1);
  assert.ok(taken.has('com.a'));
});

// ---------------------------------------------------------------------------
// diff 三分组与分域对齐

test('diff：无改动时三分组皆空、无移动且不脏', () => {
  const base = basePolicy();
  const draft = basePolicy();
  const result = keepsInputs(() => S.diff(draft, base), [draft, base]);
  same(result, { added: [], removed: [], changed: [], moved: [], dirty: false });
  assert.equal(result.dirty, Scope.dirty(draft, base, 'rules'));
});

test('diff：规则的增删改分入 added/removed/changed', () => {
  const base = basePolicy();
  const draft = basePolicy();
  draft.rules = [
    draft.rules[0],
    { id: 'r2', name: '普通域名改', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } },
    { id: 'r3', name: '新规则', enabled: true, priority: 'normal', type: 'domain', values: ['new.org'], target: { kind: 'reject' } }
  ];
  const result = S.diff(draft, base);
  same(result.added, [{ section: 'rules', id: 'r3', name: '新规则' }]);
  same(result.changed, [{ section: 'rules', id: 'r2', name: '普通域名改' }]);
  same(result.removed, []);
  same(result.moved, []);
  assert.equal(result.dirty, true);
  assert.equal(result.dirty, Scope.dirty(draft, base, 'rules'));
  // 删除规则分入 removed（条目用已提交侧的名字）。
  const less = basePolicy();
  less.rules = [less.rules[0]];
  same(S.diff(less, base).removed, [{ section: 'rules', id: 'r2', name: '普通域名' }]);
});

test('diff：记录的增删改按 package 分组，LAN 标记变化不算本页改动', () => {
  const base = basePolicy();
  const draft = basePolicy();
  draft.apps = [
    { package: 'com.a', mode: 'follow' },
    { package: 'com.b', mode: 'override', target: { kind: 'reject' } }
  ];
  const result = S.diff(draft, base);
  same(result.added, [{ section: 'apps', package: 'com.b' }]);
  same(result.changed, [{ section: 'apps', package: 'com.a' }]);
  same(result.removed, []);
  assert.equal(result.dirty, true);
  assert.equal(result.dirty, Scope.dirty(draft, base, 'rules'));
  // LAN 标记只在 apps 页比较：rules 分域不脏（StudioPolicyScope 47-49）。
  const lanOnly = basePolicy();
  lanOnly.apps = [{ package: 'com.a', mode: 'override', target: { kind: 'custom', id: 'g1' }, lan: true }];
  const clean = S.diff(lanOnly, base);
  same(clean, { added: [], removed: [], changed: [], moved: [], dirty: false });
  assert.equal(Scope.dirty(lanOnly, base, 'rules'), false);
  // 删除记录分入 removed。
  const none = basePolicy();
  none.apps = [];
  same(S.diff(none, base).removed, [{ section: 'apps', package: 'com.a' }]);
});

test('diff：仅调换顺序也脏，分入 moved（整体比较含顺序）', () => {
  const base = basePolicy();
  const draft = basePolicy();
  draft.rules = [draft.rules[1], draft.rules[0]];
  const result = S.diff(draft, base);
  same(result.added, []);
  same(result.removed, []);
  same(result.changed, []);
  assert.equal(result.moved.length, 2);
  same(result.moved.map(m => m.id).sort(), ['r1', 'r2']);
  assert.equal(result.dirty, true);
  assert.equal(result.dirty, Scope.dirty(draft, base, 'rules'));
  // 记录顺序调换同理。
  const two = basePolicy();
  two.apps = [two.apps[0], { package: 'com.b', mode: 'follow' }];
  const baseTwo = basePolicy();
  baseTwo.apps = [...two.apps].reverse();
  const moved = S.diff(two, baseTwo).moved;
  assert.equal(moved.length, 2);
  same(moved.map(m => m.package), ['com.a', 'com.b']);
});

test('diff：混合改动下 dirty 与 StudioPolicyScope.dirty(rules) 逐例一致，组页改动不夹带', () => {
  const base = basePolicy();
  const draft = basePolicy();
  draft.rules = [draft.rules[1]];
  draft.apps = [...draft.apps, { package: 'com.c', mode: 'follow' }];
  draft.groups = [{ id: 'g9', name: '组草稿', enabled: true }];
  const result = S.diff(draft, base);
  same(result.removed, [{ section: 'rules', id: 'r1', name: '高域名' }]);
  same(result.added, [{ section: 'apps', package: 'com.c' }]);
  assert.equal(result.dirty, true);
  assert.equal(result.dirty, Scope.dirty(draft, base, 'rules'));
  // 组草稿不影响 rules 分域。
  const groupOnly = basePolicy();
  groupOnly.groups = [...groupOnly.groups, { id: 'g9', name: '组草稿', enabled: true }];
  assert.equal(S.diff(groupOnly, base).dirty, false);
  assert.equal(Scope.dirty(groupOnly, base, 'rules'), false);
});

test('diff 是纯函数：不改传入的 current 与 committed', () => {
  const draft = fullDraft(), base = basePolicy();
  keepsInputs(() => S.diff(draft, base), [draft, base]);
});

// 覆盖各分组同时有变更的完整草稿：规则改名加新增、记录改 mode 加新增。
function fullDraft() {
  const p = basePolicy();
  p.rules = [
    { id: 'r1', name: '高域名改', enabled: true, priority: 'high', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'custom', id: 'g1' } },
    { id: 'r2', name: '普通域名', enabled: true, priority: 'normal', type: 'domain_suffix', values: ['dup.org'], target: { kind: 'builtin', tag: 'direct' } },
    { id: 'r3', name: '第三条', enabled: true, priority: 'normal', type: 'domain', values: ['c.org'], target: { kind: 'reject' } }
  ];
  p.apps = [
    { package: 'com.a', mode: 'follow' },
    { package: 'com.d', mode: 'override', target: { kind: 'builtin', tag: 'direct' } }
  ];
  return p;
}

test('diff：规则与记录同时变更时两组条目并存', () => {
  const base = basePolicy();
  const draft = fullDraft();
  const result = S.diff(draft, base);
  same(result.added, [
    { section: 'rules', id: 'r3', name: '第三条' },
    { section: 'apps', package: 'com.d' }
  ]);
  same(result.changed, [
    { section: 'rules', id: 'r1', name: '高域名改' },
    { section: 'apps', package: 'com.a' }
  ]);
  assert.equal(result.dirty, true);
  assert.equal(result.dirty, Scope.dirty(draft, base, 'rules'));
});

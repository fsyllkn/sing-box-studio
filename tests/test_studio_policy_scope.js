'use strict';
// policy-scope 的隔离单测：node:vm 注入假 window 加载冻结模块，用纯
// 数据夹具覆盖三页分域语义——组与 builtins 同时提交且不夹带其他页草稿、
// 指向删除/禁用组的引用阻断与停用引用例外、未保存组不进入规则候选、
// rules/apps 的 LAN 互不串、network 清除继承、committed 后其他草稿仍
// dirty，以及三函数绝不修改输入。绝不触达真实设备、网络或正式数据。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/policy-scope.js'), 'utf8');

const window = {};
vm.runInContext(SOURCE, vm.createContext({ window }));
const S = window.StudioPolicyScope;

// 与 studio.js 562-654 一致的固定中文错误文本。
const MSG = {
  rulesPage: name => '请先在规则页更换「' + name + '」的出站并保存。',
  groupsPage: name => '请先到分组页启用并保存「' + name + '」，再保存本页。'
};

const clone = value => JSON.parse(JSON.stringify(value));
const snap = value => JSON.stringify(value);
// 模块在 vm 领域内新建对象，bun 的 deepStrictEqual 会因原型跨 realm 而
// 失败：先把实际值 mirror 回本 realm 再比较。
const mirror = value => clone(value);
const same = (actual, expected) => assert.deepEqual(mirror(actual), expected);

// 最近已提交版本：g1 启用、g2 禁用，apps 均指向 builtin（引用保护用例
// 单独构造指向 custom 组的记录），network 同时有策略与 LAN 清单。
function committedBase() {
  return {
    groups: [
      { id: 'g1', name: '启用组', enabled: true },
      { id: 'g2', name: '禁用组', enabled: false }
    ],
    builtins: ['内置a'],
    enabled: true,
    packages: ['com.base'],
    rules: [
      { name: '规则一', target: { kind: 'custom', id: 'g1' } },
      { name: '规则二', target: { kind: 'builtin', id: '内置a' } }
    ],
    apps: [
      { package: 'com.a', mode: 'proxy', target: { kind: 'builtin', id: '内置a' }, lan: true },
      { package: 'com.b', mode: 'proxy', target: { kind: 'builtin', id: '内置a' } }
    ],
    network: { ip_strategy: 'a', lan_packages: ['com.x'] }
  };
}

// 每一页都有草稿的完整草稿态：组改名加新组、builtins 增项、enabled
// 翻转、packages 增项、规则改名（不引用仅存在于组草稿的组，否则按原文
// 引用保护规则页无法先于组页保存）、com.a 改 reject 且去掉 lan、
// network 策略与 LAN 都变。
function fullDraft() {
  const p = committedBase();
  p.groups = [
    { id: 'g1', name: '启用组草稿', enabled: true },
    { id: 'g2', name: '禁用组', enabled: false },
    { id: 'g3', name: '新组', enabled: true }
  ];
  p.builtins = ['内置a', '内置b'];
  p.enabled = false;
  p.packages = ['com.base', 'com.new'];
  p.rules = [
    { name: '规则一改', target: { kind: 'custom', id: 'g1' } },
    { name: '规则二', target: { kind: 'builtin', id: '内置a' } },
    { name: '规则三', target: { kind: 'builtin', id: '内置b' } }
  ];
  p.apps = [
    { package: 'com.a', mode: 'reject', target: { kind: 'builtin', id: '内置a' } },
    { package: 'com.b', mode: 'proxy', target: { kind: 'builtin', id: '内置a' } }
  ];
  p.network = { ip_strategy: 'z', lan_packages: ['com.y'] };
  return p;
}

// 纯度哨兵：执行 call 前后逐一快照比较 inputs，任何一处被改即失败。
function keepsInputs(call, inputs) {
  const before = inputs.map(snap);
  const result = call();
  inputs.forEach((input, i) => assert.equal(snap(input), before[i], '第 ' + i + ' 个输入被修改'));
  return result;
}

test('冻结的 StudioPolicyScope 仅暴露 dirty/candidate/committed', () => {
  assert.ok(Object.isFrozen(S));
  assert.deepEqual(Object.keys(S).sort(), ['candidate', 'committed', 'dirty']);
  ['dirty', 'candidate', 'committed'].forEach(k => assert.equal(typeof S[k], 'function'));
});

test('groups 提交同时叠 builtins，且不夹带其他页草稿', () => {
  const original = committedBase();
  const policy = fullDraft();
  const next = keepsInputs(() => S.candidate(policy, original, 'groups'), [policy, original]);
  assert.notEqual(next, original);
  const expected = clone(original);
  expected.groups = policy.groups;
  expected.builtins = policy.builtins;
  same(next, expected);
  assert.equal(S.dirty(policy, original, 'groups'), true);
  // 其他页草稿确实存在且各页都 dirty，但一个都不进 groups 候选。
  assert.equal(S.dirty(policy, original, 'enabled'), true);
  assert.equal(S.dirty(policy, original, 'rules'), true);
  assert.equal(S.dirty(policy, original, 'apps'), true);
  assert.equal(S.dirty(policy, original, 'network'), true);
  assert.deepEqual(next.rules, original.rules);
  assert.deepEqual(next.apps, original.apps);
  assert.deepEqual(next.network, original.network);
  assert.deepEqual(next.enabled, original.enabled);
  assert.deepEqual(next.packages, original.packages);
});

test('dirty.groups：builtins 或 groups 任一变化都算脏', () => {
  const original = committedBase();
  const onlyGroups = committedBase();
  onlyGroups.groups[0].name = '改名';
  const onlyBuiltins = committedBase();
  onlyBuiltins.builtins = ['内置a', '内置b'];
  assert.equal(S.dirty(onlyGroups, original, 'groups'), true);
  assert.equal(S.dirty(onlyBuiltins, original, 'groups'), true);
  assert.equal(S.dirty(committedBase(), original, 'groups'), false);
});

test('规则指向草稿里被删除的组：groups 提交被阻断，错误用规则名', () => {
  const original = committedBase();
  const policy = committedBase();
  policy.groups = [{ id: 'g2', name: '禁用组', enabled: false }];
  assert.throws(() => keepsInputs(() => S.candidate(policy, original, 'groups'), [policy, original]),
    { message: MSG.rulesPage('规则一') });
});

test('应用指向草稿里被删除的组：groups 提交被阻断，错误用包名', () => {
  const original = committedBase();
  original.apps[0].target = { kind: 'custom', id: 'g1' };
  const policy = clone(original);
  policy.groups = [{ id: 'g2', name: '禁用组', enabled: false }];
  assert.throws(() => S.candidate(policy, original, 'groups'), { message: MSG.rulesPage('com.a') });
});

test('规则指向已禁用组：rules 提交被阻断，错误用草稿里的组名', () => {
  const original = committedBase();
  const policy = committedBase();
  policy.rules[0].target = { kind: 'custom', id: 'g2' };
  assert.throws(() => keepsInputs(() => S.candidate(policy, original, 'rules'), [policy, original]),
    { message: MSG.groupsPage('禁用组') });
});

test('规则指向两边都不存在的组：错误回退为「引用的分组」', () => {
  const original = committedBase();
  const policy = committedBase();
  policy.rules[0].target = { kind: 'custom', id: 'gX' };
  assert.throws(() => S.candidate(policy, original, 'rules'), { message: MSG.groupsPage('引用的分组') });
});

test('停用引用例外：仅当目标组仍存在但被禁用时放行，删除仍阻断', () => {
  // 原文 g && (g.enabled || item.enabled === false)：引用停用
  // （enabled === false）只在目标组存在时豁免；组被删除则照常阻断。
  const original = committedBase();
  original.rules[0].enabled = false;
  original.apps[0].target = { kind: 'custom', id: 'g2' };
  original.apps[0].enabled = false;
  const policy = clone(original);
  policy.groups = [
    { id: 'g1', name: '启用组', enabled: true },
    { id: 'g2', name: '禁用组', enabled: false }
  ];
  const next = keepsInputs(() => S.candidate(policy, original, 'groups'), [policy, original]);
  const expected = clone(original);
  expected.groups = policy.groups;
  same(next, expected);
  // rules 页：停用引用指向已禁用组也放行。
  const original2 = committedBase();
  const policy2 = committedBase();
  policy2.rules[0].target = { kind: 'custom', id: 'g2' };
  policy2.rules[0].enabled = false;
  assert.doesNotThrow(() => S.candidate(policy2, original2, 'rules'));
  // 反向对照：停用引用指向被删除的组仍按原文阻断。
  const original3 = committedBase();
  original3.rules[0].enabled = false;
  const policy3 = clone(original3);
  policy3.groups = [{ id: 'g2', name: '禁用组', enabled: false }];
  assert.throws(() => S.candidate(policy3, original3, 'groups'), { message: MSG.rulesPage('规则一') });
});

test('未保存的组草稿不进入规则候选，也不阻断规则页提交', () => {
  const original = committedBase();
  const policy = committedBase();
  policy.groups = [{ id: 'g1', name: '草稿禁用', enabled: false }, { id: 'g2', name: '禁用组', enabled: false }];
  policy.rules[0].name = '规则一改';
  const next = keepsInputs(() => S.candidate(policy, original, 'rules'), [policy, original]);
  assert.deepEqual(next.groups, original.groups, '规则候选必须用已提交的组');
  assert.deepEqual(next.rules, policy.rules);
  assert.deepEqual(next.network, original.network);
});

test('rules 候选回填已提交 LAN，apps 页的 LAN 与策略草稿都不夹带', () => {
  const original = committedBase();
  const policy = committedBase();
  policy.rules[0].name = '规则一改';
  policy.apps[0] = { package: 'com.a', mode: 'reject', target: { kind: 'builtin', id: '内置a' } };
  policy.network = { ip_strategy: 'a', lan_packages: ['com.y'] };
  const next = S.candidate(policy, original, 'rules');
  const expected = clone(original);
  expected.rules = policy.rules;
  expected.apps = [
    { package: 'com.a', mode: 'reject', target: { kind: 'builtin', id: '内置a' }, lan: true },
    { package: 'com.b', mode: 'proxy', target: { kind: 'builtin', id: '内置a' } }
  ];
  same(next, expected);
  // LAN 清单变了只算 apps 页脏，不算 network 页脏。
  assert.equal(S.dirty(policy, original, 'apps'), true);
  assert.equal(S.dirty(policy, original, 'network'), false);
});

test('apps 候选只叠 LAN：记录形态与策略保持已提交值，被规则页删除的记录不回来也不带走', () => {
  const original = committedBase();
  const policy = committedBase();
  // 规则页草稿：com.a 改 reject 且去掉 lan、删除 com.b；apps 页草稿：
  // 独立 LAN 清单换人；概览页草稿：策略换 z。
  policy.apps = [{ package: 'com.a', mode: 'reject', target: { kind: 'builtin', id: '内置a' } }];
  policy.network = { ip_strategy: 'z', lan_packages: ['com.y'] };
  const next = S.candidate(policy, original, 'apps');
  const expected = clone(original);
  expected.apps = [
    { package: 'com.a', mode: 'proxy', target: { kind: 'builtin', id: '内置a' } },
    { package: 'com.b', mode: 'proxy', target: { kind: 'builtin', id: '内置a' } }
  ];
  expected.network = { ip_strategy: 'a', lan_packages: ['com.y'] };
  same(next, expected);
  assert.deepEqual(next.rules, original.rules, '规则草稿不进 apps 候选');
});

test('rules 页删除记录算 rules 脏不算 apps 脏，LAN 标记变化只算 apps 脏', () => {
  const original = committedBase();
  const deleted = committedBase();
  deleted.apps = [deleted.apps[0]];
  assert.equal(S.dirty(deleted, original, 'rules'), true);
  assert.equal(S.dirty(deleted, original, 'apps'), false);
  const lanFlag = committedBase();
  delete lanFlag.apps[0].lan;
  assert.equal(S.dirty(lanFlag, original, 'apps'), true);
  assert.equal(S.dirty(lanFlag, original, 'rules'), false);
});

test('network 候选：清除继承只删策略字段，已提交 LAN 与已删 network 均按原文处理', () => {
  const original = committedBase();
  const cleared = committedBase();
  delete cleared.network;
  const next = keepsInputs(() => S.candidate(cleared, original, 'network'), [cleared, original]);
  const expected = clone(original);
  expected.network = { lan_packages: ['com.x'] };
  same(next, expected);
  assert.equal(S.dirty(cleared, original, 'network'), true);

  const bare = committedBase();
  bare.network = { ip_strategy: 'a' };
  const cleared2 = clone(bare);
  delete cleared2.network;
  const next2 = S.candidate(cleared2, bare, 'network');
  assert.equal('network' in next2, false, '无策略且无已提交 LAN 时整个 network 删除');

  const strategyOnly = committedBase();
  strategyOnly.network = { ip_strategy: 'z' };
  same(S.candidate(strategyOnly, original, 'network').network,
    { ip_strategy: 'z', lan_packages: ['com.x'] });
});

test('committed.rules 提交后其他页草稿仍 dirty，LAN 草稿继续叠在已保存记录上', () => {
  const original = committedBase();
  const policy = fullDraft();
  const saved = S.candidate(policy, original, 'rules');
  const next = keepsInputs(() => S.committed(policy, 'rules', saved), [policy, saved]);
  assert.notEqual(next, policy);
  const fresh = clone(saved);
  assert.equal(S.dirty(next, fresh, 'rules'), false);
  assert.equal(S.dirty(next, fresh, 'network'), true, '未保存的策略草稿仍在');
  assert.equal(S.dirty(next, fresh, 'groups'), true, '未保存的组草稿仍在');
  assert.equal(S.dirty(next, fresh, 'apps'), true, '未保存的 LAN 草稿仍在');
  assert.deepEqual(next.rules, saved.rules);
  same(next.apps, [
    { package: 'com.a', mode: 'reject', target: { kind: 'builtin', id: '内置a' } },
    { package: 'com.b', mode: 'proxy', target: { kind: 'builtin', id: '内置a' } }
  ], '记录编辑已提交，LAN 按草稿（com.a 关）重标');
});

test('committed.network 只落策略，未保存 LAN 草稿原样留在新草稿上', () => {
  const original = committedBase();
  const policy = committedBase();
  policy.network = { ip_strategy: 'z', lan_packages: ['com.y'] };
  const saved = S.candidate(policy, original, 'network');
  same(saved.network, { ip_strategy: 'z', lan_packages: ['com.x'] });
  const next = S.committed(policy, 'network', saved);
  same(next.network, { ip_strategy: 'z', lan_packages: ['com.y'] });
  const fresh = clone(saved);
  assert.equal(S.dirty(next, fresh, 'network'), false);
  assert.equal(S.dirty(next, fresh, 'apps'), true);
});

test('committed.groups 连带回写 builtins，其余草稿原样保留', () => {
  const original = committedBase();
  const policy = fullDraft();
  const saved = S.candidate(policy, original, 'groups');
  const next = S.committed(policy, 'groups', saved);
  assert.deepEqual(next.groups, saved.groups);
  assert.deepEqual(next.builtins, saved.builtins);
  assert.equal(S.dirty(next, clone(saved), 'groups'), false);
  assert.equal(S.dirty(next, clone(saved), 'network'), true);
  assert.equal(S.dirty(next, clone(saved), 'enabled'), true);
  // 原文只回写 builtins/groups：记录草稿原样留在新草稿上，仍是 rules/
  // apps 页的未保存改动。
  assert.deepEqual(next.apps, policy.apps, '未保存的记录草稿原样保留');
  assert.equal(S.dirty(next, clone(saved), 'rules'), true);
  assert.equal(S.dirty(next, clone(saved), 'apps'), true);
});

test('committed.enabled 回写，committed.packages 按原文不回写', () => {
  const original = committedBase();
  const policy = fullDraft();
  const savedEnabled = S.candidate(policy, original, 'enabled');
  const nextEnabled = S.committed(policy, 'enabled', savedEnabled);
  assert.equal(nextEnabled.enabled, false);
  assert.equal(S.dirty(nextEnabled, clone(savedEnabled), 'enabled'), false);

  const savedPackages = S.candidate(policy, original, 'packages');
  const nextPackages = keepsInputs(() => S.committed(policy, 'packages', savedPackages), [policy, savedPackages]);
  assert.deepEqual(nextPackages.packages, policy.packages, 'packages 段沿用原文不回写，草稿原样保留');
});

test('三函数均为纯函数：任何场景都不改 policy/original/saved', () => {
  const original = committedBase();
  const policy = fullDraft();
  const saved = S.candidate(policy, original, 'rules');
  keepsInputs(() => S.dirty(policy, original, 'groups'), [policy, original]);
  keepsInputs(() => S.dirty(policy, original, 'network'), [policy, original]);
  keepsInputs(() => S.dirty(policy, original, 'apps'), [policy, original]);
  keepsInputs(() => S.dirty(policy, original, 'rules'), [policy, original]);
  keepsInputs(() => S.candidate(policy, original, 'groups'), [policy, original]);
  keepsInputs(() => S.candidate(policy, original, 'rules'), [policy, original]);
  keepsInputs(() => S.candidate(policy, original, 'apps'), [policy, original]);
  keepsInputs(() => S.candidate(policy, original, 'network'), [policy, original]);
  keepsInputs(() => S.committed(policy, 'rules', saved), [policy, saved]);
  keepsInputs(() => S.committed(policy, 'network', saved), [policy, saved]);
  keepsInputs(() => S.committed(policy, 'groups', saved), [policy, saved]);
});

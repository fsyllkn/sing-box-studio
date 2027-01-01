'use strict';
// app-network 的隔离单测：node:vm 注入假 window 加载冻结模块，用纯数据夹具
// 覆盖 studio.js 611-668 的判定语义——high/legacy override/模板/普通规则的四
// 段优先顺序、首个 direct/reject/未构建自定义不穿透、任意 legacy 记录（含
// follow）跳过模板、模板 null 与 direct 标签、内置 selector 与自定义组启
// 停、LAN 双存储合并与不负责接管、总开关关闭无 forced、无缓存的重复调用刷
// 新。每次 project 都套 keepsInputs 纯度哨兵，证明绝不修改输入。绝不触达真
// 实设备、网络或正式数据。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/app-network.js'), 'utf8');

const window = {};
vm.runInContext(SOURCE, vm.createContext({ window }));
const N = window.StudioAppNetwork;

// 纯度哨兵的快照：Map 按条目展开，其余走 JSON。
const snap = v => v instanceof Map ? JSON.stringify([...v.entries()]) : JSON.stringify(v);
// 每次判定都先快照三个输入，执行后逐一比较，任何一处被改即失败。
function proj(policy, catalog, templateIndex, pkg) {
  const inputs = [policy, catalog, templateIndex];
  const before = inputs.map(snap);
  const r = N.project(policy, catalog, templateIndex, pkg);
  inputs.forEach((input, i) => assert.equal(snap(input), before[i], '第 ' + i + ' 个输入被修改'));
  return r;
}
function is(result, expected) {
  assert.equal(result.mode, expected.mode, 'mode');
  assert.equal(result.forced, expected.forced, 'forced');
  assert.equal(result.lan, expected.lan, 'lan');
  assert.equal(result.lanAllowed, expected.lanAllowed, 'lanAllowed');
}

// 与 studio.js 一致的最小策略骨架：仅 enabled/rules/apps/groups，network 与
// catalog/templateIndex 按用例叠加。
function base() {
  return { enabled: true, rules: [], apps: [], groups: [] };
}
const rule = (priority, target, values = ['com.a'], enabled = true) =>
  ({ name: priority + ' 规则', priority, enabled, type: 'package_name', values, target });
const cat = (...groups) => ({ groups });

test('冻结的 StudioAppNetwork 仅暴露 project，重复加载保留首个实例', () => {
  assert.ok(Object.isFrozen(N));
  assert.deepEqual(Object.keys(N), ['project']);
  assert.equal(typeof N.project, 'function');
  vm.runInContext(SOURCE, vm.createContext({ window }));
  assert.equal(window.StudioAppNetwork, N);
});

test('四段优先顺序：high 规则 → legacy override → 模板 → 普通规则', () => {
  const catalog = cat(
    { tag: '高优先代理', type: 'selector' },
    { tag: '旧版代理', type: 'selector' },
    { tag: '模板代理', type: 'selector' },
    { tag: '普通直连', type: 'direct' }
  );
  const high = rule('high', { kind: 'builtin', tag: '高优先代理' });
  const normal = rule('normal', { kind: 'builtin', tag: '普通直连' });
  const overrideApp = { package: 'com.a', mode: 'override', target: { kind: 'builtin', tag: '旧版代理' } };
  const template = new Map([['com.a', '模板代理']]);

  // 四层全在：high 胜出，普通规则的 direct 不再被看到。
  let p = base(); p.rules = [high, normal]; p.apps = [overrideApp];
  is(proj(p, catalog, template, 'com.a'), { mode: 'override', forced: true, lan: false, lanAllowed: true });

  // 去掉 high：legacy override 胜出，模板不生效。
  p = base(); p.rules = [normal]; p.apps = [overrideApp];
  is(proj(p, catalog, template, 'com.a'), { mode: 'override', forced: true, lan: false, lanAllowed: true });

  // 去掉 override 记录：模板胜出，普通规则的 direct 不生效。
  p = base(); p.rules = [normal];
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: true, lan: false, lanAllowed: true });

  // 去掉模板：普通规则的 direct 才生效并禁止 LAN。
  is(proj(p, catalog, null, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: false });
});

test('首个 direct、reject 与未构建自定义命中不穿透到后续选择器', () => {
  const catalog = cat(
    { tag: '高优直连', type: 'direct' },
    { tag: '普通代理', type: 'selector' }
  );
  const later = rule('normal', { kind: 'builtin', tag: '普通代理' });
  const template = new Map([['com.a', '模板代理']]);

  // high reject 抢占普通规则与模板：forced false 且禁止 LAN。
  let p = base(); p.rules = [rule('high', { kind: 'reject' }), later];
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: false });

  // high direct 同样抢占。
  p = base(); p.rules = [rule('high', { kind: 'builtin', tag: '高优直连' }), later];
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: false });

  // high 指向禁用自定义组：未构建不标记 forced，但也不穿透，lanAllowed 仍允许。
  p = base(); p.groups = [{ id: 'g1', name: '禁用组', enabled: false }];
  p.rules = [rule('high', { kind: 'custom', id: 'g1' }), later];
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: true });

  // legacy override 的 reject 也抢占模板选择器。
  p = base(); p.apps = [{ package: 'com.a', mode: 'override', target: { kind: 'reject' } }];
  is(proj(p, catalog, template, 'com.a'), { mode: 'override', forced: false, lan: false, lanAllowed: false });
});

test('任意 legacy 记录（含 follow）都跳过模板', () => {
  const catalog = cat(
    { tag: '模板直连', type: 'direct' },
    { tag: '普通代理', type: 'selector' }
  );
  const template = new Map([['com.b', '模板直连'], ['com.c', '模板直连']]);

  // follow 记录：模板 direct 被跳过，out 未命中，LAN 仍允许。
  let p = base();
  p.apps = [{ package: 'com.b', mode: 'follow', target: { kind: 'builtin', tag: '任意' } }];
  is(proj(p, catalog, template, 'com.b'), { mode: 'follow', forced: false, lan: false, lanAllowed: true });

  // follow 记录同样阻断模板，但普通规则仍可命中。
  p = base();
  p.apps = [{ package: 'com.c', mode: 'follow', target: { kind: 'builtin', tag: '任意' } }];
  p.rules = [rule('normal', { kind: 'builtin', tag: '普通代理' }, ['com.c'])];
  is(proj(p, catalog, template, 'com.c'), { mode: 'follow', forced: true, lan: false, lanAllowed: true });
});

test('模板命中 null（reject）与 direct 标签同样生效', () => {
  const catalog = cat(
    { tag: '模板直连', type: 'direct' },
    { tag: '模板代理', type: 'selector' }
  );
  const template = new Map([['com.reject', null], ['com.direct', '模板直连'], ['com.proxy', '模板代理']]);
  const p = base();
  is(proj(p, catalog, template, 'com.reject'), { mode: undefined, forced: false, lan: false, lanAllowed: false });
  is(proj(p, catalog, template, 'com.direct'), { mode: undefined, forced: false, lan: false, lanAllowed: false });
  is(proj(p, catalog, template, 'com.proxy'), { mode: undefined, forced: true, lan: false, lanAllowed: true });
});

test('内置 selector 与自定义组启停决定 forced', () => {
  const catalog = cat(
    { tag: '内置选择器', type: 'selector' },
    { tag: '内置直连', type: 'direct' }
  );
  // 内置 selector 命中即 forced，策略里无需同名组。
  let p = base();
  p.rules = [rule('high', { kind: 'builtin', tag: '内置选择器' })];
  is(proj(p, catalog, null, 'com.a'), { mode: undefined, forced: true, lan: false, lanAllowed: true });

  // 启用自定义组按组名 forced。
  p = base();
  p.groups = [{ id: 'g1', name: '自定义组', enabled: true }];
  p.rules = [rule('high', { kind: 'custom', id: 'g1' })];
  is(proj(p, catalog, null, 'com.a'), { mode: undefined, forced: true, lan: false, lanAllowed: true });

  // 禁用自定义组：不 forced 也不穿透（lanAllowed 仍 true）。
  p = base();
  p.groups = [{ id: 'g1', name: '自定义组', enabled: false }];
  p.rules = [rule('high', { kind: 'custom', id: 'g1' })];
  is(proj(p, catalog, null, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: true });

  // 内置 direct：forced false 且禁止 LAN。
  p = base();
  p.rules = [rule('high', { kind: 'builtin', tag: '内置直连' })];
  is(proj(p, catalog, null, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: false });

  // 禁用规则不参与命中，即使指向内置 selector。
  p = base();
  p.rules = [rule('high', { kind: 'builtin', tag: '内置选择器' }, ['com.a'], false)];
  is(proj(p, catalog, null, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: true });
});

test('LAN 双存储合并：legacy lan 标记与 network.lan_packages', () => {
  const catalog = cat({ tag: '代理', type: 'selector' });
  const target = { kind: 'builtin', tag: '代理' };

  // 两处都没有 → lan false。
  let p = base(); p.rules = [rule('normal', target)];
  is(proj(p, catalog, null, 'com.a'), { mode: undefined, forced: true, lan: false, lanAllowed: true });

  // legacy 记录带 lan 标记 → lan true。
  p = base(); p.rules = [rule('normal', target)];
  p.apps = [{ package: 'com.a', mode: 'override', target, lan: true }];
  is(proj(p, catalog, null, 'com.a'), { mode: 'override', forced: true, lan: true, lanAllowed: true });

  // 独立清单命中（记录不带标记）→ lan true。
  p = base(); p.rules = [rule('normal', target)];
  p.apps = [{ package: 'com.a', mode: 'override', target }];
  p.network = { ip_strategy: 'a', lan_packages: ['com.b', 'com.a'] };
  is(proj(p, catalog, null, 'com.a'), { mode: 'override', forced: true, lan: true, lanAllowed: true });

  // network 只有策略、两处都无标记 → lan false。
  p = base(); p.rules = [rule('normal', target)];
  p.apps = [{ package: 'com.a', mode: 'override', target }];
  p.network = { ip_strategy: 'a' };
  is(proj(p, catalog, null, 'com.a'), { mode: 'override', forced: true, lan: false, lanAllowed: true });

  // 独立清单单独命中且无任何记录：mode 未定义但 lan true——是否已接管不归
  // 本文件。
  p = base(); p.network = { lan_packages: ['com.z'] };
  is(proj(p, catalog, null, 'com.z'), { mode: undefined, forced: false, lan: true, lanAllowed: true });
});

test('总开关关闭：无 forced，其余字段照常', () => {
  const catalog = cat({ tag: '代理', type: 'selector' });
  const p = base();
  p.rules = [rule('high', { kind: 'builtin', tag: '代理' })];
  p.apps = [{ package: 'com.a', mode: 'override', target: { kind: 'builtin', tag: '代理' }, lan: true }];
  p.enabled = false;
  is(proj(p, catalog, null, 'com.a'), { mode: 'override', forced: false, lan: true, lanAllowed: true });
});

test('无缓存：同一输入对象变更后重复调用立即刷新', () => {
  const catalog = cat({ tag: '代理', type: 'selector' }, { tag: '直连', type: 'direct' });
  const p = base();
  const template = new Map();
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: true });

  // 规则加入后刷新为 forced。
  p.rules = [rule('normal', { kind: 'builtin', tag: '代理' })];
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: true, lan: false, lanAllowed: true });

  // 模板条目加入后抢占普通规则刷新为 direct。
  template.set('com.a', '直连');
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: false, lan: false, lanAllowed: false });

  // LAN 草稿落库后刷新为 true。
  (p.network ||= {}).lan_packages = ['com.a'];
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: false, lan: true, lanAllowed: false });

  // catalog 追加同名 selector 后 forced 刷新为 true（direct 仍禁止 LAN）。
  catalog.groups.push({ tag: '直连', type: 'selector' });
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: true, lan: true, lanAllowed: false });

  // 总开关关闭后 forced 再次刷新为 false。
  p.enabled = false;
  is(proj(p, catalog, template, 'com.a'), { mode: undefined, forced: false, lan: true, lanAllowed: true });
});

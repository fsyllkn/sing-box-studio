'use strict';
// home-routes 的隔离单测：node:vm 注入假 window 加载冻结模块，用纯数据
// 夹具覆盖——validate 全字段矩阵（v2 schema 字段与 home.js 原文固定中文
// 文案、停用空网段草稿跳过）、diff 三分组与无变化/纯重排/同名配对、
// references 的普通/生成/停用路由与目录过滤、normalize 的行拆分默认值
// 与幂等，以及冻结暴露面、重复加载保留首个实例和所有函数不改入参。
// 绝不触达真实设备、网络或正式数据。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/home-routes.js'), 'utf8');

const window = {};
const context = vm.createContext({ window });
vm.runInContext(SOURCE, context);
const H = window.StudioHomeRoutes;

// 模块在 vm 领域内新建对象，bun 的 deepStrictEqual 会因原型跨 realm 而
// 失败：双侧都 mirror 回本 realm 再比较。
const clone = value => JSON.parse(JSON.stringify(value));
const same = (actual, expected) => assert.deepEqual(clone(actual), clone(expected));
const snap = value => JSON.stringify(value);

// 纯度哨兵：执行 call 前后逐一快照比较 inputs，任何一处被改即失败。
function keepsInputs(call, inputs) {
  const before = inputs.map(snap);
  const result = call();
  inputs.forEach((input, i) => assert.equal(snap(input), before[i], '第 ' + i + ' 个输入被修改'));
  return result;
}

// 合法的启用普通路由；v2 schema 字段：name/enabled/outbound/ip_cidr/
// direct_wifi_ssid（生成路由另带 sources/node_include，无其他字段）。
const base = () => ({ name: '家', enabled: true, outbound: '组A', ip_cidr: ['10.0.0.0/24'], direct_wifi_ssid: [] });

test('冻结的 StudioHomeRoutes 仅暴露 diff/normalize/references/validate', () => {
  assert.ok(Object.isFrozen(H));
  assert.deepEqual(Object.keys(H).sort(), ['diff', 'normalize', 'references', 'validate']);
  ['diff', 'normalize', 'references', 'validate'].forEach(k => assert.equal(typeof H[k], 'function'));
});

test('重复加载保留首个实例，不覆盖、不重复注册', () => {
  const first = window.StudioHomeRoutes;
  vm.runInContext(SOURCE, context);
  assert.equal(window.StudioHomeRoutes, first);
  // 全新 window 仍能正常注册并冻结。
  const window2 = {};
  vm.runInContext(SOURCE, vm.createContext({ window: window2 }));
  assert.notEqual(window2.StudioHomeRoutes, first);
  assert.ok(Object.isFrozen(window2.StudioHomeRoutes));
  assert.deepEqual(Object.keys(window2.StudioHomeRoutes).sort(), ['diff', 'normalize', 'references', 'validate']);
});

test('validate：合法路由返回空数组且不改入参', () => {
  const route = base();
  const outbounds = ['组A', '组B'];
  same(keepsInputs(() => H.validate(route, outbounds), [route, outbounds]), []);
  const disabled = { ...base(), enabled: false };
  same(H.validate(disabled, outbounds), []);
  // 生成路由（sources 非空）合成出站不在目录里也不算失效。
  const generated = { ...base(), outbound: 'home-network', sources: ['s1'], node_include: 'n' };
  same(H.validate(generated, outbounds), []);
});

test('validate 名称矩阵：空白、超 80 字、非字符串与 null 路由', () => {
  const bad = ['', '   ', 'a'.repeat(81), 5];
  for (const name of bad) same(H.validate({ ...base(), name }), ['请填写 1–80 字的名称']);
  same(H.validate({ ...base(), name: 'a'.repeat(80) }), []);
  same(H.validate(null), ['请填写 1–80 字的名称']);
});

test('validate 网段必填：启用空网段报错，停用空网段是草稿跳过', () => {
  same(H.validate({ ...base(), ip_cidr: [] }), ['请填写目标网段或关闭此路由']);
  same(H.validate({ ...base(), enabled: false, ip_cidr: [] }), []);
});

test('validate 无效网段矩阵：语法错误对停用路由同样报错', () => {
  const invalid = ['10.0.0.0', '10.0.0.256/24', '10.0.00.1/24', '10.0.0.0/33', '10.0.0.0/04',
    '10.0.0.0/24/6', 'abc/24', '10.0.0/24', 42];
  for (const cidr of invalid) {
    same(H.validate({ ...base(), ip_cidr: [cidr] }), ['无效 IPv4 网段：' + cidr],
      '应为无效：' + cidr);
    assert.ok(H.validate({ ...base(), enabled: false, ip_cidr: [cidr] })
      .includes('无效 IPv4 网段：' + cidr), '停用路由语法同样校验：' + cidr);
  }
  // 同一路由多个无效网段逐条报出。
  const two = H.validate({ ...base(), ip_cidr: ['10.0.0.0/33', 'abc/24'] });
  same(two, ['无效 IPv4 网段：10.0.0.0/33', '无效 IPv4 网段：abc/24']);
});

test('validate 网段重复：同网不同写法算重复，停用不查，覆盖不算错', () => {
  // 10.0.0.5/24 归一到 10.0.0.0/24 同一网络。
  same(H.validate({ ...base(), ip_cidr: ['10.0.0.0/24', '10.0.0.5/24'] }),
    ['网段重复：10.0.0.5/24']);
  // 重复仅对启用路由计数（home.js 的 if (!r.enabled) continue）。
  same(H.validate({ ...base(), enabled: false, ip_cidr: ['10.0.0.0/24', '10.0.0.5/24'] }), []);
  // 覆盖（/16 套 /24）在页面里只是提示，不是错误。
  same(H.validate({ ...base(), ip_cidr: ['10.0.0.0/16', '10.0.1.0/24'] }), []);
  // 不同的 /32 网段不算重复。
  same(H.validate({ ...base(), ip_cidr: ['10.0.0.1/32', '10.0.0.2/32'] }), []);
});

test('validate SSID 矩阵：UTF-8 字节限长与重复', () => {
  same(H.validate({ ...base(), direct_wifi_ssid: ['a'.repeat(32)] }), []);
  same(H.validate({ ...base(), direct_wifi_ssid: ['a'.repeat(33)] }), ['Wi-Fi 名称超过 32 字节']);
  same(H.validate({ ...base(), direct_wifi_ssid: ['家'.repeat(10)] }), []);
  same(H.validate({ ...base(), direct_wifi_ssid: ['家'.repeat(11)] }), ['Wi-Fi 名称超过 32 字节']);
  // 代理对每个 4 字节：8 个 emoji 恰 32 字节，9 个超限。
  same(H.validate({ ...base(), direct_wifi_ssid: ['😀'.repeat(8)] }), []);
  same(H.validate({ ...base(), direct_wifi_ssid: ['😀'.repeat(9)] }), ['Wi-Fi 名称超过 32 字节']);
  same(H.validate({ ...base(), direct_wifi_ssid: ['家', '家'] }), ['Wi-Fi 名称重复']);
  // 字节超限逐条报出，与重复同时存在时三条错误都报出。
  same(H.validate({ ...base(), direct_wifi_ssid: ['a'.repeat(33), 'a'.repeat(33)] }),
    ['Wi-Fi 名称超过 32 字节', 'Wi-Fi 名称超过 32 字节', 'Wi-Fi 名称重复']);
});

test('validate 数量上限：65 个网段或 33 个 Wi-Fi 报固定文案', () => {
  const cidrs = Array.from({ length: 65 }, (_, i) => `10.${i}.0.0/24`);
  same(H.validate({ ...base(), ip_cidr: cidrs }), ['每条最多 64 个网段、32 个 Wi-Fi']);
  const ssids = Array.from({ length: 33 }, (_, i) => 'w' + i);
  same(H.validate({ ...base(), direct_wifi_ssid: ssids }), ['每条最多 64 个网段、32 个 Wi-Fi']);
  same(H.validate({ ...base(), ip_cidr: cidrs.slice(0, 64), direct_wifi_ssid: ssids.slice(0, 32) }), []);
});

test('validate 出站引用：目录外报分组已失效，未传目录跳过', () => {
  const outbounds = ['组B'];
  same(H.validate(base(), outbounds), ['分组已失效，请重新选择或关闭']);
  same(H.validate(base(), ['组A', '组B']), []);
  // 未传目录不校验（home-enabled 门控归页面：总开关关闭时不传目录）。
  same(H.validate(base()), []);
  // 停用路由不校验目录。
  same(H.validate({ ...base(), enabled: false }, outbounds), []);
  // 真值 sources（含空数组）与页面 `!r.sources` 同判为生成路由，跳过
  // 目录检查（该形态过不了后端 schema，仅覆盖草稿防御性判定）。
  same(H.validate({ ...base(), sources: [] }, outbounds), []);
  same(H.validate({ ...base(), sources: 'all' }, outbounds), []);
});

test('diff：三分组新增/修改/删除与 unchanged', () => {
  const committed = [
    { name: '甲', enabled: true, outbound: '组A', ip_cidr: ['10.0.0.0/24'], direct_wifi_ssid: [] },
    { name: '乙', enabled: false, outbound: '组B', ip_cidr: [], direct_wifi_ssid: [] },
    { name: '丙', enabled: true, outbound: '组A', ip_cidr: ['192.168.1.0/24'], direct_wifi_ssid: [] }
  ];
  const current = [
    { name: '乙', enabled: true, outbound: '组B', ip_cidr: ['172.16.0.0/12'], direct_wifi_ssid: [] },
    clone(committed[2]),
    { name: '丁', enabled: true, outbound: '组C', ip_cidr: ['10.9.0.0/24'], direct_wifi_ssid: [] }
  ];
  const result = keepsInputs(() => H.diff(current, committed), [current, committed]);
  assert.equal(result.dirty, true);
  same(result.candidate.added, [current[2]]);
  same(result.candidate.modified, [current[0]]);
  same(result.candidate.removed, [committed[0]]);
  same(result.unchanged, [current[1]]);
});

test('diff：无变化 → dirty false、三分组为空、全部 unchanged', () => {
  const committed = [base(), { ...base(), name: '乙' }];
  const current = clone(committed);
  const result = keepsInputs(() => H.diff(current, committed), [current, committed]);
  assert.equal(result.dirty, false);
  same(result.candidate.added, []);
  same(result.candidate.modified, []);
  same(result.candidate.removed, []);
  same(result.unchanged, current);
});

test('diff：纯重排也算 dirty（优先级顺序），条目本身落在 unchanged', () => {
  const committed = [base(), { ...base(), name: '乙' }];
  const current = [clone(committed[1]), clone(committed[0])];
  const result = H.diff(current, committed);
  assert.equal(result.dirty, true);
  same(result.candidate.added, []);
  same(result.candidate.modified, []);
  same(result.candidate.removed, []);
  assert.equal(result.unchanged.length, 2);
});

test('diff：同名多 occurrence 按出现顺序配对，非字符串 name 按空名配对', () => {
  const committed = [
    { name: '新路由', enabled: false, outbound: 'direct', ip_cidr: [], direct_wifi_ssid: [] },
    { name: '新路由', enabled: false, outbound: 'direct', ip_cidr: [], direct_wifi_ssid: [] }
  ];
  const current = [
    { name: '新路由', enabled: true, outbound: 'direct', ip_cidr: [], direct_wifi_ssid: [] },
    clone(committed[1])
  ];
  const result = H.diff(current, committed);
  assert.equal(result.dirty, true);
  same(result.candidate.modified, [current[0]]);
  same(result.candidate.removed, []);
  same(result.candidate.added, []);
  same(result.unchanged, [current[1]]);
  // 非字符串 name 与空名路由互相配对。
  const odd = H.diff([{ name: '', enabled: true, outbound: 'direct', ip_cidr: [], direct_wifi_ssid: [] }],
    [{ enabled: false, outbound: 'direct', ip_cidr: [], direct_wifi_ssid: [] }]);
  assert.equal(odd.candidate.modified.length, 1);
  same(odd.candidate.added, []);
  same(odd.candidate.removed, []);
});

test('references：启用的普通路由引用其分组出站，停用路由无引用', () => {
  const route = base();
  same(keepsInputs(() => H.references(route), [route]), ['组A']);
  same(H.references({ ...base(), enabled: false }), []);
  same(H.references(null), []);
  // 非字符串/空 outbound 不构成引用。
  same(H.references({ ...base(), outbound: '' }), []);
});

test('references：生成路由引用来源 tag 去重，合成出站不返回', () => {
  const generated = { ...base(), outbound: 'home-network', sources: ['s2', 's1', 's2', '', 5], node_include: 'n' };
  same(keepsInputs(() => H.references(generated), [generated]), ['s2', 's1']);
  same(H.references(generated, ['组A', 's1']), ['s1']);
});

test('references：提供目录时仅保留仍在目录中的引用', () => {
  same(H.references(base(), ['组A', '组B']), ['组A']);
  same(H.references(base(), ['组B']), []);
});

test('normalize：行拆分语义、空行丢弃、不 trim、不去重', () => {
  const messy = {
    name: '  家  ', enabled: true, outbound: '组A',
    ip_cidr: ['10.0.0.0/24\n\n10.0.1.0/24', ' ', 'invalid', 42],
    direct_wifi_ssid: ['a\r\nb', 'a'], sources: [], node_include: 'n'
  };
  const result = keepsInputs(() => H.normalize(messy), [messy]);
  same(result, {
    name: '  家  ', enabled: true, outbound: '组A',
    ip_cidr: ['10.0.0.0/24', '10.0.1.0/24', ' ', 'invalid'],
    direct_wifi_ssid: ['a', 'b', 'a']
  });
  // 空 sources 数组按普通路由处理：sources 与 node_include 一并删除。
  assert.equal('sources' in result, false);
  assert.equal('node_include' in result, false);
});

test('normalize：默认值兜底与生成路由字段保留', () => {
  same(H.normalize({}), {
    name: '未命名路由', enabled: false, outbound: 'direct',
    ip_cidr: [], direct_wifi_ssid: []
  });
  const generated = { name: '生成', enabled: 1, outbound: '', sources: ['s1', 's1', '', 7], node_include: 'n' };
  same(H.normalize(generated), {
    name: '生成', enabled: false, outbound: 'direct',
    ip_cidr: [], direct_wifi_ssid: [], sources: ['s1'], node_include: 'n'
  });
  // sources 保留但 node_include 非字符串时不臆造默认值。
  const bare = H.normalize({ sources: ['s1'] });
  assert.equal('node_include' in bare, false);
});

test('normalize：幂等，normalize(normalize(r)) 与一次归一深相等', () => {
  const messy = {
    name: '  家  ', enabled: true, outbound: '组A',
    ip_cidr: ['10.0.0.0/24\r\n\r\n10.0.1.0/24', '10.0.2.0/24'],
    direct_wifi_ssid: ['a\nb', 'a', ' '],
    sources: ['s1', 's1'], node_include: 'n'
  };
  const once = H.normalize(messy);
  same(H.normalize(once), once);
  same(H.normalize(H.normalize({})), H.normalize({}));
});

'use strict';
// node-filter 的隔离单测（R17i 返工 1 修正语义）：node:vm 注入不含任何
// DOM 全局的假 window 加载冻结模块，覆盖三例复现（"^(HK|JP)-" 锚定、
// "香港|" 空项不放大、"HK | JP" 顶层竖线清理）、空查询与非字符串查询
// 始终 true、普通关键词的大小写不敏感与 emoji UTF-16 逐代码单元匹配、
// 完整 'iu' 正则路径的锚定语义、转义竖线与转义反斜杠、字符类内竖线、
// 嵌套分组与分组内空白不清理、构造失败按顶层候选独立降级（非法项退
// 字面量、其余有效项仍生效）、512 UTF-16 单元长度上限、缓存以 query
// 原文为键的命中与 200 条 LRU 上限、冻结与暴露面、重复加载保留首个
// 实例、match 不依赖 DOM 与 window 状态也不改写输入。绝不触达真实
// 设备、网络或模块路径。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/node-filter.js'), 'utf8');

// 假 window：刻意不含 document 等任何 DOM 全局，模块与 match 都不得依赖。
// 每次调用都是全新闭包，缓存互不干扰。
function load() {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  return window;
}

const S = load().StudioNodeFilter;
const compile = S.compile;

test('空查询与非字符串查询返回始终 true 的匹配器', () => {
  for (const blank of ['', '   ', ' \t\r\n ']) {
    const match = compile(blank);
    assert.equal(match('HK-01'), true);
    assert.equal(match(''), true);
    assert.equal(match('🚀 东京'), true);
  }
  assert.equal(compile(undefined)('HK-01'), true);
  assert.equal(compile(null)('x'), true);
  assert.equal(compile(123)('x'), true);
});

test('普通关键词：大小写不敏感的字面量子串匹配', () => {
  const match = compile('HK');
  assert.equal(match('HK-01'), true);
  assert.equal(match('日本 hk 02'), true);
  assert.equal(match('JP-02'), false);
  assert.equal(match(''), false);
  assert.equal(compile('tokyo')('TOKYO IEPL 01'), true);
  assert.equal(compile('TOKYO')('tokyo 01'), true);
  assert.equal(compile('东京')('东京 IEPL 01'), true);
  assert.equal(compile('东京')('大阪 IEPL 01'), false);
  // 非字符串 name 一律不命中
  assert.equal(compile('hk')(undefined), false);
  assert.equal(compile('hk')(123), false);
  assert.equal(compile('hk')(null), false);
});

test('复现 2：竖线空项丢弃，"香港|" 不误匹配其他地区', () => {
  const match = compile('香港|');
  assert.equal(match('香港 IEPL 01'), true);
  assert.equal(match('东京 01'), false);
  assert.equal(match(''), false);
  // 首尾连续分隔同样只留有效项
  assert.equal(compile('|HK')('HK-01'), true);
  assert.equal(compile('||HK||')('HK-01'), true);
  assert.equal(compile('||HK||')('JP-01'), false);
  const both = compile('香港||东京');
  assert.equal(both('香港 01'), true);
  assert.equal(both('东京 02'), true);
  assert.equal(both('新加坡'), false);
  // 全空候选项视为空查询：全部显示
  const all = compile('|||');
  assert.equal(all('东京 01'), true);
  assert.equal(all(''), true);
});

test('复现 3："HK | JP" 顶层竖线两侧空白被清理后按字面量匹配', () => {
  const match = compile('HK | JP');
  assert.equal(match('HK-1'), true);
  assert.equal(match('jp-02'), true);
  assert.equal(match('US-01'), false);
  const padded = compile('  hk | jp  ');
  assert.equal(padded('HK-01'), true);
  assert.equal(padded('SG-01'), false);
});

test('复现 1 与锚定：完整表达式构造 iu 正则，不做字面量先行命中', () => {
  const group = compile('^(HK|JP)-');
  assert.equal(group('HK-01'), true);
  assert.equal(group('JP-02'), true);
  assert.equal(group('SG-01'), false);
  assert.equal(group('HK 01'), false);
  assert.equal(group('东京'), false);
  const anchor = compile('^HK|JP$');
  assert.equal(anchor('HK-01'), true);   // /^HK/iu 命中
  assert.equal(anchor('SG JP'), true);   // /JP$/iu 命中
  assert.equal(anchor('JP-01'), false);
  assert.equal(anchor('SGP'), false);
  assert.equal(anchor('XHK 01'), false);
  // 锚定不被字面量绕过：HK$ 只命中以 HK 结尾的名字
  const tail = compile('HK$');
  assert.equal(tail('SG HK'), true);
  assert.equal(tail('HK-01'), false);
  // 顶层竖线两侧空白清理后再构造完整正则
  const spaced = compile('^HK | JP$');
  assert.equal(spaced('HK-01'), true);
  assert.equal(spaced('SG JP'), true);
  assert.equal(spaced('JP-01'), false);
});

test('转义竖线与转义反斜杠：不分割、不清理', () => {
  const pipe = compile('HK\\|JP');   // 字面量竖线，非分隔符
  assert.equal(pipe('HK|JP'), true);
  assert.equal(pipe('HKxJP'), false);
  assert.equal(pipe('HK'), false);
  assert.equal(pipe('JP'), false);
  const backslash = compile('\\\\|HK');  // \\ 是转义反斜杠，其后竖线是顶层分隔
  assert.equal(backslash('HK-01'), true);
  assert.equal(backslash('a\\b'), true);
  assert.equal(backslash('JP'), false);
});

test('字符类内的竖线不分割：按类语义匹配', () => {
  const klass = compile('[HK|JP]');
  assert.equal(klass('A|B'), true);   // 类内 | 是字面竖线字符
  assert.equal(klass('HK-01'), true);
  assert.equal(klass('AB'), false);
  assert.equal(klass('东京'), false);
});

test('嵌套分组：竖线留在组内，空白不清理', () => {
  const nested = compile('^((HK|JP)|SG)-');
  assert.equal(nested('HK-01'), true);
  assert.equal(nested('JP-02'), true);
  assert.equal(nested('SG-03'), true);
  assert.equal(nested('US-04'), false);
  assert.equal(nested('HK 01'), false);
  // 组内竖线两侧的空白属于表达式的一部分，顶层清理绝不触碰
  const inner = compile('^(HK | JP)-');
  assert.equal(inner('HK -01'), true);
  assert.equal(inner('HK-01'), false);
});

test('无效正则仅该项退字面量，其余有效项仍生效', () => {
  const open = compile('[');
  assert.equal(open('[ssr] 01'), true);
  assert.equal(open('ssr 01'), false);
  assert.equal(compile('(')('f(a) 01'), true);
  assert.equal(compile('(')('fa 01'), false);
  // a{2,1} 在 'iu' 与 'i' 下都抛错，只保留字面量匹配
  const quant = compile('a{2,1}');
  assert.equal(quant('xa{2,1}y'), true);
  assert.equal(quant('aay'), false);
  // 混合：x[a] 有效走正则，( 非法退字面量
  const mixed = compile('x[a]|(');
  assert.equal(mixed('xa'), true);
  assert.equal(mixed('f(a)'), true);
  assert.equal(mixed('zz'), false);
  assert.equal(mixed('HK'), false);
  // 未闭合字符类吞掉竖线：整项退字面量，不做分割
  const swallaw = compile('[|HK');
  assert.equal(swallaw('x[|HKy'), true);
  assert.equal(swallaw('HK-01'), false);
});

test('emoji：普通关键词路径按 UTF-16 逐代码单元匹配', () => {
  const plain = compile('🚀|🇯🇵');
  assert.equal(plain('🚀 HK 01'), true);
  assert.equal(plain('日本 🇯🇵 IEPL 01'), true);
  assert.equal(plain('HK 01'), false);
  assert.equal(compile('🇯🇵')('日本 🇯🇵 IEPL 01'), true);
  assert.equal(compile('🇯🇵')('日本 IEPL 01'), false);
  // 孤立代理对（🚀 的前半个代码单元）按字面量也能命中完整 emoji
  const half = compile('\uD83D');
  assert.equal(half('🚀 HK 01'), true);
  assert.equal(half('HK 01'), false);
  assert.equal(half('x\uD83Dy'), true);
  // 反斜杠形式 \uD83D 属正则路径：码点语义，不匹配完整 emoji 的前半单元
  const escaped = compile('\\uD83D');
  assert.equal(escaped('x\uD83Dy'), true);
  assert.equal(escaped('🚀'), false);
});

test('长度上限：512 单元仍走正则，超长仅整段字面量且不截断', () => {
  // 恰好 512 个 UTF-16 单元：点号通配生效
  const edge = compile('.' + 'a'.repeat(511));
  assert.equal(edge('a'.repeat(512)), true);
  assert.equal(edge('b' + 'a'.repeat(511)), true);
  assert.equal(edge('a'.repeat(511)), false);
  // 513 单元：不构造正则，^ 与 $ 只按字面量匹配且不截断
  const over = compile('^' + 'a'.repeat(511) + '$');
  assert.equal(over('^' + 'a'.repeat(511) + '$'), true);
  assert.equal(over('a'.repeat(511)), false);
  // 超长后竖线也不再分隔
  const piped = compile('a'.repeat(513) + '|HK');
  assert.equal(piped('HK-01'), false);
  assert.equal(piped('a'.repeat(513) + '|HK'), true);
  // 超长普通关键词仍可整段子串命中
  const long = compile('a'.repeat(600));
  assert.equal(long('x' + 'a'.repeat(600) + 'y'), true);
  assert.equal(long('a'.repeat(599)), false);
});

test('缓存：以 query 原文为键命中同一函数，避免逐节点编译', () => {
  const a = compile('HK');
  assert.equal(compile('HK'), a);
  const spaced = compile('  HK  ');
  assert.equal(compile('  HK  '), spaced);
  assert.notEqual(spaced, a);          // 原文不同即不同缓存条目
  assert.equal(spaced('hk-01'), true); // 行为仍一致（首尾空白已去除）
  assert.equal(compile('HK'), a);      // 其他编译不破坏既有缓存
  for (let i = 0; i < 100; i++) a('HK-01');  // 无 g 标志，match 无内部状态
  assert.equal(a('HK-01'), true);
});

test('缓存上限 200 条：LRU 淘汰最旧条目', () => {
  const fresh = load().StudioNodeFilter.compile;  // 独立闭包的干净缓存
  const keep = [];
  for (let i = 0; i < 200; i++) keep.push(fresh('q' + i));
  assert.equal(fresh('q199'), keep[199]);  // 命中并刷新
  assert.equal(fresh('q1'), keep[1]);     // 命中并刷新，q0 成为最旧
  const extra = fresh('extra');            // 第 201 条，淘汰最旧的 q0
  assert.equal(fresh('extra'), extra);
  assert.equal(fresh('q1'), keep[1]);     // 近期条目仍在
  assert.equal(fresh('q199'), keep[199]);
  assert.notEqual(fresh('q0'), keep[0]);   // 最旧条目被淘汰后重新编译
  assert.equal(fresh('q0')('x q0 y'), true); // 重新编译的匹配器行为不变
});

test('冻结与暴露面', () => {
  assert.equal(Object.isFrozen(S), true);
  assert.deepEqual(Object.getOwnPropertyNames(S), ['compile']);
  assert.equal(typeof S.compile, 'function');
  assert.throws(() => { S.compile = null; }, TypeError);
  assert.throws(() => { S.other = 1; }, TypeError);
  assert.equal(typeof S.compile(''), 'function');  // compile 返回裸函数
  assert.equal(typeof S.compile('')('x'), 'boolean');
});

test('重复加载保留首个实例，已存在时绝不覆盖', () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  const first = window.StudioNodeFilter;
  assert.equal(typeof first.compile, 'function');
  vm.runInContext(SOURCE, vm.createContext({ window }));
  assert.equal(window.StudioNodeFilter, first);
  const marked = { marker: true };
  const window2 = { StudioNodeFilter: marked };
  vm.runInContext(SOURCE, vm.createContext({ window: window2 }));
  assert.equal(window2.StudioNodeFilter, marked);
});

test('match 不依赖 DOM 与 window 状态，也不改写输入', () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  const match = window.StudioNodeFilter.compile('HK|🚀');
  const name = '🚀 HK 01';
  assert.equal(match(name), true);
  assert.equal(match('JP 01'), false);
  assert.equal(name, '🚀 HK 01');          // 输入不被改写（防御性复核）
  const query = '  hk | jp  ';
  compile(query);
  assert.equal(query, '  hk | jp  ');
  assert.equal(compile(query)('JP-02'), true);
  window.StudioNodeFilter = undefined;     // 抹掉挂载点，匹配器仍可用
  assert.equal(match('🚀 HK 01'), true);
  for (let i = 0; i < 1000; i++) match('🚀 HK 01');
  assert.equal(match('🚀 HK 01'), true);
  assert.equal(match('JP 01'), false);
});

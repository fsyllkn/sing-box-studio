'use strict';
// group-sources 的隔离单测：node:vm 注入假 window 加载经典脚本 IIFE，
// 覆盖停用判定（!enabled/含斜杠/重名）、中文 emoji 与 __proto__ 名字、
// 'all'/数组/空/null/undefined 来源、再次调用刷新新增来源、显式选择不
// 扩张、不改入参、不缓存、仅输出 {tag,disabled,checked}，并与
// webroot/studio.js 的旧算法逐例对照。绝不触达真实设备或网络。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/group-sources.js'), 'utf8');
const LEAK = 'https://secret.example/leak?token=xyz';

function load() {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  return window.StudioGroupSources;
}

// Bun 的 deepStrictEqual 对 vm 跨 realm 创建的对象按引用比较，先把模块
// 输出投影为测试 realm 的普通对象再比较。
function plain(out) {
  return Array.from(out, o => ({ tag: o.tag, disabled: o.disabled, checked: o.checked }));
}

// 旧算法：webroot/studio.js groupEditor 原 274-278 行的逐项 filter 实现，
// 供逐例对照（仅用于 sources 为 'all'/数组/undefined 的合法输入）。
function legacyOptions(providers, sources) {
  const g = { sources: sources };
  const out = [];
  for (const p of providers) {
    const disabled = !p.enabled || p.tag.includes('/') ||
      providers.filter(q => q.tag === p.tag).length !== 1;
    const checked = !disabled && (g?.sources === 'all' || !!g?.sources?.includes(p.tag));
    out.push({ tag: p.tag, disabled: disabled, checked: checked });
  }
  return out;
}

// 含中文 emoji、重名、__proto__、斜杠、停用条目与多余字段的样本。
function providers() {
  return [
    { tag: '香港🇭🇰 家宽', enabled: true, url: LEAK, id: 1 },
    { tag: '__proto__', enabled: true, url: LEAK },
    { tag: '日本·东京', enabled: false, url: LEAK },
    { tag: '香港🇭🇰 家宽', enabled: true, url: LEAK },
    { tag: '美国/中转', enabled: true, url: LEAK },
    { tag: '新加坡 🌏 IEPL', enabled: true, url: LEAK },
    { tag: 'null-tag', enabled: true, tag: 'null-tag', note: 'x' }
  ];
}

test('exposes only a frozen options and repeated load keeps the first instance', () => {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({ window }));
  const api = window.StudioGroupSources;
  assert.ok(Object.isFrozen(api));
  assert.deepEqual(Object.keys(api), ['options']);
  assert.equal(typeof api.options, 'function');
  vm.runInContext(SOURCE, vm.createContext({ window }));
  assert.equal(window.StudioGroupSources, api, '重复加载保留首个实例');
});

test('returns same-order entries with exactly tag/disabled/checked and no passthrough', () => {
  const api = load();
  const list = providers();
  const out = plain(api.options(list, []));
  assert.deepEqual(out.map(o => o.tag), list.map(p => p.tag), '保持原顺序且保留全部条目');
  for (const item of out) assert.deepEqual(Object.keys(item).sort(), ['checked', 'disabled', 'tag']);
  const json = JSON.stringify(out);
  assert.ok(!json.includes(LEAK), '不透传 URL');
  assert.ok(!json.includes('note') && !json.includes('id'), '不透传其他字段');
});

test('disabled rules: !enabled, slash in tag, and every duplicated tag', () => {
  const api = load();
  const out = plain(api.options(providers(), []));
  const byTag = {};
  for (const o of out) byTag[o.tag] = o;
  assert.equal(byTag['日本·东京'].disabled, true, '!enabled 停用');
  assert.equal(byTag['美国/中转'].disabled, true, '含斜杠停用');
  assert.equal(byTag['香港🇭🇰 家宽'].disabled, true, '重名条目停用');
  assert.equal(byTag['香港🇭🇰 家宽'].checked, false, '停用不勾选');
  assert.equal(byTag['新加坡 🌏 IEPL'].disabled, false);
  assert.equal(byTag['__proto__'].disabled, false, '__proto__ 名字正常');
});

test("sources 'all' checks every available entry and none of the disabled ones", () => {
  const api = load();
  const out = plain(api.options(providers(), 'all'));
  assert.deepEqual(out, [
    { tag: '香港🇭🇰 家宽', disabled: true, checked: false },
    { tag: '__proto__', disabled: false, checked: true },
    { tag: '日本·东京', disabled: true, checked: false },
    { tag: '香港🇭🇰 家宽', disabled: true, checked: false },
    { tag: '美国/中转', disabled: true, checked: false },
    { tag: '新加坡 🌏 IEPL', disabled: false, checked: true },
    { tag: 'null-tag', disabled: false, checked: true }
  ]);
});

test('array sources match by tag, never expand, and disabled stay unchecked', () => {
  const api = load();
  const list = providers();
  // 显式选择：含未知 tag 与停用 tag，不新增条目、不扩张结果。
  const out = plain(api.options(list, ['__proto__', '不存在·新来源', '日本·东京', '美国/中转', '香港🇭🇰 家宽']));
  assert.equal(out.length, list.length, '显式选择不扩张条目数');
  assert.deepEqual(out.filter(o => o.checked).map(o => o.tag), ['__proto__'],
    '仅勾选可用且显式命中的 tag');
  const picked = Object.create(null);
  for (const o of out) picked[o.tag] = o.checked;
  assert.equal(picked['日本·东京'], false, '停用条目显式选中也不勾');
  assert.equal(picked['香港🇭🇰 家宽'], false, '重名停用条目不勾');
  // sources 数组里的 __proto__ 不会污染任何东西。
  assert.deepEqual(plain(api.options([{ tag: '__proto__', enabled: true }], ['__proto__'])),
    [{ tag: '__proto__', disabled: false, checked: true }]);
});

test('empty, null, undefined and non-array sources select nothing', () => {
  const api = load();
  for (const sources of [[], null, undefined, 0, false, {}, '普通字符串']) {
    const out = plain(api.options(providers(), sources));
    assert.ok(out.every(o => !o.checked), '无任何误选：' + JSON.stringify(sources));
    assert.equal(out.length, 7, '条目全部保留：' + JSON.stringify(sources));
  }
  assert.ok(api.options(providers(), undefined).some(o => o.disabled === false), '可用条目仍标为可用');
});

test('re-calling refreshes newly added sources without caching', () => {
  const api = load();
  const list = providers();
  const first = plain(api.options(list, ['__proto__']));
  assert.equal(first.length, 7);
  list.push({ tag: '台湾·新北 🚀', enabled: true });
  const second = plain(api.options(list, ['__proto__', '台湾·新北 🚀']));
  assert.equal(second.length, 8, '再次调用按当次 providers 重新统计');
  assert.deepEqual(second.slice(0, 7), first, '旧条目结果一致');
  assert.deepEqual(second[7], { tag: '台湾·新北 🚀', disabled: false, checked: true });
  // 每次返回全新数组：修改返回值不影响后续调用。
  first.push('junk');
  assert.equal(api.options(list, []).length, 8, '不缓存上一次结果');
});

test('does not mutate the providers or sources input', () => {
  const api = load();
  const list = providers();
  const sources = ['__proto__', '新加坡 🌏 IEPL'];
  const listSnapshot = JSON.stringify(list);
  const sourcesSnapshot = JSON.stringify(sources);
  api.options(list, sources);
  api.options(list, 'all');
  assert.equal(JSON.stringify(list), listSnapshot, 'providers 不被改动');
  assert.equal(JSON.stringify(sources), sourcesSnapshot, 'sources 不被改动');
  const bad = [null, 42, 'x', { tag: 'x' }, undefined];
  const badSnapshot = JSON.stringify(bad);
  api.options(bad, 'all');
  assert.equal(JSON.stringify(bad), badSnapshot, '畸形条目也不被改动');
});

test('handles odd provider entries without throwing and keeps them all', () => {
  const api = load();
  const out = plain(api.options([null, undefined, 7, { tag: 'ok', enabled: true }, { enabled: true }, {}], []));
  assert.equal(out.length, 6, '任何条目都保留');
  assert.deepEqual(out[3], { tag: 'ok', disabled: false, checked: false });
  assert.deepEqual(out[4], { tag: '', disabled: true, checked: false }, '缺 tag 视为停用');
  assert.deepEqual(out[5], { tag: '', disabled: true, checked: false });
  assert.ok(out[0].disabled && out[1].disabled && out[2].disabled);
  assert.deepEqual(plain(api.options(null, 'all')), [], 'providers 非数组返回空');
  assert.equal(api.options(undefined, ['x']).length, 0);
});

test('matches the legacy per-item filter algorithm case by case', () => {
  const api = load();
  const fixtures = [providers(), [], [{ tag: 'a', enabled: true }], [
    { tag: 'a', enabled: false },
    { tag: 'a', enabled: true },
    { tag: 'b/c', enabled: true },
    { tag: '__proto__', enabled: true }
  ]];
  const sourcesVariants = ['all', [], ['a'], ['__proto__', 'a', 'b/c'],
    ['香港🇭🇰 家宽', '新加坡 🌏 IEPL', '日本·东京'], undefined];
  for (const list of fixtures) {
    for (const sources of sourcesVariants) {
      const label = JSON.stringify(sources);
      assert.deepEqual(plain(api.options(list, sources)), legacyOptions(list, sources), label);
    }
  }
});

test('blank or non-string tags stay disabled and unchecked under all', () => {
  const api = load();
  // enabled:true 但 tag 为空串/纯空白/非字符串时，all 不得误选。
  for (const tag of ['', ' ', '   ', '\t\n ', 123, null, undefined, true, {}]) {
    const expected = typeof tag === 'string' ? tag : '';
    const out = plain(api.options([{ tag: tag, enabled: true }], 'all'));
    assert.deepEqual(out, [{ tag: expected, disabled: true, checked: false }],
      'all：tag=' + JSON.stringify(String(tag)));
  }
});

test('explicit selection cannot check blank or non-string tags either', () => {
  const api = load();
  for (const tag of ['', ' ', '   ', '\t\n ', 123, null, undefined, true]) {
    const expected = typeof tag === 'string' ? tag : '';
    const sources = [tag, '', '   '];
    const out = plain(api.options([{ tag: tag, enabled: true }], sources));
    assert.deepEqual(out, [{ tag: expected, disabled: true, checked: false }],
      '显式选择：tag=' + JSON.stringify(String(tag)));
  }
});

test('legal tags keep their original value; inner whitespace is untouched', () => {
  const api = load();
  const out = plain(api.options([
    { tag: ' ok ', enabled: true },
    { tag: '香港 🇭🇰 家宽', enabled: true }
  ], 'all'));
  assert.deepEqual(out, [
    { tag: ' ok ', disabled: false, checked: true },
    { tag: '香港 🇭🇰 家宽', disabled: false, checked: true }
  ], 'tag 原值（含首尾空白）不修改');
  const picked = plain(api.options([{ tag: ' ok ', enabled: true }], [' ok ', 'ok']));
  assert.deepEqual(picked, [{ tag: ' ok ', disabled: false, checked: true }], '按原值精确匹配');
});

test('module source never touches networking, shell or page globals', () => {
  for (const banned of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'ksu', 'exec(', 'document', 'localStorage', 'navigator']) {
    assert.ok(!SOURCE.includes(banned), banned);
  }
});

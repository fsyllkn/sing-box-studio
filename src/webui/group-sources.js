// group-sources.js 是 WebUI Selector 编辑器来源勾选列表的纯函数，从
// webroot/studio.js 的 groupEditor（原 274-278 行）逐项 filter 统计拆出：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ options })：options(providers, sources) 返回
//     与 providers 同顺序的 { tag, disabled, checked } 数组，保留全部条目
//     （含重名），纯函数、不改入参、不透传 URL 等其他字段、不缓存任何
//     结果（每次调用按当次入参重新统计）；
//   - disabled 判定沿用原逻辑并加固空白名：!enabled、tag 含斜杠、tag
//     空串或纯空白（含非字符串，统一按空串处理）时一律停用，或该 tag 在
//     providers 中出现不止一次（任何重复 tag 的条目全部停用且不选）；
//     合法 tag 原值不修改，仅用于判定；
//   - checked 仅在未停用时可能为 true：sources === 'all' 勾选全部可用
//     条目，数组按 tag 精确匹配，null/undefined 及其他形态一律不选，
//     空来源数组没有任何误选；
//   - 用 Map/Set 各一次统计重名与已选来源，避免逐项 filter；
//     Map/Set 键不受原型链影响，__proto__ 等名字照常处理。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioGroupSources) return;

  // 非 null 对象上的字符串 tag 原样使用，其余形态按空串参与统计与判定，
  // 保证任何条目都保留在结果里（不透传原对象，只取 tag 标量）。
  function tagOf(p) {
    return p !== null && typeof p === 'object' && typeof p.tag === 'string' ? p.tag : '';
  }

  function options(providers, sources) {
    const list = Array.isArray(providers) ? providers : [];
    // 第一遍：一次统计每个 tag 的出现次数（Map 键不受原型链影响）。
    const counts = new Map();
    for (const p of list) {
      const tag = tagOf(p);
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
    // 已选来源：'all' 勾选全部可用，数组转 Set 精确匹配；其余形态不选。
    const all = sources === 'all';
    const picked = !all && Array.isArray(sources) ? new Set(sources) : null;
    const result = [];
    for (const p of list) {
      const tag = tagOf(p);
      const disabled = !(p !== null && typeof p === 'object' && p.enabled) ||
        tag.includes('/') || !tag.trim() || counts.get(tag) !== 1;
      const checked = !disabled && (all || (picked !== null && picked.has(tag)));
      result.push({ tag: tag, disabled: disabled, checked: checked });
    }
    return result;
  }

  global.StudioGroupSources = Object.freeze({ options: options });
})(typeof window !== 'undefined' ? window : globalThis);

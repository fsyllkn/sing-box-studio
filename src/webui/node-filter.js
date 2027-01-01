// node-filter.js 是 WebUI 分组节点筛选（studio-group-picker.js 搜索框）
// 拆出的纯函数模块（R17i 返工 1 修正语义）：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；仅暴露
//     Object.freeze({ compile })：compile(query) 返回 match(name) -> bool
//     的裸函数；编译结果缓存于闭包 Map（键为 query 原文，LRU 上限 200 条），
//     match 逐节点调用零编译零构造，不依赖 DOM、不改写输入；
//   - query 非 string 或去除首尾空白后为空：返回始终 true 的共享匹配器
//     （等价于不过滤，显示全部节点）；
//   - 普通关键词（不含除 | 以外的任何正则元字符 ^ $ \ . * + ? ( ) [ ] { }）：
//     按 | 拆分、逐项去首尾空白、丢弃空项；全部为空（如 "|||"）视为空查询；
//     命中为大小写不敏感的字面量子串，emoji 直接按 UTF-16 逐代码单元匹配
//     （半个孤立代理对也能命中完整 emoji 的前半单元）；
//   - 含正则语法的表达式：先仅清理顶层未转义、且不在字符类 [] 或分组
//     () 内的竖线两侧空白与空项（"HK | JP" -> "HK|JP"），绝不触碰分组、
//     字符类与转义竖线 \|；再以清理后的完整表达式构造
//     new RegExp(表达式, 'iu') 对整名 test——锚定（如 "^(HK|JP)-"、
//     "^HK|JP$"）由完整正则生效，不做字面量先行命中来绕过锚定；
//   - 完整正则构造失败时按顶层候选独立降级：每个候选先 'iu' 再降级 'i'
//     （部分引擎 'u' 标志下孤立代理对等会抛错），仍抛错（如 "["、"("）
//     的非法项只退为该项去空白后的字面量子串，其余有效项的正则仍生效，
//     绝不让 compile 抛错；
//   - 超长防护：有效表达式超过 512 个 UTF-16 单元时不构造正则（避免深
//     回溯），整段按字面量子串匹配且不截断以免误匹配；这只是长度上限
//     防护，不宣称完全解决正则回溯问题。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioNodeFilter) return;

  const CACHE_MAX = 200;
  const QUERY_MAX = 512;

  // 除 | 以外的正则元字符：出现任意一个即进入完整正则路径。
  const META = /[\^$\\.*+?()\[\]{}]/;

  // 空白 / 非字符串查询共用的始终 true 匹配器：不过滤即全部显示。
  function matchAll() {
    return true;
  }

  const cache = new Map();

  // 写入缓存并维持 LRU 上限：超过 200 条时淘汰最旧键（Map 首键）。
  // 仅在未命中时调用，键必然不存在，淘汰的绝不会是刚写入的键。
  function remember(query, matcher) {
    cache.set(query, matcher);
    if (cache.size > CACHE_MAX) {
      cache.delete(cache.keys().next().value);
    }
    return matcher;
  }

  // 按顶层未转义竖线分割表达式：分割点必须同时满足——未被 \ 转义、不在
  // 字符类 [] 内（类内 | 与 \] 需按类内转义规则处理）、不在分组 () 内。
  // "HK\|JP" 的竖线被转义不分割，"a\\|b" 的 \\ 是转义反斜杠、其后竖线
  // 是顶层分割点，"[(|)]" 与 "(a|b)" 内的竖线都不分割。
  function topLevelSplit(expression) {
    const parts = [];
    let start = 0;
    let escaped = false;
    let inClass = false;
    let depth = 0;
    for (let i = 0; i < expression.length; i++) {
      const ch = expression.charAt(i);
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (inClass) {
        if (ch === ']') inClass = false;
        continue;
      }
      if (ch === '[') { inClass = true; continue; }
      if (ch === '(') { depth++; continue; }
      if (ch === ')') { if (depth > 0) depth--; continue; }
      if (ch === '|' && depth === 0) {
        parts.push(expression.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(expression.slice(start));
    return parts;
  }

  // 只清理顶层竖线两侧空白与空项：每个顶层候选去首尾空白、丢弃空项后
  // 重新以 | 连接，分组 / 字符类 / 转义竖线内部原样保留。
  function topLevelClean(expression) {
    const parts = [];
    const split = topLevelSplit(expression);
    for (let i = 0; i < split.length; i++) {
      const part = split[i].trim();
      if (part !== '') parts.push(part);
    }
    return parts.join('|');
  }

  // 单个候选的正则：先 'iu'（大小写不敏感 + 码点语义），在 'u' 下构造
  // 抛错的引擎上降级 'i' 重试，仍失败（如 "["、"("）返回 null 只留字面量。
  function candidateRegex(candidate) {
    try {
      return new RegExp(candidate, 'iu');
    } catch (error) {
      try {
        return new RegExp(candidate, 'i');
      } catch (fallbackError) {
        return null;
      }
    }
  }

  // 普通关键词路径：字面量全部预小写，match 只做一次 toLowerCase。
  function buildLiteral(items) {
    return function match(name) {
      if (typeof name !== 'string') return false;
      const lowered = name.toLowerCase();
      for (let i = 0; i < items.length; i++) {
        if (lowered.indexOf(items[i]) !== -1) return true;
      }
      return false;
    };
  }

  // 完整正则路径：只用正则整名 test，绝不做字面量先行命中，锚定语义
  //（^、$、分组）由正则本身保证。
  function buildRegex(regex) {
    return function match(name) {
      return typeof name === 'string' && regex.test(name);
    };
  }

  // 构造失败后的独立降级：有效项只用其正则，非法项只退该项字面量。
  function buildCandidates(candidates) {
    const needsLower = candidates.some(function (item) { return item.regex === null; });
    return function match(name) {
      if (typeof name !== 'string') return false;
      const lowered = needsLower ? name.toLowerCase() : null;
      for (let i = 0; i < candidates.length; i++) {
        const item = candidates[i];
        if (item.regex !== null) {
          if (item.regex.test(name)) return true;
        } else if (lowered.indexOf(item.literal) !== -1) {
          return true;
        }
      }
      return false;
    };
  }

  function compile(query) {
    // 以 query 原文为键：含首尾空白的变体各自缓存，命中即刷新 LRU 位置。
    if (cache.has(query)) {
      const hit = cache.get(query);
      cache.delete(query);
      cache.set(query, hit);
      return hit;
    }
    if (typeof query !== 'string') {
      return remember(query, matchAll);
    }
    const trimmed = query.trim();
    if (trimmed === '') {
      return remember(query, matchAll);
    }
    let matcher;
    if (trimmed.length > QUERY_MAX) {
      // 超长不构造正则：整段字面量子串、不截断，避免深回溯与误匹配。
      const literal = trimmed.toLowerCase();
      matcher = function match(name) {
        return typeof name === 'string' && name.toLowerCase().indexOf(literal) !== -1;
      };
    } else if (!META.test(trimmed)) {
      // 普通关键词：按 | 拆分、逐项去空白、丢弃空项，全空视为空查询。
      const items = trimmed.split('|').map(function (item) {
        return item.trim().toLowerCase();
      }).filter(function (item) { return item !== ''; });
      matcher = items.length === 0 ? matchAll : buildLiteral(items);
    } else {
      // 正则路径：只清理顶层竖线两侧空白与空项，再整体构造完整正则。
      const cleaned = topLevelClean(trimmed);
      if (cleaned === '') {
        matcher = matchAll;
      } else {
        const full = candidateRegex(cleaned);
        if (full !== null) {
          matcher = buildRegex(full);
        } else {
          const candidates = topLevelSplit(cleaned).map(function (part) {
            const candidate = part.trim();
            return { literal: candidate.toLowerCase(), regex: candidateRegex(candidate) };
          }).filter(function (item) { return item.literal !== ''; });
          matcher = candidates.length === 0 ? matchAll : buildCandidates(candidates);
        }
      }
    }
    return remember(query, matcher);
  }

  global.StudioNodeFilter = Object.freeze({ compile: compile });
})(typeof window !== 'undefined' ? window : globalThis);

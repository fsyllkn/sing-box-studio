// home-routes.js 是 WebUI 回家与内网路由编辑页（webroot/home.js）的纯
// 函数库。home.js 的 269 行里绝大多数是 DOM 渲染、ksu.exec 读写与页面
// 状态，本文件只提取其中与 DOM 无关的可复用计算：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ validate, diff, references, normalize })，
//     四者均为纯函数：绝不修改传入的路由/目录，不触碰 DOM，不发起
//     shell/网络请求，也不做任务外的任何额外验证；
//   - validate(route, outbounds)：校验单条回家路由输入。字段与文案均为
//     home.js 25-42 行原文（对齐 validate-home-settings.sh 的 v2 schema：
//     name/enabled/outbound/ip_cidr/direct_wifi_ssid，生成路由另带
//     sources/node_include，无其他字段）。非法时返回固定中文错误字符串
//     数组，合法返回 []；停用且网段为空的路由是草稿（空值跳过，不算
//     错误）。outbounds 为可选分组出站目录：提供时，启用中的普通路由
//     （sources 为假值；任何真值 sources——含空数组——都按页面的
//     `!r.sources` 同判为生成路由，跳过检查）引用了目录外的分组报「分组
//     已失效，请重新选择或关闭」；home 总开关（home.js 的 $('home-enabled').checked 门控）归
//     页面——总开关关闭时不要传目录，与后端仅在 settings.enabled 时
//     拒绝失效出站一致；
//   - diff(current, committed)：按 name 多重集配对（同名按出现顺序两两
//     配对，页面默认名可重名；非字符串 name 统一按空名配对）计算
//     dirty、candidate 与 unchanged，命名对齐 StudioPolicyScope 的
//     dirty/candidate/committed：dirty 沿用 home.js status() 的整表
//     JSON 比较（顺序敏感，纯重排也算脏——上移/下移改变优先级），
//     candidate = { added, modified, removed }（新增/修改/删除），
//     unchanged 为内容一致的配对路由；重排路由落在 unchanged。返回的
//     条目是入参路由的引用，仅供只读；
//   - references(route, catalog)：计算单条路由引用了哪些分组出站，供
//     保存分组后刷新出站目录（whitelist.js 在 groups/enabled 作用域
//     保存后调用 home.refreshOutbounds）。仅启用的路由计数（与 home.js
//     testHome.references 的匹配谓词、后端门控一致）：普通路由引用其
//     outbound；生成路由（sources 为非空数组）引用其全部来源 tag
//     （其 outbound 是合成 home-network 出站，不指向目录分组，不返
//     回）。catalog 为可选目录数组：提供时仅保留仍在目录中的 tag
//     （失效引用的呈现交给 validate 的固定文案），未提供时返回全部
//     引用；均按出现顺序去重；
//   - normalize(route)：归一空白与默认值，返回只含 v2 schema 字段的新
//     路由对象（不改入参）。ip_cidr/direct_wifi_ssid 按 home.js 文本框
//     的行拆分语义归一（每个字符串条目按 /\r?\n/ 拆行并丢弃空行）；
//     SSID 空格与 CIDR 语法保持原样、绝不静默 trim（home.js 原文注
//     释），重复项也不去重——那是 validate 的错误。name 非字符串时用
//     home.js 展示兜底「未命名路由」（字符串 name 原样保留，不 trim），
//     enabled 仅 true 为真、outbound 缺省用 home.js 新增路由的兜底
//     'direct'、两列表缺省 []；sources 归一为非空字符串去重，非空才
//     连 node_include（仅当其为非空字符串）一并保留，否则两个键都删
//     除（home.js 更换分组时的删除语义）。空 sources 数组按普通路由
//     处理（该形态本就过不了后端 schema，normalize 会删除该键）；
//   - 提取边界（仍留在 home.js 页面，本文件绝不越界）：跨路由的网段
//     重复/覆盖提示（页面级 seen 数组与路由序号）、home-enabled 门控、
//     首错汇总与 route-hint DOM 渲染、ksu.exec 读写与 revision 校验、
//     脏基线按钮状态、草稿/已保存双态引用统计（testHome.references
//     的「（已保存）」后缀）。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioHomeRoutes) return;

  // home.js 11-19 行的 network 原样提取：解析 IPv4 CIDR 为整数区间，
  // 非法输入返回 null。前导零、越界八位组、0-32 外的掩码均不通过。
  function network(text) {
    if (typeof text !== 'string') return null;
    const parts = text.split('/');
    if (parts.length !== 2 || !/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(parts[1])) return null;
    const octets = parts[0].split('.');
    if (octets.length !== 4 || octets.some(n => !/^(?:0|[1-9][0-9]{0,2})$/.test(n) || Number(n) > 255)) return null;
    const size = 2 ** (32 - Number(parts[1]));
    const start = Math.floor(octets.reduce((ip, n) => ip * 256 + Number(n), 0) / size) * size;
    return { start: start, end: start + size };
  }

  // 与 home.js 的 TextEncoder 等价的 UTF-8 字节数（代理对 4 字节、未配
  // 对代理按替换字符 3 字节），不依赖 TextEncoder 全局。Android SSID 按
  // UTF-8 字节限长。
  function utf8Length(text) {
    let total = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) { total += 4; i++; continue; }
      }
      if (code < 0x80) total += 1;
      else if (code < 0x800) total += 2;
      else total += 3;
    }
    return total;
  }

  const routeOf = route => route !== null && typeof route === 'object' ? route : {};

  // 单条路由校验：文案与判定顺序沿用 home.js 25-42 行，仅把闭包里的
  // routes/outbounds 换成入参；停用路由跳过网段重复与目录检查（原文
  // `if (!r.enabled) continue;` 与 `r.enabled &&` 前置）。
  function validate(route, outbounds) {
    const r = routeOf(route);
    const errors = [];
    const cidrs = Array.isArray(r.ip_cidr) ? r.ip_cidr : [];
    const ssids = Array.isArray(r.direct_wifi_ssid) ? r.direct_wifi_ssid : [];
    if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 80) errors.push('请填写 1–80 字的名称');
    if (r.enabled === true && !cidrs.length) errors.push('请填写目标网段或关闭此路由');
    // 页面原文的门控是 `!r.sources`：任何真值 sources（含空数组）都按
    // 生成路由跳过目录检查，仅 undefined/null 等假值算普通路由。
    const generated = !!r.sources;
    if (Array.isArray(outbounds) && r.enabled === true && !generated && !outbounds.includes(r.outbound))
      errors.push('分组已失效，请重新选择或关闭');
    for (const s of ssids) if (typeof s === 'string' && utf8Length(s) > 32) errors.push('Wi-Fi 名称超过 32 字节');
    if (new Set(ssids).size !== ssids.length) errors.push('Wi-Fi 名称重复');
    if (cidrs.length > 64 || ssids.length > 32) errors.push('每条最多 64 个网段、32 个 Wi-Fi');
    // 网段语法对停用路由同样校验；同路由内的网段重复仅对启用路由计数
    // （跨路由的重复与覆盖提示是页面级 seen 数组，不在本函数）。
    const seen = [];
    for (const cidr of cidrs) {
      const n = network(cidr);
      if (!n) { errors.push('无效 IPv4 网段：' + cidr); continue; }
      if (r.enabled === true) {
        if (seen.some(p => p.start === n.start && p.end === n.end)) errors.push('网段重复：' + cidr);
        seen.push(n);
      }
    }
    return errors;
  }

  // 草稿与已提交的变更计算：按 name 多重集配对后分组，dirty 为整表
  // JSON 比较（顺序敏感，对齐 home.js status() 的基线比较）。
  function diff(current, committed) {
    const cur = Array.isArray(current) ? current : [];
    const com = Array.isArray(committed) ? committed : [];
    const dirty = JSON.stringify(cur) !== JSON.stringify(com);
    const groups = new Map();
    const bucketOf = route => {
      const name = routeOf(route).name;
      const key = typeof name === 'string' ? name : '';
      if (!groups.has(key)) groups.set(key, { cur: [], com: [] });
      return groups.get(key);
    };
    for (const route of cur) bucketOf(route).cur.push(route);
    for (const route of com) bucketOf(route).com.push(route);
    const added = [], modified = [], removed = [], unchanged = [];
    for (const pair of groups.values()) {
      const pairs = Math.min(pair.cur.length, pair.com.length);
      for (let i = 0; i < pairs; i++)
        if (JSON.stringify(pair.cur[i]) === JSON.stringify(pair.com[i])) unchanged.push(pair.cur[i]);
        else modified.push(pair.cur[i]);
      for (let i = pairs; i < pair.cur.length; i++) added.push(pair.cur[i]);
      for (let i = pairs; i < pair.com.length; i++) removed.push(pair.com[i]);
    }
    return { dirty: dirty, candidate: { added: added, modified: modified, removed: removed }, unchanged: unchanged };
  }

  // 单条路由的分组出站引用：仅启用路由计数，普通路由引用 outbound，
  // 生成路由引用全部来源 tag；提供目录时仅保留仍在目录中的引用。
  function references(route, catalog) {
    const r = routeOf(route);
    if (r.enabled !== true) return [];
    const tags = [];
    if (Array.isArray(r.sources) && r.sources.length > 0) {
      for (const tag of r.sources) if (typeof tag === 'string' && tag && !tags.includes(tag)) tags.push(tag);
    } else if (typeof r.outbound === 'string' && r.outbound && !tags.includes(r.outbound)) {
      tags.push(r.outbound);
    }
    if (Array.isArray(catalog)) {
      const known = new Set(catalog.filter(tag => typeof tag === 'string'));
      return tags.filter(tag => known.has(tag));
    }
    return tags;
  }

  // 文本框的行拆分语义：每个字符串条目按 /\r?\n/ 拆行并丢弃空行；空格
  // 行保留、重复不去重（交给 validate 呈现）。
  function lines(list) {
    const out = [];
    if (!Array.isArray(list)) return out;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      for (const line of item.split(/\r?\n/)) if (line.length > 0) out.push(line);
    }
    return out;
  }

  // 归一空白与默认值：返回只含 v2 schema 字段的新对象，绝不修改入参。
  function normalize(route) {
    const r = routeOf(route);
    const next = {
      name: typeof r.name === 'string' ? r.name : '未命名路由',
      enabled: r.enabled === true,
      outbound: typeof r.outbound === 'string' && r.outbound ? r.outbound : 'direct',
      ip_cidr: lines(r.ip_cidr),
      direct_wifi_ssid: lines(r.direct_wifi_ssid)
    };
    const sources = [];
    if (Array.isArray(r.sources))
      for (const tag of r.sources) if (typeof tag === 'string' && tag && !sources.includes(tag)) sources.push(tag);
    if (sources.length) {
      next.sources = sources;
      if (typeof r.node_include === 'string' && r.node_include) next.node_include = r.node_include;
    }
    return next;
  }

  global.StudioHomeRoutes = Object.freeze({
    validate: validate,
    diff: diff,
    references: references,
    normalize: normalize
  });
})(typeof window !== 'undefined' ? window : globalThis);

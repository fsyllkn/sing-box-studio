// app-network.js 是 studio.js 应用级网络判定的纯函数库，从
// test-module-src/webroot/studio.js 611-668 的 outboundTag/resolveOutbound/
// selectorLive/appNetwork 原样抽出：页面仍负责持有 policy/catalog 草稿、
// templateIndex 的组装与 LAN 开关的接管清单（哪些包显示开关由应用页的
// 接管列表决定，本文件不负责是否已接管），本文件只做计算：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ project })，project 为纯函数：绝不修改传入的
//     policy/catalog/templateIndex，无任何缓存（每次调用按当前入参重新计
//     算，重复调用即刷新），不触碰 DOM；
//   - project(policy, catalog, templateIndex, pkg) 返回
//     { mode, forced, lan, lanAllowed }：
//     - 出站解析复刻 policy-routes.sh 的组序：high 启用 package_name 规则
//       → legacy override 记录 → 模板（该包存在任意 legacy 记录（含
//       follow）即跳过）→ 普通规则；第一个无条件的包规则获胜，更早的
//       direct、reject 或未构建自定义命中抢占之后所有选择器，包不再穿透；
//       禁用自定义组从不构建同样不穿透；总开关关闭时直接未命中，无
//       forced；
//     - forced：命中 tag 非空且（catalog 内置 selector 命中，或策略里同
//       名启用组）才标记；
//     - lan：legacy apps[].lan 与 network.lan_packages 双存储合并；
//     - lanAllowed：仅显式 direct 或 reject 禁止 LAN；未命中（无规则、
//       无模板命中）与禁用组仍按原行为允许。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioAppNetwork) return;

  // 以下四段均原样保留 studio.js 611-668 的判定逻辑与注释，仅把闭包变量
  // policy/catalog/templateIndex 改为入参，并保证不改输入、无缓存。

  // FakeIP forcing mirrors the assembled route order of policy-routes.sh:
  // high-priority rules, then legacy overrides, then the template (with
  // every policy app - follow included - stripped from it), then normal
  // rules. The first unconditional package rule wins, so an earlier direct
  // or reject hit preempts every later selector and the package never
  // falls through; only after that first hit is the effective outbound
  // checked against the live selectors (an enabled custom group or a
  // built-in selector). A disabled custom group never builds at all, so it
  // never marks, and the master switch off leaves the plain template and
  // marks nothing. This states a configuration expectation, never proof of
  // the running core.
  const UNBUILT = Symbol('unbuilt');
  function outboundTag(policy, t) {
    if (t.kind === 'custom') {
      const g = policy.groups.find(g => g.id === t.id);
      return g?.enabled === true ? g.name : UNBUILT;
    }
    return t.kind === 'reject' ? null : t.tag;
  }
  function resolveOutbound(policy, templateIndex, pkg) {
    if (!policy.enabled) return undefined;
    let hit;
    const take = out => { if (hit === undefined) hit = out; };
    for (const r of policy.rules) {
      if (hit !== undefined) break;
      if (r.priority === 'high' && r.enabled && r.type === 'package_name' && r.values.includes(pkg)) take(outboundTag(policy, r.target));
    }
    for (const a of policy.apps) {
      if (a.mode === 'override' && a.package === pkg) { take(outboundTag(policy, a.target)); break; }
    }
    if (hit === undefined && templateIndex && !policy.apps.some(a => a.package === pkg))
      take(templateIndex.get(pkg));
    for (const r of policy.rules) {
      if (hit !== undefined) break;
      if (r.priority !== 'high' && r.enabled && r.type === 'package_name' && r.values.includes(pkg)) take(outboundTag(policy, r.target));
    }
    return hit;
  }
  function selectorLive(policy, catalog, tag) {
    return tag != null && ((catalog?.groups || []).some(g => g.tag === tag && g.type === 'selector') ||
      policy.groups.some(g => g.enabled === true && g.name === tag));
  }
  function project(policy, catalog, templateIndex, pkg) {
    const a = policy.apps.find(x => x.package === pkg);
    // The LAN switch follows the first pure package rule like the FakeIP
    // marker, but with a weaker bar: any hit except an explicit direct or
    // reject allows the restriction - no rule at all (a plain managed
    // package riding the default outbound, apps and rules empty and no
    // template hit included) allows it too. Which packages actually get
    // the switch is gated by the takeover list in the app page, so an
    // unmanaged legacy follow app never shows one.
    const out = resolveOutbound(policy, templateIndex, pkg);
    const direct = out != null && out !== UNBUILT &&
      (catalog?.groups || []).some(g => g.tag === out && g.type === 'direct');
    return {mode:a?.mode, forced:selectorLive(policy, catalog, out),
      lan:(a?.lan === true) || (policy.network?.lan_packages || []).includes(pkg),
      lanAllowed:out !== null && !direct};
  }

  global.StudioAppNetwork = Object.freeze({ project: project });
})(typeof window !== 'undefined' ? window : globalThis);

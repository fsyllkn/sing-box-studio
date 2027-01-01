// policy-scope.js 是 studio.js 三页分域草稿的纯函数库，从
// test-module-src/webroot/studio.js 562-654 的 dirty/candidate/committed
// 原样抽出：页面仍负责持有 policy/original 草稿、提交后的
// original=clone(saved) 与刷新，本文件只做计算：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ dirty, candidate, committed })，三者均为
//     纯函数：绝不修改传入的 policy/original/saved，不触碰 DOM，也不做
//     任务外的任何额外验证；
//   - dirty(policy, original, section)：该页草稿是否背离最近已提交版本。
//     groups 先看 builtins 再走默认整体比较；network 只看 ip_strategy；
//     apps 只看独立 LAN 清单加上仍存留记录的 LAN 标记（规则页草稿删除
//     的记录不算 apps 页的改动）；rules 看 rules 加记录的
//     package/mode/target 三元组；其余 section 走默认整体比较；
//   - candidate(policy, original, section)：把恰好这一页的草稿叠到最近
//     已提交版本上生成提交候选，别的页草稿绝不夹带，即使它已损坏：
//     network 只叠策略草稿并保留已提交 LAN 清单（清除继承只删
//     ip_strategy 字段）；groups 连带 builtins；rules 叠规则与记录编辑但
//     LAN 标记回填已提交值；apps 只叠 LAN 草稿且记录保持已提交形态，
//     配已提交策略。apps/rules 里 target 指向 custom 分组的引用保护沿用
//     原文：目标组存在且启用、或引用自身 enabled === false 才放行，
//     否则按页抛原文固定中文错误；
//   - committed(policy, section, saved)：提交后以 const next = {...policy}
//     作新草稿替换相应字段并返回，不改输入。network 提交只落策略，未
//     保存的 LAN 草稿原样留在新草稿上；rules 提交规则与记录编辑，LAN
//     草稿继续叠在已保存记录上；packages 段不回写（沿用原文
//     else if 分支）。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioPolicyScope) return;

  // 以下三段均原样保留 studio.js 562-654 的比较、叠加以引用保护与
  // 错误文本，仅把闭包变量 policy/original 改为入参，并保证不改输入。

  function dirty(policy, original, section) {
    if (section==='groups' && JSON.stringify(policy.builtins)!==JSON.stringify(original.builtins)) return true;
    if (section === 'network')
      return JSON.stringify(policy.network?.ip_strategy || null) !== JSON.stringify(original.network?.ip_strategy || null);
    if (section === 'apps') {
      // 规则页草稿删除的记录是规则页的改动：只比较仍留在草稿里的
      // 记录的 LAN 标记。
      const draftLan = new Map(policy.apps.map(a => [a.package, a.lan === true]));
      return JSON.stringify(policy.network?.lan_packages || []) !== JSON.stringify(original.network?.lan_packages || []) ||
        original.apps.some(a => draftLan.has(a.package) && draftLan.get(a.package) !== (a.lan === true));
    }
    if (section === 'rules')
      return JSON.stringify(policy.rules) !== JSON.stringify(original.rules) ||
        JSON.stringify(policy.apps.map(a => [a.package, a.mode, a.target])) !== JSON.stringify(original.apps.map(a => [a.package, a.mode, a.target]));
    return JSON.stringify(policy[section]) !== JSON.stringify(original[section]);
  }

  // 在最近已提交版本上叠加恰好一页的草稿，各分支语义见文件头注释。
  function candidate(policy, original, section) {
    const lanOf = list => new Map(list.map(a => [a.package, a.lan === true]));
    if (section === 'network') {
      const next = {...original};
      const strategy = policy.network?.ip_strategy;
      const lan = original.network?.lan_packages;
      if (strategy || lan?.length) next.network = {...(strategy ? {ip_strategy: strategy} : {}), ...(lan?.length ? {lan_packages: lan} : {})};
      else delete next.network;
      return next;
    }
    const next = {...original, [section]:policy[section]};
    if (section==='groups' && policy.builtins) next.builtins = policy.builtins;
    if (section === 'rules') {
      const committedLan = lanOf(original.apps);
      next.apps = policy.apps.map(a => {
        const copy = {...a};
        if (committedLan.get(a.package)) copy.lan = true; else delete copy.lan;
        return copy;
      });
    }
    if (section === 'apps') {
      // LAN 草稿只作用于仍留在草稿里的记录：被规则页编辑删除的记录
      // 保持已提交形态。
      const draftLan = new Map(policy.apps.map(a => [a.package, a.lan === true]));
      next.apps = original.apps.map(a => {
        if (!draftLan.has(a.package)) return {...a};
        const copy = {...a};
        if (draftLan.get(a.package)) copy.lan = true; else delete copy.lan;
        return copy;
      });
      const strategy = original.network?.ip_strategy;
      const lan = policy.network?.lan_packages;
      if (strategy || lan?.length) next.network = {...(strategy ? {ip_strategy: strategy} : {}), ...(lan?.length ? {lan_packages: lan} : {})};
      else delete next.network;
    }
    for (const k of ['apps','rules']) for (const item of next[k]) {
      if (item.target?.kind !== 'custom') continue;
      const g = next.groups.find(g => g.id === item.target.id);
      if (g && (g.enabled || item.enabled === false)) continue;
      if (section === 'groups') throw Error('请先在规则页更换「'+(item.name || item.package)+'」的出站并保存。');
      const draft = policy.groups.find(g => g.id === item.target.id);
      throw Error('请先到分组页启用并保存「'+(draft?.name || '引用的分组')+'」，再保存本页。');
    }
    return next;
  }

  // 提交后返回替换了相应字段的新草稿；不改输入，original=clone(saved)
  // 与页面刷新仍归页面。
  function committed(policy, section, saved) {
    const next = {...policy};
    if (section==='groups') next.builtins = saved.builtins;
    if (section === 'network') {
      // 只有策略在此提交：未保存的 LAN 草稿原样留在新草稿上。
      const lan = policy.network?.lan_packages;
      const strategy = saved.network?.ip_strategy;
      if (strategy || lan?.length) next.network = {...(strategy ? {ip_strategy: strategy} : {}), ...(lan?.length ? {lan_packages: lan} : {})};
      else delete next.network;
    } else if (section === 'rules') {
      // 规则草稿与记录编辑提交；LAN 草稿继续叠在已保存记录上。
      const draftLan = new Map(policy.apps.map(a => [a.package, a.lan === true]));
      next.apps = saved.apps.map(a => {
        const copy = {...a};
        if (draftLan.get(a.package)) copy.lan = true; else delete copy.lan;
        return copy;
      });
      next.rules = saved.rules;
    } else if (section !== 'packages') next[section] = saved[section];
    return next;
  }

  global.StudioPolicyScope = Object.freeze({ dirty: dirty, candidate: candidate, committed: committed });
})(typeof window !== 'undefined' ? window : globalThis);

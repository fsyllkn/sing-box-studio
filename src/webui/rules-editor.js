// rules-editor.js 是 studio.js 规则编辑器与规则页检查的纯函数库，从
// test-module-src/webroot/studio.js 的前端实际逻辑原样抽出（文案逐字
// 保留），页面仍负责持有草稿、DOM 交互与提交，本文件只做计算：
//   - validate(rule, catalog)：单条规则校验，判定与文案取自 ruleEditor
//     接受路径（studio.js 229-263）及其控件——应用选择器的
//     「请至少选择一个 App」（221-227）、接受路径的「至少填写一个匹配值」
//     「存在未知规则集」「请仅填写域名，不带协议、路径或通配符」（258-260）、
//     名称字段的「请填写 1–100 字名称」（78-84）、出站选择的
//     「请重新选择有效出站」（65-77）。按接受路径顺序累积
//     {field,message}，页面照旧只显示第一条；指定 App 规则名称可留空
//     （保存时自动使用应用名，261），其余类型与已填名称须 1–100 字；
//     rule_set 的值必须在模板目录 catalog.ruleSets 内，目录缺失时一律
//     视为未知；domain/domain_suffix 沿原正则 /[\s/:*?#]/ 查协议、路径
//     与通配符，其余类型不查该字符集。
//   - annotate(policy, committed, intercepted)：规则页提示所需的结构化
//     检查结果，沿 refresh 卡片与保存引用保护——重复匹配值按求值顺序
//     （高优先级组先于普通组、同级按列表顺序首条命中，studio.js 449-452
//     与 index.html 280 的匹配顺序说明）报「有相同匹配值，先命中
//     「前一条」」；启用的指定 App 规则有未接管包时报「有未接管的 App，
//     请在应用页勾选并保存。」（453，页面拼接时前置空格），并列出缺失
//     包名；custom 出站指向草稿里缺失/停用的分组时按 outState（412-422）
//     报「分组已不存在，请重新选择出站」/「分组已停用，保存规则前需
//     先启用分组」，label 沿 describe（59-64）的「失效分组」或分组名，
//     旧版 override 记录同样检查、follow 记录不检查（476-491）；保存
//     引用保护沿 policy-scope.js candidate 的 rules 分支（89-96）在已提交
//     分组上复核 custom 引用（目标组存在且启用、或引用自身
//     enabled === false 才放行），组名取草稿分组、两边都没有回退
//     「引用的分组」，报「请先到分组页启用并保存「组名」，再保存本页。」
//     ——抛错门槛仍是 StudioPolicyScope.candidate，本函数只给展示用的
//     结构化事实；intercepted 未提供时跳过未接管检查（页面恒有
//     appDirectory 的接管集合）。
//   - diff(current, committed)：规则页草稿与最近已提交版本的差异，与
//     StudioPolicyScope.dirty(policy, original, 'rules') 完全对齐：rules
//     整组（含顺序）加旧版记录的 package/mode/target 三元组（LAN 标记
//     是 apps 页的改动，不算本页）；差异整理为 added/removed/changed
//     三分组（规则按 id、记录按 package），另列 moved（同 id 集合顺序
//     不同）与 dirty（该分域是否背离已提交版本）。
// 边界（服务端 check 回执契约，对照 policy-settings.sh 199-206）：check
// 操作把候选配置交给 build-yq.sh 干跑（25 秒超时），回执仅
// {"warning":bool}；类型枚举、值域字符集正则与唯一性、package_name
// 必为 high（编辑器保存时已强制，studio.js 261）、id 唯一等深层模式校验
// 都在服务端 validate-policy.sh 与构建器完成，前端无对应文案，本文件
// 不重复、不伪造。前端实际存在的目录检查只有 validate 的规则集目录
// （catalog.ruleSets）与 annotate 的分组引用检查；空白名单 intercepted
// 时跳过未接管检查。
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；仅暴露
//     Object.freeze({ validate, annotate, diff })，三者均为纯函数：绝不
//     修改传入的 rule/catalog/policy/committed/intercepted/current，不
//     触碰 DOM，也不做任务外的任何额外验证。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioRulesEditor) return;

  const APP_RULE = 'package_name';
  // studio.js 260 的原正则：域名不带协议、路径或通配符。
  const DOMAIN_FORBIDDEN = /[\s/:*?#]/;

  function frozen(fields) { return Object.freeze(fields); }

  // ---------------------------------------------------------------------------
  // validate：单条规则校验，全部文案为 studio.js 既有文案，顺序沿接受
  // 路径（匹配值非空 → 规则集已知 → 域名字符 → 名称 → 出站）。

  function validate(rule, catalog) {
    const r = rule === null || typeof rule !== 'object' ? {} : rule;
    const type = r.type;
    const values = Array.isArray(r.values) ? r.values : [];
    const ruleSets = catalog !== null && typeof catalog === 'object' && Array.isArray(catalog.ruleSets) ? catalog.ruleSets : null;
    const issues = [];
    // 匹配值非空：指定 App 规则来自应用选择器（appPicker 223），其余
    // 类型逐行去重后非空（accept 258）。
    if (!values.length) {
      issues.push(frozen({ field: 'values', message: type === APP_RULE ? '请至少选择一个 App' : '至少填写一个匹配值' }));
    }
    // 规则集值必须在模板目录内（accept 259）；目录缺失时一律视为未知。
    if (type === 'rule_set' && values.some(v => !ruleSets || !ruleSets.includes(v))) {
      issues.push(frozen({ field: 'values', message: '存在未知规则集' }));
    }
    // 完整域名/域名后缀不带协议、路径或通配符（accept 260）。
    if ((type === 'domain' || type === 'domain_suffix') && values.some(v => DOMAIN_FORBIDDEN.test(v))) {
      issues.push(frozen({ field: 'values', message: '请仅填写域名，不带协议、路径或通配符' }));
    }
    // 名称 1–100 字（nameField 81）：指定 App 规则可留空，保存时自动
    // 使用应用名（accept 261），已填名称照常校验。
    const name = r.name;
    const blankAllowed = type === APP_RULE && !(typeof name === 'string' && name.trim());
    if (!blankAllowed && (typeof name !== 'string' || !name.trim() || name.length > 100)) {
      issues.push(frozen({ field: 'name', message: '请填写 1–100 字名称' }));
    }
    // 出站形状：reject / builtin+tag / custom+id（targetPicker 74-75），
    // 其余视为未选有效出站。
    const t = r.target;
    if (!(t !== null && typeof t === 'object' && (
      t.kind === 'reject' ||
      (t.kind === 'builtin' && typeof t.tag === 'string' && t.tag) ||
      (t.kind === 'custom' && typeof t.id === 'string' && t.id)))) {
      issues.push(frozen({ field: 'target', message: '请重新选择有效出站' }));
    }
    return Object.freeze(issues);
  }

  // ---------------------------------------------------------------------------
  // annotate：规则页结构化检查结果。

  // custom 出站的目标状态，沿 outState/outSpan（412-422）与 describe
  // （59-64）：草稿分组缺失为 broken、停用为 paused；reject 与 builtin
  // 出站不检查。
  function targetFinding(section, spot, target, groups) {
    if (target === null || typeof target !== 'object' || target.kind !== 'custom') return null;
    const g = groups.find(x => x !== null && typeof x === 'object' && x.id === target.id);
    if (!g) return frozen(Object.assign({
      section: section, kind: 'broken', group: target.id,
      message: '分组已不存在，请重新选择出站', label: '失效分组'
    }, spot));
    if (!g.enabled) return frozen(Object.assign({
      section: section, kind: 'paused', group: target.id,
      message: '分组已停用，保存规则前需先启用分组', label: g.name
    }, spot));
    return null;
  }

  function annotate(policy, committed, intercepted) {
    const draft = policy === null || typeof policy !== 'object' ? {} : policy;
    const base = committed === null || typeof committed !== 'object' ? {} : committed;
    const rules = Array.isArray(draft.rules) ? draft.rules : [];
    const groups = Array.isArray(draft.groups) ? draft.groups : [];
    const apps = Array.isArray(draft.apps) ? draft.apps : [];
    const committedGroups = Array.isArray(base.groups) ? base.groups : [];
    const hasPkg = intercepted !== null && typeof intercepted === 'object' && typeof intercepted.has === 'function'
      ? pkg => intercepted.has(pkg) : null;
    const findings = [];
    // 求值顺序沿 refresh 的渲染顺序（470-473）：高优先级组先于普通组、
    // 同级按列表顺序首条命中；两种优先级之外的规则不渲染，也不参与这些
    // 卡片检查，但仍在保存引用保护之内（policy-scope 遍历全部条目）。
    const ordered = rules.filter(r => r !== null && typeof r === 'object' && r.priority === 'high')
      .concat(rules.filter(r => r !== null && typeof r === 'object' && r.priority === 'normal'));
    const indexOf = new Map(rules.map((r, i) => [r, i]));
    const seen = new Map();
    for (const r of ordered) {
      const spot = { section: 'rules', index: indexOf.get(r), id: r.id, name: r.name };
      const state = targetFinding('rules', spot, r.target, groups);
      if (state) findings.push(state);
      if (r.enabled) {
        // 重复匹配值：仅启用的规则登记与检查，先登记者命中（449-452）。
        for (const value of Array.isArray(r.values) ? r.values : []) {
          const k = r.type + ':' + value;
          if (seen.has(k)) {
            findings.push(frozen(Object.assign({}, spot, {
              kind: 'duplicate', value: value, prior: seen.get(k),
              message: '有相同匹配值，先命中「' + seen.get(k) + '」'
            })));
          } else seen.set(k, r.name);
        }
        // 指定 App 规则有未接管的包（453；页面拼接时前置空格）。
        if (hasPkg && r.type === APP_RULE) {
          const missing = (Array.isArray(r.values) ? r.values : []).filter(pkg => !hasPkg(pkg));
          if (missing.length) {
            findings.push(frozen(Object.assign({}, spot, {
              kind: 'takeover', missing: missing.slice(),
              message: '有未接管的 App，请在应用页勾选并保存。'
            })));
          }
        }
      }
    }
    // 旧版记录：override 记录的 custom 出站同样给出 broken/paused
    // （476-491），follow 记录无出站、不检查。
    for (const a of apps) {
      if (a === null || typeof a !== 'object' || a.mode === 'follow' || !a.target) continue;
      const state = targetFinding('apps', { section: 'apps', package: a.package }, a.target, groups);
      if (state) findings.push(state);
    }
    // 保存引用保护：沿 policy-scope candidate 的 rules 分支（89-96），先
    // apps 后 rules；目标组在已提交分组里存在且启用、或引用自身
    // enabled === false 才放行。组名取草稿分组，两边都没有回退
    // 「引用的分组」。抛错门槛仍是 StudioPolicyScope.candidate，这里只
    // 给展示用的结构化事实。
    for (const pair of [['apps', apps], ['rules', rules]]) {
      for (const item of pair[1]) {
        if (item === null || typeof item !== 'object' || !item.target || item.target.kind !== 'custom') continue;
        const g = committedGroups.find(x => x !== null && typeof x === 'object' && x.id === item.target.id);
        if (g && (g.enabled || item.enabled === false)) continue;
        const draftGroup = groups.find(x => x !== null && typeof x === 'object' && x.id === item.target.id);
        const groupName = draftGroup ? draftGroup.name : '引用的分组';
        const spot = pair[0] === 'rules'
          ? { section: 'rules', index: indexOf.get(item), id: item.id, name: item.name }
          : { section: 'apps', package: item.package };
        findings.push(frozen(Object.assign({}, spot, {
          kind: 'group-pending', group: item.target.id,
          owner: item.name || item.package, groupName: groupName,
          message: '请先到分组页启用并保存「' + groupName + '」，再保存本页。'
        })));
      }
    }
    return Object.freeze(findings);
  }

  // ---------------------------------------------------------------------------
  // diff：规则页分域差异，与 StudioPolicyScope.dirty(policy, original,
  // 'rules') 的判定完全一致（rules 整组含顺序 + 记录三元组含顺序）。

  function diff(current, committed) {
    const draft = current === null || typeof current !== 'object' ? {} : current;
    const base = committed === null || typeof committed !== 'object' ? {} : committed;
    const draftRules = Array.isArray(draft.rules) ? draft.rules : [];
    const baseRules = Array.isArray(base.rules) ? base.rules : [];
    const draftApps = Array.isArray(draft.apps) ? draft.apps : [];
    const baseApps = Array.isArray(base.apps) ? base.apps : [];
    const triple = a => [a.package, a.mode, a.target];
    const added = [], removed = [], changed = [], moved = [];
    const baseRule = id => baseRules.find(r => r !== null && typeof r === 'object' && r.id === id);
    const draftHasRule = id => draftRules.some(r => r !== null && typeof r === 'object' && r.id === id);
    for (const r of draftRules) {
      const before = baseRule(r && r.id);
      if (!before) added.push(frozen({ section: 'rules', id: r && r.id, name: r && r.name }));
      else if (JSON.stringify(before) !== JSON.stringify(r)) changed.push(frozen({ section: 'rules', id: r.id, name: r.name }));
    }
    for (const r of baseRules) if (!draftHasRule(r && r.id)) removed.push(frozen({ section: 'rules', id: r && r.id, name: r && r.name }));
    // 顺序变化：dirty 的整体比较含顺序，同 id 集合顺序不同即算本页改动。
    const draftCommon = draftRules.filter(r => baseRule(r && r.id)).map(r => r.id);
    const baseCommon = baseRules.filter(r => draftHasRule(r && r.id)).map(r => r.id);
    for (let i = 0; i < draftCommon.length; i++) if (draftCommon[i] !== baseCommon[i]) {
      const r = draftRules.find(x => x !== null && typeof x === 'object' && x.id === draftCommon[i]);
      moved.push(frozen({ section: 'rules', id: draftCommon[i], name: r && r.name }));
    }
    const baseApp = pkg => baseApps.find(a => a !== null && typeof a === 'object' && a.package === pkg);
    const draftHasApp = pkg => draftApps.some(a => a !== null && typeof a === 'object' && a.package === pkg);
    for (const a of draftApps) {
      const before = baseApp(a && a.package);
      if (!before) added.push(frozen({ section: 'apps', package: a && a.package }));
      else if (JSON.stringify(triple(before)) !== JSON.stringify(triple(a))) changed.push(frozen({ section: 'apps', package: a.package }));
    }
    for (const a of baseApps) if (!draftHasApp(a && a.package)) removed.push(frozen({ section: 'apps', package: a && a.package }));
    const draftAppCommon = draftApps.filter(a => baseApp(a && a.package)).map(a => a.package);
    const baseAppCommon = baseApps.filter(a => draftHasApp(a && a.package)).map(a => a.package);
    for (let i = 0; i < draftAppCommon.length; i++) if (draftAppCommon[i] !== baseAppCommon[i]) {
      moved.push(frozen({ section: 'apps', package: draftAppCommon[i] }));
    }
    // 与 StudioPolicyScope.dirty(policy, original, 'rules') 逐字一致的判定
    // （LAN 标记不在三元组内，是 apps 页的改动）。
    const dirty = JSON.stringify(draftRules) !== JSON.stringify(baseRules) ||
      JSON.stringify(draftApps.map(triple)) !== JSON.stringify(baseApps.map(triple));
    return frozen({
      added: Object.freeze(added), removed: Object.freeze(removed),
      changed: Object.freeze(changed), moved: Object.freeze(moved), dirty: dirty
    });
  }

  global.StudioRulesEditor = Object.freeze({ validate: validate, annotate: annotate, diff: diff });
})(typeof window !== 'undefined' ? window : globalThis);

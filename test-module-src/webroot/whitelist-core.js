/* Pure whitelist logic, also exercised by Node tests. No Android bridge here. */
(function (root) {
  'use strict';
  const packagePattern = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
  const compare = new Intl.Collator('zh-CN').compare;
  function validatePackages(packages) {
    if (!Array.isArray(packages) || packages.length > 10000 ||
        packages.some(p => typeof p !== 'string' || !packagePattern.test(p)) ||
        new Set(packages).size !== packages.length) throw new Error('白名单不是有效的、不重复的包名 JSON 数组');
    return packages;
  }
  function mergeApps(names, infos, selected) {
    const apps = new Map();
    for (const name of names) {
      if (packagePattern.test(name)) apps.set(name, { packageName: name, label: name, installed: true, isSystem: null, users: [] });
    }
    for (const info of infos) {
      if (!info || typeof info !== 'object') continue;
      const app = apps.get(info.packageName);
      if (!app || info.error) continue;
      app.label = typeof info.appLabel === 'string' && info.appLabel ? info.appLabel : app.label;
      if (typeof info.isSystem === 'boolean') app.isSystem = info.isSystem;
      if (Number.isInteger(info.userId) && !app.users.includes(info.userId)) app.users.push(info.userId);
    }
    // Keep unavailable/uninstalled/work-profile names until explicitly unchecked.
    for (const name of selected) {
      if (!apps.has(name)) apps.set(name, { packageName: name, label: name, installed: false, isSystem: null, users: [] });
    }
    for (const app of apps.values()) app.searchKey = `${app.label}\n${app.packageName}`.toLowerCase();
    return [...apps.values()].sort((a, b) => compare(a.label, b.label) || compare(a.packageName, b.packageName));
  }
  function predicate(query, filter, selected) {
    const text = query.trim().toLowerCase();
    return app => {
      if (filter === 'selected' && !selected.has(app.packageName)) return false;
      if (filter === 'user' && app.isSystem !== false) return false;
      if (filter === 'system' && app.isSystem !== true) return false;
      return !text || app.searchKey.includes(text);
    };
  }
  function matches(app, query, filter, selected) {
    return predicate(query, filter, selected)({ ...app, searchKey: `${app.label}\n${app.packageName}`.toLowerCase() });
  }
  function shellQuote(value) { return "'" + value.replace(/'/g, "'\\''") + "'"; }
  const api = { validatePackages, mergeApps, matches, predicate, shellQuote };
  root.TestWhitelist = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);

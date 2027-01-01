// layout.js 是 WebUI 页面布局的唯一数据源与校验器：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ pages, compile })：pages 为冻结的默认布局
//     纯数据（本文件内唯一的布局表，tabs 等视图均由 compile 从它派生，
//     不存在第二份布局表）；
//   - compile(pages) 为纯函数：校验入参后生成全量冻结的副本，返回
//     { pages, tabs, page(id), owner(componentId) }，其中 pages 为按序的
//     页面副本数组，tabs 为顶级页按序数组（与 pages 同源同引用的派生
//     视图），page / owner 返回页面对象或 undefined；
//   - 校验强制：合法 id（小写字母开头，仅含小写字母、数字、连字符）、
//     非空白标题、页面 id 与组件 id 全局唯一、父子仅一级且父必须是已
//     存在的顶级页、快捷目标必须是已存在的组件（快捷不创建实例）；
//   - 所有拒绝均为固定中文 Error（code 为 layout.invalid），不回显
//     任何入参内容；
//   - 不写 DOM、不依赖任何框架，compile 绝不修改入参。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioLayout) return;

  const ID_RE = /^[a-z][a-z0-9-]*$/;
  const ALLOWED_KEYS = Object.freeze(['id', 'title', 'components', 'parent', 'shortcuts']);

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('布局数据无效：' + reason);
    error.code = 'layout.invalid';
    return error;
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function validId(value) {
    return typeof value === 'string' && ID_RE.test(value);
  }

  // 默认布局：唯一的布局表，顶级页在前，设置子页按序跟随其后。
  const DEFAULT_PAGES = [
    { id: 'overview', title: '总览', components: ['service-status', 'traffic', 'ai-link', 'shared'], shortcuts: ['apps-editor', 'logs-view'] },
    { id: 'groups', title: '分组', components: ['group-runtime', 'group-editor'] },
    { id: 'subscriptions', title: '订阅', components: ['subscription-editor'] },
    { id: 'settings', title: '设置', components: ['settings-menu'] },
    { id: 'apps', title: '应用白名单', components: ['apps-editor'], parent: 'settings' },
    { id: 'rules', title: '分流规则', components: ['rules-editor'], parent: 'settings' },
    { id: 'home', title: '回家与内网', components: ['home-editor'], parent: 'settings' },
    { id: 'network', title: '网络设置', components: ['network-editor'], parent: 'settings' },
    { id: 'core', title: '核心管理', components: ['core-manager'], parent: 'settings' },
    { id: 'logs', title: '日志', components: ['logs-view'], parent: 'settings' },
    { id: 'history', title: '历史恢复', components: ['history-view'], parent: 'settings' },
    { id: 'about', title: '关于', components: ['about-info'], parent: 'settings' }
  ];

  // compile 为纯函数：不读不写任何外部状态，输出为入参的冻结副本。
  function compile(pages) {
    if (!Array.isArray(pages)) throw invalid('入参必须是按序的页面数组');
    const ids = new Set();
    const componentIds = new Set();
    const entries = [];
    for (let i = 0; i < pages.length; i++) {
      const entry = pages[i];
      if (!isPlainObject(entry)) throw invalid('每个页面都必须是对象');
      for (const key of Object.keys(entry)) {
        if (!ALLOWED_KEYS.includes(key)) throw invalid('页面包含不支持的字段');
      }
      if (!validId(entry.id)) throw invalid('页面 id 不合法');
      if (ids.has(entry.id)) throw invalid('页面 id 重复');
      if (typeof entry.title !== 'string' || entry.title.trim() === '') {
        throw invalid('页面标题不能为空白');
      }
      if (!Array.isArray(entry.components)) throw invalid('components 必须是组件 id 数组');
      for (const component of entry.components) {
        if (!validId(component)) throw invalid('组件 id 不合法');
        if (componentIds.has(component)) throw invalid('组件 id 重复');
        componentIds.add(component);
      }
      if (entry.parent !== undefined && !validId(entry.parent)) {
        throw invalid('parent 必须是页面 id');
      }
      if (entry.shortcuts !== undefined) {
        if (!Array.isArray(entry.shortcuts)) throw invalid('shortcuts 必须是组件 id 数组');
        const seen = new Set();
        for (const shortcut of entry.shortcuts) {
          if (!validId(shortcut)) throw invalid('快捷目标 id 不合法');
          if (seen.has(shortcut)) throw invalid('快捷目标重复');
          seen.add(shortcut);
        }
      }
      ids.add(entry.id);
      entries.push(entry);
    }
    // 第二遍：跨页约束（父子仅一级、快捷目标必须已存在）。
    const byId = new Map();
    for (const entry of entries) byId.set(entry.id, entry);
    for (const entry of entries) {
      if (entry.parent !== undefined) {
        const parent = byId.get(entry.parent);
        if (parent === undefined) throw invalid('父页面不存在');
        // 父页自身还有 parent（含自指）即超过一级。
        if (parent.parent !== undefined) throw invalid('父子层级仅允许一级');
      }
      if (entry.shortcuts !== undefined) {
        for (const shortcut of entry.shortcuts) {
          // 快捷只允许指向已存在的组件，绝不创建实例。
          if (!componentIds.has(shortcut)) throw invalid('快捷目标必须是已存在的组件');
        }
      }
    }
    // 生成全量冻结副本：不共享入参的任何数组或对象。
    const copies = entries.map(function (entry) {
      const copy = { id: entry.id, title: entry.title, components: Object.freeze(entry.components.slice()) };
      if (entry.parent !== undefined) copy.parent = entry.parent;
      if (entry.shortcuts !== undefined) copy.shortcuts = Object.freeze(entry.shortcuts.slice());
      return Object.freeze(copy);
    });
    const frozenPages = Object.freeze(copies);
    const byCopy = new Map(copies.map(function (page) { return [page.id, page]; }));
    const tabs = Object.freeze(copies.filter(function (page) { return page.parent === undefined; }));
    const owners = new Map();
    for (const page of copies) {
      for (const component of page.components) owners.set(component, page);
    }
    return Object.freeze({
      pages: frozenPages,
      tabs: tabs,
      page: function (id) { return byCopy.get(id); },
      owner: function (componentId) { return owners.get(componentId); }
    });
  }

  // 冻结默认布局表（浅层键已全部是不可变字符串）。
  for (const entry of DEFAULT_PAGES) {
    Object.freeze(entry.components);
    if (entry.shortcuts !== undefined) Object.freeze(entry.shortcuts);
    Object.freeze(entry);
  }
  Object.freeze(DEFAULT_PAGES);

  global.StudioLayout = Object.freeze({ pages: DEFAULT_PAGES, compile: compile });
})(typeof window !== 'undefined' ? window : globalThis);

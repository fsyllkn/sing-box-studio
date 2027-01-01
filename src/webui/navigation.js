// navigation.js 是 WebUI 导航壳的唯一装配器：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ mount })：mount(root, layout, factories) 只在
//     传入的空 root 内一次性构建整个导航壳——按 layout.tabs 生成一级页
//     按钮，按 layout.pages 生成页面面板与组件 slot（面板内 slot 按
//     components 顺序），按 parent 派生设置子页入口（挂在父页面板内、
//     按 pages 顺序）与子页面板内的返回父页按钮，按 shortcuts 和 owner
//     生成快捷入口（按钮显示目标页标题，点击经 open 路由）；组件调度
//     整体委托给 StudioLifecycle.create：factories 原样透传，slot 查找
//     函数恒返回同一组件 slot 元素；
//   - root 必须是空元素且未被占用，重复挂载整体拒绝；layout 必须是
//     StudioLayout.compile 的结果，factories 必须是组件 id → 工厂 的
//     Map；一切拒绝都发生在写 root 之前；
//   - 面板用 hidden 切换；四个一级按钮用 aria-pressed 表达选中（子页
//     只高亮其父页按钮），所有导航按钮用 aria-controls 指向目标面板；
//   - show 与 open 走同一个切换函数：先把目标面板同步为可见（组件
//     activate 钩子内即可测量真实尺寸），再交给生命周期切换；路由或
//     工厂校验失败、以及激活钩子内重入切换，最终都按生命周期的真实
//     current 收敛，绝不把 DOM 留在失败的目标页上；
//   - 控制器仅含 show(pageId)、open(componentId)（经 owner 路由到所属
//     页、定位同一 slot 并 focus）、destroy() 与只读 current（当前页面
//     id，未选中为 null）；
//   - 初始按 document.hidden 决定是否激活，并监听 visibilitychange 同步
//     生命周期可见性；destroy 幂等：解绑监听、释放生命周期、清空
//     root 并解除占用，之后可重新挂载；
//   - 所有拒绝均为固定中文 Error（code 为 navigation.invalid），不回显
//     任何入参内容；DOM 仅用 createElement 与 textContent 构建，不写
//     任何样式，不接入任何旧页面，不触达任何真实设备。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioNavigation) return;

  // 挂载占用表：destroy 后解除占用，允许对清空的 root 重新挂载。
  const mountedRoots = new WeakSet();

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('导航无效：' + reason);
    error.code = 'navigation.invalid';
    return error;
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function mount(root, layout, factories) {
    if (root === null || root === undefined || root.nodeType !== 1) {
      throw invalid('挂载点必须是元素');
    }
    if (root.firstChild !== null) throw invalid('挂载点必须为空');
    if (mountedRoots.has(root)) throw invalid('挂载点已被占用');
    if (!isPlainObject(layout) || !Array.isArray(layout.pages) ||
      typeof layout.page !== 'function' || typeof layout.owner !== 'function') {
      throw invalid('layout 必须是 StudioLayout.compile 的结果');
    }
    if (!isPlainObject(factories) || typeof factories.has !== 'function' ||
      typeof factories.get !== 'function') {
      throw invalid('factories 必须是组件 id 到工厂的 Map');
    }
    if (!isPlainObject(global.StudioLifecycle) ||
      typeof global.StudioLifecycle.create !== 'function') {
      throw invalid('缺少 StudioLifecycle');
    }
    const doc = global.document;
    if (!isPlainObject(doc) || typeof doc.createElement !== 'function' ||
      typeof doc.addEventListener !== 'function') {
      throw invalid('缺少 document');
    }

    // 组件 id → 同一 slot 元素：工厂与 open 共用，绝不二次创建。
    const slots = new Map();
    function slotOf(componentId) { return slots.get(componentId); }

    // 先建生命周期：后续构建只做不会失败的 DOM 装配，任何拒绝都发生在写 root 之前。
    const lifecycle = global.StudioLifecycle.create(layout, factories, slotOf);

    const panels = new Map(); // 页面 id → 面板
    const tabButtons = new Map(); // 一级页 id → 按钮
    let destroyed = false;

    // 一级页按钮按 tabs 顺序生成。
    const bar = doc.createElement('nav');
    for (const tab of layout.tabs) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.dataset.page = tab.id;
      button.setAttribute('aria-controls', 'panel-' + tab.id);
      button.setAttribute('aria-pressed', 'false');
      button.textContent = tab.title;
      button.addEventListener('click', function () { show(tab.id); });
      bar.appendChild(button);
      tabButtons.set(tab.id, button);
    }
    root.appendChild(bar);

    // 面板按 pages 顺序生成：子页面板先放返回父页按钮，slot 按 components 顺序。
    for (const page of layout.pages) {
      const panel = doc.createElement('section');
      panel.id = 'panel-' + page.id;
      panel.dataset.page = page.id;
      panel.hidden = true;
      if (page.parent !== undefined) {
        const parent = layout.page(page.parent);
        const back = doc.createElement('button');
        back.type = 'button';
        back.dataset.page = parent.id;
        back.setAttribute('aria-controls', 'panel-' + parent.id);
        back.textContent = '返回' + parent.title;
        back.addEventListener('click', function () { show(parent.id); });
        panel.appendChild(back);
      }
      for (const componentId of page.components) {
        const slot = doc.createElement('div');
        slot.dataset.component = componentId;
        slot.tabIndex = -1;
        panel.appendChild(slot);
        slots.set(componentId, slot);
      }
      panels.set(page.id, panel);
      root.appendChild(panel);
    }

    // 子页入口：挂在父页面板内，按 pages 顺序（入口容器按需创建）。
    const entryLists = new Map();
    function entryListOf(parentId) {
      let list = entryLists.get(parentId);
      if (list === undefined) {
        list = doc.createElement('div');
        panels.get(parentId).appendChild(list);
        entryLists.set(parentId, list);
      }
      return list;
    }
    for (const page of layout.pages) {
      if (page.parent === undefined) continue;
      const entry = doc.createElement('button');
      entry.type = 'button';
      entry.dataset.page = page.id;
      entry.setAttribute('aria-controls', 'panel-' + page.id);
      entry.textContent = page.title;
      entry.addEventListener('click', function () { show(page.id); });
      entryListOf(page.parent).appendChild(entry);
    }

    // 快捷入口：挂在所属页面板内，按钮显示目标页标题，点击经 open 路由到目标页。
    const shortcutLists = new Map();
    function shortcutListOf(pageId) {
      let list = shortcutLists.get(pageId);
      if (list === undefined) {
        list = doc.createElement('div');
        panels.get(pageId).appendChild(list);
        shortcutLists.set(pageId, list);
      }
      return list;
    }
    for (const page of layout.pages) {
      if (page.shortcuts === undefined) continue;
      for (const componentId of page.shortcuts) {
        const owner = layout.owner(componentId);
        const shortcut = doc.createElement('button');
        shortcut.type = 'button';
        shortcut.dataset.open = componentId;
        shortcut.setAttribute('aria-controls', 'panel-' + owner.id);
        shortcut.textContent = owner.title;
        shortcut.addEventListener('click', function () { open(componentId); });
        shortcutListOf(page.id).appendChild(shortcut);
      }
    }

    // 状态同步：仅指定页面板不隐藏；子页选中时高亮其父页一级按钮。
    // 不传参时以生命周期的真实 current 为准（切换失败回滚、重入收敛）。
    function syncDom(current) {
      const pageId = current === undefined ? lifecycle.current : current;
      let pressed = null;
      if (pageId !== null) {
        const page = layout.page(pageId);
        pressed = page.parent !== undefined ? page.parent : pageId;
      }
      panels.forEach(function (panel, id) {
        panel.hidden = id !== pageId;
      });
      tabButtons.forEach(function (button, tabId) {
        button.setAttribute('aria-pressed', String(tabId === pressed));
      });
    }

    // 统一切换函数：先让目标面板可见，再交给生命周期；任何失败（路由或
    // 工厂校验）与重入都以 finally 按真实 current 收敛，绝不留下中间态。
    function show(pageId) {
      if (destroyed) throw invalid('导航已销毁');
      if (typeof pageId !== 'string') throw invalid('页面 id 必须是字符串');
      if (layout.page(pageId) === undefined) throw invalid('页面不存在');
      syncDom(pageId);
      try {
        lifecycle.show(pageId);
      } finally {
        syncDom();
      }
    }

    function open(componentId) {
      if (destroyed) throw invalid('导航已销毁');
      if (typeof componentId !== 'string') throw invalid('组件 id 必须是字符串');
      const owner = layout.owner(componentId);
      if (owner === undefined) throw invalid('组件不属于任何页面');
      show(owner.id);
      // 定位工厂拿到的同一 slot 并聚焦。
      const slot = slots.get(componentId);
      if (slot !== undefined) slot.focus();
    }

    // 可见性：初始按 document.hidden 决定是否激活，之后跟随 visibilitychange。
    function onVisibility() {
      lifecycle.setVisible(!doc.hidden);
    }
    doc.addEventListener('visibilitychange', onVisibility);
    lifecycle.setVisible(!doc.hidden);

    function destroy() {
      if (destroyed) return; // 幂等
      destroyed = true;
      doc.removeEventListener('visibilitychange', onVisibility);
      lifecycle.destroy();
      root.replaceChildren();
      mountedRoots.delete(root);
    }

    const controller = Object.freeze({
      show: show,
      open: open,
      destroy: destroy,
      get current() { return destroyed ? null : lifecycle.current; }
    });
    mountedRoots.add(root);
    return controller;
  }

  global.StudioNavigation = Object.freeze({ mount: mount });
})(typeof window !== 'undefined' ? window : globalThis);

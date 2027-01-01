// lifecycle.js 是 WebUI 页面生命周期的唯一调度器：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ create })：create(layout, factories, slot)
//     返回冻结的控制器；layout 必须是 StudioLayout.compile 的结果，
//     factories 为组件 id → 同步工厂（slot(id)、id → 实例，实例可选
//     同步钩子 activate(signal) / deactivate() / destroy()）的 Map，
//     slot 为容器查找函数（本文件只透传给工厂，绝不直接触达 DOM）；
//   - 控制器仅含 show(pageId)、open(componentId)（经 layout.owner 路由
//     到所属页再显示）、setVisible(bool)、destroy() 与只读 current
//     （当前页面 id，未选中为 null）；
//   - 初始未选中且可见：组件按可见页面顺序懒创建、全局单实例，重复选择
//     同一可见页不重复激活；切页或隐藏一律先作废该次激活信号再停用全部
//     旧组件，实例与草稿保留，恢复（切回或重新可见）使用新信号；
//   - 非法路由、缺少工厂或非函数工厂在切换前整体拒绝（状态保持不变）；
//     任何工厂或钩子异常都只损失该组件本身，绝不阻止其他实例的创建与
//     清理；destroy 幂等并按创建顺序逐一释放；
//   - 重入安全：激活途中（钩子或工厂内）并发隐藏、销毁或切页都会立即
//     作废本次激活，剩余组件不再创建，未注册的过期工厂结果立即销毁、
//     绝不激活；abortActive 先解绑 controller 再 abort；
//   - 不写 DOM、不依赖任何状态管理框架。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioLifecycle) return;

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('生命周期无效：' + reason);
    error.code = 'lifecycle.invalid';
    return error;
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function create(layout, factories, slot) {
    if (!isPlainObject(layout) || !Array.isArray(layout.pages) ||
      typeof layout.page !== 'function' || typeof layout.owner !== 'function') {
      throw invalid('layout 必须是 StudioLayout.compile 的结果');
    }
    if (!isPlainObject(factories) || typeof factories.has !== 'function' ||
      typeof factories.get !== 'function') {
      throw invalid('factories 必须是组件 id 到工厂的 Map');
    }
    if (typeof slot !== 'function') throw invalid('slot 必须是容器查找函数');

    let currentId = null;
    let visible = true;
    let destroyed = false;
    // controller 为当前这一次激活的信号源；epoch 用于识别激活途中被并发切换作废的激活。
    let controller = null;
    let epoch = 0;
    // 实例表按创建顺序保存 record = { instance, active }，销毁按此顺序逐一释放。
    const instances = new Map();

    function ensureAlive() {
      if (destroyed) throw invalid('生命周期已销毁');
    }

    // 目标页在切换前整体校验：页面存在且每个组件都有工厂。
    function targetPage(pageId) {
      if (typeof pageId !== 'string') throw invalid('页面 id 必须是字符串');
      const page = layout.page(pageId);
      if (page === undefined) throw invalid('页面不存在');
      for (let i = 0; i < page.components.length; i++) {
        const id = page.components[i];
        if (!factories.has(id)) throw invalid('缺少组件工厂');
        if (typeof factories.get(id) !== 'function') throw invalid('组件工厂必须是函数');
      }
      return page;
    }

    // 钩子仅同步调用；单个钩子抛错只损失该组件本身，不阻断其他实例的清理。
    function hook(instance, name, arg) {
      if (instance === null || instance === undefined) return;
      const fn = instance[name];
      if (typeof fn !== 'function') return;
      try {
        if (arg === undefined) fn.call(instance);
        else fn.call(instance, arg);
      } catch (error) {
        // 吞掉本次异常，保证其余实例继续创建与清理。
      }
    }

    function abortActive() {
      if (controller === null) return;
      const current = controller;
      controller = null; // 先解绑再 abort：abort 期间的重入不再看到旧 controller
      current.abort();
    }

    function deactivateAll() {
      instances.forEach(function (record) {
        if (!record.active) return;
        record.active = false;
        hook(record.instance, 'deactivate');
      });
    }

    // 每次恢复都是新的一次激活：新信号、按页面组件顺序懒创建单实例。
    // 钩子或工厂内的重入（隐藏、销毁、切页）会立即作废本次激活。
    function activate(page) {
      if (destroyed) return;
      epoch += 1;
      const mine = epoch;
      const source = new AbortController();
      controller = source;
      const signal = source.signal;
      // 等效失效标记：已销毁、被并发切换（epoch 或 controller 被替换）或信号已作废。
      function stale() {
        return destroyed || epoch !== mine || controller !== source || signal.aborted;
      }
      for (let i = 0; i < page.components.length; i++) {
        if (stale()) return;
        const id = page.components[i];
        let record = instances.get(id);
        if (record === undefined) {
          const factory = factories.get(id);
          if (typeof factory !== 'function') continue;
          let instance;
          try {
            instance = factory(slot(id), id);
          } catch (error) {
            continue;
          }
          // 工厂返回后若已被重入作废：结果立即销毁，不注册、不激活。
          if (stale()) {
            hook(instance, 'destroy');
            return;
          }
          record = { instance: instance, active: false };
          instances.set(id, record);
        }
        record.active = true;
        hook(record.instance, 'activate', signal);
      }
    }

    // 切页统一路径：先作废该次激活信号，再停用全部旧组件；实例与草稿保留。
    function switchTo(page) {
      abortActive();
      deactivateAll();
      currentId = page.id;
      if (visible) activate(page);
    }

    function show(pageId) {
      ensureAlive();
      const page = targetPage(pageId);
      // 重复选择同一可见页不重复激活。
      if (pageId === currentId && visible) return;
      switchTo(page);
    }

    function open(componentId) {
      ensureAlive();
      if (typeof componentId !== 'string') throw invalid('组件 id 必须是字符串');
      const owner = layout.owner(componentId);
      if (owner === undefined) throw invalid('组件不属于任何页面');
      show(owner.id);
    }

    function setVisible(next) {
      ensureAlive();
      const want = Boolean(next);
      if (want === visible) return;
      if (!want) {
        abortActive();
        deactivateAll();
        visible = false;
        return;
      }
      visible = true;
      if (currentId !== null) activate(layout.page(currentId));
    }

    function destroy() {
      if (destroyed) return; // 幂等
      destroyed = true;
      abortActive();
      deactivateAll();
      instances.forEach(function (record) {
        hook(record.instance, 'destroy');
      });
      instances.clear();
      currentId = null;
      visible = false;
    }

    return Object.freeze({
      show: show,
      open: open,
      setVisible: setVisible,
      destroy: destroy,
      get current() { return currentId; }
    });
  }

  global.StudioLifecycle = Object.freeze({ create: create });
})(typeof window !== 'undefined' ? window : globalThis);

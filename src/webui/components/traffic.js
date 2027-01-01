// traffic.js 是 WebUI 的实时速率卡片组件：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ factory })：factory(state, bridge, template)
//     返回 (slot) => 实例 的生命周期工厂，实例带 activate(signal) /
//     deactivate() / destroy()，与 StudioLifecycle 的组件契约一致；
//     state 必须是 StudioServiceState 的状态源（subscribe / refresh），
//     bridge 必须是带 trafficTotals 的只读桥（如 StudioBridge），
//     template 必须是由可信 studio-traffic.html 生成的 HTMLTemplateElement；
//   - 模板内容整体克隆进 slot（content 的深拷贝），绝不写 innerHTML、
//     绝不做 HTML 字符串拼接；元素查找一律限定在 slot 内的
//     querySelector('#id')，不做全局 id 查找；
//   - 速率、连接、静默与退避算法全部复用根目录 studio-traffic.js 的
//     window.createStudioTraffic，仅以新参数注入：active（组件自身是否
//     处于激活页且可见）、lookup（slot 内查找）、readTotals（经
//     bridge.trafficTotals() 读取旧版快照），本文件绝不重写算法；
//   - activate(signal) 订阅状态源；每次快照映射为 state（service ===
//     'on'）与 panel（port: panelPort、secret: hasSecret）并 tick 一次：
//     读取失败或服务停机清旧数据并断开，切页或隐藏先 pause（断开并清
//     旧速率、保留历史），且绝不凭旧快照重连——重新激活必须等新快照
//     落定后再连接；destroy 解绑开关、停止采集并清空 slot；
//   - 不引用任何页面名：组件挂在哪个页面完全由布局数据决定。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioTrafficCard) return;

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('实时速率卡片无效：' + reason);
    error.code = 'traffic-card.invalid';
    return error;
  }

  // 模板元素识别：元素节点、标签 template 且带可克隆的 content 片段。
  function isTemplate(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
      value.nodeType === 1 && value.tagName.toLowerCase() === 'template' &&
      value.content !== null && typeof value.content === 'object' &&
      value.content.nodeType === 11 &&
      typeof value.content.cloneNode === 'function';
  }

  function factory(state, bridge, template) {
    if (state === null || typeof state !== 'object' || Array.isArray(state) ||
      typeof state.subscribe !== 'function' || typeof state.refresh !== 'function') {
      throw invalid('state 必须是服务状态源');
    }
    if (bridge === null || typeof bridge !== 'object' || Array.isArray(bridge) ||
      typeof bridge.trafficTotals !== 'function') {
      throw invalid('bridge 必须是带 trafficTotals 的只读桥');
    }
    if (!isTemplate(template)) {
      throw invalid('template 必须是可信的模板元素');
    }
    return function (slot) {
      if (slot === null || typeof slot !== 'object' ||
        typeof slot.appendChild !== 'function') {
        throw invalid('slot 必须是容器元素');
      }
      if (typeof global.createStudioTraffic !== 'function') {
        throw invalid('缺少 createStudioTraffic');
      }

      // 可信模板整体深克隆进 slot：本文件唯一的 DOM 写入。
      slot.appendChild(template.content.cloneNode(true));
      // 元素查找限定在 slot 内，绝不全局查找。
      const lookup = function (id) { return slot.querySelector('#' + id); };

      let active = false;
      let alive = true;
      // 最近一次服务快照：停用或读取失败即置空，绝不凭旧快照重连。
      let snapshot = null;

      // 全部采集行为复用根目录 studio-traffic.js；这里只做状态源映射：
      // service === 'on' 才算运行，panel 携带端口与是否带密钥。
      const widget = global.createStudioTraffic({
        active: function () { return active; },
        state: function () {
          return snapshot !== null && snapshot.service === 'on' ? 'on' : 'off';
        },
        panel: function () {
          if (snapshot === null) return null;
          return { port: snapshot.panelPort, secret: snapshot.hasSecret };
        },
        lookup: lookup,
        readTotals: function () { return bridge.trafficTotals(); }
      });

      // 状态源回调：停用或销毁后一律忽略迟到快照；快照 null 表示读取
      // 失败或数据非法，同样映射为停机并 tick，由复用逻辑清旧断开。
      function onSnapshot(next) {
        if (!alive || !active) return;
        snapshot = next;
        widget.tick();
      }

      function activate(signal) {
        if (!alive || active) return;
        active = true;
        snapshot = null; // 重新激活不保留旧快照：等新快照落定再连接
        state.subscribe(signal, onSnapshot);
      }

      function deactivate() {
        active = false;
        snapshot = null;
        widget.pause(); // 切页或隐藏：断开、清旧速率，保留历史
      }

      function destroy() {
        if (!alive) return; // 幂等
        alive = false;
        active = false;
        snapshot = null;
        widget.destroy(); // 解绑开关、停止采集并作废在途结果
        slot.replaceChildren(); // 清空克隆内容
      }

      return Object.freeze({
        activate: activate,
        deactivate: deactivate,
        destroy: destroy
      });
    };
  }

  global.StudioTrafficCard = Object.freeze({ factory: factory });
})(typeof window !== 'undefined' ? window : globalThis);

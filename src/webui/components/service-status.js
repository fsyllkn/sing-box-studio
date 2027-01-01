// service-status.js 是 WebUI 的服务运行状态组件：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ factory })：factory(state) 返回生命周期工厂
//     (slot) => 实例；实例带 activate(signal) / deactivate() / destroy()，
//     与 StudioLifecycle 的组件契约一致；state 必须是 StudioServiceState
//     的状态源（subscribe / refresh）；
//   - 文案保持原 webroot whitelist.js showStatus 的运行态语义（正式名
//     Studio）：标题按 service/status 映射，source=complete 时 running
//     显示完整 Sing-box 配置；off 绝不显示运行中；完整配置不一致警告、
//     来源计数与耗时行逐条按原条件呈现，毫秒一律换算为一位小数秒；
//     selectedComplete 与实际 source 相互独立，绝不交叉推断；
//   - 读取中、读取失败与每次状态更换都先清空旧信息再渲染；失败与非法
//     数据只显示固定中文提示，绝不透传错误原文，绝不显示密钥；
//   - activate 订阅状态源，deactivate 后按钮禁用且忽略迟到回调；销毁
//     清空全部内容；不迁移写操作/开关，不轮询：手动刷新单击只调一次
//     state.refresh()；
//   - 只用 createElement/textContent 构建原生 DOM：不做 HTML 字符串
//     拼接、不用全局 id 查找，不引用页面名。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioServiceStatus) return;

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('运行状态组件无效：' + reason);
    error.code = 'service-status.invalid';
    return error;
  }

  // 与原 whitelist.js 一致的运行状态词汇表。
  const LABELS = Object.freeze({
    setup: '初始化模式 · 代理分组已阻断',
    running: '用户配置',
    running_default_providers: '用户配置 · 默认节点',
    fallback: '默认配置 · 用户节点',
    default: '完整默认配置',
    building: '构建中', starting: '启动中', preparing: '修复缓存',
    error: '启动失败', exited: '核心退出', stopped: '已停止'
  });

  // 毫秒统一换算为一位小数秒。
  function seconds(ms) {
    return (ms / 1000).toFixed(1) + ' 秒';
  }

  // 状态标题：off 不显示运行中，未知服务回退固定文案。
  function titleText(s) {
    const labels = Object.assign({}, LABELS);
    if (s.source === 'complete') labels.running = '完整 Sing-box 配置';
    const text = {
      on: '运行中 · ' + labels[s.status],
      off: s.status === 'error' ? '已停止 · 上次启动失败' : '已停止',
      blocked: '请确认 Studio 已启用、安装已完成且原模块已停用',
      recovering: '守护进程运行中 · ' + (labels[s.status] || '恢复中'),
      stopping: '正在停止…'
    }[s.service];
    return text !== undefined ? text : '无法确认进程身份，请刷新状态';
  }

  // 附加行：警告、来源计数与耗时，逐条保留原条件，缺数据即少一行。
  function extraLines(s) {
    const result = [];
    if (s.service === 'on' && s.selectedComplete && s.source !== 'complete') {
      result.push('完整配置未在运行，若已重启请查看日志。');
    }
    if (s.service === 'on' && (s.source === 'web' || s.source === 'primary')) {
      result.push('节点来源：' + (s.source === 'web' ? '订阅页' : '自定义清单') +
        ' · 已加载 ' + s.providerCount + ' 个');
    }
    if (s.timings !== undefined) {
      result.push('构建与检查 ' + seconds(s.timings.buildMs) +
        ' · 启动 ' + seconds(s.timings.launchMs) +
        (s.timings.repairMs > 0 ? ' · 修复 ' + seconds(s.timings.repairMs) : ''));
    }
    return result;
  }

  // 兜底/初始化提示：仅服务 on 且 setup 或兜底为空时出现。
  function hintText(s) {
    if (s.service !== 'on') return null;
    if (s.status === 'setup') {
      return '⚠️ 请先配置兜底节点。切换到「默认模板」，在「订阅」添加来源后再启动或重启核心。若 providers.json 已声明来源，请先补全对应节点或将清单改为 []。确认兜底可用后，再调整用户配置。';
    }
    if (s.fallbackEmpty) {
      return '⚠️ 当前使用用户节点，尚未配置兜底。建议切换到「默认模板」，在「订阅」添加来源。';
    }
    return null;
  }

  function factory(state) {
    if (state === null || typeof state !== 'object' || Array.isArray(state) ||
      typeof state.subscribe !== 'function' || typeof state.refresh !== 'function') {
      throw invalid('state 必须是服务状态源');
    }
    return function (slot) {
      if (slot === null || typeof slot !== 'object' ||
        typeof slot.appendChild !== 'function') {
        throw invalid('slot 必须是容器元素');
      }

      const root = document.createElement('section');
      root.className = 'service-status-card';
      const heading = document.createElement('h3');
      heading.textContent = '运行状态';
      const title = document.createElement('span');
      title.setAttribute('role', 'status');
      title.className = 'service-status-title';
      const refresh = document.createElement('button');
      refresh.type = 'button';
      refresh.className = 'service-status-refresh';
      refresh.textContent = '刷新';
      refresh.disabled = true;
      const elapsed = document.createElement('div');
      elapsed.className = 'service-status-elapsed';
      const lines = document.createElement('div');
      lines.className = 'service-status-lines';
      const hint = document.createElement('p');
      hint.className = 'service-status-hint';
      hint.hidden = true;
      root.append(heading, title, ' ', refresh, elapsed, lines, hint);
      slot.appendChild(root);

      let active = false;
      let alive = true;

      // 读取中：先清空全部旧信息。
      function renderLoading() {
        title.textContent = '读取中…';
        elapsed.textContent = '';
        while (lines.firstChild) lines.removeChild(lines.firstChild);
        hint.textContent = '';
        hint.hidden = true;
      }

      // 每次渲染都是整体重写：状态更换与失败必然先清空旧信息。
      function render(snapshot) {
        if (!alive) return;
        if (snapshot === null) {
          title.textContent = '服务状态读取失败，请刷新状态。';
          elapsed.textContent = '';
          while (lines.firstChild) lines.removeChild(lines.firstChild);
          hint.textContent = '';
          hint.hidden = true;
          return;
        }
        title.textContent = titleText(snapshot);
        elapsed.textContent = snapshot.elapsedMs > 0
          ? '上次启动耗时 ' + seconds(snapshot.elapsedMs) : '';
        while (lines.firstChild) lines.removeChild(lines.firstChild);
        const list = extraLines(snapshot);
        for (let i = 0; i < list.length; i++) {
          const line = document.createElement('div');
          line.className = 'service-status-line';
          line.textContent = list[i];
          lines.appendChild(line);
        }
        const text = hintText(snapshot);
        hint.textContent = text === null ? '' : text;
        hint.hidden = text === null;
      }

      // 状态源回调：停用或销毁后一律忽略（迟到不写 DOM）。
      function onSnapshot(snapshot) {
        if (!alive || !active) return;
        render(snapshot);
      }

      // 手动刷新：单击一次只调一次 state.refresh()，在途时复用，不轮询。
      function onRefresh() {
        if (!alive || !active) return;
        renderLoading();
        state.refresh();
      }

      refresh.addEventListener('click', onRefresh);

      function activate(signal) {
        if (!alive || active) return;
        active = true;
        refresh.disabled = false;
        renderLoading();
        // 有缓存则同步回放覆盖读取中，无缓存则发起一次读取。
        state.subscribe(signal, onSnapshot);
      }

      function deactivate() {
        active = false;
        refresh.disabled = true;
      }

      function destroy() {
        if (!alive) return; // 幂等
        alive = false;
        active = false;
        refresh.removeEventListener('click', onRefresh);
        root.remove();
      }

      return Object.freeze({
        activate: activate,
        deactivate: deactivate,
        destroy: destroy
      });
    };
  }

  global.StudioServiceStatus = Object.freeze({ factory: factory });
})(typeof window !== 'undefined' ? window : globalThis);

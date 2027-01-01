// shared.js 是 WebUI 的热点与 USB 共享代理卡片组件：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ factory })：factory(bridge, context) 返回
//     (slot) => 实例 的生命周期工厂，实例带 activate(signal) /
//     deactivate() / destroy()，与 StudioLifecycle 的组件契约一致；
//   - bridge 必须是带 readShared(target) / saveShared(target, revision,
//     enabled) 的桥（直接复用 root-bridge.js 的 StudioBridge，本文件绝不
//     重写桥协议），context 必须是配置上下文：current() 返回
//     { target: 'custom' | 'defaults', selectedComplete: boolean,
//     busy: boolean }，subscribe(signal, fn) 在配置变化时通知 fn 且
//     不做初始回放；
//   - 仅激活且上下文有效且非 busy 才发起读取；target 为 custom 且
//     selectedComplete 时禁编辑（不发读取），defaults 始终可读写；写入前
//     复核最新 target、busy、complete 与 revision 有效，任一不符即回弹
//     绝不发写入；
//   - 保存中禁止重复写入；确认回执后提示待启动或重启核心，绝不启停
//     核心；失败一律固定中文文案且 version.blocked 单独区别；保存结果
//     未知必须禁用写入并提示重新读取，绝不自动重试；
//   - 切页、隐藏、目标变化（含切回原目标）、上下文无效与进入完整配置
//     都废弃旧结果（在途读取按序号作废）；保存发起后被停用或上下文被
//     替换时回执作废不渲染，落定后若已重新激活则只重读当前可读目标，
//     绝不重试写入；重新激活时若保存未完则不可再写；
//   - 只用 createElement/textContent 构建原生 DOM：不做 HTML 字符串
//     拼接、不用全局 id 查找、不引用任何页面名。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioSharedCard) return;

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('共享代理卡片无效：' + reason);
    error.code = 'shared-card.invalid';
    return error;
  }

  const REVISION_RE = /^[0-9a-f]{64}$/;
  const TARGETS = Object.freeze(new Set(['custom', 'defaults']));

  // 全部固定文案：失败与结果未知绝不透传错误原文。
  const HINT_DEFAULT = '先开启系统共享，修改后重启核心生效。';
  const HINT_LOADING = '正在读取共享代理状态…';
  const HINT_BUSY = '配置切换中，请稍候。';
  const HINT_COMPLETE = '完整配置模式下无法编辑共享代理。';
  const HINT_READ_FAIL = '共享代理状态读取失败，请刷新状态。';
  const HINT_SAVING = '正在保存共享代理设置…';
  const HINT_SAVED_ON = '热点代理已开启 · 待应用，请启动或重启核心。';
  const HINT_SAVED_OFF = '热点代理已关闭 · 待应用，请启动或重启核心。';
  const HINT_SAVE_FAIL = '共享代理保存失败，请刷新后重试。';
  const HINT_BLOCKED = 'WebUI 与模块版本不一致，已阻止保存共享代理。';
  const HINT_UNCERTAIN = '保存结果未知，请重新读取以确认。';

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  // 回执投影校验：恰好 revision（64 位小写十六进制）与 enabled（布尔）。
  function validReceipt(receipt) {
    if (!isPlainObject(receipt)) return false;
    const keys = Object.keys(receipt);
    if (keys.length !== 2 || !keys.includes('revision') || !keys.includes('enabled')) {
      return false;
    }
    return typeof receipt.revision === 'string' && REVISION_RE.test(receipt.revision) &&
      typeof receipt.enabled === 'boolean';
  }

  function factory(bridge, context) {
    if (!isPlainObject(bridge) || typeof bridge.readShared !== 'function' ||
      typeof bridge.saveShared !== 'function') {
      throw invalid('bridge 必须是带 readShared 与 saveShared 的桥');
    }
    if (!isPlainObject(context) || typeof context.current !== 'function' ||
      typeof context.subscribe !== 'function') {
      throw invalid('context 必须是配置上下文');
    }
    return function (slot) {
      if (slot === null || typeof slot !== 'object' ||
        typeof slot.appendChild !== 'function') {
        throw invalid('slot 必须是容器元素');
      }

      const root = document.createElement('section');
      root.className = 'studio-shared-card';
      const heading = document.createElement('h3');
      heading.textContent = '热点与 USB 共享';
      const label = document.createElement('label');
      label.className = 'studio-shared-label';
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.className = 'studio-shared-toggle';
      toggle.disabled = true;
      const name = document.createElement('span');
      name.textContent = '热点与 USB 共享代理';
      label.append(toggle, name);
      const refresh = document.createElement('button');
      refresh.type = 'button';
      refresh.className = 'studio-shared-refresh';
      refresh.textContent = '刷新';
      refresh.disabled = true;
      const hint = document.createElement('p');
      hint.className = 'studio-shared-hint';
      hint.setAttribute('role', 'status');
      hint.textContent = HINT_DEFAULT;
      root.append(heading, label, ' ', refresh, hint);
      slot.appendChild(root);

      let active = false;
      let alive = true;
      let state = null;          // 最近一次确认的 { revision, enabled }
      let loadedTarget = null;   // state 所属目标
      let saving = false;        // 在途保存：期间禁止再次写入
      let saveStale = false;     // 保存发起后被停用、目标被替换（含切回原目标）、上下文无效或进入完整配置
      let readSeq = 0;           // 在途读取的作废序号
      let pendingSeq = 0;        // 在途读取所属序号；与 readSeq 不一致即已作废

      // 配置上下文读取：任何异常或形态不符一律视为无效。
      function readContext() {
        try {
          const cur = context.current();
          if (!isPlainObject(cur) || !TARGETS.has(cur.target) ||
            typeof cur.selectedComplete !== 'boolean' ||
            typeof cur.busy !== 'boolean') {
            return null;
          }
          return cur;
        } catch (error) {
          return null;
        }
      }

      // 控件可用性：刷新仅要求激活且非保存中；开关还要求已有确认状态、
      // 上下文有效、非 busy、目标未变且非完整配置。
      function syncControls() {
        refresh.disabled = !alive || !active || saving;
        let editable = alive && active && !saving && state !== null;
        if (editable) {
          const cur = readContext();
          editable = cur !== null && !cur.busy && cur.target === loadedTarget &&
            !(cur.target === 'custom' && cur.selectedComplete);
        }
        toggle.disabled = !editable;
      }

      function renderLoading() {
        hint.textContent = HINT_LOADING;
        syncControls();
      }

      function renderBusy() {
        hint.textContent = HINT_BUSY;
        syncControls();
      }

      function renderCompleteMode() {
        hint.textContent = HINT_COMPLETE;
        toggle.checked = false;
        syncControls();
      }

      function renderReadFail() {
        hint.textContent = HINT_READ_FAIL;
        toggle.checked = false;
        syncControls();
      }

      function renderLoaded() {
        hint.textContent = HINT_DEFAULT;
        toggle.checked = state.enabled;
        syncControls();
      }

      function renderSaving() {
        hint.textContent = HINT_SAVING;
        toggle.disabled = true;
        refresh.disabled = true;
      }

      function renderSaved(enabled) {
        hint.textContent = enabled ? HINT_SAVED_ON : HINT_SAVED_OFF;
        toggle.checked = enabled;
        syncControls();
      }

      function renderUncertain() {
        hint.textContent = HINT_UNCERTAIN;
        toggle.checked = false;
        syncControls();
      }

      function renderSaveFail(blocked) {
        hint.textContent = blocked ? HINT_BLOCKED : HINT_SAVE_FAIL;
        toggle.checked = state !== null ? state.enabled : false;
        syncControls();
      }

      // 读取：仅激活且上下文有效非 busy 才发；custom 已选完整配置时禁编辑
      // 不发读取；迟到或作废结果按序号丢弃，绝不写 DOM。
      function startRead() {
        readSeq += 1;
        const mine = readSeq;
        state = null;
        const cur = readContext();
        if (cur === null) {
          loadedTarget = null;
          renderReadFail();
          return;
        }
        loadedTarget = cur.target;
        if (cur.target === 'custom' && cur.selectedComplete) {
          renderCompleteMode();
          return;
        }
        if (cur.busy) {
          renderBusy();
          return;
        }
        renderLoading();
        pendingSeq = mine;
        bridge.readShared(cur.target).then(function (receipt) {
          if (!alive || !active || mine !== readSeq) return;
          if (!validReceipt(receipt)) {
            renderReadFail();
            return;
          }
          state = receipt;
          renderLoaded();
        }, function () {
          if (!alive || !active || mine !== readSeq) return;
          renderReadFail();
        });
      }

      // 配置变化：目标变化（含切回原目标）、上下文无效与进入完整配置都
      // 废弃旧结果，保存中则作废回执等其落定后重读；同目标的 busy 解除
      // 且尚无状态与有效在途读取时补读。
      function onContextChange() {
        if (!alive || !active) return;
        const cur = readContext();
        if (cur === null) {
          readSeq += 1;
          state = null;
          loadedTarget = null;
          if (saving) {
            saveStale = true;
            return;
          }
          renderReadFail();
          return;
        }
        if (cur.target !== loadedTarget) {
          state = null;
          if (saving) {
            saveStale = true;
            return;
          }
          startRead();
          return;
        }
        if (cur.target === 'custom' && cur.selectedComplete) {
          readSeq += 1; // 进入完整配置：立即作废在途读取并禁写
          state = null;
          if (saving) {
            saveStale = true;
            return;
          }
          renderCompleteMode();
          return;
        }
        if (state === null && pendingSeq !== readSeq && !saving && !cur.busy) {
          startRead();
          return;
        }
        syncControls();
      }

      // 保存落定统一收口：发起保存的激活、目标或上下文已被替换（作废）
      // 时，回执一律不渲染、绝不重试写入；若已重新激活则只重新读取当前
      // 可读目标。
      function settleSave(apply) {
        saving = false;
        const stale = saveStale;
        saveStale = false;
        if (!alive) return;
        if (stale) {
          if (active) startRead();
          return;
        }
        apply();
      }

      // 写入：保存前复核最新 target、busy、complete 与 revision；保存中
      // 忽略再次拨动；确认回执提示待启动或重启，绝不启停核心。
      function onToggle() {
        if (!alive) return;
        if (!active) {
          toggle.checked = state !== null ? state.enabled : false;
          return;
        }
        if (saving) return; // 保存中：保持拨动，不再发写入
        const cur = readContext();
        if (state === null || cur === null || cur.busy ||
          cur.target !== loadedTarget ||
          (cur.target === 'custom' && cur.selectedComplete) ||
          !REVISION_RE.test(state.revision)) {
          toggle.checked = state !== null ? state.enabled : false;
          if (cur !== null && cur.target !== loadedTarget) startRead();
          return;
        }
        const enabled = toggle.checked;
        if (enabled === state.enabled) return;
        saving = true;
        const saveTarget = cur.target;
        renderSaving();
        bridge.saveShared(saveTarget, state.revision, enabled).then(function (receipt) {
          settleSave(function () {
            if (validReceipt(receipt)) {
              state = receipt;
              if (active) renderSaved(receipt.enabled);
            } else {
              state = null; // 回执不可信：与结果未知同等对待
              if (active) renderUncertain();
            }
          });
        }, function (error) {
          settleSave(function () {
            const code = error !== null && typeof error === 'object' &&
              typeof error.code === 'string' ? error.code : '';
            if (code === 'shared.uncertain') {
              state = null; // 结果未知：禁写并提示重读，不自动重试
              if (active) renderUncertain();
            } else if (active) {
              renderSaveFail(code === 'version.blocked');
            }
          });
        });
      }

      function onRefresh() {
        if (!alive || !active || saving) return;
        startRead();
      }

      toggle.addEventListener('change', onToggle);
      refresh.addEventListener('click', onRefresh);

      function activate(signal) {
        if (!alive || active) return;
        active = true;
        try {
          context.subscribe(signal, onContextChange);
        } catch (error) {
          // 通知缺失不阻断读取：上下文仍以 current() 为准。
        }
        if (saving) {
          renderSaving(); // 保存未完：不可再写，等其结束后重读
          return;
        }
        startRead();
      }

      function deactivate() {
        active = false;
        readSeq += 1; // 在途读取一律作废
        if (saving) saveStale = true; // 停用期间落定的保存回执作废
        syncControls();
      }

      function destroy() {
        if (!alive) return; // 幂等
        alive = false;
        active = false;
        readSeq += 1;
        toggle.removeEventListener('change', onToggle);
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

  global.StudioSharedCard = Object.freeze({ factory: factory });
})(typeof window !== 'undefined' ? window : globalThis);

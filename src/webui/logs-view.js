// logs-view.js 是 WebUI 日志页的无 DOM 类控制层，从
// test-module-src/webroot/whitelist.js 日志页（约 199-390 行）的
// renderLogs / showLogs / summaryText / 原文复制导出逻辑拆出：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ create, summaryText })：create(deps) 返回冻结的
//     { toggleKind, refresh, reset, copyRaw, exportRaw, copySummary,
//     exportSummary, destroy }；deps 的六个成员（logs / render /
//     confirm / writeClipboard / download / toast）都必须是函数，
//     非法入参以 logs-view.invalid 的固定中文错误同步抛出；
//   - 页面渲染完全交给注入的 render(model)，本文件不缓存任何 DOM 节点、
//     绝不触及页面文档对象，也不自行联网或读写存储；
//   - create 内维护当前日志模型 { kind, rawText, history, errors,
//     kernel, status }：kind 仅 core/service 两值且默认 service，
//     视图 kind 只能由 toggleKind 改变，读取回执绝不改视图；
//   - toggleKind 切换到不同有效 kind 时立即作废在途读取（代际 +1）、
//     释放旧 busy、清空原文并同步 render，已脱敏的摘要条目原样保留；
//     同 kind、非法值或销毁后均为无操作，切换本身不自动读取；
//   - refresh 捕获当前 kind 传给 deps.logs(kind)，带 busy 锁防重入
//     （busy 期间再次调用直接忽略），只接受同 kind 且同代际的回执：
//     成功才整体替换模型并 render；错类型或形态非法按失败处理（保留
//     旧模型，固定中文文案 toast 一次，绝不重试）；切换/reset/destroy
//     之后的过期回执无论成败一律静默，且绝不解开新周期的 busy；
//   - reset 清空 busy 与模型并回到初始 service，只 render 一次；
//   - 原文复制/导出在原文为空、读取在途（busy）或销毁时不确认也不
//     输出；必须先通过注入 confirm 的风险确认，确认前后都复核代际、
//     模型原文、kind 与 busy，拒绝确认或任何一步变化都不输出；摘要
//     路径不经确认直接输出，且只使用已脱敏的 history/errors/kernel
//     条目，绝不混入 rawText；
//   - 复制或导出失败统一以固定中文文案 toast(err) 一次，不重试；
//     过期的异步写失败不提示；reset 与 destroy 都会清空原文并作废
//     一切在途操作；
//   - destroy 后所有方法都可安全调用（一律无操作），并解除一切闭包
//     引用（deps 与模型置空）。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioLogsView) return;

  const KINDS = new Set(['core', 'service']);
  const RAW_FILE = 'studio-logs.txt';
  const SUMMARY_FILE = 'studio-logs-summary.txt';
  const COPY_RAW_RISK = '日志原文未经脱敏，可能包含服务器地址、账户、密钥等敏感信息。确定要复制原文吗？';
  const EXPORT_RAW_RISK = '导出的 txt 文件会保留未脱敏的敏感信息（地址、账户、密钥等），并一直留在设备存储中，直到你手动删除。确定要导出吗？';
  const OP_FAILED = '日志操作失败，请重试。';
  const LOAD_FAILED = '日志读取失败，请刷新重试。';

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参或读取内容。
  function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  // 初始模型：service 视图、空原文与空条目。
  function initialModel() {
    return { kind: 'service', rawText: '', history: [], errors: [], kernel: [], status: '' };
  }

  // 摘要只拼接已脱敏的 history/errors/kernel 条目，绝不包含 rawText。
  function summaryText(model) {
    const lines = [];
    if (model.kind !== 'core' && Array.isArray(model.history) && model.history.length) {
      lines.push('【服务启动记录】');
      for (const item of model.history) lines.push(String(item));
    }
    const diags = model.kind === 'core' ? model.kernel : model.errors;
    if (Array.isArray(diags) && diags.length) {
      lines.push(model.kind === 'core' ? '【内核错误与警告】' : '【错误与警告】');
      for (const item of diags) lines.push(String(item));
    }
    return lines.join('\n');
  }

  function create(deps) {
    if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) {
      throw fail('logs-view.invalid', 'deps 必须是包含六个函数成员的对象');
    }
    const need = {
      logs: 'logs 必须是读取当前日志模型的函数',
      render: 'render 必须是同步渲染回调函数',
      confirm: 'confirm 必须是风险确认函数',
      writeClipboard: 'writeClipboard 必须是写剪贴板函数',
      download: 'download 必须是本地下载函数',
      toast: 'toast 必须是提示函数'
    };
    for (const key of Object.keys(need)) {
      if (typeof deps[key] !== 'function') {
        throw fail('logs-view.invalid', need[key]);
      }
    }

    let model = initialModel();
    let busy = false;
    let destroyed = false;
    // 代际令牌：切换 kind、reset 与 destroy 都令在途回执作废，晚到的
    // 读取或写入绝不回填已清空的原文，也绝不解开新周期的 busy 锁。
    let generation = 0;

    function render() {
      deps.render(model);
    }

    function toggleKind(kind) {
      if (destroyed || !KINDS.has(kind) || kind === model.kind) return;
      // 切换到不同有效 kind：立即作废在途读取并释放旧 busy；原文立刻
      // 清空，已脱敏的摘要条目原样保留，切换本身不自动读取。
      generation += 1;
      busy = false;
      model = Object.assign({}, model, { kind: kind, rawText: '' });
      render();
    }

    async function refresh() {
      if (destroyed || busy) return;
      busy = true;
      const token = generation;
      const kind = model.kind;
      let next = null;
      let ok = false;
      try {
        next = await deps.logs(kind);
        ok = next !== null && typeof next === 'object' && !Array.isArray(next) &&
          next.kind === kind && typeof next.rawText === 'string';
      } catch (error) {
        ok = false;
      }
      // 过期回执（切换/reset/destroy 已接管）无论成败都静默，且绝不
      // 解开新周期的 busy。
      if (destroyed || token !== generation) return;
      busy = false;
      if (!ok) {
        // 错类型或形态非法按失败：保留旧模型，固定文案提示一次。
        deps.toast(LOAD_FAILED, true);
        return;
      }
      model = next;
      render();
    }

    // 原文输出的统一复核：销毁、busy、代际、kind 与模型原文全部一致
    // 才允许输出（销毁后模型已置空，必须先短路再读取）。
    function rawReady(token, kind, text) {
      if (destroyed || busy || token !== generation) return false;
      return model.kind === kind && model.rawText === text && text !== '';
    }

    async function copyRaw() {
      // 原文为空、读取在途或销毁时：不确认也不输出。
      if (destroyed || busy || model.rawText === '') return;
      const token = generation;
      const kind = model.kind;
      const text = model.rawText;
      // 拒绝确认则绝不触碰剪贴板。
      if (!deps.confirm(COPY_RAW_RISK)) return;
      // 确认后复核：任何一步变化都不输出。
      if (!rawReady(token, kind, text)) return;
      try {
        await deps.writeClipboard(text);
      } catch (error) {
        // 过期的异步写失败不提示。
        if (!destroyed && token === generation) deps.toast(OP_FAILED, true);
      }
    }

    function exportRaw() {
      if (destroyed || busy || model.rawText === '') return;
      const token = generation;
      const kind = model.kind;
      const text = model.rawText;
      // 拒绝确认则绝不发起下载。
      if (!deps.confirm(EXPORT_RAW_RISK)) return;
      if (!rawReady(token, kind, text)) return;
      try {
        deps.download(RAW_FILE, text);
      } catch (error) {
        deps.toast(OP_FAILED, true);
      }
    }

    async function copySummary() {
      if (destroyed) return;
      try {
        await deps.writeClipboard(summaryText(model));
      } catch (error) {
        if (!destroyed) deps.toast(OP_FAILED, true);
      }
    }

    function exportSummary() {
      if (destroyed) return;
      try {
        deps.download(SUMMARY_FILE, summaryText(model));
      } catch (error) {
        deps.toast(OP_FAILED, true);
      }
    }

    function reset() {
      if (destroyed) return;
      generation += 1;
      busy = false;
      model = initialModel();
      render();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      generation += 1;
      busy = false;
      // 解除一切闭包引用：deps 与模型都不再被持有。
      model = null;
      deps = null;
    }

    return Object.freeze({
      toggleKind: toggleKind,
      refresh: refresh,
      reset: reset,
      copyRaw: copyRaw,
      exportRaw: exportRaw,
      copySummary: copySummary,
      exportSummary: exportSummary,
      destroy: destroy
    });
  }

  global.StudioLogsView = Object.freeze({ create, summaryText });
})(typeof window !== 'undefined' ? window : globalThis);

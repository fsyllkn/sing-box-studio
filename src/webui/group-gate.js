// group-gate.js 是 WebUI 策略组运行时（picker 与诊断面板）共用的唯一
// API 门控，从 studio-group-wiring.js 的 groupOpenApi 逻辑拆出：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ create })：create(bridge, current, makeApi)
//     返回冻结的 { openApi }；bridge 必须是带 read 函数的只读桥（如
//     StudioBridge），current 与 makeApi 必须是函数，非法入参以
//     group-gate.invalid 的固定中文错误同步抛出；
//   - openApi() 不接受任何参数，每次操作固定流程：先读取 current() 的
//     { active, blocked, target, revision } 并捕获标量（要求 active ===
//     true、blocked === false、target 仅 custom/defaults、revision 为
//     非空字符串），再 await bridge.read('service.status')（每次重新
//     读取，本文件绝不缓存），读取完成后复核 current() 仍可用且目标与
//     revision 均未变化，任何一步不过都拒绝且绝不调用 makeApi；
//   - 门控沿用 studio-group-wiring.js：service 必须 on；selectedComplete
//     必须严格 false 且 source 只允许 unknown/web/primary（不能
//     complete）；panelPort 必须是 1..65535 的安全整数；hasSecret 必须
//     是布尔；状态 running/running_default_providers 仅允许目标
//     custom，fallback/default 仅允许目标 defaults，其余状态一律拒绝；
//   - 全部通过后才调用注入的 makeApi({ port, secret }) 并返回其结果：
//     makeApi 同步抛错或异步拒绝同样脱敏为 group-gate.unavailable 的
//     固定中文错误；本文件不自行联网、不提供任何 Shell 接口，也不接管
//     草稿与节点保护（仍由 picker 负责）；
//   - 所有错误统一为带 .code 的固定中文 Error，不回显异常原文、读取数据
//     或任何入参内容，不引用页面名。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioGroupGate) return;

  const READ_KEY = 'service.status';

  // 门控词汇：目标两值、允许的配置来源三值（不含 complete）、仅 custom 的
  // 运行状态与仅 defaults 的运行状态。
  const TARGETS = new Set(['custom', 'defaults']);
  const SOURCES = new Set(['unknown', 'web', 'primary']);
  const CUSTOM_RUNNING = new Set(['running', 'running_default_providers']);
  const DEFAULTS_RUNNING = new Set(['fallback', 'default']);

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参或读取内容。
  function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  // 读取并复核 current() 快照：仅接受 active === true、blocked === false、
  // target 为 custom/defaults、revision 为非空字符串；合法时立即捕获标量
  // 并返回 { target, revision }（不保留原对象引用，之后的改写不影响捕获
  // 值），其余任何形态都返回 null 由调用方按不可用处理。
  function snapshot(view) {
    if (view === null || typeof view !== 'object') return null;
    const active = view.active;
    const blocked = view.blocked;
    const target = view.target;
    const revision = view.revision;
    if (active !== true || blocked !== false) return null;
    if (typeof target !== 'string' || !TARGETS.has(target)) return null;
    if (typeof revision !== 'string' || revision === '') return null;
    return { target: target, revision: revision };
  }

  function create(bridge, current, makeApi) {
    if (bridge === null || typeof bridge !== 'object' || Array.isArray(bridge) ||
      typeof bridge.read !== 'function') {
      throw fail('group-gate.invalid', 'bridge 必须是带 read 函数的只读桥');
    }
    if (typeof current !== 'function') {
      throw fail('group-gate.invalid', 'current 必须是返回运行状态的函数');
    }
    if (typeof makeApi !== 'function') {
      throw fail('group-gate.invalid', 'makeApi 必须是函数');
    }

    // openApi：每次操作的完整门控流程，顺序见文件头注释。
    async function openApi() {
      if (arguments.length !== 0) {
        throw fail('group-gate.invalid', 'openApi 不接受任何参数');
      }
      // 第一步：读取 current() 并捕获标量；不可用（含抛错）直接拒绝。
      let first = null;
      try {
        first = snapshot(current());
      } catch (error) {
        first = null;
      }
      if (first === null) {
        throw fail('group-gate.unavailable', '当前不可操作策略组，请稍后重试。');
      }
      const target = first.target;
      const revision = first.revision;
      // 第二步：固定读取一次服务状态；本文件不持有任何缓存，任何失败
      // （含 bridge.read 同步抛错）都脱敏为固定中文错误。
      let data;
      try {
        data = await bridge.read(READ_KEY);
      } catch (error) {
        throw fail('group-gate.unavailable', '服务状态读取失败，请稍后重试。');
      }
      // 第三步：复核 current() 仍可用，且目标与 revision 均未变化。
      let again = null;
      try {
        again = snapshot(current());
      } catch (error) {
        again = null;
      }
      if (again === null) {
        throw fail('group-gate.unavailable', '当前不可操作策略组，请稍后重试。');
      }
      if (again.target !== target || again.revision !== revision) {
        throw fail('group-gate.stale', '策略组目标或版本已变化，请重新读取后再试。');
      }
      // 第四步：门控读取结果，顺序沿用 studio-group-wiring.js。
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw fail('group-gate.invalid', '服务状态数据无效。');
      }
      if (typeof data.hasSecret !== 'boolean') {
        throw fail('group-gate.invalid', '服务状态数据无效。');
      }
      if (data.service !== 'on') {
        throw fail('group-gate.off', '核心未运行，请先启动或重启核心。');
      }
      if (data.selectedComplete !== false || !SOURCES.has(data.source)) {
        throw fail('group-gate.complete', '完整配置模式下没有 Studio 策略组，无法切换节点。');
      }
      const port = data.panelPort;
      if (typeof port !== 'number' || !Number.isSafeInteger(port) ||
        port < 1 || port > 65535) {
        throw fail('group-gate.port', '核心面板端口未知，请刷新状态后再试。');
      }
      const status = data.status;
      if (CUSTOM_RUNNING.has(status)) {
        if (target !== 'custom') {
          throw fail('group-gate.target', '核心正在运行用户模板，请切换到用户模板并重新读取。');
        }
      } else if (DEFAULTS_RUNNING.has(status)) {
        if (target !== 'defaults') {
          throw fail('group-gate.target', '核心正在运行默认模板，请切换到默认模板并重新读取。');
        }
      } else {
        throw fail('group-gate.status', '核心当前状态不支持节点切换，请稍后重试或查看日志。');
      }
      // 全部通过：只交给注入的 makeApi，本文件不自行联网；makeApi 的
      // 同步抛错或异步拒绝同样脱敏为固定中文错误。
      try {
        return await makeApi({ port: port, secret: data.hasSecret });
      } catch (error) {
        throw fail('group-gate.unavailable', '策略组接口初始化失败，请稍后重试。');
      }
    }

    return Object.freeze({ openApi: openApi });
  }

  global.StudioGroupGate = Object.freeze({ create: create });
})(typeof window !== 'undefined' ? window : globalThis);

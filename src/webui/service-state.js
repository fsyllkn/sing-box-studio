// service-state.js 是 WebUI 服务运行状态读取的单目标状态源，供后续运行状态
// 与速率组件共用：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ create, readFresh })：create(bridge) 返回冻结的
//     { subscribe(signal, listener), refresh() }；bridge 必须是带 read 函数
//     的只读桥（如 StudioBridge），本文件只经 bridge.read('service.status')
//     读取，绝不拼接其他目标；
//   - subscribe 只接受未 abort 的激活信号与函数 listener：注册后立即按需
//     读取，已有有效缓存同步回放给新增订阅者，并发订阅与手动刷新复用同一
//     在途请求，成功后不自动轮询；listener 只收到冻结快照或 null，读取
//     失败或数据非法一律发 null 清除旧状态，绝不透传错误原文，listener
//     异常全部被隔离；
//   - signal abort 即解绑（不发 null）：最后一个解绑作废在途结果并清空
//     缓存，新激活必须重新读取，迟到的过期结果绝不投递、绝不写缓存，也
//     不影响新订阅者；
//   - refresh 无订阅时不发起请求，返回的 Promise 永不 reject，不产生
//     unhandled rejection；
//   - async readFresh(bridge) 仅接受一个带 read 函数的只读桥，每次同步
//     发起一次 service.status 读取，await 后复用同一投影，返回冻结快照或
//     null；参数、依赖、读取及校验异常均归 null，不重试、不轮询、不在
//     加载时调用，专供切换后复核，与 create 的订阅、缓存、在途及广播隔离；
//   - 严格校验并仅投影 src/backend/internal/service/snapshot.go 所列字段：
//     必选九字段齐全、枚举取值固定、服务 on 必配运行状态（非 on 允许滞后
//     的历史运行状态且不改写服务列）、整数非负且安全、端口 0..65535、
//     timings 可选但三列完整；selectedComplete 与 source 相互独立；额外键
//     一律拒绝，secret 只以布尔呈现，绝不透传任何额外内容；
//   - 不写 DOM、不引用页面名、不依赖任何状态管理框架。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioServiceState) return;

  const READ_KEY = 'service.status';

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('服务状态源无效：' + reason);
    error.code = 'service-state.invalid';
    return error;
  }

  // 与 snapshot.go 一致的固定词汇：服务六值、状态十二值（含五个运行态）、
  // 来源四值（web:N / primary:N 在后端已折算为 source + providerCount）。
  const SERVICES = new Set(['on', 'off', 'recovering', 'stopping', 'blocked', 'unknown']);
  const STATUSES = new Set(['running', 'running_default_providers', 'fallback', 'default',
    'setup', 'building', 'starting', 'preparing', 'error', 'exited', 'stopped', 'unknown']);
  const RUNNING = new Set(['running', 'running_default_providers', 'fallback', 'default', 'setup']);
  const SOURCES = new Set(['unknown', 'complete', 'web', 'primary']);

  // 必选九字段与可选 timings 三列：除此之外的任何键一律拒绝。
  const REQUIRED = ['service', 'status', 'elapsedMs', 'selectedComplete',
    'fallbackEmpty', 'source', 'providerCount', 'panelPort', 'hasSecret'];
  const TIMING_KEYS = ['buildMs', 'launchMs', 'repairMs'];

  // 非负整数且在安全范围内（端口另有上限）。
  function isCount(value) {
    return typeof value === 'number' && Number.isInteger(value) &&
      value >= 0 && Number.isSafeInteger(value);
  }

  // project 严格校验读取结果并投影为冻结快照；任何不合规形态一律返回
  // null（按失败处理），绝不透传原文或额外键。
  function project(data) {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
    const hasTimings = Object.prototype.hasOwnProperty.call(data, 'timings');
    if (Object.keys(data).length !== REQUIRED.length + (hasTimings ? 1 : 0)) return null;
    for (let i = 0; i < REQUIRED.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(data, REQUIRED[i])) return null;
    }
    const service = data.service;
    if (typeof service !== 'string' || !SERVICES.has(service)) return null;
    const status = data.status;
    if (typeof status !== 'string' || !STATUSES.has(status)) return null;
    // 仅服务 on 强制配运行状态：非 on 允许滞后的历史运行状态，不改写服务列。
    if (service === 'on' && !RUNNING.has(status)) return null;
    if (!isCount(data.elapsedMs)) return null;
    if (typeof data.selectedComplete !== 'boolean') return null;
    if (typeof data.fallbackEmpty !== 'boolean') return null;
    // selectedComplete 与 source 相互独立：不做任何交叉推断。
    const source = data.source;
    if (typeof source !== 'string' || !SOURCES.has(source)) return null;
    if (!isCount(data.providerCount)) return null;
    if (!isCount(data.panelPort) || data.panelPort > 65535) return null;
    if (typeof data.hasSecret !== 'boolean') return null;
    let timings = null;
    if (hasTimings) {
      const raw = data.timings;
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
      if (Object.keys(raw).length !== TIMING_KEYS.length) return null;
      for (let i = 0; i < TIMING_KEYS.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(raw, TIMING_KEYS[i])) return null;
        if (!isCount(raw[TIMING_KEYS[i]])) return null;
      }
      timings = Object.freeze({ buildMs: raw.buildMs, launchMs: raw.launchMs, repairMs: raw.repairMs });
    }
    const snapshot = { service: service, status: status, elapsedMs: data.elapsedMs };
    if (timings !== null) snapshot.timings = timings;
    snapshot.selectedComplete = data.selectedComplete;
    snapshot.fallbackEmpty = data.fallbackEmpty;
    snapshot.source = source;
    snapshot.providerCount = data.providerCount;
    snapshot.panelPort = data.panelPort;
    snapshot.hasSecret = data.hasSecret;
    return Object.freeze(snapshot);
  }

  async function readFresh(bridge) {
    try {
      if (arguments.length !== 1 || bridge === null || typeof bridge !== 'object' ||
        Array.isArray(bridge) || typeof bridge.read !== 'function') return null;
      return project(await bridge.read(READ_KEY));
    } catch (error) {
      return null;
    }
  }

  function create(bridge) {
    if (bridge === null || typeof bridge !== 'object' || Array.isArray(bridge) ||
      typeof bridge.read !== 'function') {
      throw invalid('bridge 必须是带 read 函数的只读桥');
    }

    // record = { signal, listener, onAbort }；订阅表按注册顺序保存。
    const subscribers = new Set();
    // cached 为冻结快照缓存，仅在存在订阅者时有效；最后一个解绑即清空。
    let cached = null;
    // flight 为进行中的读取；null 表示当前无在途请求。
    let flight = null;

    function isSignal(signal) {
      return signal !== null && typeof signal === 'object' &&
        signal.aborted === false && typeof signal.addEventListener === 'function';
    }

    // 单个订阅者解绑；最后一个解绑作废在途结果并清缓存。
    function detach(record) {
      subscribers.delete(record);
      if (subscribers.size === 0) {
        cached = null;
        flight = null;
      }
    }

    // emit 只投递冻结快照或 null；listener 异常全部隔离，不影响其他订阅者。
    function emit(value) {
      const records = Array.from(subscribers);
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        if (record.signal.aborted) continue;
        try {
          record.listener(value);
        } catch (error) {
          // 吞掉本次异常，保证其余订阅者照常收到投递。
        }
      }
    }

    // finish 是在途请求的唯一落点：已被作废或替换的请求整体丢弃；成功
    // 且校验通过则写缓存并广播，其余一律发 null 清除旧状态。
    function finish(current, data) {
      if (flight !== current) return;
      flight = null;
      if (subscribers.size === 0) {
        cached = null;
        return;
      }
      const snapshot = data === null ? null : project(data);
      cached = snapshot;
      emit(snapshot);
    }

    // launch 发起一次读取；bridge.read 同步抛错也归为失败，done 永不 reject。
    function launch() {
      const current = { done: null };
      flight = current;
      let read;
      try {
        read = bridge.read(READ_KEY);
      } catch (error) {
        read = Promise.reject(error);
      }
      current.done = new Promise(function (resolve) {
        Promise.resolve(read).then(function (data) {
          try {
            finish(current, data);
          } catch (error) {
            // 隔离：落点异常不影响 done 的落定。
          }
          resolve();
        }, function () {
          try {
            finish(current, null);
          } catch (error) {
            // 隔离：落点异常不影响 done 的落定。
          }
          resolve();
        });
      });
      return current;
    }

    // subscribe：注册后先回放已有有效缓存，再按需发起或复用在途读取。
    function subscribe(signal, listener) {
      if (!isSignal(signal)) throw invalid('signal 必须是未 abort 的激活信号');
      if (typeof listener !== 'function') throw invalid('listener 必须是函数');
      const record = { signal: signal, listener: listener };
      record.onAbort = function () {
        detach(record);
      };
      subscribers.add(record);
      try {
        signal.addEventListener('abort', record.onAbort);
      } catch (error) {
        subscribers.delete(record);
        throw invalid('signal 必须支持 abort 监听');
      }
      if (cached !== null) {
        try {
          listener(cached);
        } catch (error) {
          // 回放异常同样隔离。
        }
      }
      if (flight === null && cached === null && subscribers.size > 0) launch();
    }

    // refresh：无订阅不发请求；有在途则复用，否则发起一次读取。
    function refresh() {
      if (subscribers.size === 0) return Promise.resolve();
      if (flight === null) return launch().done;
      return flight.done;
    }

    return Object.freeze({ subscribe: subscribe, refresh: refresh });
  }

  global.StudioServiceState = Object.freeze({ create: create, readFresh: readFresh });
})(typeof window !== 'undefined' ? window : globalThis);

// subscription-reader.js 是订阅页读取的单目标数据源，从
// test-module-src/webroot/subscriptions.js 的 readPage 提取读取时序与
// 有效性判定，供订阅页组件复用：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ create })：create(rpc, current) 返回冻结的
//     { read(), invalidate() }；
//   - rpc 必须是函数：本文件只以 rpc('read') 与 rpc('complete') 两个只读
//     操作调用它（单参数字面量，绝不拼接其他输入），回执一律按 JSON 文本
//     解析；current 必须是函数：只读当前编辑目标，且严格仅接受字面量
//     'custom' / 'defaults' 两个字符串——undefined、null、任何其他取值或
//     抛错都令本次读取立即作废且不发起任何 rpc；
//   - 每次 read 取递增序号与调用时的目标，并在每个 await 前后复核：序号
//     仍是最新且目标未变才有效；因此同目标交错读取、切换目标与 invalidate
//     之后，只有最新一次 read 有效；
//   - 有效成功返回冻结的 {kind:'page',data}；'custom' 的 rpc('read') 失败
//     或 JSON 解析失败时，仅在仍有效时回退 rpc('complete')，成功且仍有效
//     返回 {kind:'complete',data:meta}；'defaults' 失败绝不回退；已失效
//     或迟到的结果（含失败）一律返回冻结的 {kind:'stale'}，且迟到失败绝
//     不再发起回退调用；
//   - invalidate() 令序号前进，使所有在途读取立即失效；
//   - 仍有效的最终失败以固定中文 Error（'读取失败，请重读配置。'，code
//     'subscription-reader.read'）拒绝，绝不透传异常原文、stderr 或任何
//     已读数据；create 的入参问题以 code 'subscription-reader.invalid'
//     的固定中文 Error 拒绝；
//   - 不写 DOM、不缓存任何数据：成功结果的 data 仅为本次 JSON 解析产物，
//     读取之间不保留引用。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioSubscriptionReader) return;

  // 入参问题的固定中文拒绝，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('订阅读取器无效：' + reason);
    error.code = 'subscription-reader.invalid';
    return error;
  }

  // 最终失败的固定中文错误：不携带异常原文、stderr 或数据。
  function failure() {
    const error = new Error('读取失败，请重读配置。');
    error.code = 'subscription-reader.read';
    return error;
  }

  function create(rpc, current) {
    if (typeof rpc !== 'function') throw invalid('rpc 必须是函数');
    if (typeof current !== 'function') throw invalid('current 必须是函数');

    // 递增序号：每次 read 与 invalidate 都会前进，旧序号一律作废。
    let epoch = 0;

    // 复核当前目标：current 抛错视作目标未知，与任何起始目标都不相等。
    function targetNow() {
      try {
        return current();
      } catch (error) {
        return null;
      }
    }

    async function run(seq, mine) {
      const valid = function () {
        return seq === epoch && targetNow() === mine;
      };

      // data === undefined 表示 rpc('read') 失败、同步抛错或 JSON 解析失败。
      let data;
      try {
        data = JSON.parse(await rpc('read'));
      } catch (error) {
        // 三种失败同路：仅 custom 可能回退。
      }
      if (data !== undefined) {
        if (!valid()) return Object.freeze({ kind: 'stale' });
        return Object.freeze({ kind: 'page', data: data });
      }

      // defaults 失败绝不回退。
      if (mine !== 'custom') {
        if (!valid()) return Object.freeze({ kind: 'stale' });
        throw failure();
      }
      // custom：仅仍有效才回退 complete，迟到失败不额外调用。
      if (!valid()) return Object.freeze({ kind: 'stale' });

      let meta;
      try {
        meta = JSON.parse(await rpc('complete'));
      } catch (error) {
        // 回退也失败：仍有效才报告最终失败。
      }
      if (meta !== undefined) {
        if (!valid()) return Object.freeze({ kind: 'stale' });
        return Object.freeze({ kind: 'complete', data: meta });
      }
      if (!valid()) return Object.freeze({ kind: 'stale' });
      throw failure();
    }

    function read() {
      const seq = ++epoch;
      const mine = targetNow();
      // 严格仅 custom / defaults 两种目标：undefined、null、抛错或任何
      // 其他取值都令本次读取立即作废，不发起任何 rpc。
      if (mine !== 'custom' && mine !== 'defaults') {
        return Promise.resolve(Object.freeze({ kind: 'stale' }));
      }
      return run(seq, mine);
    }

    function invalidate() {
      epoch++;
    }

    return Object.freeze({ read: read, invalidate: invalidate });
  }

  global.StudioSubscriptionReader = Object.freeze({ create: create });
})(typeof window !== 'undefined' ? window : globalThis);

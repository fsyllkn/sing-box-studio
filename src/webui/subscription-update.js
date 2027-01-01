// subscription-update.js 是订阅页远程订阅更新的单目标动作器，从
// test-module-src/webroot/subscriptions.js 约 137-175 行的更新泳道提取
// 单飞、序号与目标复核及失败文案脱敏，供订阅页组件复用：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ create })：create(request, current) 返回冻结
//     的 { start(tag), invalidate() }；
//   - request 必须是函数：本文件只以 request('update',{tag},30000) 调用
//     它——操作名、payload 形状与 30000 毫秒前端等待窗口均为固定字面
//     量，绝不拼接其他输入，每次受理的 start 恰好一次；current 必须是
//     函数：只读当前编辑目标与前端写锁，返回 {target,blocked}，仅当
//     target 严格等于 'custom' / 'defaults' 且 blocked 严格等于 false
//     才允许发起；current 抛错或返回形状损坏、目标非法、blocked 非严
//     格 false，一律令本次 start 立即同步拒绝；
//   - start 同步拒绝（单飞占用或 current 不允许）时返回 null 且不发
//     起任何 request；受理后返回 Promise：期间全局单飞，单飞中的再次
//     start 一律返回 null，invalidate 只作废旧结果、绝不提前放开单
//     飞，清理固定发生在本次 settle 之后；
//   - settle 后复核序号与目标：序号已前进（invalidate 或后续 start）
//     或目标已切换的迟到结果（含成功与失败）一律返回冻结的
//     {kind:'stale'}；仍有效时成功返回冻结的 {kind:'ok'}，失败返回冻结
//     的 {kind:'error',message}；
//   - 失败文案严格沿用原固定白名单与日志提示：白名单逐字枚举后端的
//     确切 die 文案，仅超时秒数（1-3 位）与 HTTP 状态（3 位）按数字变
//     化，其余一切（非 Error、伪造前缀、URL 与密钥等原文）一律折叠为
//     固定中文文案加日志提示，绝不透传 stderr；「请先启动 Test 并应用
//     配置。」的 Test 字样与后端脚本一样在构建时统一替换为 Studio 品
//     牌，源文件字面保持同步；
//   - 前端版本守卫：仅当错误的 studioVersionBlocked 严格等于 true 时
//     原样使用其 message（修剪尾部空白）且不追加日志提示——它从未到
//     达后端；标记不严格等于 true 的一切异常都必须逐字命中白名单，
//     否则折叠，伪造前缀绝不漏出；
//   - 不写 DOM、不缓存任何数据、不做日志、不联网、不执行任何外部命令。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioSubscriptionUpdate) return;

  // 严格枚举后端确切的 die 文案：伪造的「更新失败：」前缀走私不进
  // 来，原始 stderr 也到不了调用方，仅超时秒数（1-3 位）与 HTTP 状态
  // （3 位）数字可变。「Test」字样与订阅页和后端脚本一样在构建时统
  // 一替换为 Studio 品牌，字面保持同步。
  const KNOWN = /^(更新失败：(控制器拒绝连接，核心可能未在运行。|等待控制器响应超时（\d{1,3}s）。|控制器地址无法解析。|无法连接控制器。|控制器鉴权失败。|控制器密钥配置无效。)|核心更新失败（HTTP \d{3}）。|核心没有该订阅（HTTP 404），请核对模板并在总览重启核心。|该订阅未加载，请核对模板并在总览重启核心。|控制器未在本机监听。|控制器地址无效，请在总览重启核心。|配置有变，请重新读取订阅。|请先启动 Test 并应用配置。|操作忙，请稍后重试。|管理器命令超时，请刷新确认状态。)$/;
  // 失败结果固定追加的日志页提示与白名单外的兜底文案。
  const HINT = ' · 可到「日志」页查看已记录的失败。';
  const GENERIC = '更新失败，请重读配置。';

  // 入参问题的固定中文拒绝，不含任何入参内容。
  function invalid(reason) {
    const error = new Error('订阅更新器无效：' + reason);
    error.code = 'subscription-update.invalid';
    return error;
  }

  function create(request, current) {
    if (typeof request !== 'function') throw invalid('request 必须是函数');
    if (typeof current !== 'function') throw invalid('current 必须是函数');

    // 递增序号：每次 start 与 invalidate 都会前进，旧序号一律作废。
    let epoch = 0;
    // 全局单飞：在途时不受理新的 start，settle 之后才清理。
    let pending = false;

    // 发起门：仅 target 严格为 custom/defaults 且 blocked 严格为 false
    // 才返回该目标；current 抛错或返回形状损坏一律视作不允许。
    function gate() {
      let now;
      try {
        now = current();
      } catch (error) {
        return null;
      }
      if (!now || typeof now !== 'object') return null;
      if (now.target !== 'custom' && now.target !== 'defaults') return null;
      if (now.blocked !== false) return null;
      return now.target;
    }

    // 复核目标：current 抛错视作目标未知，与任何起始目标都不相等。
    function targetNow() {
      try {
        return current().target;
      } catch (error) {
        return null;
      }
    }

    async function flight(seq, mine, tag) {
      try {
        await request('update', { tag: tag }, 30000);
        if (seq === epoch && targetNow() === mine) {
          return Object.freeze({ kind: 'ok' });
        }
        return Object.freeze({ kind: 'stale' });
      } catch (error) {
        if (seq !== epoch || targetNow() !== mine) {
          return Object.freeze({ kind: 'stale' });
        }
        // message 仅当为字符串时可用：非 Error、缺 message 或非字符串
        // 文案一律视作空，走白名单折叠。
        const message = (error && typeof error.message === 'string' ? error.message : '')
          .replace(/\s+$/, '');
        // 只有前端版本守卫自带的布尔标记原样透出且不追加日志提示
        // （它从未到达后端）；后端 stderr 必须逐字命中白名单，否则折
        // 叠为固定文案，伪造前缀绝不漏出。
        if (error && error.studioVersionBlocked === true) {
          return Object.freeze({ kind: 'error', message: message });
        }
        return Object.freeze({ kind: 'error', message: (KNOWN.test(message) ? message : GENERIC) + HINT });
      } finally {
        pending = false;
      }
    }

    function start(tag) {
      if (pending) return null;
      const mine = gate();
      if (mine === null) return null;
      pending = true;
      const seq = ++epoch;
      return flight(seq, mine, tag);
    }

    function invalidate() {
      epoch++;
    }

    return Object.freeze({ start: start, invalidate: invalidate });
  }

  global.StudioSubscriptionUpdate = Object.freeze({ create: create });
})(typeof window !== 'undefined' ? window : globalThis);

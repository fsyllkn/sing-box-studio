// history-view.js 是策略页「历史」按钮（test-module-src/webroot/whitelist.js
// 968-993，id=history → backups 容器）的无 DOM 控制层。边界：该链路主要是
// 服务端回执直渲染——页面把 history 回执逐条画成「恢复」按钮，DOM 渲染、
// busy 锁、rpc 调用与 install 落位都留在页面，本文件只提取其中可独立复用
// 与测试的回执校验、展示映射与恢复确认预览：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ parse, planRestore })；
//   - parse(replyText, pageRevision)：replyText 是 history 回执的 JSON 文本。
//     回执契约（policy-settings.sh 105-113）为 {"revision":<64位小写十六
//     进制>,"backups":[备份ID…]}：修订由 revision() 的 sha256 产生，服务端
//     请求侧同样校验 ^[a-f0-9]{64}$（137 行）；备份 ID 由 valid_id（100-103）
//     限定 ^[0-9]{8}-[0-9]{6}-[0-9]+-[0-9a-f]{64}$（备份名 = date
//     '+%Y%m%d-%H%M%S'-PID-修订，224 行）；服务端 sort -r 最新在前（109）。
//     回执必须严格只有这两个键、类型与格式全部合规，否则以 code
//     'history-view.invalid' 的固定中文 Error 拒绝，绝不回显回执内容；
//     页面已有修订（truthy）而回执修订不同时，沿 973 行既有文案
//     「配置已变化，请重新读取后查看历史」（code 'history-view.stale'）拒绝。
//     返回冻结的 { revision, emptyText, entries }：entries 保持服务端顺序，
//     每条冻结 { id, stamp, tail, label }，stamp 取前 15 位（YYYYMMDD-
//     HHMMSS）、tail 取修订尾 6 位，label 沿 977 行「恢复 <stamp> · <tail>」，
//     只呈现时间与尾 6 位、不透出完整备份 ID；空列表固定文案「此模板暂无
//     历史」沿 975 行。
//   - planRestore(view, backupId, catalogReady, pageRevision)：点按某个
//     「恢复」按钮（978-988）所需的结构化预览。view 必须是 parse 结果形态、
//     backupId 必须来自 entries（页面只按已列条目渲染按钮），否则以
//     code 'history-view.invalid' 的固定中文拒绝；pageRevision truthy 且与
//     view.revision 不同时同样按既有文案以 'history-view.stale' 拒绝——
//     与服务端 restore 先校验修订（138 行）再校验备份 ID（174-177）的顺序
//     一致；catalogReady 为假时沿 980 行文案「模板目录不可用，请先重新
//     读取。」以 blocked 阻断且不给出 request（页面此时直接 return，绝不
//     发起 rpc）。就绪时返回冻结的 { blocked, confirmText, restores,
//     replaces, keeps, backupFirst, request, successText }：确认文案保留既有
//     告知，并明确整份 policy 恢复包含全局 IP 策略、独立的规则集下载
//     加速地址不受影响；范围元数据与同一句确认文案一致。
//     request 为 984 行既有载荷
//     {revision, backup}；成功文案沿 985 行。
//   - restore 的回执由页面 install（829-846，含 /^[0-9a-f]{64}$/ 与
//     version===1 校验）处理，不属于本文件；本文件不写 DOM、不联网、
//     不读写存储、不持有状态，两个函数均为纯映射：相同输入给出相等且
//     互不共享的冻结结果，也绝不修改任何入参。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioHistoryView) return;

  // 服务端契约（policy-settings.sh）：修订 64 位小写十六进制；备份 ID 为
  // 8 位日期-6 位时分秒-序号-64 位修订（valid_id 100-103，备份名 224 行）。
  const REVISION_RE = /^[0-9a-f]{64}$/;
  const ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9]+-[0-9a-f]{64}$/;

  // 固定中文文案：stale/empty/noCatalog/restored 取自既有页面，confirm
  // 补全 policy 的恢复范围；invalid 与 selection 是本层对页面
  // 不可能出现状态的守卫文案，同样不回显任何入参内容。
  const STALE_TEXT = '配置已变化，请重新读取后查看历史';
  const EMPTY_TEXT = '此模板暂无历史';
  const NO_CATALOG_TEXT = '模板目录不可用，请先重新读取。';
  const CONFIRM_TEXT = '恢复此模板的自定义策略开关、应用、规则、分组和全局 IP 策略？相关草稿将被替换，服务状态、回家路由和规则集下载加速地址不受影响。恢复前会备份现有文件。';
  const RESTORED_TEXT = '已恢复策略与名单，请检查后在总览启动或重启核心。';
  const INVALID_TEXT = '历史回执无效，请重试。';
  const SELECTION_TEXT = '请从历史列表选择要恢复的条目。';
  // 恢复范围、被替换的草稿、保留范围与恢复前备份均对应同一句确认文案。
  const RESTORES = Object.freeze(['自定义策略开关', '应用', '规则', '分组', '全局 IP 策略']);
  const REPLACES_TEXT = '相关草稿';
  const KEEPS = Object.freeze(['服务状态', '回家路由', '规则集下载加速地址']);
  const BACKUP_FIRST_TEXT = '恢复前会备份现有文件';

  // 拒绝统一为带 .code 的固定中文 Error，不含任何入参或回执内容。
  function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }
  function invalid() {
    return fail('history-view.invalid', INVALID_TEXT);
  }
  function stale() {
    return fail('history-view.stale', STALE_TEXT);
  }

  function isRevision(value) {
    return typeof value === 'string' && REVISION_RE.test(value);
  }
  function isBackupId(value) {
    return typeof value === 'string' && ID_RE.test(value);
  }

  // 展示条目：沿 977 行「恢复 + 前 15 位 + ' · ' + 尾 6 位」，不透出完整 ID。
  function entry(id) {
    const stamp = id.slice(0, 15);
    const tail = id.slice(-6);
    return Object.freeze({ id: id, stamp: stamp, tail: tail,
      label: '恢复 ' + stamp + ' · ' + tail });
  }

  function parse(replyText, pageRevision) {
    if (typeof replyText !== 'string') throw invalid();
    let data;
    try {
      data = JSON.parse(replyText);
    } catch (error) {
      throw invalid();
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw invalid();
    // 服务端只输出 revision 与 backups 两个键（110 行），多键少键都不合规。
    if (Object.keys(data).length !== 2 ||
      !Object.prototype.hasOwnProperty.call(data, 'revision') ||
      !Object.prototype.hasOwnProperty.call(data, 'backups')) throw invalid();
    if (!isRevision(data.revision)) throw invalid();
    if (!Array.isArray(data.backups)) throw invalid();
    const entries = [];
    for (let i = 0; i < data.backups.length; i++) {
      if (!isBackupId(data.backups[i])) throw invalid();
      entries.push(entry(data.backups[i]));
    }
    // 既有修订复核（973 行）：页面已有修订是 truthy 且不同才拒绝。
    if (pageRevision && data.revision !== pageRevision) throw stale();
    return Object.freeze({
      revision: data.revision,
      emptyText: EMPTY_TEXT,
      entries: Object.freeze(entries)
    });
  }

  // view 必须是 parse 结果的形态：冻结与否不做要求，只认值。
  function isView(view) {
    if (view === null || typeof view !== 'object' || Array.isArray(view)) return false;
    if (!isRevision(view.revision) || !Array.isArray(view.entries)) return false;
    for (let i = 0; i < view.entries.length; i++) {
      const item = view.entries[i];
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return false;
      // 条目必须恰为 parse 的四键形态：id/stamp/tail/label。
      if (Object.keys(item).length !== 4 || !isBackupId(item.id) ||
        typeof item.stamp !== 'string' || typeof item.tail !== 'string' ||
        typeof item.label !== 'string') return false;
    }
    return true;
  }

  function planRestore(view, backupId, catalogReady, pageRevision) {
    if (!isView(view)) throw invalid();
    // 修订复核先于条目选择：与服务端 restore 先校验修订（138 行）再校验
    // 备份 ID（174-177 行）的顺序一致。
    if (pageRevision && view.revision !== pageRevision) throw stale();
    let listed = false;
    for (let i = 0; i < view.entries.length; i++) {
      if (view.entries[i].id === backupId) { listed = true; break; }
    }
    // 页面只按已列条目渲染按钮，未列出的一律拒绝。
    if (!listed) throw fail('history-view.invalid', SELECTION_TEXT);
    // 目录门（980 行）：不可用即阻断，页面此时直接 return，绝不发起 rpc，
    // 因此也不给出 request。
    const request = catalogReady
      ? Object.freeze({ revision: view.revision, backup: backupId })
      : null;
    return Object.freeze({
      blocked: catalogReady ? null : NO_CATALOG_TEXT,
      confirmText: CONFIRM_TEXT,
      restores: RESTORES,
      replaces: REPLACES_TEXT,
      keeps: KEEPS,
      backupFirst: BACKUP_FIRST_TEXT,
      request: request,
      successText: RESTORED_TEXT
    });
  }

  global.StudioHistoryView = Object.freeze({ parse: parse, planRestore: planRestore });
})(typeof window !== 'undefined' ? window : globalThis);

// root-bridge.js 是 WebUI 侧读取后端状态与读写共享代理、自启动开关的白名单桥：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ read, readCoreCatalog, prepareCore, checkCore, applyCore, trafficTotals,
//     readShared, saveShared, saveAutostart })：read 为异步单字符串白名单
//     读取，readCoreCatalog 为零参数的核心目录读取，trafficTotals 为
//     无参数的旧版流量快照读取，readShared / saveShared 为旧脚本
//     shared-settings.sh 的共享代理开关读写，saveAutostart 为开机自启动
//     开关写入；
//   - 白名单 Map 将 version / service.status / core.status /
//     autostart.status 固定映射为
//     /data/adb/modules/A_sh_singbox_studio/scripts/studio 的对应子命令，
//     不拼接任何用户入参，不添加 su；
//   - trafficTotals 固定执行
//     /system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-traffic.sh
//     （8000 毫秒超时），不接受任何参数，不拼接命令，不添加 su；
//   - readShared / saveShared 固定执行
//     /system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/shared-settings.sh
//     的 read <target> 或 save <target> <btoa(JSON.stringify({revision,enabled}))>：
//     target 严格只允许 custom / defaults 两个固定字面量，saveShared 的
//     revision 严格为 64 位小写十六进制、enabled 严格布尔，请求体在编码前
//     已完全受限，禁止任何其它输入参与拼接；读取超时 15 秒、保存超时 40 秒，
//     均为单次执行绝不重试；
//   - saveShared 发起写入前必须有且通过
//     window.__studioGuardConfigWrite('保存共享代理')：缺失或抛错一律以
//     version.blocked 的固定中文错误拒绝，绝不透传守卫异常原文；
//   - saveAutostart 仅接受严格布尔开关：on / off 字面量完全由该布尔
//     决定，固定执行 studio autostart set on|off，无任何其它拼接，不
//     添加 su，也不要求 __studioGuardConfigWrite（该开关不属于配置
//     写入）；成功要求 exit 0、code=autostart.set、data.enabled 为布尔
//     且与请求一致，返回该布尔；data.enabled 与请求不一致、exit 0 但
//     信封无法核实或超时（固定 10 秒）一律 autostart.uncertain，固定
//     中文提示重新读取确认，绝不宣称失败或成功；非零退出等其余失败
//     一律 autostart.unavailable 脱敏，不回显 stdout/stderr/message
//     原文；单次执行绝不重试，迟到回调一律忽略；
//   - 旧脚本 yq 回执允许多行（美化输出）JSON，但只接受恰好 revision
//     （64 位小写十六进制字符串）与 enabled（布尔）两个字段；保存回执的
//     enabled 还必须与请求一致，否则统一视为结果未知（shared.uncertain），
//     提示重新读取确认，绝不宣称保存失败或成功；读取失败
//     （shared.unavailable）与协议违规（bridge.invalid）一律脱敏；
//   - 所有入口共用同一套私有回调注册与超时清理，经 window.ksu.exec(command,
//     '{}', callbackName) 调用一次：无桥或同步抛错归为 bridge.unavailable，
//     超时（read 为 5/15/30 秒且 autostart.status 与 version 同档 5 秒、
//     trafficTotals 为 8 秒、readShared 为 15 秒）归为 bridge.timeout
//     （saveShared 的 40 秒与 saveAutostart 的 10 秒超时分别改判
//     shared.uncertain / autostart.uncertain），均清理回调与定时器且
//     绝不重试，迟到回调一律忽略；
//   - read 严格校验 stdout 单行 JSON 信封（schema=1、ok 布尔、code 与命令及
//     退出码按 src/backend/cmd/studio/main.go 匹配、message 字符串、成功
//     data 为非数组对象 / 失败 data 为 null），成功仅返回 data；
//     其中 autostart.status 的 data 还必须恰有一个自有字段 enabled 且为
//     布尔，成功仅返回 {enabled} 投影，缺失、多余、字符串、数字、null、
//     数组等任何其他形态一律 bridge.invalid 脱敏；
//   - readCoreCatalog 零参数读取 studio-core.sh status 的核心目录：本
//     脚本先加载，依赖（global.StudioCorePins 与
//     global.StudioCoreCatalog.parse，由成包 studio.js 提供）只在调用时
//     获取，缺失或 pins 非普通对象（null、数组、布尔、字符串等）一律
//     bridge.unavailable 且不发起任何命令，合法对象的内部字段交给
//     parse 严格校验；固定执行
//     /system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh
//     status（15 秒超时），无写守卫、单次执行绝不重试；exit 0 仅接受
//     单行 JSON（允许一个终止 LF 或 CRLF，多行一律拒绝），JSON.parse 后
//     委托真实 parse(data, pins) 返回深冻结投影，解析器异常与格式错
//     一律转 bridge.invalid 固定中文；exit 1/2 归为
//     core.catalog.unavailable，非法退出归为 bridge.invalid，均不回显
//     stdout/stderr；任何入参（含显式 undefined）一律 bridge.invalid
//     且不执行；
//   - prepareCore 单字符串来源白名单，捕获三渠道可信版本并通过准备写守卫后
//     单次执行固定 download/stage 命令；下载 360 秒、本地 60 秒。冻结返回值
//     仅表示后端回执，UI 后续另读目录复核；不自动读取、重试、检查或应用。
//     执行后任何无法核实的结果均 core.prepare.uncertain，提示重新读取。
//   - checkCore 捕获三渠道版本与互异哈希、匹配 expectedHash 并通过同步检查
//     写守卫后，仅执行固定 check（120 秒）；严格四字段回执仅返回冻结的
//     {mode,channel,version}，不伪造后端哈希、不缓存凭证、不自动应用或重读。
//   - applyCore 仅供后续显式确认页面调用，共用 checkCore 的可信 pin 校验，
//     同步切换守卫后单次 apply <白名单哈希>（240 秒）；冻结 {sha256,was}
//     仅表示回执而非实际服务状态，执行后异常均结果未知，不自动重试或复核。
//   - trafficTotals 仅在旧脚本 exit 0 且 stdout 为单行 JSON、恰好含
//     uploadTotal / downloadTotal 两个非负安全整数字段时，返回仅含这两个
//     字段的投影对象，非零退出归为 traffic.unavailable；
//   - 所有错误统一为带 .code 的固定中文 Error，不回显 stdout/stderr、
//     信封 message 或异常原文。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioBridge) return;

  const script = '/data/adb/modules/A_sh_singbox_studio/scripts/studio';

  // 读取目标白名单：key 为 read 的唯一合法入参；cmd 为固定命令字符串，
  // 不接受任何拼接；ok / fail 为该命令在 main.go 中允许的信封 code。
  const SPECS = new Map([
    ['version', Object.freeze({
      cmd: script + ' version',
      timeout: 5000,
      ok: 'studio.version',
      fail: Object.freeze(['build.invalid'])
    })],
    ['service.status', Object.freeze({
      cmd: script + ' service status',
      timeout: 15000,
      ok: 'service.status',
      fail: Object.freeze(['service.timeout', 'service.unavailable', 'service.invalid'])
    })],
    ['core.status', Object.freeze({
      cmd: script + ' core status',
      timeout: 30000,
      ok: 'core.status',
      fail: Object.freeze(['build.invalid', 'core.unavailable'])
    })],
    // autostart.status 仅经白名单读取：超时与 version 同档 5 秒，失败信封
    // code 只允许 autostart.unavailable；data 还须经 project 严格投影为
    // 恰一个布尔字段，其余形态一律 bridge.invalid。
    ['autostart.status', Object.freeze({
      cmd: script + ' autostart status',
      timeout: 5000,
      ok: 'autostart.status',
      fail: Object.freeze(['autostart.unavailable']),
      project: parseAutostartStatusData
    })]
  ]);

  // saveAutostart 的固定命令：on / off 字面量仅由严格布尔开关决定，
  // 来自以布尔为键的冻结 Map，不接受任何其它拼接，不添加 su。
  const AUTOSTART_SET_CMDS = Object.freeze(new Map([
    [true, script + ' autostart set on'],
    [false, script + ' autostart set off']
  ]));
  const AUTOSTART_SAVE_TIMEOUT = 10000;
  // saveAutostart 成功路径的信封规格：exit 0 时仅接受 code=autostart.set。
  const AUTOSTART_SET_SPEC = Object.freeze({
    ok: 'autostart.set',
    fail: Object.freeze([])
  });

  // 旧版流量快照的固定命令与超时：不拼接任何入参，不添加 su。
  const TRAFFIC_CMD = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-traffic.sh';
  const TRAFFIC_TIMEOUT = 8000;

  // 旧版共享代理开关脚本的固定命令、目标白名单与超时：target 仅
  // custom / defaults 两个固定字面量，命令不接受任何其它输入拼接，不添加 su。
  const SHARED_SCRIPT = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/shared-settings.sh';
  const SHARED_TARGETS = Object.freeze(new Set(['custom', 'defaults']));
  const SHARED_READ_CMDS = new Map([
    ['custom', SHARED_SCRIPT + ' read custom'],
    ['defaults', SHARED_SCRIPT + ' read defaults']
  ]);
  const SHARED_READ_TIMEOUT = 15000;
  const SHARED_SAVE_TIMEOUT = 40000;
  const REVISION_RE = /^[0-9a-f]{64}$/;

  // 核心目录读取的固定命令与超时：依赖（global.StudioCorePins 与
  // global.StudioCoreCatalog.parse）只在调用时获取，命令不拼接任何入参，
  // 不添加 su，也不要求 __studioGuardConfigWrite（核心目录是纯读取）。
  const CORE_CATALOG_CMD = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh status';
  const CORE_CATALOG_TIMEOUT = 15000;
  const CORE_PREPARE_CMDS = new Map([
    ['stable', '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh download stable'],
    ['beta', '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh download beta'],
    ['builtin', '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh stage builtin'],
    ['previous', '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh stage previous']
  ]);
  const CORE_VERSION_RE = /^[0-9][A-Za-z0-9.+-]*$/;
  const CORE_PREPARE_BLOCKED = 'WebUI 与模块版本不一致，已阻止准备核心候选';
  const CORE_CHECK_CMD = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh check';
  const CORE_CHECK_BLOCKED = 'WebUI 与模块版本不一致，已阻止检查核心候选';
  const CORE_APPLY_CMD = '/system/bin/sh /data/adb/modules/A_sh_singbox_studio/scripts/studio-core.sh apply ';
  const CORE_APPLY_BLOCKED = 'WebUI 与模块版本不一致，已阻止切换核心';

  // 错误 code 到固定中文文案：不包含任何原始输出内容。
  const MESSAGES = Object.freeze(new Map([
    ['bridge.invalid', '后端返回的数据不符合协议'],
    ['bridge.unavailable', '当前环境缺少可用的内核桥'],
    ['bridge.timeout', '读取超时，请重新读取以确认当前状态'],
    ['cli.usage', '后端命令用法不受支持'],
    ['build.invalid', '构建信息无效或未注入'],
    ['service.timeout', '服务状态读取超时'],
    ['service.unavailable', '服务状态暂不可用'],
    ['service.invalid', '服务状态数据无效'],
    ['core.unavailable', '核心状态暂不可用'],
    ['core.catalog.unavailable', '核心目录状态暂不可用'],
    ['core.prepare.uncertain', '核心候选准备结果未知，请重新读取以确认'],
    ['core.check.unavailable', '核心候选检查未通过或不可用'],
    ['core.apply.uncertain', '核心切换结果未知，请重新读取以确认'],
    ['traffic.unavailable', '流量数据暂不可用'],
    ['shared.unavailable', '共享配置读取失败'],
    ['shared.uncertain', '共享配置保存结果未知，请重新读取以确认'],
    ['autostart.unavailable', '开机自启动开关暂不可用'],
    ['autostart.uncertain', '开机自启动保存结果未知，请重新读取以确认'],
    ['version.blocked', 'WebUI 与模块版本不一致，已阻止保存共享代理']
  ]));
  const MESSAGE_USAGE = '仅支持读取 version、service.status、autostart.status 或 core.status';
  const MESSAGE_USAGE_TRAFFIC = 'trafficTotals 不接受任何参数';
  const MESSAGE_USAGE_SHARED_READ = 'readShared 仅支持读取 custom 或 defaults 共享配置';
  const MESSAGE_USAGE_SHARED_SAVE = 'saveShared 仅接受 custom 或 defaults 目标、64 位小写十六进制 revision 与布尔 enabled';
  const MESSAGE_USAGE_AUTOSTART_SAVE = 'saveAutostart 仅接受布尔开关参数';
  const MESSAGE_USAGE_CORE_CATALOG = 'readCoreCatalog 不接受任何参数';

  // fail 构造带 .code 的固定中文 Error；extra 仅在入参非法时替换文案，
  // 同样为固定字符串，不含任何用户输入。
  function fail(code, extra) {
    const error = new Error(extra !== undefined ? extra : MESSAGES.get(code));
    error.code = code;
    return error;
  }

  // normalizeExit 仅接受数字或对应字符串的 0/1/2，其余一律视为非法协议。
  function normalizeExit(exit) {
    if (exit === 0 || exit === '0') return 0;
    if (exit === 1 || exit === '1') return 1;
    if (exit === 2 || exit === '2') return 2;
    return -1;
  }

  // parseEnvelope 严格校验单行 JSON 信封并按命令与退出码匹配 code：
  // 成功（exit 0 + ok true + 命中 ok code + data 为非数组对象）返回 data；
  // 协议内失败（exit 1/2 + ok false + data null + 命中允许 code）抛对应
  // code 的固定中文错误；其余任何形态均抛 bridge.invalid。
  function parseEnvelope(spec, exit, stdout) {
    const code = normalizeExit(exit);
    let line = typeof stdout === 'string' ? stdout : '';
    if (line.endsWith('\n')) line = line.slice(0, -1);
    if (line === '' || line !== line.trim() || /[\r\n]/.test(line)) {
      throw fail('bridge.invalid');
    }
    let envelope;
    try {
      envelope = JSON.parse(line);
    } catch (error) {
      throw fail('bridge.invalid');
    }
    if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
      throw fail('bridge.invalid');
    }
    if (envelope.schema !== 1 ||
        typeof envelope.ok !== 'boolean' ||
        typeof envelope.code !== 'string' ||
        typeof envelope.message !== 'string') {
      throw fail('bridge.invalid');
    }
    if (code === 0) {
      if (envelope.ok !== true || envelope.code !== spec.ok) throw fail('bridge.invalid');
      if (envelope.data === null || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
        throw fail('bridge.invalid');
      }
      return { data: envelope.data };
    }
    if (envelope.ok !== false || envelope.data !== null) throw fail('bridge.invalid');
    if (code === 2) {
      if (envelope.code !== 'cli.usage') throw fail('bridge.invalid');
      throw fail('cli.usage');
    }
    if (code === 1) {
      if (!spec.fail.includes(envelope.code)) throw fail('bridge.invalid');
      throw fail(envelope.code);
    }
    throw fail('bridge.invalid');
  }

  // parseTraffic 严格解析旧 studio-traffic.sh 的输出：仅 exit 0 且 stdout 为
  // 单行 JSON、恰好含 uploadTotal / downloadTotal 两个非负安全整数字段时，
  // 返回仅含这两个字段的新投影对象；非零退出归为 traffic.unavailable，非法
  // 退出形态归为 bridge.invalid，其余任何形态（多行、字段缺失或多余、负数、
  // 非整数等）归为 bridge.invalid，一律不回显原文。
  function parseTraffic(exit, stdout) {
    const code = normalizeExit(exit);
    if (code === -1) throw fail('bridge.invalid');
    if (code !== 0) throw fail('traffic.unavailable');
    let text = typeof stdout === 'string' ? stdout : '';
    if (text.endsWith('\n')) text = text.slice(0, -1);
    if (text === '' || text !== text.trim() || /[\r\n]/.test(text)) {
      throw fail('bridge.invalid');
    }
    let totals;
    try {
      totals = JSON.parse(text);
    } catch (error) {
      throw fail('bridge.invalid');
    }
    if (totals === null || typeof totals !== 'object' || Array.isArray(totals)) {
      throw fail('bridge.invalid');
    }
    const keys = Object.keys(totals);
    if (keys.length !== 2 ||
        !keys.includes('uploadTotal') || !keys.includes('downloadTotal')) {
      throw fail('bridge.invalid');
    }
    const upload = totals.uploadTotal;
    const download = totals.downloadTotal;
    if (typeof upload !== 'number' || !Number.isSafeInteger(upload) || upload < 0 ||
        typeof download !== 'number' || !Number.isSafeInteger(download) || download < 0) {
      throw fail('bridge.invalid');
    }
    return { uploadTotal: upload, downloadTotal: download };
  }

  // parseReceipt 严格解析旧脚本 shared-settings.sh 的 yq 回执：允许多行
  // （美化输出）JSON，但仅当恰好含 revision（64 位小写十六进制字符串）与
  // enabled（布尔）两个字段时返回仅含这两字段的新投影对象；其余任何形态
  // （空输出、非 JSON、多个 JSON 文档、字段缺失或多余、类型不符、revision
  // 非 64 位小写十六进制等）一律 bridge.invalid，不回显原文。
  function parseReceipt(stdout) {
    let text = typeof stdout === 'string' ? stdout : '';
    if (text.endsWith('\n')) text = text.slice(0, -1);
    if (text === '') throw fail('bridge.invalid');
    let receipt;
    try {
      receipt = JSON.parse(text);
    } catch (error) {
      throw fail('bridge.invalid');
    }
    if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) {
      throw fail('bridge.invalid');
    }
    const keys = Object.keys(receipt);
    if (keys.length !== 2 || !keys.includes('revision') || !keys.includes('enabled')) {
      throw fail('bridge.invalid');
    }
    if (typeof receipt.revision !== 'string' || !REVISION_RE.test(receipt.revision) ||
        typeof receipt.enabled !== 'boolean') {
      throw fail('bridge.invalid');
    }
    return { revision: receipt.revision, enabled: receipt.enabled };
  }

  // parseAutostartStatusData 严格投影 read('autostart.status') 的信封
  // data：仅当恰好含一个自有字段 enabled 且为布尔时，返回仅含该字段的新
  // 对象；字段缺失、多余（含 __proto__ 键）、字符串、数字、null、数组、
  // 嵌套对象等任何其他形态一律 bridge.invalid，固定中文脱敏不回显原文。
  function parseAutostartStatusData(data) {
    const keys = Object.keys(data);
    if (keys.length !== 1 || !keys.includes('enabled') ||
        typeof data.enabled !== 'boolean') {
      throw fail('bridge.invalid');
    }
    return { enabled: data.enabled };
  }

  let seq = 0;

  // execOnce 是 read、readCoreCatalog、prepareCore、checkCore、applyCore、trafficTotals、readShared、saveShared
  // 与 saveAutostart 共用的私有执行内核：发起一次
  // ksu.exec(command, '{}', callbackName)，回调与超时定时器互相清理，迟到
  // 回调被忽略，同一调用绝不发起第二次 exec；handler(exit, stdout) 的返回
  // 值或抛错决定 Promise 的结局，异常原文一律不外泄。
  function execOnce(cmd, timeout, handler) {
    return new Promise(function (resolve, reject) {
      const ksu = global.ksu;
      if (!ksu || typeof ksu.exec !== 'function') {
        reject(fail('bridge.unavailable'));
        return;
      }
      const callbackName = 'studioBridgeCb' + (++seq);
      let settled = false;
      let timer = 0;
      const cleanup = function () {
        delete global[callbackName];
        if (timer !== 0) {
          clearTimeout(timer);
          timer = 0;
        }
      };
      const settle = function (fn, value) {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      global[callbackName] = function (exit, stdout) {
        if (settled) return;
        let value;
        try {
          value = handler(exit, stdout);
        } catch (error) {
          settle(reject, error);
          return;
        }
        settle(resolve, value);
      };
      try {
        ksu.exec(cmd, '{}', callbackName);
      } catch (error) {
        settle(reject, fail('bridge.unavailable'));
        return;
      }
      if (!settled) {
        timer = setTimeout(function () {
          settle(reject, fail('bridge.timeout'));
        }, timeout);
      }
    });
  }

  // read 仅接受白名单内的单个字符串，返回 Promise<data>；信封校验与超时
  // 分类沿用 parseEnvelope 的既有语义，执行统一交给 execOnce；spec 带
  // project 时（当前仅 autostart.status）以固定投影函数校验并收窄 data，
  // 其余命令成功仍直返 data，单次执行绝不重试。
  function read(name) {
    if (arguments.length !== 1 || typeof name !== 'string' || !SPECS.has(name)) {
      return Promise.reject(fail('bridge.invalid', MESSAGE_USAGE));
    }
    const spec = SPECS.get(name);
    return execOnce(spec.cmd, spec.timeout, function (exit, stdout) {
      const data = parseEnvelope(spec, exit, stdout).data;
      return spec.project === undefined ? data : spec.project(data);
    });
  }

  // readCoreCatalog 零参数读取 studio-core.sh status 的核心目录：本脚本
  // 先于成包 studio.js 中的依赖加载，global.StudioCorePins 与
  // global.StudioCoreCatalog.parse 只在调用时获取，任一缺失、pins 非
  // 普通对象（null、数组、布尔、字符串等非对象形态）一律
  // bridge.unavailable 且不发起任何命令；合法对象的内部字段交给
  // parse 严格校验；固定命令、固定 15 秒超时，
  // 无写守卫、单次执行绝不重试；exit 0 仅接受单行 JSON（允许一个终止
  // LF 或 CRLF，多行一律拒绝），JSON.parse 后委托真实 parse(data, pins)
  // 返回其深冻结投影，解析器异常与格式错一律转 bridge.invalid 固定中文；
  // exit 1/2 归为 core.catalog.unavailable，非法退出归为 bridge.invalid，
  // 全程不回显 stdout/stderr；任何入参（含显式 undefined）一律
  // bridge.invalid 且不执行。
  function readCoreCatalog() {
    if (arguments.length !== 0) {
      return Promise.reject(fail('bridge.invalid', MESSAGE_USAGE_CORE_CATALOG));
    }
    const catalog = global.StudioCoreCatalog;
    const parse = catalog === null || catalog === undefined ? undefined : catalog.parse;
    const pins = global.StudioCorePins;
    if (typeof parse !== 'function' ||
        pins === null || typeof pins !== 'object' || Array.isArray(pins)) {
      return Promise.reject(fail('bridge.unavailable'));
    }
    return execOnce(CORE_CATALOG_CMD, CORE_CATALOG_TIMEOUT, function (exit, stdout) {
      const code = normalizeExit(exit);
      if (code === -1) throw fail('bridge.invalid');
      if (code !== 0) throw fail('core.catalog.unavailable');
      let text = typeof stdout === 'string' ? stdout : '';
      if (text.endsWith('\n')) {
        text = text.slice(0, -1);
        if (text.endsWith('\r')) text = text.slice(0, -1);
      }
      if (text === '' || text !== text.trim() || /[\r\n]/.test(text)) {
        throw fail('bridge.invalid');
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch (error) {
        throw fail('bridge.invalid');
      }
      try {
        return parse(data, pins);
      } catch (error) {
        throw fail('bridge.invalid');
      }
    });
  }

  // 仅信任调用时捕获的版本与精确单行回执；并不证明目录或候选当前状态。
  // 缺依赖与守卫拒绝均零命令；execOnce 执行后的错误统一结果未知。
  function prepareCore(source) {
    if (arguments.length !== 1 || typeof source !== 'string' || !CORE_PREPARE_CMDS.has(source)) {
      return Promise.reject(fail('bridge.invalid'));
    }
    const versions = new Map();
    try {
      const pins = global.StudioCorePins;
      if (pins === null || typeof pins !== 'object' || Array.isArray(pins)) throw 0;
      for (const channel of ['stable', 'beta', 'builtin']) {
        const pin = pins[channel];
        const version = pin && pin.version;
        if (typeof version !== 'string' || !CORE_VERSION_RE.test(version) || /[\r\n]/.test(version)) throw 0;
        versions.set(channel, version);
      }
    } catch (error) {
      return Promise.reject(fail('bridge.unavailable'));
    }
    try {
      if (typeof global.__studioGuardConfigWrite !== 'function') throw 0;
      global.__studioGuardConfigWrite('准备核心候选');
    } catch (error) {
      return Promise.reject(fail('version.blocked', CORE_PREPARE_BLOCKED));
    }
    const ksu = global.ksu;
    if (!ksu || typeof ksu.exec !== 'function') {
      return Promise.reject(fail('bridge.unavailable'));
    }
    return execOnce(CORE_PREPARE_CMDS.get(source), source === 'stable' || source === 'beta' ? 360000 : 60000,
      function (exit, stdout) {
        if (normalizeExit(exit) !== 0 || typeof stdout !== 'string') throw fail('core.prepare.uncertain');
        let text = stdout;
        if (text.endsWith('\r\n')) text = text.slice(0, -2);
        else if (text.endsWith('\n')) text = text.slice(0, -1);
        const allowed = source === 'previous' ? Array.from(versions.values()) : [versions.get(source)];
        for (const version of allowed) {
          if (text === 'Staged ' + source + ' core candidate: ' + version) {
            return Object.freeze({ source: source, version: version });
          }
        }
        throw fail('core.prepare.uncertain');
      }).catch(function () {
        throw fail('core.prepare.uncertain');
      });
  }

  // 同步捕获三渠道可信 pin；先校验原始参数，再校验依赖与哈希归属。
  function captureCorePin(expectedHash, count) {
    if (count !== 1 || typeof expectedHash !== 'string' ||
        expectedHash.length !== 64 || !REVISION_RE.test(expectedHash)) {
      throw fail('bridge.invalid');
    }
    const captured = new Map();
    try {
      const pins = global.StudioCorePins;
      if (pins === null || typeof pins !== 'object' || Array.isArray(pins)) throw 0;
      for (const channel of ['stable', 'beta', 'builtin']) {
        const pin = pins[channel];
        if (pin === null || typeof pin !== 'object' || Array.isArray(pin)) throw 0;
        const version = pin.version;
        const hash = pin.sha256;
        if (typeof version !== 'string' || !CORE_VERSION_RE.test(version) || /\s/.test(version) ||
            typeof hash !== 'string' || hash.length !== 64 || !REVISION_RE.test(hash) || captured.has(hash)) throw 0;
        captured.set(hash, { channel: channel, version: version });
      }
    } catch (error) {
      throw fail('bridge.unavailable');
    }
    const pin = captured.get(expectedHash);
    if (!pin) throw fail('bridge.invalid');
    return pin;
  }

  // expectedHash 仅匹配调用前快照，不传给后端；后端回执没有 hash 字段。
  // 所有前置拒绝均零命令；检查成功不作为可缓存的应用凭证。
  function checkCore(expectedHash) {
    let pin;
    try { pin = captureCorePin(expectedHash, arguments.length); }
    catch (error) { return Promise.reject(error); }
    try {
      if (typeof global.__studioGuardConfigWrite !== 'function') throw 0;
      global.__studioGuardConfigWrite('检查核心候选');
    } catch (error) {
      return Promise.reject(fail('version.blocked', CORE_CHECK_BLOCKED));
    }
    return execOnce(CORE_CHECK_CMD, 120000, function (exit, stdout) {
      const code = normalizeExit(exit);
      if (code === -1) throw fail('bridge.invalid');
      if (code !== 0) throw fail('core.check.unavailable');
      let text = typeof stdout === 'string' ? stdout : '';
      if (text.endsWith('\r\n')) text = text.slice(0, -2);
      else if (text.endsWith('\n')) text = text.slice(0, -1);
      if (text === '' || text !== text.trim() || /[\r\n]/.test(text)) throw fail('bridge.invalid');
      let data;
      try { data = JSON.parse(text); }
      catch (error) { throw fail('bridge.invalid'); }
      if (data === null || typeof data !== 'object' || Array.isArray(data)) throw fail('bridge.invalid');
      const keys = Object.keys(data);
      if (keys.length !== 4 || !['check', 'mode', 'channel', 'version'].every(key => keys.includes(key)) ||
          data.check !== 'ok' || (data.mode !== 'built' && data.mode !== 'complete') ||
          data.channel !== pin.channel || data.version !== pin.version) throw fail('bridge.invalid');
      return Object.freeze({ mode: data.mode, channel: pin.channel, version: pin.version });
    });
  }

  // 仅确认单次 apply 的严格回执，不表示实际服务状态；不自动检查、恢复或重读。
  function applyCore(expectedHash) {
    try { captureCorePin(expectedHash, arguments.length); }
    catch (error) { return Promise.reject(error); }
    try {
      if (typeof global.__studioGuardConfigWrite !== 'function') throw 0;
      global.__studioGuardConfigWrite('切换核心');
    } catch (error) {
      return Promise.reject(fail('version.blocked', CORE_APPLY_BLOCKED));
    }
    const ksu = global.ksu;
    if (!ksu || typeof ksu.exec !== 'function') {
      return Promise.reject(fail('bridge.unavailable'));
    }
    return execOnce(CORE_APPLY_CMD + expectedHash, 240000, function (exit, stdout) {
      if (normalizeExit(exit) !== 0 || typeof stdout !== 'string') throw 0;
      let text = stdout;
      if (text.endsWith('\r\n')) text = text.slice(0, -2);
      else if (text.endsWith('\n')) text = text.slice(0, -1);
      if (text === '' || text !== text.trim() || /[\r\n]/.test(text)) throw 0;
      const data = JSON.parse(text);
      if (data === null || typeof data !== 'object' || Array.isArray(data)) throw 0;
      const keys = Object.keys(data);
      if (keys.length !== 3 || !['apply', 'sha256', 'was'].every(key => keys.includes(key)) ||
          data.apply !== 'ok' || data.sha256 !== expectedHash ||
          (data.was !== 'on' && data.was !== 'off')) throw 0;
      return Object.freeze({ sha256: expectedHash, was: data.was });
    }).catch(function () {
      throw fail('core.apply.uncertain');
    });
  }

  // trafficTotals 无参数读取旧版 studio-traffic.sh 快照：固定命令、固定
  // 8000 毫秒超时，任何入参（含显式 undefined）都直接拒绝，绝不拼接命令。
  function trafficTotals() {
    if (arguments.length !== 0) {
      return Promise.reject(fail('bridge.invalid', MESSAGE_USAGE_TRAFFIC));
    }
    return execOnce(TRAFFIC_CMD, TRAFFIC_TIMEOUT, parseTraffic);
  }

  // readShared 仅接受 'custom' 或 'defaults' 单个字符串，固定命令来自只读
  // 白名单 Map，读取旧脚本回执并返回 { revision, enabled } 投影：非零退出
  // 归为 shared.unavailable，非法退出形态与回执违规归为 bridge.invalid，
  // 一律脱敏为固定中文；固定 15 秒超时，单次执行绝不重试。
  function readShared(target) {
    if (arguments.length !== 1 || typeof target !== 'string' || !SHARED_READ_CMDS.has(target)) {
      return Promise.reject(fail('bridge.invalid', MESSAGE_USAGE_SHARED_READ));
    }
    return execOnce(SHARED_READ_CMDS.get(target), SHARED_READ_TIMEOUT, function (exit, stdout) {
      const code = normalizeExit(exit);
      if (code === -1) throw fail('bridge.invalid');
      if (code !== 0) throw fail('shared.unavailable');
      return parseReceipt(stdout);
    });
  }

  // saveShared 仅接受 ('custom' | 'defaults', 64 位小写十六进制 revision,
  // 布尔 enabled) 三个参数：发起写入前必须有且通过
  // window.__studioGuardConfigWrite('保存共享代理')，缺失或抛错一律以
  // version.blocked 拒绝且绝不透传守卫异常；请求体固定为
  // btoa(JSON.stringify({revision,enabled}))，编码内容已完全受限（白名单
  // target + 十六进制 + 布尔），命令为固定脚本加该编码值，禁止任何其它输入
  // 参与拼接；保存超时（固定 40 秒）或回执不可信（非零退出、字段不符、
  // enabled 与请求不一致）统一 shared.uncertain，提示重新读取确认，绝不
  // 宣称保存失败或成功；单次执行绝不重试。
  function saveShared(target, revision, enabled) {
    if (arguments.length !== 3 || typeof target !== 'string' || !SHARED_TARGETS.has(target) ||
        typeof revision !== 'string' || !REVISION_RE.test(revision) ||
        typeof enabled !== 'boolean') {
      return Promise.reject(fail('bridge.invalid', MESSAGE_USAGE_SHARED_SAVE));
    }
    const guard = global.__studioGuardConfigWrite;
    if (typeof guard !== 'function') {
      return Promise.reject(fail('version.blocked'));
    }
    try {
      guard('保存共享代理');
    } catch (error) {
      return Promise.reject(fail('version.blocked'));
    }
    let payload = '';
    try {
      payload = global.btoa(JSON.stringify({ revision: revision, enabled: enabled }));
    } catch (error) {
      return Promise.reject(fail('bridge.unavailable'));
    }
    const cmd = SHARED_SCRIPT + ' save ' + target + ' ' + payload;
    return execOnce(cmd, SHARED_SAVE_TIMEOUT, function (exit, stdout) {
      let receipt = null;
      let trusted = normalizeExit(exit) === 0;
      if (trusted) {
        try {
          receipt = parseReceipt(stdout);
          trusted = receipt.enabled === enabled;
        } catch (error) {
          trusted = false;
        }
      }
      if (!trusted) throw fail('shared.uncertain');
      return receipt;
    }).catch(function (error) {
      if (error && error.code === 'bridge.timeout') throw fail('shared.uncertain');
      throw error;
    });
  }

  // saveAutostart 仅接受严格布尔开关：on / off 字面量完全由该布尔决定，
  // 固定执行 studio autostart set on|off，无任何其它拼接，不添加 su，也
  // 不要求 __studioGuardConfigWrite（该开关不属于配置写入）；成功要求
  // exit 0、code=autostart.set、data.enabled 为布尔且与请求一致，返回该
  // 布尔；data.enabled 与请求不一致、exit 0 但信封无法核实或超时（固定
  // 10 秒）一律 autostart.uncertain，固定中文提示重新读取确认，绝不宣称
  // 失败或成功；非零退出等其余失败一律 autostart.unavailable 脱敏，不
  // 回显 stdout/stderr/message 原文；单次执行绝不重试，迟到回调忽略。
  function saveAutostart(on) {
    if (arguments.length !== 1 || typeof on !== 'boolean') {
      return Promise.reject(fail('bridge.invalid', MESSAGE_USAGE_AUTOSTART_SAVE));
    }
    return execOnce(AUTOSTART_SET_CMDS.get(on), AUTOSTART_SAVE_TIMEOUT, function (exit, stdout) {
      if (normalizeExit(exit) !== 0) throw fail('autostart.unavailable');
      let data;
      try {
        data = parseEnvelope(AUTOSTART_SET_SPEC, exit, stdout).data;
      } catch (error) {
        throw fail('autostart.uncertain');
      }
      if (typeof data.enabled !== 'boolean' || data.enabled !== on) {
        throw fail('autostart.uncertain');
      }
      return data.enabled;
    }).catch(function (error) {
      if (error && error.code === 'bridge.timeout') throw fail('autostart.uncertain');
      throw error;
    });
  }

  global.StudioBridge = Object.freeze({
    read: read,
    readCoreCatalog: readCoreCatalog,
    prepareCore: prepareCore,
    checkCore: checkCore,
    applyCore: applyCore,
    trafficTotals: trafficTotals,
    readShared: readShared,
    saveShared: saveShared,
    saveAutostart: saveAutostart
  });
})(typeof window !== 'undefined' ? window : globalThis);

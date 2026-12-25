  // Studio runtime wiring: bridges the picker and the diagnostics panel
  // (both bundled at the top of studio.js) into this page through one shared
  // context()/openApi() pair. context() reports live groups-page state -
  // visible only on the groups tab in the foreground, blocked while busy,
  // switching, nothing is loaded or the page is paused, and dirty while a
  // groups draft is pending. openApi() re-checks the running service for
  // every operation and hands back a createStudioProxies instance: service
  // on, not complete mode, a valid panel port plus the secret flag, and the
  // running template (running/running_default_providers = custom,
  // fallback/default = defaults) matching the loaded target - anything else
  // is a friendly error, and a failure here never blocks editing the config
  // drafts. groupTick() fans out to both widgets: it fires on page switches
  // (after renderGroups, also when leaving), on visibility and busy changes,
  // and a microtask tick after every groups re-render makes sure a load
  // invalidated mid-flight by the re-render still runs.
  let groupTick = () => {};
  try {
    // The one shared runtime state view and API gate for picker + diagnostics.
    const groupContext = () => ({
      visible: page === 'groups' && !document.hidden,
      blocked: busy || switching || !revision || paused(page),
      dirty: studio.dirty('groups'),
    });
    const groupOpenApi = async () => {
      const fields = (await serviceRpc('state')).trim().split(/\s+/);
      if (fields[0] !== 'on') throw Error('核心未运行，请先在总览启动或重启核心。');
      // selected=complete: the next selection is a full config; source=complete:
      // a full config is running even though the next selection is a template.
      if (fields.includes('selected=complete') || fields.includes('source=complete'))
        throw Error('完整配置模式下没有 Studio 策略组，无法切换节点。');
      const port = Number((fields.find(field => /^panel=\d{1,5}$/.test(field)) || 'panel=0').slice(6));
      if (!(port > 0 && port <= 65535)) throw Error('核心面板端口未知，请刷新状态后再试。');
      const status = fields[1];
      if (['running','running_default_providers'].includes(status) && loadedTarget !== 'custom')
        throw Error('核心正在运行用户模板，请先把顶部目标切回用户模板并重新读取。');
      if (['fallback','default'].includes(status) && loadedTarget !== 'defaults')
        throw Error('核心正在运行默认模板，请先把顶部目标切回默认模板并重新读取。');
      if (!['running','running_default_providers','fallback','default'].includes(status))
        throw Error('核心当前状态不支持节点切换，请稍后重试或查看日志。');
      return window.createStudioProxies({port, secret: fields.includes('secret=1'), rootExec, scripts});
    };
    const groupPicker = window.createStudioGroupPicker({context: groupContext, openApi: groupOpenApi});
    let diagnosticsTick = () => {};
    try {
      // The diagnostics panel shares the same gate; a broken or missing
      // module never affects the picker above.
      diagnosticsTick = window.createStudioDiagnostics({context: groupContext, openApi: groupOpenApi}).tick;
    } catch (_) { /* the picker keeps working without the diagnostics */ }
    groupTick = () => { groupPicker.tick(); diagnosticsTick(); };
    document.addEventListener('visibilitychange', groupTick);
    document.addEventListener('studio-groups-rendered', () => queueMicrotask(groupTick));
  } catch (_) { /* the config editor keeps working without the picker */ }

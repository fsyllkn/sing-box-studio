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
    // One shared gate object: the picker and the diagnostics below both call
    // its openApi, which re-reads the service snapshot through the read-only
    // StudioBridge on every operation. current() feeds it the live
    // groups-page view - visible only on the groups tab in the foreground,
    // not busy/switching/paused, a loaded revision, and the target still
    // matching the top selector - and makeApi hands back a fresh
    // createStudioProxies instance for the checked port and secret flag.
    const groupOpenApi = window.StudioGroupGate.create(window.StudioBridge,
      () => {
        const c = groupContext();
        return {active: c.visible, blocked: c.blocked || loadedTarget !== $('target').value, target: loadedTarget, revision};
      },
      ({port, secret}) => window.createStudioProxies({port, secret, rootExec, scripts})).openApi;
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

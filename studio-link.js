  let linkState, linkBusy = false;
  function linkControls() {
    const blocked = linkBusy || busy || switching || serviceState !== 'on';
    $('link-refresh').disabled = blocked;
    $('link-sync').disabled = blocked || !linkState?.canSync;
    $('link-restore').disabled = blocked || !linkState?.canRestore;
  }
  async function updateLink(op = 'read') {
    if (linkBusy) return;
    const status = $('link-status'), nodes = $('link-nodes');
    const revision = linkState?.revision;
    linkState = null;
    nodes.textContent = '';
    if (serviceState !== 'on') {
      status.textContent = '请先启动核心';
      linkControls();
      return;
    }
    linkBusy = true;
    linkControls();
    status.textContent = op === 'read' ? '正在读取分组…' : '正在切换并确认节点…';
    try {
      const command = '/system/bin/sh ' + scripts + 'studio-link.sh ' + op;
      const state = JSON.parse(await rootExec(command + (op === 'read' ? '' : ' ' + revision)));
      if (!/^[a-f0-9]{64}$/.test(state.revision) || serviceState !== 'on') throw new Error();
      linkState = state;
      nodes.textContent = `🚀 主代理　${state.main}\n🤖 AI　${state.ai}` + (state.linked ? `\n同步前节点　${state.previous}` : '');
      status.textContent = state.linked && !state.canRestore ? '原节点已不在主代理列表，请手动选择' :
        state.main === state.ai ? '主代理与 AI 已选择同一节点' : state.canSync ? '主代理与 AI 选择不同节点' : '当前 AI 节点不可用于主代理';
      if (op === 'restore') status.textContent = '已恢复原节点 · ' + status.textContent;
    } catch (_) {
      status.textContent = op === 'read' ? '分组不可用，请确认核心已运行且包含主代理和 AI 组' : '切换未确认，分组可能已变化，请刷新后重试';
    } finally {
      linkBusy = false;
      linkControls();
    }
  }
  $('link-refresh').onclick = () => updateLink();
  $('link-sync').onclick = () => updateLink('sync');
  $('link-restore').onclick = () => updateLink('restore');

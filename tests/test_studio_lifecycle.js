'use strict';
// lifecycle 的隔离单测：node:vm 注入 AbortController 与假工厂，仅覆盖懒
// 创建、单实例、快捷路由、信号作废、草稿保留、异常释放、隐藏期间换页、
// 重入作废（钩子/工厂内隐藏或销毁）、非函数工厂拒绝与销毁幂等，不触达
// DOM、框架或真实设备。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const LAYOUT_SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/layout.js'), 'utf8');
const SOURCE = fs.readFileSync(path.join(__dirname, '../src/webui/lifecycle.js'), 'utf8');

const plain = value => JSON.parse(JSON.stringify(value));

// vm 上下文中注入宿主的 AbortController，供生命周期创建激活信号。
function harness() {
  const window = {};
  const context = vm.createContext({ window, AbortController });
  vm.runInContext(LAYOUT_SOURCE, context);
  vm.runInContext(SOURCE, context);
  return { window };
}

function compileDefault(window) {
  return window.StudioLayout.compile(plain(window.StudioLayout.pages));
}

function allComponentIds(window) {
  const ids = [];
  for (const page of window.StudioLayout.pages) {
    for (const id of page.components) ids.push(id);
  }
  return ids;
}

// 假工厂：按组件 id 记录 create/activate/deactivate/destroy，实例持有最新
// 信号、容器与草稿；behavior 可让任一环节抛异常，或在激活时回调。
function fakeFactories(ids, log, behavior) {
  const flags = behavior || {};
  const registry = new Map();
  const factories = new Map();
  for (const id of ids) {
    factories.set(id, function (slotEl, componentId) {
      log.push('create:' + componentId);
      const flag = flags[componentId] || {};
      const instance = {
        id: componentId,
        slotEl: slotEl,
        draft: null,
        signal: null,
        deactivateSawAbort: null,
        activate(signal) {
          log.push('activate:' + componentId);
          instance.signal = signal;
          if (flag.throwActivate) throw new Error('激活失败');
          if (flag.onActivate) flag.onActivate(signal, instance);
        },
        deactivate() {
          // 记录停用瞬间信号是否已作废，用于验证先 abort 再 deactivate。
          instance.deactivateSawAbort = !!(instance.signal && instance.signal.aborted);
          log.push('deactivate:' + componentId);
          if (flag.throwDeactivate) throw new Error('停用失败');
        },
        destroy() {
          log.push('destroy:' + componentId);
          instance.draft = null; // 敏感数据随销毁钩子清理
          if (flag.throwDestroy) throw new Error('销毁失败');
        }
      };
      if (flag.inFactory) flag.inFactory(instance);
      if (flag.throwCreate) throw new Error('创建失败');
      registry.set(componentId, instance);
      return instance;
    });
  }
  return { factories: factories, registry: registry };
}

// 假容器查找：记录调用顺序并返回与组件 id 对应的容器对象。
function makeSlot() {
  const calls = [];
  const slot = id => {
    calls.push(id);
    return { containerOf: id };
  };
  return { slot: slot, calls: calls };
}

const invalid = error => error.code === 'lifecycle.invalid' &&
  typeof error.message === 'string' && error.message.length > 0;

test('exposes only frozen create and validates create inputs', () => {
  const h = harness();
  const api = h.window.StudioLifecycle;
  assert.ok(Object.isFrozen(api));
  assert.deepEqual(Object.keys(api), ['create']);
  assert.equal(typeof api.create, 'function');
  const { slot } = makeSlot();
  const factories = new Map();
  const layout = compileDefault(h.window);
  assert.throws(() => api.create(null, factories, slot), invalid);
  assert.throws(() => api.create({ pages: [], page: 1, owner: 1 }, factories, slot), invalid);
  assert.throws(() => api.create(layout, {}, slot), invalid);
  assert.throws(() => api.create(layout, factories, 'slot'), invalid);
  assert.throws(() => api.create(layout, factories), invalid);
  // 合法入参得到冻结控制器，current 只读且初始为 null。
  const f = fakeFactories(allComponentIds(h.window), []);
  const lc = api.create(layout, f.factories, slot);
  assert.ok(Object.isFrozen(lc));
  assert.deepEqual(Object.keys(lc), ['show', 'open', 'setVisible', 'destroy', 'current']);
  assert.equal(lc.current, null);
  assert.throws(() => { lc.current = 'overview'; }, TypeError);
  assert.equal(lc.current, null);
});

test('repeated load keeps the same frozen instance', () => {
  const h = harness();
  const first = h.window.StudioLifecycle;
  vm.runInContext(SOURCE, vm.createContext(h.window));
  vm.runInContext(SOURCE, vm.createContext(h.window));
  assert.equal(h.window.StudioLifecycle, first);
  assert.ok(Object.isFrozen(h.window.StudioLifecycle));
  assert.deepEqual(Object.keys(h.window.StudioLifecycle), ['create']);
});

test('visible start creates lazily in order, single instance, repeated selection is a no-op', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const { slot, calls } = makeSlot();
  const lc = h.window.StudioLifecycle.create(layout, f.factories, slot);
  assert.equal(lc.current, null);
  assert.deepEqual(log, []);
  // 初始可见：show 立即按页面组件顺序懒创建并激活。
  lc.show('overview');
  assert.equal(lc.current, 'overview');
  assert.deepEqual(log, [
    'create:service-status', 'activate:service-status',
    'create:traffic', 'activate:traffic',
    'create:ai-link', 'activate:ai-link',
    'create:shared', 'activate:shared'
  ]);
  assert.deepEqual(calls, ['service-status', 'traffic', 'ai-link', 'shared']);
  // 容器按组件 id 查找并透传给工厂。
  assert.equal(f.registry.get('traffic').slotEl.containerOf, 'traffic');
  // 重复选择不重复激活。
  lc.show('overview');
  assert.equal(log.length, 8);
  // 切页停用旧组件；切回不重复创建，仅重新激活。
  lc.show('groups');
  assert.equal(lc.current, 'groups');
  assert.deepEqual(log.slice(8, 16), [
    'deactivate:service-status', 'deactivate:traffic', 'deactivate:ai-link', 'deactivate:shared',
    'create:group-runtime', 'activate:group-runtime',
    'create:group-editor', 'activate:group-editor'
  ]);
  lc.show('overview');
  assert.deepEqual(log.slice(16, 20), [
    'deactivate:group-runtime', 'deactivate:group-editor',
    'activate:service-status', 'activate:traffic'
  ]);
  assert.deepEqual(log.slice(20), ['activate:ai-link', 'activate:shared']);
  // 单实例：每个组件只创建一次，slot 只在创建时查找。
  assert.deepEqual(log.filter(e => e.startsWith('create:')), [
    'create:service-status', 'create:traffic', 'create:ai-link', 'create:shared',
    'create:group-runtime', 'create:group-editor'
  ]);
  assert.deepEqual(calls, ['service-status', 'traffic', 'ai-link', 'shared', 'group-runtime', 'group-editor']);
});

test('open routes through owner and shortcuts never create instances by themselves', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  lc.show('overview');
  // 快捷目标不在总览组件里：show 不会创建它们。
  assert.ok(!log.some(e => e.startsWith('create:apps-editor')));
  assert.ok(!log.some(e => e.startsWith('create:logs-view')));
  // open 经 owner 路由到所属页。
  lc.open('apps-editor');
  assert.equal(lc.current, 'apps');
  assert.deepEqual(log.slice(-2), ['create:apps-editor', 'activate:apps-editor']);
  assert.ok(log.includes('deactivate:service-status'));
  // logs-view 同时是总览快捷目标与日志页组件。
  lc.open('logs-view');
  assert.equal(lc.current, 'logs');
  assert.deepEqual(log.slice(-2), ['create:logs-view', 'activate:logs-view']);
  assert.ok(log.includes('deactivate:apps-editor'));
  // 重复 open 同一目标不重复创建、不重复激活。
  const before = log.length;
  lc.open('logs-view');
  assert.equal(log.length, before);
  // 跨页往返后单实例：apps-editor 只创建过一次，再次到访仅激活。
  lc.open('apps-editor');
  assert.equal(lc.current, 'apps');
  assert.equal(log.filter(e => e === 'create:apps-editor').length, 1);
  assert.equal(log.filter(e => e === 'activate:apps-editor').length, 2);
});

test('switch aborts the signal before deactivating; drafts survive and restore uses a fresh signal', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  lc.show('overview');
  const first = f.registry.get('traffic').signal;
  assert.ok(first && !first.aborted);
  f.registry.get('traffic').draft = '分组草稿';
  lc.show('groups');
  // 信号已作废，且作废发生在每个组件停用之前。
  assert.equal(first.aborted, true);
  for (const id of ['service-status', 'traffic', 'ai-link', 'shared']) {
    assert.equal(f.registry.get(id).deactivateSawAbort, true, id);
  }
  // 实例与草稿保留。
  assert.equal(f.registry.get('traffic').draft, '分组草稿');
  assert.ok(log.includes('deactivate:service-status'));
  // 恢复使用新信号，草稿随单实例延续。
  lc.show('overview');
  const second = f.registry.get('traffic').signal;
  assert.notEqual(second, first);
  assert.equal(second.aborted, false);
  assert.equal(f.registry.get('traffic').draft, '分组草稿');
  assert.equal(log.filter(e => e === 'activate:traffic').length, 2);
});

test('hiding aborts and deactivates; switching while hidden defers creation', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  // 先隐藏：选中页面只记录选中，不创建不激活。
  lc.setVisible(false);
  lc.show('overview');
  assert.equal(lc.current, 'overview');
  assert.deepEqual(log, []);
  // 恢复：立即按序激活。
  lc.setVisible(true);
  assert.equal(log.length, 8);
  const signal = f.registry.get('shared').signal;
  // 再次隐藏：作废信号 + 停用全部，实例与选中保留。
  lc.setVisible(false);
  assert.equal(signal.aborted, true);
  for (const id of ['service-status', 'traffic', 'ai-link', 'shared']) {
    assert.equal(f.registry.get(id).deactivateSawAbort, true, id);
  }
  assert.equal(lc.current, 'overview');
  assert.equal(log.filter(e => e.startsWith('create:')).length, 4);
  // 重复隐藏幂等。
  const size = log.length;
  lc.setVisible(false);
  assert.equal(log.length, size);
  // 隐藏期间换页：只改选中，不创建不激活。
  lc.show('groups');
  assert.equal(lc.current, 'groups');
  assert.equal(log.length, size);
  // 恢复：新信号激活 groups，旧信号保持作废。
  lc.setVisible(true);
  assert.equal(signal.aborted, true);
  assert.deepEqual(log.slice(size), [
    'create:group-runtime', 'activate:group-runtime',
    'create:group-editor', 'activate:group-editor'
  ]);
  const fresh = f.registry.get('group-runtime').signal;
  assert.ok(fresh && !fresh.aborted);
  // 总览组件未因恢复被重新激活。
  assert.equal(log.filter(e => e === 'activate:ai-link').length, 1);
});

test('illegal routes and missing factories are rejected before any switch', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  // 未知页面、非字符串 id、无 owner 组件在创建任何实例前拒绝。
  assert.throws(() => lc.show('ghost-page'), invalid);
  assert.throws(() => lc.show(7), invalid);
  assert.throws(() => lc.open('ghost-widget'), invalid);
  assert.throws(() => lc.open(42), invalid);
  assert.throws(() => lc.open('overview'), invalid);
  assert.equal(lc.current, null);
  assert.deepEqual(log, []);
  // 合法进入一页后，非法切换保持状态完全不变。
  lc.show('overview');
  const before = log.slice();
  const signal = f.registry.get('shared').signal;
  assert.throws(() => lc.show('ghost-page'), invalid);
  assert.equal(lc.current, 'overview');
  assert.deepEqual(log, before);
  assert.equal(signal.aborted, false);
  // 目标页缺工厂整体拒绝：选中不变、信号未作废、无任何钩子触发。
  const log2 = [];
  const f2 = fakeFactories(['service-status', 'traffic', 'ai-link', 'shared', 'group-editor'], log2);
  const lc2 = h.window.StudioLifecycle.create(layout, f2.factories, makeSlot().slot);
  lc2.show('overview');
  const before2 = log2.slice();
  const live = f2.registry.get('shared').signal;
  assert.throws(() => lc2.show('groups'), invalid);
  assert.equal(lc2.current, 'overview');
  assert.deepEqual(log2, before2);
  assert.equal(live.aborted, false);
  // open 路由到缺工厂的页同样整体拒绝。
  assert.throws(() => lc2.open('group-runtime'), invalid);
  assert.equal(lc2.current, 'overview');
  assert.deepEqual(log2, before2);
  // 错误信息为固定中文且不回显入参。
  let caught = null;
  try { lc2.show('groups'); } catch (error) { caught = error; }
  assert.match(caught.message, /生命周期无效/);
  assert.ok(!caught.message.includes('groups'));
  assert.ok(!caught.message.includes('group-runtime'));
});

test('factory and hook exceptions never block other instances', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log, {
    'service-status': { throwActivate: true },
    'traffic': { throwDeactivate: true },
    'ai-link': { throwDestroy: true },
    'shared': { throwCreate: true }
  });
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  // 创建异常：仅该组件无实例，同页其余照常创建激活。
  lc.show('overview');
  assert.ok(!f.registry.has('shared'));
  assert.ok(log.includes('activate:traffic'));
  assert.ok(log.includes('activate:ai-link'));
  // 停用异常：其余组件照样停用。
  lc.show('groups');
  assert.ok(log.includes('deactivate:service-status'));
  assert.ok(log.includes('deactivate:ai-link'));
  assert.ok(log.includes('deactivate:traffic'));
  // 销毁异常：其余实例照样逐一释放。
  lc.destroy();
  for (const id of ['service-status', 'traffic', 'ai-link', 'group-runtime', 'group-editor']) {
    assert.equal(log.filter(e => e === 'destroy:' + id).length, 1, id);
  }
  assert.equal(log.filter(e => e.startsWith('destroy:')).length, 5);
});

test('destroy is idempotent, releases in creation order and wipes sensitive drafts', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  lc.show('overview');
  lc.open('apps-editor');
  f.registry.get('service-status').draft = '机密草稿';
  f.registry.get('apps-editor').draft = '机密草稿';
  lc.destroy();
  assert.equal(lc.current, null);
  // 按创建顺序逐一释放。
  assert.deepEqual(log.filter(e => e.startsWith('destroy:')), [
    'destroy:service-status', 'destroy:traffic', 'destroy:ai-link', 'destroy:shared', 'destroy:apps-editor'
  ]);
  // 停用先于销毁。
  assert.ok(log.indexOf('deactivate:apps-editor') < log.indexOf('destroy:apps-editor'));
  // 敏感数据随销毁钩子清理。
  assert.equal(f.registry.get('service-status').draft, null);
  assert.equal(f.registry.get('apps-editor').draft, null);
  // 幂等：二次销毁不触发任何钩子。
  const size = log.length;
  lc.destroy();
  assert.equal(log.length, size);
  // 销毁后一切操作整体拒绝。
  assert.throws(() => lc.show('overview'), invalid);
  assert.throws(() => lc.open('apps-editor'), invalid);
  assert.throws(() => lc.setVisible(true), invalid);
  assert.throws(() => lc.setVisible(false), invalid);
  assert.equal(lc.current, null);
  assert.equal(log.length, size);
});

test('rapid switches invalidate every previous signal; a reentrant switch stops stale activation', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  lc.show('overview');
  lc.show('groups');
  lc.show('subscriptions');
  // 连续切换后：历次信号全部作废，仅最后一次激活的信号有效。
  const stale = [f.registry.get('service-status').signal, f.registry.get('group-runtime').signal];
  const live = f.registry.get('subscription-editor').signal;
  assert.equal(stale[0].aborted, true);
  assert.equal(stale[1].aborted, true);
  assert.equal(live.aborted, false);
  // 激活钩子里并发切换：本次信号立即作废，本页剩余组件不再创建激活。
  const log2 = [];
  const f2 = fakeFactories(allComponentIds(h.window), log2, {
    'traffic': { onActivate() { lc2.show('groups'); } }
  });
  const lc2 = h.window.StudioLifecycle.create(layout, f2.factories, makeSlot().slot);
  lc2.show('overview');
  assert.equal(lc2.current, 'groups');
  assert.equal(f2.registry.get('traffic').signal.aborted, true);
  assert.ok(!log2.some(e => e === 'create:ai-link' || e === 'activate:ai-link'));
  assert.ok(!log2.some(e => e === 'create:shared' || e === 'activate:shared'));
  assert.ok(log2.includes('activate:group-runtime'));
  assert.ok(log2.includes('activate:group-editor'));
  // 被并发切换停用的组件已 deactivate。
  assert.ok(log2.includes('deactivate:service-status'));
  assert.ok(log2.includes('deactivate:traffic'));
});

test('reentrant hide inside activate stops b and keeps the single a instance', () => {
  const h = harness();
  const layout = h.window.StudioLayout.compile([{ id: 'main', title: '主页', components: ['comp-a', 'comp-b'] }]);
  const log = [];
  let hidden = false;
  const f = fakeFactories(['comp-a', 'comp-b'], log, {
    'comp-a': { onActivate() { if (hidden) return; hidden = true; lc.setVisible(false); } }
  });
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  lc.show('main');
  assert.equal(lc.current, 'main');
  // a 激活钩子内同步隐藏：a 停用，b 不再创建。
  assert.deepEqual(log, ['create:comp-a', 'activate:comp-a', 'deactivate:comp-a']);
  const a = f.registry.get('comp-a');
  assert.equal(a.signal.aborted, true);
  assert.equal(a.deactivateSawAbort, true);
  assert.ok(!f.registry.has('comp-b'));
  assert.equal(log.filter(e => e.startsWith('create:')).length, 1);
  // 实例与草稿保留：恢复时 a 不重建，b 首次创建，均用未作废的新信号。
  a.draft = '草稿';
  lc.setVisible(true);
  assert.equal(log.filter(e => e === 'create:comp-a').length, 1);
  assert.equal(log.filter(e => e === 'create:comp-b').length, 1);
  assert.ok(log.includes('activate:comp-b'));
  const b = f.registry.get('comp-b');
  assert.ok(b.signal && !b.signal.aborted);
  assert.equal(a.signal.aborted, false);
  assert.equal(a.draft, '草稿');
});

test('reentrant destroy inside activate releases a and never creates b', () => {
  const h = harness();
  const layout = h.window.StudioLayout.compile([{ id: 'main', title: '主页', components: ['comp-a', 'comp-b'] }]);
  const log = [];
  const f = fakeFactories(['comp-a', 'comp-b'], log, {
    'comp-a': { onActivate() { lc.destroy(); } }
  });
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  lc.show('main');
  // a 激活钩子内同步销毁：a 依序停用并释放，b 从未创建，无实例泄漏。
  assert.deepEqual(log, ['create:comp-a', 'activate:comp-a', 'deactivate:comp-a', 'destroy:comp-a']);
  assert.equal(lc.current, null);
  assert.equal(f.registry.get('comp-a').deactivateSawAbort, true);
  assert.ok(!f.registry.has('comp-b'));
  assert.equal(log.filter(e => e.startsWith('create:')).length, 1);
  // 销毁幂等：二次销毁不触发任何钩子。
  const size = log.length;
  lc.destroy();
  assert.equal(log.length, size);
});

test('hiding from inside a factory destroys the stale result without leaking', () => {
  const h = harness();
  const layout = h.window.StudioLayout.compile([{ id: 'main', title: '主页', components: ['comp-a', 'comp-b'] }]);
  const log = [];
  let staleInstance = null;
  let hid = false;
  const f = fakeFactories(['comp-a', 'comp-b'], log, {
    'comp-a': {
      inFactory(instance) {
        if (staleInstance === null) staleInstance = instance;
        if (hid) return;
        hid = true;
        lc.setVisible(false);
      }
    }
  });
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  lc.show('main');
  // 工厂内同步隐藏：过期工厂结果被立即销毁，不注册不激活，b 不创建。
  assert.deepEqual(log, ['create:comp-a', 'destroy:comp-a']);
  assert.equal(lc.current, 'main');
  assert.ok(!f.registry.has('comp-b'));
  assert.equal(log.filter(e => e.startsWith('activate:')).length, 0);
  // 恢复：重新走工厂创建全新实例，a、b 正常激活且信号未作废。
  lc.setVisible(true);
  assert.notEqual(f.registry.get('comp-a'), staleInstance);
  assert.equal(log.filter(e => e === 'create:comp-a').length, 2);
  assert.equal(log.filter(e => e === 'destroy:comp-a').length, 1);
  assert.ok(f.registry.has('comp-b'));
  assert.ok(log.includes('activate:comp-b'));
  assert.equal(f.registry.get('comp-b').signal.aborted, false);
});

test('non-function factory entries are rejected before any switch', () => {
  const h = harness();
  const layout = compileDefault(h.window);
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  for (const bad of [null, 42, 'factory', {}, []]) {
    f.factories.set('traffic', bad);
    assert.throws(() => lc.show('overview'), invalid);
    assert.throws(() => lc.open('ai-link'), invalid);
    assert.equal(lc.current, null);
    assert.deepEqual(log, []);
  }
  // 恢复为函数工厂后同一控制器即可用。
  const good = fakeFactories(['traffic'], log);
  f.factories.set('traffic', good.factories.get('traffic'));
  lc.show('overview');
  assert.equal(lc.current, 'overview');
  assert.equal(log.filter(e => e === 'create:traffic').length, 1);
  // 已选中其他页时，非函数工厂的目标页仍整体拒绝且状态不变。
  lc.show('groups');
  f.factories.set('traffic', 'bad');
  const size = log.length;
  assert.throws(() => lc.show('overview'), invalid);
  assert.equal(lc.current, 'groups');
  assert.equal(log.length, size);
  assert.equal(f.registry.get('group-runtime').signal.aborted, false);
});

test('a layout-only change moves service-status/traffic/shared to network', () => {
  const h = harness();
  const config = plain(h.window.StudioLayout.pages);
  const byId = Object.fromEntries(config.map(p => [p.id, p]));
  byId.overview.components = ['ai-link'];
  byId.network.components = ['service-status', 'traffic', 'network-editor', 'shared'];
  const layout = h.window.StudioLayout.compile(config);
  assert.equal(layout.owner('service-status'), layout.page('network'));
  assert.equal(layout.owner('traffic').id, 'network');
  assert.equal(layout.owner('shared').id, 'network');
  const log = [];
  const f = fakeFactories(allComponentIds(h.window), log);
  const lc = h.window.StudioLifecycle.create(layout, f.factories, makeSlot().slot);
  // 总览只剩 ai-link，被移走的组件不再随总览创建。
  lc.show('overview');
  assert.deepEqual(log, ['create:ai-link', 'activate:ai-link']);
  // 网络页按新顺序懒创建被移入的组件。
  lc.show('network');
  assert.deepEqual(log.slice(2), [
    'deactivate:ai-link',
    'create:service-status', 'activate:service-status',
    'create:traffic', 'activate:traffic',
    'create:network-editor', 'activate:network-editor',
    'create:shared', 'activate:shared'
  ]);
  // 单实例：切回总览再进网络不重复创建。
  lc.show('overview');
  lc.show('network');
  assert.equal(log.filter(e => e === 'create:traffic').length, 1);
  assert.equal(log.filter(e => e === 'activate:traffic').length, 2);
});

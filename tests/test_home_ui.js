'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../test-module-src/webroot/whitelist-core.js');
const webroot = path.join(__dirname, '../test-module-src/webroot');
class Element {
  constructor(tag = '') { this.tag = tag; this.children = []; this.handlers = {}; this.value = ''; this.disabled = false; this.textContent = ''; }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(name, value) { this[name] = value; }
  replaceChildren(fragment) { this.children = fragment.children.slice(); }
  addEventListener(event, callback) { (this.handlers[event] ||= []).push(callback); }
  async fire(event) { for (const callback of this.handlers[event] || []) await callback({}); }
  querySelectorAll() { return this.children.flatMap(child => [child, ...child.querySelectorAll()]); }
}
function fixture({ bridge = true, failSave = false, dispatch = queueMicrotask } = {}) {
  const html = fs.readFileSync(path.join(webroot, 'index.html'), 'utf8');
  const elements = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], new Element()]));
  elements['home-target'].value = 'custom';
  const document = { getElementById: id => { assert.ok(elements[id], id); return elements[id]; }, createElement: tag => new Element(tag), createDocumentFragment: () => new Element() };
  const commands = [], requests = [], confirms = [];
  const home = { version: 2, enabled: true, routes: [{ name: '回家', enabled: true, outbound: 'home-lan', ip_cidr: ['192.168.68.0/24'], direct_wifi_ssid: ['家中 WiFi'] }] };
  const window = { TestWhitelist: core, addEventListener() {} };
  if (bridge) window.ksu = { exec(command, options, callback) {
    commands.push(command); assert.equal(options, '{}');
    let state = { revision: 'a'.repeat(64), settings: structuredClone(home), outbounds: ['home-lan', 'cahome', 'direct'] };
    state.groupSources = [{tag: 'home-lan', sources: [command.includes("'defaults'") ? 'default-local' : 'user-local']}, {tag: 'cahome', sources: ['user-local', 'xt']}];
    let errno = 0, error = '';
    if (command.includes("'check'")) state = {warning:false};
    if (command.includes("'save'")) {
      const request = JSON.parse(Buffer.from(command.match(/'([^']+)'$/)[1], 'base64').toString()); requests.push(request);
      state = { revision: 'b'.repeat(64), settings: request.settings };
      if (failSave) { errno = 1; error = 'Home settings changed; reload first'; }
    }
    dispatch(() => window[callback](errno, JSON.stringify(state), error));
  } };
  let confirmResult = true;
  vm.runInContext(fs.readFileSync(path.join(webroot, 'home.js'), 'utf8'), vm.createContext({ window, document, TextEncoder, setTimeout, clearTimeout,
    btoa: s => Buffer.from(s, 'binary').toString('base64'), confirm: s => { confirms.push(s); return confirmResult; } }));
  return { elements, commands, requests, confirms, reset: window.testHome.reset, refresh: window.testHome.refreshOutbounds, deny() { confirmResult = false; } };
}
async function open(f) {
  f.elements['rules-panel'].hidden = false;
  await f.elements['rules-tab'].fire('click');
  for (let i = 0; i < 50 && f.elements['home-reload'].disabled; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.ok(!f.elements['home-reload'].disabled);
}
test('home settings load lazily and render editable profiles', async () => {
  const f = fixture(); assert.equal(f.commands.length, 0); await open(f);
  assert.ok(f.elements['home-enabled'].checked);
  assert.equal(f.elements['home-routes'].children.length, 1);
  assert.ok(f.elements['home-save'].disabled);
  const card = f.elements['home-routes'].children[0];
  assert.equal(card.children[4].children[1].value, '家中 WiFi');
  assert.match(card.children.at(-1).textContent, /user-local/);
});
test('UTF-8 SSID, CIDR, outbound and switch changes save only fixed settings RPC', async () => {
  const f = fixture(); await open(f);
  const e = f.elements, card = e['home-routes'].children[0];
  const outbound = card.children[2].children[1]; outbound.value = 'cahome'; await outbound.fire('change');
  assert.match(card.children.at(-1).textContent, /user-local、xt/);
  const cidr = card.children[3].children[1]; cidr.value = '10.0.0.0/24'; await cidr.fire('input');
  const ssid = card.children[4].children[1]; ssid.value = ' 家里 WiFi \n第二个'; await ssid.fire('input');
  e['home-enabled'].checked = false; await e['home-enabled'].fire('change');
  await e['home-save'].fire('click');
  assert.equal(f.requests[0].settings.enabled, false);
  assert.deepEqual(f.requests[0].settings.routes[0].direct_wifi_ssid, [' 家里 WiFi ', '第二个']);
  assert.equal(f.requests[0].settings.routes[0].outbound, 'cahome');
  assert.deepEqual(f.requests[0].settings.routes[0].ip_cidr, ['10.0.0.0/24']);
  assert.match(e['home-message'].textContent, /重启核心/);
  assert.ok(e['home-save'].disabled);
  assert.ok(f.commands.every(c => c.startsWith("/system/bin/sh '/data/adb/modules/A_sh_singbox_copy_test/scripts/home-settings.sh'")));
});
test('Home check uses the draft, leaves it pending and rejects invalid CIDR before RPC', async () => {
  const f = fixture(); await open(f); const e = f.elements;
  const input = e['home-routes'].children[0].children[3].children[1];
  input.value = 'bad'; await input.fire('input'); await e['home-check'].fire('click');
  assert.match(e['home-message'].textContent,/无效/); assert.equal(f.commands.length,1);
  input.value = '10.2.0.0/16'; await input.fire('input'); await e['home-check'].fire('click');
  assert.match(f.commands[1],/'check' 'custom'/);
  const req = JSON.parse(Buffer.from(f.commands[1].split("'").at(-2),'base64').toString());
  assert.deepEqual(req.settings.routes[0].ip_cidr,[input.value]);
  assert.match(e['home-message'].textContent,/未写入/); assert.match(e['home-count'].textContent,/未保存/);
  assert.equal(f.requests.length,0); assert.ok(!e['home-save'].disabled);
});
test('new profiles remain unsaved and deleting a new profile clears the pending mark', async () => {
  const f = fixture(); await open(f);
  await f.elements['home-add'].fire('click');
  assert.equal(f.elements['home-routes'].children.length, 2);
  assert.equal(f.elements['home-dirty'].hidden, false);
  await open(f);
  assert.equal(f.commands.length, 1);
  const card = f.elements['home-routes'].children[1];
  // Moves and delete share one action row; the bottom route offers only 上移.
  const row = card.children[5];
  assert.deepEqual(row.children.map(b => b.textContent), ['↑ 上移', '删除路由']);
  await row.children[1].fire('click');
  assert.equal(f.elements['home-routes'].children.length, 1);
  assert.equal(f.requests.length, 0);
  assert.ok(f.elements['home-dirty'].hidden && f.elements['home-save'].disabled);
  await f.elements['home-add'].fire('click');
  f.deny(); await f.elements['home-reload'].fire('click');
  assert.equal(f.commands.length, 1); assert.equal(f.confirms.length, 1);
});
test('conflict preserves dirty controls for reload rather than claiming success', async () => {
  const f = fixture({ failSave: true }); await open(f);
  f.elements['home-enabled'].checked = false;
  await f.elements['home-enabled'].fire('change'); await f.elements['home-save'].fire('click');
  assert.match(f.elements['home-message'].textContent, /changed/);
  assert.ok(!f.elements['home-save'].disabled);
});
test('draft persists, rejects duplicate networks and reorders overlapping routes', async () => {
  const f = fixture(); await open(f);
  const e = f.elements;
  await e['home-add'].fire('click'); await e['home-save'].fire('click');
  assert.equal(f.requests[0].settings.routes[1].enabled, false);
  const card = e['home-routes'].children[1], toggle = card.children[0].children[1], cidr = card.children[3].children[1];
  toggle.checked = true; await toggle.fire('change');
  cidr.value = '192.168.68.4/24'; await cidr.fire('input'); await e['home-save'].fire('click');
  assert.match(e['home-message'].textContent, /重复/); assert.equal(f.requests.length, 1);
  cidr.value = '192.168.68.0/25'; await cidr.fire('input');
  assert.match(card.children.at(-2).textContent, /覆盖/);
  await card.children[5].children[0].fire('click'); await e['home-save'].fire('click');
  assert.equal(f.requests[1].settings.routes[0].ip_cidr[0], cidr.value);
});
test('normal browser fails closed with no save capability', async () => {
  const f = fixture({ bridge: false }); await open(f);
  assert.match(f.elements['home-message'].textContent, /管理器/);
  assert.ok(f.elements['home-save'].disabled);
  assert.ok(f.elements['home-add'].disabled);
});
test('refreshOutbounds updates catalogs without discarding drafts', async () => {
  const f = fixture(); await open(f);
  const e = f.elements, cidr = e['home-routes'].children[0].children[3].children[1];
  cidr.value = '10.9.0.0/24'; await cidr.fire('input');
  assert.equal(e['home-dirty'].hidden, false);
  await f.refresh();
  assert.match(f.commands.at(-1), /'read' 'custom'/);
  assert.equal(e['home-routes'].children[0].children[3].children[1].value, '10.9.0.0/24');
  assert.equal(e['home-dirty'].hidden, false);
});
test('late catalog replies cannot replace the new template sources', async () => {
  let hold = false, release;
  const f = fixture({dispatch: fn => { if (hold) release = fn; else queueMicrotask(fn); }});
  await open(f);
  hold = true;
  const stale = f.refresh();
  hold = false;
  await f.reset('defaults');
  release(); await stale;
  assert.match(f.elements['home-routes'].children[0].children.at(-1).textContent, /default-local/);
});
test('test defaults home target routes independently and cancellation restores target', async () => {
  const f = fixture(); await open(f);
  await f.reset('defaults');
  assert.match(f.elements['home-routes'].children[0].children.at(-1).textContent, /default-local/);
  f.elements['home-enabled'].checked = false;
  await f.elements['home-enabled'].fire('change');
  await f.elements['home-save'].fire('click');
  assert.ok(f.commands.some(command => command.includes("'save' 'defaults'")));
  f.elements['home-enabled'].checked = true;
  await f.elements['home-enabled'].fire('change');
  f.deny(); await f.elements['home-reload'].fire('click');
  assert.equal(f.elements['home-target'].value, 'defaults');
});

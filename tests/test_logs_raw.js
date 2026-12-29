'use strict';
// Isolated backend tests for the read-only raw log operations (logs-raw-core /
// logs-raw-module): a private fixture rewrites lifecycle.sh paths to a
// temporary directory, so no real module, runtime or device log is ever read.
// The fixture stubs only the process identity; every log file is synthetic.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const ANDROID = process.platform === 'android';
const SH = ANDROID ? '/system/bin/sh' : '/bin/sh';
const SIX = ['watcher', 'build', 'fallback-build', 'default-build', 'rule-prepare', 'error'];

function makeFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'logs-raw-test.'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, 'test-module-src/scripts'), path.join(base, 'scripts'), { recursive: true });
  if (!ANDROID) {
    // The shipped script pins Android toybox paths; on other hosts only the
    // private copy swaps the pinned awk for the host one. Refuse to run
    // against a copy the swap did not reach rather than test something else.
    const control = path.join(base, 'scripts/service-control.sh');
    const original = fs.readFileSync(control, 'utf8');
    if (!original.includes('/system/bin/awk')) throw new Error('fixture failed to unpin /system/bin/awk');
    fs.writeFileSync(control, original.replaceAll('/system/bin/awk', 'awk'));
  }
  fs.mkdirSync(path.join(base, 'runtime'), { recursive: true });
  const life = path.join(base, 'scripts/lifecycle.sh');
  const redirected = fs.readFileSync(life, 'utf8')
    .replaceAll('/data/adb/sh_singbox_test', base)
    .replaceAll('/data/adb/modules/A_sh_singbox_copy_test', base)
    .replaceAll('/data/adb/modules/A_sh_singbox', path.join(base, 'none'))
    + '\nservice_state() { service=on; }\n';
  // If this redirect ever misses, the script would point at the real device
  // module: refuse to run the test rather than read device logs.
  if (redirected.includes('/data/adb/sh_singbox_test') || redirected.includes('/data/adb/modules/A_sh_singbox')) {
    throw new Error('fixture failed to redirect module paths away from the device');
  }
  fs.writeFileSync(life, redirected);
  return base;
}

function raw(base, ...args) {
  return spawnSync(SH, [path.join(base, 'scripts/service-control.sh'), ...args],
    { cwd: ROOT, timeout: 40000, encoding: 'utf8' });
}

// Numbered lines long enough that a byte cap always lands mid-run of lines.
function bigLines(count, width) {
  const lines = [];
  for (let i = 0; i < count; i++) lines.push(`L${String(i).padStart(6, '0')} ${'x'.repeat(width)}`);
  return lines.join('\n') + '\n';
}

function sections(stdout) {
  const out = new Map();
  let name = null;
  for (const line of stdout.replace(/\n$/, '').split('\n')) {
    const m = line.match(/^=== (.+)\.log ===$/);
    if (m) { name = m[1]; out.set(name, []); }
    else if (name !== null) out.get(name).push(line);
  }
  return out;
}

test('logs-raw-core passes small files through whole and strips control characters', t => {
  const base = makeFixture(t);
  fs.writeFileSync(path.join(base, 'runtime/core.log'),
    'INFO first line intact\nINFO color\x1bRed\rCarr\x09Tab\nINFO last\n');
  const result = raw(base, 'logs-raw-core');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '=== core.log ===\nINFO first line intact\nINFO colorRedCarrTab\nINFO last\n');
});

test('logs-raw-core caps a large file at 64 KiB total and never shows a cut first line', t => {
  const base = makeFixture(t);
  fs.writeFileSync(path.join(base, 'runtime/core.log'), bigLines(4000, 80));
  const result = raw(base, 'logs-raw-core');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 65536, 'total must stay within 64 KiB');
  const body = result.stdout.split('\n').slice(1).filter(Boolean);
  assert.ok(body.length > 100, 'the cap must keep a useful tail');
  // The first output line is whole: it starts at a line boundary because the
  // potentially truncated first line was dropped.
  for (const line of body) assert.match(line, /^L\d{6} x+$/);
  const numbers = body.map(l => Number(l.slice(1, 7)));
  assert.ok(numbers[0] > 0 && numbers[0] < 4000, 'an interior tail is kept, not the file head');
});

test('logs-raw-module emits exactly the six fixed service logs, each within 10 KiB', t => {
  const base = makeFixture(t);
  for (const name of SIX) fs.writeFileSync(path.join(base, `runtime/${name}.log`), bigLines(800, 60));
  const result = raw(base, 'logs-raw-module');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([...sections(result.stdout).keys()], SIX);
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 65536, 'total must stay within 64 KiB');
  for (const [name, body] of sections(result.stdout)) {
    // Header plus at most 10 KiB of content per file.
    const content = body.join('\n') + '\n';
    assert.ok(Buffer.byteLength(content, 'utf8') <= 10240, `${name} must stay within 10 KiB`);
    assert.ok(body.length > 100, `${name} keeps a useful tail`);
    for (const line of body) assert.match(line, /^L\d{6} x+$/);
  }
  assert.equal(raw(base, 'logs-raw-module').stdout, result.stdout, 'read-only: repeated calls agree');
});

test('logs-raw-module skips empty and missing files but keeps the others', t => {
  const base = makeFixture(t);
  fs.writeFileSync(path.join(base, 'runtime/watcher.log'), '2026-12-29 10:00:00 running\n');
  fs.writeFileSync(path.join(base, 'runtime/error.log'), '');  // empty: skipped quietly
  const result = raw(base, 'logs-raw-module');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([...sections(result.stdout).keys()], ['watcher']);
  assert.equal(sections(result.stdout).get('watcher').join('\n'), '2026-12-29 10:00:00 running');
});

test('logs-raw-core with no usable core.log returns nothing and succeeds', t => {
  const base = makeFixture(t);
  fs.writeFileSync(path.join(base, 'runtime/core.log'), '');
  const empty = raw(base, 'logs-raw-core');
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, '');
  fs.rmSync(path.join(base, 'runtime/core.log'));
  const missing = raw(base, 'logs-raw-core');
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout, '');
});

test('a symlinked log is never read, not even to a file outside the runtime', t => {
  const base = makeFixture(t);
  const outside = path.join(base, 'outside.log');
  fs.writeFileSync(outside, 'outside secret-raw-outside\n');
  fs.symlinkSync(outside, path.join(base, 'runtime/watcher.log'));
  fs.writeFileSync(path.join(base, 'runtime/error.log'), 'safe module line\n');
  const result = raw(base, 'logs-raw-module');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes('secret-raw-outside'));
  assert.deepEqual([...sections(result.stdout).keys()], ['error']);
  const coreLink = raw(base, 'logs-raw-core');
  fs.symlinkSync(outside, path.join(base, 'runtime/core.log'));
  const coreResult = raw(base, 'logs-raw-core');
  assert.equal(coreLink.status, 0);
  assert.equal(coreResult.status, 0, coreResult.stderr);
  assert.equal(coreResult.stdout, '');
  assert.ok(!coreResult.stdout.includes('secret-raw-outside'));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside secret-raw-outside\n');
});

test('a directory in place of a log is rejected, not traversed', t => {
  const base = makeFixture(t);
  fs.mkdirSync(path.join(base, 'runtime/build.log'));
  fs.writeFileSync(path.join(base, 'runtime/watcher.log'), '2026-12-29 10:00:00 running\n');
  const result = raw(base, 'logs-raw-module');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([...sections(result.stdout).keys()], ['watcher']);
  fs.mkdirSync(path.join(base, 'runtime/core.log'));
  assert.equal(raw(base, 'logs-raw-core').stdout, '');
});

test('only the fixed runtime names are ever read, never sibling or nested files', t => {
  const base = makeFixture(t);
  fs.writeFileSync(path.join(base, 'runtime/other.log'), 'decoy-other\n');
  fs.mkdirSync(path.join(base, 'runtime/decoy.dir'));
  fs.writeFileSync(path.join(base, 'runtime/decoy.dir/watcher.log'), 'decoy-nested\n');
  fs.writeFileSync(path.join(base, 'runtime/watcher.log'), 'real line\n');
  const result = raw(base, 'logs-raw-module');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes('decoy-other') && !result.stdout.includes('decoy-nested'));
  assert.ok(result.stdout.includes('real line'));
  assert.equal(sections(result.stdout).size, 1);
});

test('arbitrary parameters are refused without touching any file', t => {
  const base = makeFixture(t);
  fs.writeFileSync(path.join(base, 'runtime/core.log'), 'must not appear\n');
  for (const args of [['logs-raw-core', 'extra'], ['logs-raw-core', '../config/config.json'],
    ['logs-raw-module', 'watcher'], ['logs-raw-foo'], ['Logs-Raw-Core'], ['logs-raw'],
    ['logs-raw-core', 'core', 'extra'], []]) {
    const result = raw(base, ...args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.equal(result.stdout, '', JSON.stringify(args));
  }
});

test('boundary-sized files without a trailing newline still respect the caps', t => {
  const base = makeFixture(t);
  // Exactly at the content cap and unterminated: the newline awk appends to
  // the final record must not push the totals past 64 KiB / 10 KiB.
  const exactBytes = (total, width) => {
    const parts = [];
    let used = 0;
    for (let i = 0; ; i++) {
      const head = `L${String(i).padStart(6, '0')} `;
      const full = `${head}${'x'.repeat(width)}\n`;
      if (used + full.length > total) { parts.push(head + 'x'.repeat(total - used - head.length)); break; }
      parts.push(full); used += full.length;
    }
    return parts.join('');
  };
  fs.writeFileSync(path.join(base, 'runtime/core.log'), exactBytes(65518, 60));
  const core = raw(base, 'logs-raw-core');
  assert.equal(core.status, 0, core.stderr);
  assert.ok(Buffer.byteLength(core.stdout, 'utf8') <= 65536, 'core total must stay within 64 KiB');
  fs.writeFileSync(path.join(base, 'runtime/error.log'), exactBytes(10239, 60));
  const module = raw(base, 'logs-raw-module');
  assert.equal(module.status, 0, module.stderr);
  const content = sections(module.stdout).get('error').join('\n') + '\n';
  assert.ok(Buffer.byteLength(content, 'utf8') <= 10240, 'module section must stay within 10 KiB');
  assert.ok(Buffer.byteLength(module.stdout, 'utf8') <= 65536);
});

test('the sanitized logs channel is unchanged and still runs beside the raw ones', t => {
  const base = makeFixture(t);
  fs.writeFileSync(path.join(base, 'runtime/error.log'), 'provider update failed: timeout\n');
  fs.writeFileSync(path.join(base, 'runtime/watcher.log'), '2026-12-29 10:00:00 running\n');
  const sanitized = raw(base, 'logs');
  assert.equal(sanitized.status, 0, sanitized.stderr);
  assert.ok(sanitized.stdout.includes('error.log · ERROR · 订阅更新失败 · 等待控制器响应超时'));
  // Watcher entries carry no source label in the sanitized view.
  assert.ok(sanitized.stdout.includes('2026-12-29 10:00:00 running'));
  assert.ok(!sanitized.stdout.includes('=== error.log ==='));
  const rawResult = raw(base, 'logs-raw-module');
  assert.equal(rawResult.status, 0, rawResult.stderr);
  assert.equal(rawResult.stdout, '=== watcher.log ===\n2026-12-29 10:00:00 running\n=== error.log ===\nprovider update failed: timeout\n');
});

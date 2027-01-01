// Strict offline catalog projection for the WebUI core page. Pure parsing
// only - no DOM, no execution, no network. The pinned channel identities
// come exclusively from the builder-injected trusted pins (never pins
// bootstrapped from the status payload itself), every layer of the
// studio-core.sh status receipt is checked for its exact own keys and
// types, and the candidate and available relations are always strictly
// recomputed from the fixed pinned order. Any malformed input fails with
// one fixed coded message that never echoes payload content.
(function (global) {
  'use strict';
  if (global.StudioCoreCatalog) return;
  const FAILURE = '核心目录数据无效，请刷新重试。';
  // Fixed by the studio-core.sh status contract: the production module
  // path, the catalog order and the fixed available list order.
  const MODULE = '/data/adb/modules/A_sh_singbox_studio';
  const ORDER = ['stable', 'builtin', 'beta'];
  const AVAILABLE = ['beta', 'stable'];
  const RANK = { stable: 1, builtin: 2, beta: 3 };
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  // Exact own-key set check. Never a joined-string comparison: key names
  // containing commas would make a joined comparison ambiguous.
  const exactKeys = (value, expected) => object(value) && Object.keys(value).length === expected.length &&
      expected.every(key => Object.prototype.hasOwnProperty.call(value, key));
  const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const version = value => typeof value === 'string' && value.length > 0 && !/\s/u.test(value);
  const size = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  function invalid() { throw Object.assign(new Error(FAILURE), { code: 'core.catalog.invalid' }); }
  // Relation by the fixed pinned order stable < builtin < beta. A missing
  // or unknown identity on either side is never guessed into the order.
  function relation(a, b) {
    const ra = a ? RANK[a] || 0 : 0, rb = b ? RANK[b] || 0 : 0;
    if (ra === 0 || rb === 0) return 'unknown';
    return ra > rb ? 'upgrade' : ra === rb ? 'same' : 'downgrade';
  }
  // The trusted pins are validated in full before anything may rely on
  // them: exact key sets, non-empty whitespace-free versions, 64 hex
  // lowercase hashes and positive safe-integer tarball sizes, with the
  // three channel hashes mutually distinct.
  function checkPins(pins) {
    if (!exactKeys(pins, ['builtin', 'stable', 'beta'])) invalid();
    if (!exactKeys(pins.builtin, ['version', 'sha256']) ||
        !version(pins.builtin.version) || !hash(pins.builtin.sha256)) invalid();
    for (let i = 0; i < 2; i++) {
      const channel = i === 0 ? 'stable' : 'beta';
      if (!exactKeys(pins[channel], ['version', 'sha256', 'tarSize']) ||
          !version(pins[channel].version) || !hash(pins[channel].sha256) ||
          !size(pins[channel].tarSize)) invalid();
    }
    if (pins.stable.sha256 === pins.builtin.sha256 || pins.beta.sha256 === pins.builtin.sha256 ||
        pins.beta.sha256 === pins.stable.sha256) invalid();
  }
  // Identify one receipt identity against the trusted pins: a known
  // channel must match its pin exactly, and an unknown one must carry a
  // null version and a well-formed hash colliding with no pin. Returns
  // the channel, or '' when the identity is simply missing.
  function identify(identity, pins, keys) {
    if (identity === null) return '';
    if (!exactKeys(identity, keys)) invalid();
    const channel = identity.channel;
    if (channel === 'builtin' || channel === 'stable' || channel === 'beta') {
      if (identity.version !== pins[channel].version || identity.sha256 !== pins[channel].sha256) invalid();
      return channel;
    }
    if (channel !== 'unknown' || identity.version !== null || !hash(identity.sha256) ||
        identity.sha256 === pins.builtin.sha256 || identity.sha256 === pins.stable.sha256 ||
        identity.sha256 === pins.beta.sha256) invalid();
    return 'unknown';
  }
  // Freezes only the freshly built projection tree - never the caller's
  // data or pins objects.
  function deepFreeze(value) {
    if (Array.isArray(value)) value.forEach(deepFreeze);
    else if (object(value)) Object.keys(value).forEach(key => deepFreeze(value[key]));
    else return value;
    return Object.freeze(value);
  }
  function parse(data, pins) {
    checkPins(pins);
    if (!exactKeys(data, ['module', 'catalog', 'current', 'candidate', 'previous', 'builtin', 'available'])) invalid();
    if (data.module !== MODULE) invalid();
    const catalog = data.catalog;
    if (!exactKeys(catalog, ['fixed', 'online', 'order']) || catalog.fixed !== true || catalog.online !== false ||
        !Array.isArray(catalog.order) || catalog.order.length !== ORDER.length ||
        !ORDER.every((channel, index) => catalog.order[index] === channel)) invalid();
    if (!exactKeys(data.builtin, ['catalog', 'saved'])) invalid();
    if (identify(data.builtin.catalog, pins, ['channel', 'version', 'sha256']) !== 'builtin') invalid();
    const current = identify(data.current, pins, ['channel', 'version', 'sha256']);
    // The staged candidate: identity first, then its stated relation,
    // which must equal the strictly recomputed one.
    let candidateRelation = null;
    if (data.candidate !== null) {
      const channel = identify(data.candidate, pins, ['channel', 'version', 'sha256', 'relation']);
      candidateRelation = relation(channel, current);
      if (data.candidate.relation !== candidateRelation) invalid();
    }
    // previous and saved are display-only identities from trusted local
    // sources - no recoverability is ever claimed for them.
    identify(data.previous, pins, ['channel', 'version', 'sha256']);
    identify(data.builtin.saved, pins, ['channel', 'version', 'sha256']);
    // The fixed available list: pinned versions and tarball sizes in the
    // script's fixed order, each relation strictly recomputed against the
    // identified current core.
    if (!Array.isArray(data.available) || data.available.length !== AVAILABLE.length) invalid();
    const available = [];
    for (let i = 0; i < AVAILABLE.length; i++) {
      const channel = AVAILABLE[i], entry = data.available[i], pin = pins[channel];
      if (!exactKeys(entry, ['channel', 'version', 'tarSize', 'relation']) ||
          entry.channel !== channel || entry.version !== pin.version ||
          entry.tarSize !== pin.tarSize || entry.relation !== relation(channel, current)) invalid();
      available.push({ channel: entry.channel, version: entry.version, tarSize: entry.tarSize, relation: entry.relation });
    }
    const identity = value => value === null ? null :
        { channel: value.channel, version: value.version, sha256: value.sha256 };
    // Checkable exactly when the recomputed candidate relation is a known
    // move: that holds only with both identities known and different.
    return deepFreeze({
      current: identity(data.current),
      candidate: data.candidate === null ? null : {
        channel: data.candidate.channel, version: data.candidate.version,
        sha256: data.candidate.sha256, relation: data.candidate.relation
      },
      previous: identity(data.previous),
      saved: identity(data.builtin.saved),
      available: available,
      checkable: candidateRelation === 'upgrade' || candidateRelation === 'downgrade'
    });
  }
  global.StudioCoreCatalog = Object.freeze({ parse: parse });
})(typeof window !== 'undefined' ? window : globalThis);

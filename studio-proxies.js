  // Studio runtime proxy API layer. Default (no secret in the running
  // config): the WebView's native fetch talks straight to the fixed loopback
  // controller http://127.0.0.1:<port> - never any other origin, no redirects
  // (redirect: "error") and a hard AbortController deadline on every call.
  // Only with an explicit secret flag does every call go through the root
  // bridge studio-proxies.sh instead: an allowlisted action plus one
  // base64(UTF-8 JSON) argument, fixed API paths and the secret stays in the
  // runtime dir. Both modes resolve identically: read() -> the raw proxies
  // dictionary; select(group, name) -> the dictionary again, and only after
  // the GET readback confirms the switch; delay(name) -> positive
  // milliseconds (fixed https://www.gstatic.com/generate_204, timeout 5000);
  // batch(group) -> tag -> milliseconds. Selector-member and
  // protected-node checks are the UI phase's job, not this layer's.
  // inspect(kind) answers only the six allowlisted diagnostics endpoints
  // and returns the same shapes slimmed to display fields - configs keeps
  // only mode, providers keep names/types/counts but never the subscription
  // URL or node details (the root bridge already applies the same filter,
  // this layer re-validates it); disconnect(id) accepts one strict
  // lowercase UUID and only a confirmed 204 - no bulk close exists.
  window.createStudioProxies = function (deps) {
    const rootExec = deps.rootExec, scripts = deps.scripts, port = deps.port, secret = !!deps.secret;
    const limitMs = deps.limitMs || 10000;
    const enc = encodeURIComponent;
    const query = 'url=' + enc('https://www.gstatic.com/generate_204') + '&timeout=5000';
    const check = tag => {  // "."/".." would be URL-normalized to a wrong path, and control characters never name a proxy
      if (typeof tag !== 'string' || !tag || tag.length > 512 ||
          tag === '.' || tag === '..' || /[\x00-\x1f\x7f]/.test(tag)) throw new Error('节点或分组名称无效');
      return tag;
    };
    const b64 = text => {  // UTF-8 JSON -> base64, the same encoding as the settings rpc
      const bytes = new TextEncoder().encode(text);
      return btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
    };
    const dict = body => {  // both bridge modes return the whole {"proxies":{...}} document
      const px = body && body.proxies;
      if (!px || typeof px !== 'object' || Array.isArray(px)) throw new Error('分组数据无效');
      return px;
    };
    async function bridge(action, arg) {
      if (typeof rootExec !== 'function' || typeof scripts !== 'string' || !scripts)
        throw new Error('缺少管理器 root 桥接');
      return rootExec('/system/bin/sh ' + scripts + 'studio-proxies.sh ' + action +
        (arg === undefined ? '' : ' ' + b64(JSON.stringify(arg))), limitMs);
    }
    async function direct(path, init, expect) {  // fixed loopback origin only, no redirects, hard deadline
      if (!(Number.isInteger(port) && port > 0 && port <= 65535)) throw new Error('核心面板端口未知');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), limitMs);
      try {
        const resp = await fetch('http://127.0.0.1:' + port + path,
          Object.assign({redirect: 'error', signal: ctrl.signal}, init || {}));
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        if (expect !== undefined && resp.status !== expect) throw new Error('HTTP ' + resp.status);
        if (resp.status === 204) return null;  // a confirmed no-content answer carries no body
        return await resp.json();
      } finally { clearTimeout(timer); }
    }
    async function read() {
      const body = secret ? JSON.parse(await bridge('read')) : await direct('/proxies');
      return dict(body);
    }
    async function select(group, name) {
      check(group); check(name);
      let body;
      if (secret) body = JSON.parse(await bridge('select', {group, name}));
      else {
        await direct('/proxies/' + enc(group),
          {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name})});
        body = await direct('/proxies');
      }
      const px = dict(body);
      const entry = px[group];
      if (!entry || entry.now !== name) throw new Error('切换未确认');
      return px;
    }
    async function delay(name) {
      check(name);
      const body = secret ? JSON.parse(await bridge('delay', {name}))
        : await direct('/proxies/' + enc(name) + '/delay?' + query);
      if (!body || !Number.isInteger(body.delay) || body.delay <= 0) throw new Error('延迟测试失败');
      return body.delay;
    }
    async function batch(group) {
      check(group);
      const body = secret ? JSON.parse(await bridge('batch', {group}))
        : await direct('/group/' + enc(group) + '/delay?' + query);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('分组延迟测试数据无效');
      for (const key of Object.keys(body))
        if (!Number.isInteger(body[key]) || body[key] <= 0) throw new Error('分组延迟测试数据无效');
      return body;
    }
    // The inspect allowlist: kind -> fixed path + the slimmed shape it must
    // resolve to. The projection is applied in both modes, so the bridge
    // output (already slimmed by the script) passes through unchanged while
    // a direct answer is slimmed here.
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const str = v => typeof v === 'string' ? v : '';
    const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    const meta = m => {  // display fields only: dnsMode and the local process path never leave
      m = obj(m);
      return m && {network: str(m.network), type: str(m.type), host: str(m.host), sniffHost: str(m.sniffHost),
        destinationIP: str(m.destinationIP), destinationPort: str(m.destinationPort),
        sourceIP: str(m.sourceIP), sourcePort: str(m.sourcePort)};
    };
    const inspectable = {
      connections: {path: '/connections', slim(body) {
        const doc = obj(body), list = doc && doc.connections == null ? [] : doc && doc.connections;
        if (!doc || !Array.isArray(list)) throw new Error('连接数据无效');
        for (const c of list)
          if (!obj(c) || typeof c.id !== 'string' || !c.id) throw new Error('连接数据无效');
        const num = (v, name) => {  // a present but non-numeric total is corrupt, not zero
          if (v == null) return 0;
          if (typeof v !== 'number') throw new Error(name);
          return v;
        };
        return {downloadTotal: num(doc.downloadTotal, '连接数据无效'),
          uploadTotal: num(doc.uploadTotal, '连接数据无效'),
          memory: num(doc.memory, '连接数据无效'),
          connections: list.map(c => ({id: c.id,
            chains: Array.isArray(c.chains) ? c.chains.filter(x => typeof x === 'string') : [],
            rule: str(c.rule), rulePayload: str(c.rulePayload), start: str(c.start),
            upload: typeof c.upload === 'number' ? c.upload : 0,
            download: typeof c.download === 'number' ? c.download : 0,
            metadata: meta(c.metadata)}))};
      }},
      rules: {path: '/rules', slim(body) {
        const doc = obj(body);
        if (!doc || !Array.isArray(doc.rules)) throw new Error('规则数据无效');
        return {rules: doc.rules.map(r => {
          const e = obj(r);
          if (!e) throw new Error('规则数据无效');
          return {type: str(e.type), payload: str(e.payload), proxy: str(e.proxy), uuid: str(e.uuid)};
        })};
      }},
      proxyProviders: {path: '/providers/proxies', slim(body) {
        const doc = obj(body), provs = doc && obj(doc.providers);
        if (!provs) throw new Error('代理提供者数据无效');
        const out = {};
        for (const name of Object.keys(provs)) {
          const p = obj(provs[name]);
          if (!p) throw new Error('代理提供者数据无效');
          out[name] = {name: str(p.name) || name, type: str(p.type), vehicleType: str(p.vehicleType),
            updatedAt: str(p.updatedAt),
            nodeCount: Number.isInteger(p.nodeCount) ? p.nodeCount  // bridge answers already carry the count
              : Array.isArray(p.proxies) ? p.proxies.length : 0};  // a direct answer carries the node list instead
        }
        return {providers: out};  // the subscription URL and node details are never copied
      }},
      ruleProviders: {path: '/providers/rules', slim(body) {
        const doc = obj(body), provs = doc && obj(doc.providers);
        if (!provs) throw new Error('规则提供者数据无效');
        const out = {};
        for (const name of Object.keys(provs)) {
          const p = obj(provs[name]);
          if (!p) throw new Error('规则提供者数据无效');
          out[name] = {name: str(p.name) || name, type: str(p.type), behavior: str(p.behavior),
            vehicleType: str(p.vehicleType), updatedAt: str(p.updatedAt),
            ruleCount: Number.isInteger(p.ruleCount) ? p.ruleCount : 0};
        }
        return {providers: out};
      }},
      version: {path: '/version', slim(body) {
        const doc = obj(body);
        if (!doc || !doc.version || typeof doc.version !== 'string') throw new Error('版本数据无效');
        return {meta: !!doc.meta, premium: !!doc.premium, version: doc.version};
      }},
      configs: {path: '/configs', slim(body) {
        const doc = obj(body);
        if (!doc || !doc.mode || typeof doc.mode !== 'string' || /[\x00-\x1f\x7f]/.test(doc.mode))
          throw new Error('配置数据无效');
        return {mode: doc.mode};  // ports, addresses and log level never leave this layer
      }}
    };
    async function inspect(kind) {
      if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(inspectable, kind))
        throw new Error('未知的信息类型');
      const entry = inspectable[kind];
      const body = secret ? JSON.parse(await bridge('inspect', {kind})) : await direct(entry.path);
      return entry.slim(body);
    }
    async function disconnect(id) {
      if (typeof id !== 'string' || !UUID.test(id)) throw new Error('连接 ID 无效');
      if (secret) {
        const body = JSON.parse(await bridge('disconnect', {id}));
        if (!obj(body) || body.closed !== true) throw new Error('断开未确认');
      } else {
        await direct('/connections/' + id, {method: 'DELETE'}, 204);  // a confirmed 204 closes it
      }
      return true;
    }
    return {read, select, delay, batch, inspect, disconnect};
  };

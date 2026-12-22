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
    async function direct(path, init) {  // fixed loopback origin only, no redirects, hard deadline
      if (!(Number.isInteger(port) && port > 0 && port <= 65535)) throw new Error('核心面板端口未知');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), limitMs);
      try {
        const resp = await fetch('http://127.0.0.1:' + port + path,
          Object.assign({redirect: 'error', signal: ctrl.signal}, init || {}));
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        if (resp.status === 204) return null;  // a confirmed PUT answers with no body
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
    return {read, select, delay, batch};
  };

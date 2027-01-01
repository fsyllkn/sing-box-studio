'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {Window}=require('happy-dom');
const source=fs.readFileSync(path.join(__dirname,'../src/webui/core-view.js'),'utf8');
const sha='a'.repeat(64), other='b'.repeat(64);
const receipt=(state='builtin')=>({builtin:{version:'1.2.3',sha256:sha},current:state==='builtin'?{state,version:'1.2.3',sha256:sha}:state==='unknown'?{state,sha256:other}:{state}});
const settle=()=>new Promise(resolve=>setTimeout(resolve,10));
function fixture(read) {
  const window=new Window(); window.document.body.innerHTML='<section id="core-management-panel" hidden><span id="core-identity-current"></span><span id="core-identity-builtin"></span><p id="core-identity-hint" hidden></p><button id="core-identity-refresh"></button></section>';
  window.eval(source);
  const doc=window.document, panel=doc.getElementById('core-management-panel');
  const el=id=>doc.getElementById('core-identity-'+id);
  const controller=window.StudioCoreView.mount(doc,read);
  return {window,doc,panel,el,controller,async enter(){panel.hidden=false; await settle(); return controller.enter();},async close(){controller.destroy();await window.happyDOM.close();}};
}
test('strict identity projection distinguishes missing, unknown and builtin',async()=>{
  const f=fixture(()=>{}), parse=f.window.StudioCoreView.parse;
  assert.equal(parse(receipt('missing')).current,'未安装');
  assert.equal(parse(receipt('unknown')).current,'未知版本');
  assert.equal(parse(receipt()).current,'已识别内置版本：1.2.3');
  assert.ok(Object.isFrozen(f.window.StudioCoreView)); await f.close();
});
test('malformed identities fail with fixed text and never echo cargo',async()=>{
  const f=fixture(()=>{}), parse=f.window.StudioCoreView.parse;
  const bad=[null,[],{},'SENTINEL', {...receipt(),current:{state:'unknown',sha256:sha}}, {...receipt(),current:[]}, {...receipt(),builtin:[]},
    {...receipt(),current:{state:'missing',version:'SENTINEL'}},
    {...receipt(),current:{state:'unknown',version:'SENTINEL',sha256:sha}},
    {...receipt(),current:{state:'unknown'}},
    {...receipt(),current:{state:'unknown',sha256:'A'.repeat(64)}},
    {...receipt(),current:{state:'builtin',version:'SENTINEL',sha256:sha}},
    {...receipt(),current:{state:'builtin',version:'1.2.3',sha256:other}},
    {...receipt(),builtin:{version:' ',sha256:sha}},
    {...receipt(),current:{state:'SENTINEL'}}];
  for(const data of bad) assert.throws(()=>parse(data),error=>error.message==='核心身份读取失败，请刷新重试。');
  await f.close();
});
test('mount and module reload preserve one listener and reads stay lazy',async()=>{
  let reads=0; const f=fixture(()=>{reads++;return receipt();});
  assert.equal(reads,0);f.window.eval(source);
  assert.equal(f.window.StudioCoreView.mount(f.doc,()=>{throw Error('duplicate');}),f.controller);
  f.panel.hidden=false;await settle();f.panel.dispatchEvent(new f.window.Event('studio:enter'));await settle();
  assert.equal(reads,1);assert.equal(f.el('builtin').textContent,'1.2.3');await f.close();
});
test('entry and manual refresh share one flight and refresh can read again',async()=>{
  let resolve,reads=0;const f=fixture(()=>{reads++;return new Promise(r=>resolve=r);});
  f.panel.hidden=false;await settle(); const first=f.controller.enter();
  assert.equal(first,f.controller.enter());assert.equal(first,f.controller.refresh());await settle();assert.equal(reads,1);
  resolve(receipt());await first;assert.equal(f.el('refresh').disabled,false);
  f.el('refresh').click();await settle();assert.equal(reads,2);resolve(receipt('missing'));await settle();
  assert.equal(f.el('current').textContent,'未安装');await f.close();
});
for(const mode of ['leave','inert','hidden','ancestor','same-batch']) test('late receipt is discarded after '+mode+' and refresh recovers',async()=>{
  let resolve,reads=0;const f=fixture(()=>{reads++;return new Promise(r=>resolve=r);});
  f.panel.hidden=false;await settle();const first=f.controller.enter();await settle();
  if(mode==='leave'||mode==='same-batch') f.panel.hidden=true;
  else if(mode==='inert') f.panel.inert=true;
  else if(mode==='ancestor') f.doc.body.inert=true;
  else {Object.defineProperty(f.doc,'hidden',{configurable:true,value:true});f.doc.dispatchEvent(new f.window.Event('visibilitychange'));}
  if(mode==='same-batch') f.panel.hidden=false;
  await settle();
  f.panel.hidden=false;f.panel.inert=false;f.doc.body.inert=false;
  if(mode==='hidden')Object.defineProperty(f.doc,'hidden',{configurable:true,value:false});
  await settle();assert.equal(f.controller.enter(),first);assert.equal(reads,1);
  resolve(receipt());await first;assert.equal(f.el('current').textContent,'未确认，请刷新。');assert.equal(f.el('builtin').textContent,'尚未读取');assert.ok(f.el('hint').hidden);
  const second=f.controller.refresh();await settle();resolve(receipt('unknown'));await second;assert.equal(f.el('current').textContent,'未知版本');await f.close();
});
test('sync throw, rejection and malformed refresh clear stale success and allow recovery',async()=>{
  let mode='ok';const f=fixture(()=>{if(mode==='throw')throw Error('SENTINEL');if(mode==='reject')return Promise.reject(Error('SENTINEL'));if(mode==='bad')return {...receipt(),current:{state:'SENTINEL'}};return receipt();});
  await f.enter();
  for(const failure of ['throw','reject','bad']){
    mode=failure;await f.controller.refresh();assert.equal(f.el('current').textContent,'未确认');assert.equal(f.el('builtin').textContent,'尚未读取');assert.equal(f.el('hint').textContent,'核心身份读取失败，请刷新重试。');assert.ok(!f.doc.body.textContent.includes('SENTINEL'));assert.equal(f.el('refresh').disabled,false);
    mode='ok';await f.controller.refresh();assert.equal(f.el('current').textContent,'已识别内置版本：1.2.3');assert.ok(f.el('hint').hidden);
  }await f.close();
});
function assertInvalidated(f) {
  assert.equal(f.el('current').textContent,'未确认，请刷新。');
  assert.equal(f.el('builtin').textContent,'尚未读取');
  assert.equal(f.el('hint').textContent,'');
  assert.equal(f.el('hint').hidden,true);
}
test('frozen mounted controller exposes invalidation without changing top-level API or rereading',async()=>{
  let reads=0,fail=false;const f=fixture(()=>{reads++;if(fail)throw Error('SENTINEL');return receipt();});
  assert.ok(Object.isFrozen(f.controller));
  assert.deepEqual(Object.keys(f.window.StudioCoreView).sort(),['create','mount','parse']);
  assert.equal(f.window.StudioCoreView.mount(f.doc,()=>{throw Error('duplicate');}),f.controller);
  assert.equal(typeof f.controller.invalidate,'function');
  await f.enter();assert.equal(reads,1);assert.equal(f.el('current').textContent,'已识别内置版本：1.2.3');
  assert.equal(f.el('builtin').textContent,'1.2.3');
  const invalidate=f.controller.invalidate;
  invalidate();assertInvalidated(f);assert.equal(f.el('refresh').disabled,false);
  await settle();assert.equal(reads,1);assertInvalidated(f);
  f.el('refresh').click();await settle();assert.equal(reads,2);
  assert.equal(f.el('current').textContent,'已识别内置版本：1.2.3');
  fail=true;await f.controller.refresh();assert.equal(reads,3);assert.equal(f.el('hint').hidden,false);
  invalidate();assertInvalidated(f);await settle();assert.equal(reads,3);
  await f.close();
});
for(const outcome of ['success','failure']) test('explicit invalidation retains single flight and discards late '+outcome,async()=>{
  let resolve,reject,reads=0;const f=fixture(()=>{reads++;return new Promise((yes,no)=>{resolve=yes;reject=no;});});
  f.panel.hidden=false;await settle();const first=f.controller.enter();await settle();assert.equal(reads,1);
  f.controller.invalidate();assertInvalidated(f);assert.equal(f.el('refresh').disabled,true);
  assert.equal(f.controller.enter(),first);assert.equal(f.controller.refresh(),first);
  f.el('refresh').click();await settle();assert.equal(reads,1);assertInvalidated(f);
  if(outcome==='success')resolve(receipt());else reject(Error('SENTINEL'));
  await first;assertInvalidated(f);assert.equal(f.el('refresh').disabled,false);
  await settle();assert.equal(reads,1);
  const second=f.controller.refresh();assert.notEqual(second,first);await settle();assert.equal(reads,2);
  resolve(receipt('unknown'));await second;assert.equal(f.el('current').textContent,'未知版本');
  assert.equal(f.el('builtin').textContent,'1.2.3');assert.equal(f.el('hint').hidden,true);await f.close();
});
test('explicit invalidation before deferred bridge invocation makes zero calls and allows manual retry',async()=>{
  let reads=0;const f=fixture(()=>{reads++;return receipt();});
  f.panel.hidden=false;await settle();const first=f.controller.enter();
  f.controller.invalidate();assertInvalidated(f);assert.equal(f.el('refresh').disabled,true);
  assert.equal(f.controller.refresh(),first);await first;assert.equal(reads,0);assertInvalidated(f);
  assert.equal(f.el('refresh').disabled,false);await settle();assert.equal(reads,0);
  await f.controller.refresh();assert.equal(reads,1);assert.equal(f.el('current').textContent,'已识别内置版本：1.2.3');await f.close();
});
test('invalidation after destroy does not touch DOM or bridge, including a pending receipt',async()=>{
  let resolve,reads=0;const f=fixture(()=>{reads++;return new Promise(r=>resolve=r);});
  f.panel.hidden=false;await settle();const first=f.controller.enter();await settle();
  f.controller.destroy();
  f.el('current').textContent='destroyed current';f.el('builtin').textContent='destroyed builtin';
  f.el('hint').textContent='destroyed hint';f.el('hint').hidden=false;f.el('refresh').disabled=true;
  const html=f.doc.body.innerHTML,mutations=[];
  const observer=new f.window.MutationObserver(records=>mutations.push(...records));
  observer.observe(f.doc.body,{subtree:true,childList:true,characterData:true,attributes:true});
  f.controller.invalidate();f.controller.invalidate();assert.equal(f.doc.body.innerHTML,html);
  resolve(receipt());await first;await f.controller.refresh();f.controller.invalidate();await settle();
  assert.equal(reads,1);assert.equal(f.doc.body.innerHTML,html);
  assert.equal(mutations.length,0);assert.equal(observer.takeRecords().length,0);
  observer.disconnect();await f.close();
});
test('destroy prevents pending and subsequent updates and removes listeners',async()=>{
  let resolve,reads=0;const f=fixture(()=>{reads++;return new Promise(r=>resolve=r);});
  f.panel.hidden=false;await settle();const first=f.controller.enter();await settle();f.controller.destroy();const text=f.doc.body.textContent;
  resolve(receipt());await first;f.panel.dispatchEvent(new f.window.Event('studio:enter'));f.el('refresh').click();await settle();
  assert.equal(reads,1);assert.equal(f.doc.body.textContent,text);await f.close();
});

for(const mode of ['destroy','leave','inert','hidden']) test('deferred bridge invocation is cancelled after immediate '+mode,async()=>{
  let reads=0;const f=fixture(()=>{reads++;return receipt();});
  f.panel.hidden=false;await settle();const first=f.controller.enter();
  if(mode==='destroy')f.controller.destroy();
  else if(mode==='leave')f.panel.hidden=true;
  else if(mode==='inert')f.panel.inert=true;
  else {Object.defineProperty(f.doc,'hidden',{configurable:true,value:true});f.doc.dispatchEvent(new f.window.Event('visibilitychange'));}
  await first;assert.equal(reads,0);assert.ok(!f.el('current').textContent.includes('已识别'));await f.close();
});

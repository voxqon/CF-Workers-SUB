import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { client, settings } from './helpers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
const { Miniflare } = createRequire(import.meta.url)('miniflare');
test('Workers SQLite login, snapshot, concurrent resets and logout', async t => {
 const mf = new Miniflare({ workers:[{name:"sub", modules:true, scriptPath:resolve('_worker.js'), compatibilityDate:'2026-01-01', bindings:settings(600000), kvNamespaces:['KV'],durableObjects:{ STATE:{className:'WorkspaceState',useSQLite:true} } }] });
 t.after(()=>mf.dispose());
 const {login,call} = client(req=>mf.dispatchFetch(req.url,{method:req.method,headers:Object.fromEntries(req.headers),body:req.body,duplex:'half'}));
 await login();
 assert.equal((await call('/admin')).status,200);
 assert.equal((await call('/api/workspace','PUT',{content:'trojan://sample@node.example:443#Sample',template:''},{'If-Match':'"0"'})).status,200);
 const created = await (await call('/api/tokens','POST',{name:'A'},{'Idempotency-Key':crypto.randomUUID()})).json();
 const reset = ()=>call('/api/tokens/'+created.id+'/reset','POST',{}, {'If-Match':'"1"'});
 assert.deepEqual((await Promise.all([reset(),reset()])).map(r=>r.status).sort(),[200,412]);
 assert.equal((await call('/api/logout','POST',{})).status,200);
 assert.equal((await call('/api/session')).status,401);
});
import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { WorkspaceState } from '../_worker.js';
import { fixtureEnv, client } from './helpers.mjs';

function setup() {
 const env = fixtureEnv(WorkspaceState);
 return { env, ...client(req => worker.fetch(req, env)) };
}
const version = rev => ({ 'If-Match': `"${rev}"` });
const versions = { ...version(1), 'X-Catalog-Version':'1', 'X-Workspace-Version':'1' };
const createHeaders = () => ({ 'Idempotency-Key':crypto.randomUUID() });
test('fixed routes, same-origin login, rate limits and no anonymous workspace reads', async () => {
 const { env, call } = setup();
 let reads = 0;
 env.KV.get = () => { reads++; };
 for (const path of ['/','/admin','/login','/api/session','/sub','/auto?manage',env.ADMIN_PATH+'/other']) {
  const res = await worker.fetch(new Request(env.PUBLIC_ORIGIN+path),env);
  assert.equal(res.status,200);
  assert.match(await res.text(),/Welcome to nginx!/);
 }
 assert.equal((await call('/sub?token=guest')).status,404);
 assert.match(await (await call('/admin')).text(),/管理员登录/);
 assert.equal((await call('/sub?token=x&token=y')).status,400);
 for (const path of ['workspace','session','tokens','catalog']) assert.equal((await call('/api/'+path)).status,401);
 for (const path of ['preview','import-config','logout','tokens','tokens/preview','catalog/refresh']) assert.equal((await call('/api/'+path,'POST',{})).status,401);
 assert.equal(reads,0);
 assert.equal((await call('/api/login','POST',{}, {Origin:'https://other.example'})).status,403);
 for (let i=0;i<5;i++) assert.equal((await call('/api/login','POST',{username:'unknown',password:'bad'})).status,401);
 const blocked = await call('/api/login','POST',{});
 assert.equal(blocked.status,429);
 assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
});
test('CSRF, idle and absolute expiry, epoch rotation and no downgrade', async () => {
 const { env, login, call } = setup();
 const res = await login();
 assert.match(res.headers.get('Set-Cookie'),/^__Host-session=.{43}; Secure; HttpOnly; SameSite=Strict; Path=\/$/);
 for (const headers of [{'X-CSRF-Token':''},{Origin:''},{'X-Requested-With':''}]) assert.equal((await call('/api/logout','POST',{},headers)).status,403);
 for (const field of ['last','start']) {
  const key = [...env.records.keys()].find(k=>k.startsWith('session:'));
  env.records.get(key)[field] -= field === 'last' ? 1800000 : 28800000;
  assert.equal((await call('/api/session')).status,401);
  await login();
 }
 env.ADMIN_EPOCH='2';
 assert.equal((await call('/api/session')).status,401);
 env.ADMIN_EPOCH='1';
 assert.equal((await call('/api/session')).status,503);
});
test('isolated downloads, revisions, lost response, revocation during KV read and deletion', async () => {
 const { env, login, call } = setup();
 await login();
 const body = {content:'trojan://first@one.example:443#A\ntrojan://second@two.example:443#B\nhttps://feed.example/secret',template:''};
 const save = headers => call('/api/workspace','PUT',body,headers);
 assert.equal((await save()).status,428);
 assert.equal((await save(version(0))).status,200);
 assert.equal((await save(version(0))).status,412);
 const nodes = (await (await call('/api/catalog')).json()).nodes;
 const get = secret => call('/sub?token='+secret,'GET',undefined,{'User-Agent':'Mozilla/5.0'});
 const create = async (name,index) => {
  const headers = createHeaders();
  const res = await call('/api/tokens','POST',{name},headers);
  assert.equal(res.status,201);
  assert.equal((await call('/api/tokens','POST',{name},headers)).status,409);
  const item = await res.json();
  assert.equal((await get(item.secret)).status,404);
  const patch = {enabled:true,acl:{mode:'only',ids:[nodes[index].id]}};
  const path = '/api/tokens/'+item.id;
  assert.equal((await call(path,'PATCH',patch,version(1))).status,409);
  assert.equal((await call(path,'PATCH',patch,versions)).status,200);
  return {...item,path};
 };
 const a = await create('A',0), b = await create('B',1);
 const list = await (await call('/api/tokens')).text();
 assert.doesNotMatch(list,/digest|secret/);
 assert.ok(!JSON.stringify([...env.records]).includes(a.secret));
 const download = await get(a.secret);
 assert.equal(download.status,200);
 assert.equal(download.headers.get('Cache-Control'),'private, no-store');
 const text = await download.text();
 assert.match(text,/one.example/);
 assert.match(text,/proxies:\n      - "A"/);
 assert.doesNotMatch(text,/two.example|second|feed.example/);
 const original = env.KV.get;
 let release, entered;
 const gate = new Promise(resolve=>{release=resolve;});
 const started = new Promise(resolve=>{entered=resolve;});
 env.KV.get = async k => { entered(); await gate; return original(k); };
 const pending = get(a.secret);
 await started;
 const reset = await (await call(a.path+'/reset','POST',{},version(2))).json();
 release();
 assert.equal((await pending).status,404);
 assert.equal((await get(a.secret)).status,404);
 assert.equal((await get(reset.secret)).status,200);
 assert.equal((await call(a.path,'PATCH',{enabled:false},version(2))).status,412);
 assert.equal((await call(a.path,'PATCH',{enabled:false},version(3))).status,200);
 assert.equal((await get(reset.secret)).status,404);
 assert.equal((await call(a.path,'PATCH',{enabled:true},version(4))).status,200);
 assert.equal((await get(reset.secret)).status,200);
 assert.equal((await call(a.path,'DELETE',{},version(5))).status,204);
 assert.equal((await get(reset.secret)).status,404);
 assert.match(await (await get(b.secret)).text(),/two.example/);
});

test('token downloads retain workspace routing and client scope with a restricted catalog', async () => {
 const {login,call} = setup();
 await login();
 const content = 'trojan://hidden@hidden.example:443#Hidden\ntrojan://ok@allowed.example:443#Visible';
 const template = `secret: admin-only
proxy-groups:
  - name: Route
    type: select
    proxies: [Visible, Hidden]
rule-providers:
  region:
    type: http
    behavior: domain
    format: mrs
    url: https://rules.example/region.mrs
rules:
  - RULE-SET,region,Route
  - DOMAIN,private.example,Hidden
  - DOMAIN,meta.example,Visible # @clients=mihomo
  - MATCH,Route`;
 const preferences = {rules:template.split('rules:\n')[1],ruleProviders:template.split('rule-providers:\n')[1].split('rules:')[0]};
 assert.equal((await call('/api/workspace','PUT',{content,template,preferences},version(0))).status,200);
 const {nodes} = await (await call('/api/catalog')).json();
 const t = await (await call('/api/tokens','POST',{name:'restricted'},createHeaders())).json();
 const acl = {mode:'only',ids:[nodes[1].id]};
 assert.equal((await call('/api/tokens/'+t.id,'PATCH',{enabled:true,acl},versions)).status,200);
 for (const client of ['mihomo','clash']) {
  const res = await call('/sub?token='+t.secret+'&client='+client);
  assert.equal(res.status,200);
  const yaml = await res.text();
  assert.match(yaml,/name: "Route"[\s\S]*proxies:\n      - "Visible"/);
  assert.match(yaml,/MATCH,Route/);
  assert.doesNotMatch(yaml,/hidden|private\.example|admin-only/i);
  if (client === 'mihomo') {
   assert.match(yaml,/rule-providers:[\s\S]*region\.mrs[\s\S]*RULE-SET,region,Route/);
   assert.match(yaml,/DOMAIN,meta.example,Visible/);
  } else assert.doesNotMatch(yaml,/region|meta\.example/);
 }
});

test('removed manual identities cannot restore old grants; missing exclusions fail closed', async () => {
 const {login,call} = setup();
 await login();
 const save = async (content, n) => assert.equal((await call('/api/workspace','PUT',{content,template:''},version(n))).status,200);
 const link = 'trojan://red@red.example:443#Red';
 const other = 'trojan://green@green.example:443#Green';
 await save(link+'\n'+other,0);
 const catalog = async () => (await (await call('/api/catalog')).json()).nodes;
 const id = (await catalog())[0].id;
 const requests=[];
 for (const mode of ['only','except']) {
  const t = await (await call('/api/tokens','POST',{name:mode},createHeaders())).json();
  const sub = () => call('/sub?token='+t.secret+'&client=clash');
  const edit = (data,headers) => call('/api/tokens/'+t.id,'PATCH',data,headers);
  assert.equal((await edit({enabled:true},version(1))).status,200);
  assert.equal((await sub()).status,403);
  assert.equal((await edit({acl:{mode,ids:[id]}},{...versions,...version(2)})).status,200);
  const result = await (await sub()).text();
  assert.ok(result.includes(mode==='only'?'red.example':'green.example'));
  assert.ok(!result.includes(mode==='only'?'green.example':'red.example'));
  requests.push(sub);
 }
 await save(other+'\n'+link.replace('#Red','#New'),1);
 assert.equal((await catalog())[1].id,id);
 await save(other,2);
 await save(other+'\n'+link,3);
 assert.notEqual((await catalog())[1].id,id);
 for (const get of requests) assert.equal((await get()).status,403);
});

test('remote sources require explicit grants even in except mode, and respect workspace switches', async () => {
 const {env,login,call} = setup();
 await login();
 const content = 'https://one.example/feed?key=1#A\nhttps://two.example/feed#B';
 const save = (rev,useSubscriptions) => call('/api/workspace','PUT',{content,template:'',preferences:{useSubscriptions,useNodes:!useSubscriptions}},version(rev));
 assert.equal((await save(0,true)).status,200);
 const {providers} = await (await call('/api/catalog')).json();
 const t = await (await call('/api/tokens','POST',{name:'phone'},createHeaders())).json();
 const sub = () => call('/sub?token='+t.secret+'&client=mihomo');
 const patch = (rev,acl) => call('/api/tokens/'+t.id,'PATCH',{enabled:true,acl},{...versions,...version(rev)});
 assert.equal((await patch(1,{mode:'except',ids:[]})).status,200);
 assert.equal((await sub()).status,403);
 assert.equal((await patch(2,{mode:'only',ids:[],providers:['missing']})).status,400);
 assert.equal((await patch(2,{mode:'only',ids:[],providers:[providers[0].id]})).status,200);
 delete env.ADMIN_PATH;
 assert.match(await (await call('/admin')).text(),/Welcome to nginx!/);
 const res = await sub();
 assert.equal(res.status,200);
 const yaml = await res.text();
 assert.match(yaml,/one.example\/feed\?key=1/);
 assert.doesNotMatch(yaml,/two.example/);
 env.ADMIN_PATH = '/private/hub';
 assert.equal((await save(1,false)).status,200);
 assert.equal((await sub()).status,403);
});

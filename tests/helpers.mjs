import { pbkdf2Sync, randomBytes } from 'node:crypto';
export function settings(iterations = 100000) {
 const salt = randomBytes(16);
 const digest = pbkdf2Sync('test-password',salt,iterations,32,'sha256');
 return { ADMIN_PATH:'/private/hub', PUBLIC_ORIGIN:'https://worker.example', ADMIN_USER:'tester', ADMIN_EPOCH:'1', ADMIN_VERIFIER:`pbkdf2-sha256$${iterations}$${salt.toString('base64url')}$${digest.toString('base64url')}`, TOKEN_PEPPER:randomBytes(32).toString('base64url'), IDENTITY_KEY:randomBytes(32).toString('base64url') };
}
const defaults = settings();
export function fixtureEnv(State) {
 const data = new Map();
 const records = new Map();
 let queue = Promise.resolve();
 const storage = {
  get: k => records.get(k), delete: k => records.delete(k),
  put(k,v) { if (typeof k === 'string') records.set(k,v); else Object.entries(k).forEach(([a,b])=>records.set(a,b)); },
  list: ({prefix}) => new Map([...records].filter(([key])=>key.startsWith(prefix))),
  transaction(fn) { const task = queue.then(()=>fn(storage)); queue = task.catch(()=>{}); return task; }
 };
 const env = { ...defaults, data, records, KV:{ get: async k => data.get(k) ?? null, put: async (k,v)=>{data.set(k,v);} }, STATE:{ idFromName: x=>x, get: ()=>new State({storage},env) } };
 return env;
}
export function client(fetch) {
 const origin = defaults.PUBLIC_ORIGIN;
 let cookie = '', csrf = '';
 async function call(path,method='GET',body,headers={}) {
  if (path === '/admin') path = defaults.ADMIN_PATH;
  else if (path.startsWith('/api/')) path = defaults.ADMIN_PATH + path;
  return fetch(new Request(origin+path,{ method, headers:{ Origin:origin, Cookie:cookie, 'X-CSRF-Token':csrf, 'X-Requested-With':'MihomoHub', 'Content-Type':'application/json', ...headers }, body: JSON.stringify(body) }));
 }
 async function login() {
  const response = await call('/api/login','POST',{ username:'tester',password:'test-password' });
  if (!response.ok) throw new Error('Login: '+response.status+' '+await response.text());
  cookie = response.headers.get('set-cookie').split(';')[0];
  csrf = (await (await call('/api/session')).json()).csrf;
  return response;
 }
 return { call, login };
}
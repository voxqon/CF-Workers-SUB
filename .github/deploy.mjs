import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, GITHUB_SHA: sha } = process.env;
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/sub`;

// Never print response bodies, request URLs, bindings or exceptions in Actions.
async function request(path, method = 'GET', body) {
  const response = await fetch(endpoint + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(typeof body === 'string' && { 'Content-Type': 'application/json' }) },
    body,
    redirect: 'error',
  });
  const data = await response.json();
  if (!response.ok || !data.success) {
    const code = Number(data.errors?.[0]?.code);
    console.log(`HTTP ${response.status}, error ${code || 0}`);
    throw new Error();
  }
  return data.result;
}

let stage = 'configuration';
try {
  if (!account || !token || !sha) throw new Error();
  stage = 'read production settings';
  const settings = await request('/settings');
  if (!settings.bindings.some(b => b.type === 'kv_namespace' && b.name === 'KV')) throw new Error();
  const state = settings.bindings.find(b => b.name === 'STATE');
  if (state && (state.type !== 'durable_object_namespace' || state.class_name !== 'WorkspaceState' ||
    (state.script_name && state.script_name !== 'sub'))) throw new Error();
  for (const name of ['ADMIN_USER', 'ADMIN_VERIFIER', 'TOKEN_PEPPER', 'IDENTITY_KEY']) {
    if (!settings.bindings.some(b => b.name === name && b.type === 'secret_text')) throw new Error();
  }
  for (const name of ['PUBLIC_ORIGIN', 'ADMIN_EPOCH']) {
    if (!settings.bindings.some(b => b.name === name && b.type === 'plain_text')) throw new Error();
  }
  const { text: origin } = settings.bindings.find(b => b.name === 'PUBLIC_ORIGIN');
  if (typeof origin !== 'string' || !origin.startsWith('https://') || new URL(origin).origin !== origin) throw new Error();
  const { deployments: [active] } = await request('/deployments');
  if (active?.versions.length !== 1 || active.versions[0].percentage !== 100) throw new Error();
  const version_id = active.versions[0].version_id;
  const legacy = new Set(['TOKEN', 'GUESTTOKEN', 'GUEST']);
  const bindings = settings.bindings.filter(b => !legacy.has(b.name))
    .map(({ name }) => ({ name, type: 'inherit', version_id }));
  const message = `Git ${sha}`;
  const metadata = {
    main_module: '_worker.js',
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags ?? [],
    bindings,
    annotations: { 'workers/message': message },
  };
  if (!state) {
    // Cloudflare applies Durable Object migrations during a full deployment.
    metadata.bindings = settings.bindings.filter(b => !legacy.has(b.name) && b.type !== 'secret_text' && b.type !== 'secret_key');
    metadata.bindings.push({ name: 'STATE', type: 'durable_object_namespace', class_name: 'WorkspaceState' });
    metadata.keep_bindings = ['secret_text', 'secret_key'];
    metadata.migrations = { new_tag: 'workspace-v1', new_sqlite_classes: ['WorkspaceState'] };
    if (settings.observability) metadata.observability = settings.observability;
  }
  const form = new FormData();
  form.set('metadata', JSON.stringify(metadata));
  form.set('_worker.js', new Blob([await readFile('_worker.js')], { type: 'application/javascript+module' }), '_worker.js');
  let uploadedId;
  if (state) {
    stage = 'upload version';
    ({ id: uploadedId } = await request('/versions', 'POST', form));
    if (!uploadedId) throw new Error();
    stage = 'deploy version';
    await request('/deployments', 'POST', JSON.stringify({
      strategy: 'percentage',
      versions: [{ version_id: uploadedId, percentage: 100 }],
    }));
  } else {
    stage = 'deploy initial SQLite migration';
    await request('', 'PUT', form);
  }
  stage = 'verify deployment';
  for (let attempt = 0; attempt < 10; attempt++) {
    const { deployments } = await request('/deployments');
    const [live] = deployments[0]?.versions ?? [];
    if (live?.percentage === 100 && live.version_id !== version_id && (!uploadedId || live.version_id === uploadedId)) {
      const version = await request(`/versions/${live.version_id}`);
      if (version.annotations?.['workers/message'] === message) {
        stage = 'check production endpoints';
        const [login, session] = await Promise.all(['/login', '/api/session'].map(path =>
          fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(10000) })));
        if (login.status === 200 && session.status === 401) {
          console.log('Production deployment verified.');
          process.exit(0);
        }
      }
    }
    await delay(3000);
  }
  throw new Error();
} catch {
  console.log(`Failed to complete stage: ${stage}`);
  process.exitCode = 1;
}

import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, GITHUB_SHA: sha } = process.env;
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/sub`;

// Never print response bodies, request URLs, bindings or exceptions in Actions.
async function request(path, method = 'GET', body) {
  const response = await fetch(endpoint + path, {
    method,
    headers: { Authorization: `Bearer ${token}` },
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
  const previousVersionId = active.versions[0].version_id;
  const legacy = new Set(['TOKEN', 'GUESTTOKEN', 'GUEST']);
  const bindings = settings.bindings.filter(b => b.name !== 'STATE' && !legacy.has(b.name) &&
    b.type !== 'secret_text' && b.type !== 'secret_key');
  bindings.push({ name: 'STATE', type: 'durable_object_namespace', class_name: 'WorkspaceState' });
  const message = `Git ${sha}`;
  const metadata = {
    main_module: '_worker.js',
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags ?? [],
    bindings,
    keep_bindings: ['secret_text', 'secret_key'],
    annotations: { 'workers/message': message },
  };
  if (settings.observability) metadata.observability = settings.observability;
  if (!state) {
    // Cloudflare applies Durable Object migrations during a full deployment.
    metadata.migrations = { new_tag: 'workspace-v1', new_sqlite_classes: ['WorkspaceState'] };
  }
  const form = new FormData();
  form.set('metadata', JSON.stringify(metadata));
  form.set('_worker.js', new Blob([await readFile('_worker.js')], { type: 'application/javascript+module' }), '_worker.js');
  stage = state ? 'deploy Worker' : 'deploy initial SQLite migration';
  await request('', 'PUT', form);
  stage = 'verify deployment';
  for (let attempt = 0; attempt < 10; attempt++) {
    const { deployments } = await request('/deployments');
    const [live] = deployments[0]?.versions ?? [];
    if (live?.percentage === 100 && live.version_id !== previousVersionId) {
      const version = await request(`/versions/${live.version_id}`);
      if (version.annotations?.['workers/message'] === message) {
        const liveState = version.resources?.bindings?.find(b => b.name === 'STATE');
        if (!liveState?.namespace_id || (state?.namespace_id && liveState.namespace_id !== state.namespace_id)) throw new Error();
        stage = 'check production endpoints';
        const [home, subscription] = await Promise.all(['/', '/sub?token=invalid'].map(path =>
          fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(10000) })));
        if (home.status === 200 && (await home.text()).includes('Welcome to nginx!') && subscription.status === 404) {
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

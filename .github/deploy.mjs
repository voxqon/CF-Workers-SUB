import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, GITHUB_SHA: sha } = process.env;
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/sub`;

// Never print response bodies, request URLs, bindings or exceptions in Actions.
async function request(path, body) {
  const response = await fetch(endpoint + path, {
    method: body ? 'POST' : 'GET',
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
  const form = new FormData();
  form.set('metadata', JSON.stringify({
    main_module: '_worker.js',
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags ?? [],
    bindings: settings.bindings.map(({ name }) => ({ name, type: 'inherit' })),
    annotations: { 'workers/message': `Git ${sha}` },
  }));
  form.set('_worker.js', new Blob([await readFile('_worker.js')], { type: 'application/javascript+module' }), '_worker.js');
  stage = 'upload version';
  const { id } = await request('/versions', form);
  if (!id) throw new Error();
  stage = 'deploy version';
  await request('/deployments', JSON.stringify({
    strategy: 'percentage',
    versions: [{ version_id: id, percentage: 100 }],
  }));
  stage = 'verify deployment';
  for (let attempt = 0; attempt < 10; attempt++) {
    const { deployments } = await request('/deployments');
    if (deployments[0]?.versions.some(v => v.version_id === id && v.percentage === 100)) {
      console.log('Production deployment verified.');
      process.exit(0);
    }
    await delay(3000);
  }
  throw new Error();
} catch {
  console.log(`Failed to complete stage: ${stage}`);
  process.exitCode = 1;
}

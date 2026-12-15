import { fixtureEnv, client as makeClient } from './helpers.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const workerSource = readFileSync(new URL('../_worker.js', import.meta.url), 'utf8');
const context = vm.createContext({ URL, Request, Response, TextEncoder, TextDecoder, atob, btoa, crypto: webcrypto });
vm.runInContext(workerSource.replace('export { WorkspaceState };','globalThis.State = WorkspaceState;').replace('export default {', 'const worker = {') + `
globalThis.api = { worker, sourcesFromConfig, storedPreferences, workspaceFromConfig, buildClashConfig, normalizePreferences, parsedYAMLSection };
`, context);
const api = context.api;
const plain = value => JSON.parse(JSON.stringify(value));

test('subscriptions omit the removed global fingerprint and keep explicit node fingerprints', () => {
	const source = 'vless://00000000-0000-4000-8000-000000000001@node.example:443?security=tls&fp=firefox#Test';
	for (const template of [undefined, '', 'global-client-fingerprint: chrome\nmixed-port: 7891']) {
		const yaml = api.buildClashConfig(source, template);
		assert.doesNotMatch(yaml, /global-client-fingerprint/);
		assert.equal(api.parsedYAMLSection(yaml, 'proxies', [])[0]['client-fingerprint'], 'firefox');
	}
});

const fixture = `mixed-port: 7890
allow-lan: false
mode: rule
dns:
  enable: true
  nameserver: [https://dns.example/dns-query]
proxies:
  - name: Node A
    type: vless
    server: node.example
    port: 443
    uuid: 00000000-0000-4000-8000-000000000001
    tls: true
    network: xhttp
    alpn: [h2]
    xhttp-opts:
      path: /transport
      host: node.example
    reality-opts:
      public-key: example-key
      short-id: "0123456789abcdef"
  - {name: Node B, type: trojan, server: node.example, port: 443, password: "example:password"}
proxy-providers:
  cf:
    type: http
    url: https://cf.example/sub?token=example
    path: ./providers/custom-cf.yaml
    interval: 3600
  other:
    type: http
    url: https://other.example/sub
    path: ./providers/other.yaml
    interval: 3600
  third:
    type: http
    url: https://third.example/sub
    path: ./providers/third.yaml
    interval: 3600
proxy-groups:
  - name: Manual
    type: select
    use: [cf, other, third]
    proxies: [Node B, Node A]
  - name: Automatic
    type: url-test
    url: http://google.com/generate_204
    interval: 36000
    tolerance: 0
    use: [third, cf]
  - name: Self
    type: url-test
    url: http://google.com/generate_204
    interval: 36000
    tolerance: 50
    proxies: [Manual, Node A, Node B]
  - name: Ads
    type: select
    proxies: [REJECT, DIRECT]
${Array.from({ length: 21 }, (_, index) => `  - name: Service ${index + 1}
    type: select
    proxies: [DIRECT, Manual, Automatic, Self]
    use: [cf, other, third]
`).join('')}  - name: Local
    type: select
    proxies: [DIRECT, Manual, Automatic]
    use: [cf, other, third]
  - name: CatchAll
    type: select
    proxies: [DIRECT, Manual, Automatic, Self, Node A, Node B]
    use: [cf, other, third]
rule-providers:
  china:
    type: http
    behavior: domain
    url: https://rules.example/china.yaml
    path: ./ruleset/china.yaml
    interval: 86400
rules:
  - DOMAIN-SUFFIX,service.example,Service 21
  - RULE-SET,china,Local
  - IP-CIDR,192.168.0.0/16,Local,no-resolve
  - GEOIP,CN,Local
  - MATCH,CatchAll
`;

function createEnv() {
 const env = fixtureEnv(context.State);
 const client = makeClient(req => api.worker.fetch(req, env));
 let ready;
 env.call = async (...args) => { await (ready ??= client.login()); return client.call(...args); };
 return env;
}
function post(env, body, role = 'admin') {
 if (role === 'guest') return api.worker.fetch(new Request('https://worker.example/guest',{method:'POST'}),env);
 return env.call('/api/'+body.type, body.type === 'workspace' ? 'PUT' : 'POST',body,{'If-Match':`"${env.records.get('workspace')?.rev || 0}"`});
}
function savedSettings(env) {
 return JSON.parse(env.data.get(env.records.get('workspace').key)).settings;
}
// Full provider and template fidelity belongs to the authenticated editor.
async function savedPreview(env, client = 'mihomo') {
 const res = await env.call('/api/workspace');
 if (!res.ok) return res;
 const {sources,activeTemplate,settings} = await res.json();
 try {
  const content = sources ?? api.sourcesFromConfig(activeTemplate);
  const preferences = api.storedPreferences(settings,activeTemplate,content);
  const preview = await post(env,{type:'preview',content,template:activeTemplate,preferences,client});
  if (!preview.ok) return preview;
  const data = await preview.json();
  return new Response(data.config,{headers:{'x-config-warnings':encodeURIComponent(data.warnings.map(w=>w.message).join(' '))}});
 } catch { return new Response(null,{status:422}); }
}
async function loadPanel(env) {
 const response = await env.call('/admin');
const html = await response.text();
	assert.equal(response.status, 200);
	const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
	const elements = new Map();
	const element = () => ({
		value: '', checked: false, innerHTML: '', textContent: '', hidden: false, dataset: {},
		classList: { add() {}, remove() {}, toggle() {} },
		addEventListener() {}, setAttribute() {},
		querySelector() { return element(); }
	});
	const document = {
		getElementById(id) {
			if (!elements.has(id)) elements.set(id, element());
			return elements.get(id);
		},
		querySelectorAll: () => [],
		addEventListener() {}
	};
	const client = vm.createContext({
		URL, TextEncoder, document,
		location: { href: env.PUBLIC_ORIGIN + env.ADMIN_PATH, pathname: env.ADMIN_PATH, hash: '' },
		addEventListener() {}, setTimeout: () => 1, clearTimeout() {},
		fetch: (url, options) => env.call(url,options.method,options.body && JSON.parse(options.body),options.headers)
	});
	vm.runInContext(script + `
globalThis.panel = { importFullConfig, importConfigFile, submitSmartImport, saveWorkspace, refreshPreview, downloadYAML, preferences, workspaceRequestBody, analyzeSmartImport };
`, client);
	return { client, panel: client.panel, document };
}

test('complete import preserves every group, choice order, source scope, and rule target', () => {
	const workspace = api.workspaceFromConfig(fixture);
	const output = api.buildClashConfig(workspace.content, workspace.template, workspace.preferences);
	for (const section of ['proxies', 'proxy-providers', 'proxy-groups', 'rule-providers', 'rules']) {
		assert.deepEqual(plain(api.parsedYAMLSection(output, section)), plain(api.parsedYAMLSection(fixture, section)), section);
	}
	assert.equal(workspace.preferences.groups.length, 27);
	assert.doesNotMatch(output, /health-check:/);
	assert.match(output, /nameserver: \[https:\/\/dns\.example\/dns-query\]/);
});

test('provider names with spaces and Chinese characters survive import, save and download', async () => {
	const env = createEnv();
	const { panel } = await loadPanel(env);
	const config = `proxy-providers:
  "线路 A": {type: http, url: https://a.example/sub, interval: 3600}
  "线路 B": {type: http, url: https://b.example/sub, interval: 3600}
proxy-groups:
  - {name: Manual, type: select, use: ["线路 B", "线路 A"]}
  - {name: Other, type: select, use: ["线路 A"]}
rules:
  - MATCH,Manual`;
	await panel.importFullConfig(config);
	await panel.saveWorkspace(true);
	const reloaded = await loadPanel(env);
	await reloaded.panel.refreshPreview(true);
	const output = await (await savedPreview(env)).text();
	assert.equal(reloaded.document.getElementById('previewEditor').value, output);
	for (const section of ['proxy-groups', 'proxy-providers']) {
		assert.deepEqual(plain(api.parsedYAMLSection(output, section)), plain(api.parsedYAMLSection(config, section)));
	}
});

test('providers sharing a URL retain their individual filters and group membership', async () => {
	const env = createEnv();
	const { panel, client } = await loadPanel(env);
	const config = `proxy-providers:
  east: {type: http, url: https://same.example/sub, filter: East, interval: 3600}
  west: {type: http, url: https://same.example/sub, filter: West, interval: 3600}
proxy-groups:
  - {name: First, type: select, use: [east]}
  - {name: Second, type: select, use: [west]}
rules:
  - MATCH,First`;
	await panel.importFullConfig(config);
	await panel.saveWorkspace(true);
	const download = async () => (await savedPreview(env)).text();
	const output = await download();
	for (const section of ['proxy-groups', 'proxy-providers']) {
		assert.deepEqual(plain(api.parsedYAMLSection(output, section)), plain(api.parsedYAMLSection(config, section)));
	}
	vm.runInContext('toggleGroupSource(0, 1, true); removeSource(0)', client);
	await panel.saveWorkspace(true);
	const groups = api.parsedYAMLSection(await download(), 'proxy-groups');
	assert.deepEqual(plain(groups.map(group => group.use)), [['west'], ['west']]);
});

test('legacy URL-only exclusions and order survive reload, label edits and save', async () => {
	const env = createEnv();
	env.data.set('LINK.txt', 'https://a.example/sub#A\nhttps://b.example/sub#B');
	env.data.set('CONFIG.json', JSON.stringify({
		groups: [
			{ name: 'Proxy', excluded: ['sub-1f71cc61'] },
			{ name: 'Sorted', providerOrder: ['sub-30eec5e0', 'sub-1f71cc61'] }
		]
	}));
	const loadGroups = async () => {
		const response = await savedPreview(env);
		return plain(api.parsedYAMLSection(await response.text(), 'proxy-groups').map(g => g.use));
	};
	assert.deepEqual(await loadGroups(), [['B'], ['B', 'A']]);
	const { panel, client } = await loadPanel(env);
	vm.runInContext("openEditModal(0); el('editModalInput').value = 'https://a.example/sub#New'; submitEdit()", client);
	await panel.saveWorkspace(true);
	assert.deepEqual(await loadGroups(), [['B'], ['B', 'New']]);
});

test('source selection follows rows after removal and resets on raw replacement', async () => {
	const { client, document } = await loadPanel(createEnv());
	const run = code => vm.runInContext(code, client);
	document.getElementById('rawModalText').value = 'https://a.example\nhttps://b.example\nhttps://c.example';
	run('applyRawEditor(); toggleSelectSource(1, true); removeSource(0)');
	const pending = run('batchDeleteSelected()');
	run('resolveConfirmModal(true)');
	await pending;
	assert.deepEqual(plain(run('lines()')), ['https://c.example']);
	run('toggleSelectAll(true)');
	assert.equal(document.getElementById('selectAllCheckbox').checked, true);
	document.getElementById('rawModalText').value = 'https://new.example';
	run('applyRawEditor()');
	assert.equal(run('selectedIndices.size'), 0);
	assert.equal(document.getElementById('selectAllCheckbox').checked, false);
});

test('pending source deletion cannot apply to a changed selection', async () => {
	const { client, document } = await loadPanel(createEnv());
	const run = code => vm.runInContext(code, client);
	document.getElementById('rawModalText').value = 'https://a.example\nhttps://b.example';
	run('applyRawEditor(); toggleSelectSource(0, true)');
	const pending = run('batchDeleteSelected()');
	run('toggleSelectSource(1, true); resolveConfirmModal(true)');
	await pending;
	assert.equal(run('lines().length'), 2);
});

test('overview counts stay accurate when viewing rule providers', async () => {
	const { client, document, panel } = await loadPanel(createEnv());
	await panel.importFullConfig(fixture);
	vm.runInContext("changeTab('provider')", client);
	assert.equal(document.getElementById('overviewRulesState').textContent, '5 条启用 · 0 条禁用');
});

test('smart import reads commented proxies headers and unindented YAML lists', async () => {
	const { panel } = await loadPanel(createEnv());
	const node = { name: 'A', type: 'trojan', server: 'a.example', port: 443, password: 'example' };
	for (const indent of ['', '  ']) {
		const analysis = panel.analyzeSmartImport(`proxies: # local nodes\n${indent}- ${JSON.stringify(node)}\nrules: []`);
		assert.equal(analysis.error, '');
		assert.deepEqual(plain(analysis.items), [JSON.stringify(node)]);
	}
});

test('smart import preserves Tailscale nodes without a server through YAML export', async () => {
	const { panel } = await loadPanel(createEnv());
	const analysis = panel.analyzeSmartImport(`proxies:
  - name: TAILSCALE
    type: tailscale
    hostname: clash-device
    auth-key: "test-only"
    state-dir: ./tailscale
    udp: true
    accept-routes: true`);
	assert.equal(analysis.error, '');
	assert.equal(analysis.yamlNodes, 1);
	const [item] = analysis.items;
	assert.equal(panel.analyzeSmartImport(item).nodes, 1);
	assert.deepEqual(plain(api.parsedYAMLSection(api.buildClashConfig(item), 'proxies')), [{
		name: 'TAILSCALE', type: 'tailscale', hostname: 'clash-device', 'auth-key': 'test-only',
		'state-dir': './tailscale', udp: true, 'accept-routes': true
	}]);
	assert.equal(panel.analyzeSmartImport('proxies:\n  - {name: bad, type: trojan}').nodes, 0);
});

test('malformed sources fail before replacing a working configuration', async () => {
	const env = createEnv();
	const workspace = plain(api.workspaceFromConfig(fixture));
	assert.equal((await post(env, { type: 'workspace', ...workspace })).status, 200);
	const saved = new Map(env.data);
	for (const content of ['vmess://broken', 'vless://', 'https://', 'https://bad host/sub', '[null]', 'ss://bad@node.example:443']) {
		const response = await post(env, { type: 'workspace', ...workspace, content });
		assert.equal(response.status, 400, content);
		assert.deepEqual(env.data, saved);
	}
});

test('encoded and plain SS credentials yield the same cipher and password', () => {
	const encoded = Buffer.from('aes-128-gcm:example:pass').toString('base64url');
	for (const auth of [encoded, 'aes-128-gcm:example%3Apass']) {
		const output = api.buildClashConfig(`ss://${auth}@node.example:8388#A`);
		const [node] = api.parsedYAMLSection(output, 'proxies');
		assert.equal(node.cipher, 'aes-128-gcm');
		assert.equal(node.password, 'example:pass');
	}
});

test('normalization is stable for more than 24 groups and an explicit zero tolerance', () => {
	const preferences = api.workspaceFromConfig(fixture).preferences;
	assert.deepEqual(plain(api.normalizePreferences(preferences)), plain(preferences));
	assert.equal(preferences.groups[1].tolerance, 0);
	assert.equal(preferences.groups[1].lazy, undefined);
	assert.equal(preferences.groups[0].interval, 0);
	const allRefs = preferences.groups.filter(group => group.name !== 'CatchAll').map(group => group.id);
	preferences.groups.at(-1).linkedGroups = allRefs;
	assert.equal(api.normalizePreferences(preferences).groups.at(-1).linkedGroups.length, 26);
});

test('a missing source library can use the nodes and providers in a complete template', () => {
	const workspace = api.workspaceFromConfig(fixture);
	assert.equal(
		api.buildClashConfig(undefined, workspace.template, workspace.preferences),
		api.buildClashConfig(workspace.content, workspace.template, workspace.preferences)
	);
});

test('explicitly clearing sources does not restore deleted template nodes and providers', async () => {
	const workspace = plain(api.workspaceFromConfig(fixture));
	const env = createEnv();
	const response = await post(env, { type: 'workspace', ...workspace, content: '' });
	assert.equal(response.status, 200);
	const downloaded = await savedPreview(env);
	const output = await downloaded.text();
	assert.deepEqual(plain(api.parsedYAMLSection(output, 'proxies')), []);
	assert.equal(api.parsedYAMLSection(output, 'proxy-providers', null), null);
	const { panel } = await loadPanel(env);
	assert.equal(panel.workspaceRequestBody().content, '');
});

test('invalid rule targets fail before saving instead of changing the selected route', async () => {
	const env = createEnv();
	const workspace = plain(api.workspaceFromConfig(fixture));
	for (const target of ['Missing', 'Proxy']) {
		workspace.preferences.rules = '  - MATCH,' + target;
		const response = await post(env, { type: 'workspace', ...workspace });
		assert.equal(response.status, 400);
		assert.ok((await response.json()).message.includes(target));
	}
	assert.equal(env.data.size, 0);
});

test('legacy KV restores groups truncated at 24 for both browser management and subscriptions', async () => {
	const localName = '\u672c\u5730\u76f4\u8fde';
	const workspace = plain(api.workspaceFromConfig(fixture.replaceAll('Local', localName)));
	const expected = api.buildClashConfig(workspace.content, workspace.template, workspace.preferences);
	workspace.preferences.groups = workspace.preferences.groups.slice(0, 24);
	const originalSettings = JSON.stringify(workspace.preferences);
	const env = createEnv();
	env.data.set('LINK.txt', workspace.content);
	env.data.set('clash-template.yaml', workspace.template);
	env.data.set('CONFIG.json', originalSettings);

	const downloaded = await savedPreview(env);
	assert.equal(downloaded.status, 200);
	assert.equal(await downloaded.text(), expected);
	const browser = await env.call('/admin');
	assert.equal(browser.status, 200);
	const { panel } = await loadPanel(env);
	assert.equal(panel.preferences().groups.length, 27);
	assert.ok(panel.preferences().groups.some(group => group.name === localName));
	assert.equal(env.data.get('CONFIG.json'), originalSettings);
	await panel.saveWorkspace(true);
	assert.equal(savedSettings(env).groups.length, 27);
	assert.equal((await loadPanel(env)).panel.preferences().groups.length, 27);
});

test('legacy recovery restores missing group dependencies and preserves existing group edits', async () => {
	const workspace = plain(api.workspaceFromConfig(fixture));
	workspace.preferences.groups = workspace.preferences.groups.filter(group => group.name !== 'Self');
	workspace.preferences.groups[0].includeReject = true;
	const env = createEnv();
	env.data.set('LINK.txt', workspace.content);
	env.data.set('clash-template.yaml', workspace.template);
	env.data.set('CONFIG.json', JSON.stringify(workspace.preferences));
	const { panel } = await loadPanel(env);
	assert.equal(panel.preferences().groups.length, 27);
	assert.equal(panel.preferences().groups[0].includeReject, true);
	const recovered = panel.preferences().groups.find(group => group.name === 'Self');
	const service = panel.preferences().groups.find(group => group.name === 'Service 1');
	assert.ok(service.linkedGroups.includes(recovered.id));
});

test('legacy local routing can recover even when the template has no group definition', async () => {
	const localName = '\u672c\u5730\u76f4\u8fde';
	const workspace = plain(api.workspaceFromConfig(fixture.replaceAll('Local', localName)));
	workspace.preferences.groups = workspace.preferences.groups.filter(group => group.name !== localName);
	workspace.template = fixture.slice(0, fixture.indexOf('proxy-groups:'));
	const env = createEnv();
	env.data.set('LINK.txt', workspace.content);
	env.data.set('clash-template.yaml', workspace.template);
	env.data.set('CONFIG.json', JSON.stringify(workspace.preferences));
	const downloaded = await savedPreview(env);
	assert.equal(downloaded.status, 200);
	const output = await downloaded.text();
	const group = plain(api.parsedYAMLSection(output, 'proxy-groups')).find(group => group.name === localName);
	assert.equal(group.proxies[0], 'DIRECT');
	assert.equal(plain(api.parsedYAMLSection(output, 'rules'))[1], 'RULE-SET,china,' + localName);
});

test('an unrecoverable stored rule shows an editable panel and an explicit subscription error', async () => {
	const workspace = plain(api.workspaceFromConfig(fixture));
	workspace.preferences.rules = '  - MATCH,Missing';
	const env = createEnv();
	env.data.set('LINK.txt', workspace.content);
	env.data.set('clash-template.yaml', workspace.template);
	env.data.set('CONFIG.json', JSON.stringify(workspace.preferences));
	const downloaded = await savedPreview(env);
	assert.equal(downloaded.status, 400);
	assert.ok((await downloaded.json()).message.includes('Missing'));
	const { panel, document } = await loadPanel(env);
	assert.equal(panel.workspaceRequestBody().content, workspace.content);
	assert.ok(document.getElementById('configErrorBanner').textContent.includes('Missing'));
	assert.equal(document.getElementById('previewEditor').value, '');
	panel.downloadYAML();
	assert.notEqual(document.getElementById('toast').textContent, '');
	await panel.importFullConfig(fixture);
	await panel.saveWorkspace(true);
	assert.equal(document.getElementById('configErrorBanner').hidden, true);
	assert.equal((await savedPreview(env)).status, 200);
});

test('a preview validation error clears stale output and clears after the rule is corrected', async () => {
	const env = createEnv();
	const { panel, document } = await loadPanel(env);
	await panel.importFullConfig(fixture);
	assert.notEqual(document.getElementById('previewEditor').value, '');
	const rules = document.getElementById('rulesEditor').value;
	document.getElementById('rulesEditor').value = '  - MATCH,Missing';
	await panel.refreshPreview(true);
	assert.ok(document.getElementById('configErrorBanner').textContent.includes('Missing'));
	assert.equal(document.getElementById('previewEditor').value, '');
	panel.downloadYAML();
	document.getElementById('rulesEditor').value = rules;
	await panel.refreshPreview(true);
	assert.equal(document.getElementById('configErrorBanner').hidden, true);
	assert.notEqual(document.getElementById('previewEditor').value, '');
});

test('a source parsing failure still leaves the stored sources available for editing', async () => {
	const env = createEnv();
	env.data.set('LINK.txt', 'invalid-source');
	const { panel, document } = await loadPanel(env);
	assert.equal(panel.workspaceRequestBody().content, 'invalid-source');
	assert.equal(document.getElementById('configErrorBanner').hidden, false);
	assert.equal(document.getElementById('previewEditor').value, '');
	assert.equal((await savedPreview(env)).status, 422);
});

test('file import, panel save, reload, preview, and subscription download agree', async () => {
	const env = createEnv();
	const { panel } = await loadPanel(env);
	const input = { files: [{ text: async () => fixture }], value: 'config.yaml' };
	await panel.importConfigFile(input);
	assert.equal(input.value, '');
	assert.equal(panel.preferences().groups.length, 27);
	assert.equal(panel.preferences().groups[1].tolerance, 0);
	await panel.saveWorkspace(true);
	assert.equal(savedSettings(env).groups.length, 27);
	const reloaded = await loadPanel(env);
	assert.deepEqual(plain(reloaded.panel.preferences()), plain(panel.preferences()));
	const downloaded = await savedPreview(env);
	const preview = await post(env, { ...plain(reloaded.panel.workspaceRequestBody()), type: 'preview' });
	assert.equal(downloaded.status, 200);
	assert.equal(await downloaded.text(), (await preview.json()).config);
	assert.match(await (await post(env, plain(reloaded.panel.workspaceRequestBody()), 'guest')).text(), /Welcome to nginx!/);
});

test('pasting a complete configuration uses full import instead of dropping its providers and groups', async () => {
	const env = createEnv();
	const { panel, document } = await loadPanel(env);
	document.getElementById('smartImportInput').value = fixture;
	await panel.submitSmartImport();
	assert.equal(panel.preferences().groups.length, 27);
	assert.equal(panel.workspaceRequestBody().content.split('\n').length, 5);
	const analysis = panel.analyzeSmartImport('proxies:\n  - {name: sample, type: trojan, server: example.com, port: 443, password: test}\n');
	assert.equal(analysis.nodes, 1);
	assert.equal(analysis.error, '');
});

test('the supplied reference is semantically identical after the full panel save and download', {
	skip: !process.env.CLASH_REFERENCE_CONFIG
}, async () => {
	const reference = process.env.CLASH_REFERENCE_CONFIG;
	const env = createEnv();
	const { panel } = await loadPanel(env);
	await panel.importFullConfig(readFileSync(reference, 'utf8'));
	await panel.saveWorkspace(true);
	const reloaded = await loadPanel(env);
	await reloaded.panel.saveWorkspace(true);
	const response = await savedPreview(env);
	const output = await response.text();
	const result = execFileSync(process.env.PYTHON || 'python', ['-c', `
import sys, yaml
with open(sys.argv[1], encoding='utf-8') as source:
    expected = yaml.safe_load(source)
actual = yaml.safe_load(sys.stdin.buffer.read().decode('utf-8'))
assert expected == actual, 'Generated YAML differs from the reference'
print('Reference YAML matches after import, save, reload, and download.')
`, reference], { input: output, encoding: 'utf8' });
	assert.match(result, /Reference YAML matches/);
});

test('long rules, empty lists and malformed YAML never silently fall back or truncate', async () => {
	const env = createEnv();
	const workspace = plain(api.workspaceFromConfig(fixture));
	const long = Array.from({ length: 2100 }, (_, i) => `DOMAIN,site${i}.example,DIRECT`);
	workspace.preferences.rules = [...long, 'MATCH,Manual'];
	assert.equal((await post(env, { type: 'workspace', ...workspace })).status, 200);
	const saved = env.records.get('workspace').key;
	const download = async () => (await savedPreview(env)).text();
	assert.deepEqual(plain(api.parsedYAMLSection(await download(), 'rules')), workspace.preferences.rules);
	for (const rules of ['- RULE-SET,missing,Manual', '- MATCH,', 'DOMAIN,missing,DIRECT', '- "MATCH,Manual', '- DOMAIN,a,DIRECT\n    - MATCH,Manual']) {
		workspace.preferences.rules = rules;
		assert.equal((await post(env, { type: 'workspace', ...workspace })).status, 400, rules);
		assert.equal(env.records.get('workspace').key, saved);
	}
	workspace.preferences.rules = '[]';
	workspace.preferences.ruleProviders = '{}';
	assert.equal((await post(env, { type: 'workspace', ...workspace })).status, 200);
	const output = await download();
	assert.deepEqual(plain(api.parsedYAMLSection(output, 'rules')), []);
	assert.deepEqual(plain(api.parsedYAMLSection(output, 'rule-providers')), {});
});

test('filtered drag, bulk routing, delete, undo and paste retain hidden rows and final MATCH', async () => {
	const env = createEnv();
	const { panel, client } = await loadPanel(env);
	await panel.importFullConfig(fixture);
	const run = code => vm.runInContext(code, client);
	run(`insertPolicy(); el('pasteInput').value = 'DOMAIN,a.example,DIRECT\\nDOMAIN,a.example,DIRECT'; pasteRules()`);
	assert.match(panel.preferences().rules, /DOMAIN-SUFFIX,example.com,Manual\n  - DOMAIN,a.example,DIRECT\n  - MATCH,CatchAll$/);
	run(`el('policyQuery').value = 'example'; filterPolicies(); beginDrag(0,{dataTransfer:{setData(){}}});
		finishDrag(4,{preventDefault(){},currentTarget:el('policyRows')}); selectRows(true); el('batchTarget').value='Ads'; batchTarget()`);
	const expected = ['DOMAIN-SUFFIX,example.com,Ads','RULE-SET,china,Local','IP-CIDR,192.168.0.0/16,Local,no-resolve','GEOIP,CN,Local','DOMAIN-SUFFIX,service.example,Ads','DOMAIN,a.example,Ads','MATCH,CatchAll'];
	const rules = () => plain(run('rulePolicies.map(serializeRuleClient)'));
	assert.deepEqual(rules(), expected);
	run('selectRows(true); deleteRows()');
	assert.equal(rules().length, 4);
	run('undoPolicy()');
	assert.deepEqual(rules(), expected);
	await panel.saveWorkspace(true);
	const reloaded = await loadPanel(env);
	await reloaded.panel.refreshPreview();
	const output = await (await savedPreview(env)).text();
	assert.equal(reloaded.document.getElementById('previewEditor').value, output);
	assert.deepEqual(plain(api.parsedYAMLSection(output, 'rules')), expected);
});

test('renames propagate to quoted and extended rules, protected deletes keep provider metadata', async () => {
	const { panel, client } = await loadPanel(createEnv());
	await panel.importFullConfig(fixture.replace('    type: http\n    behavior: domain', '    behavior: domain\n    type: http\n    headers:\n      X-Test: [abc]').replace('RULE-SET,china,Local', '"RULE-SET,china,Local" # route\n  - DOMAIN-REGEX,^foo,Local'));
	vm.runInContext(`changeTab('group'); renamePolicy(25,{value:'Renamed'}); deleteRows(25);
		changeTab('provider'); renamePolicy(0,{value:'region'}); deleteRows(0);`,client);
	const prefs = panel.preferences();
	assert.equal(prefs.groups.length, 27);
	assert.match(prefs.rules,/RULE-SET,region,Renamed # route/);
	assert.match(prefs.rules,/DOMAIN-REGEX,\^foo,Renamed/);
	assert.match(prefs.rules,/Renamed,no-resolve/);
	const config = panel.workspaceRequestBody().template;
	assert.deepEqual(plain(api.parsedYAMLSection(config, 'rule-providers').region.headers), {'X-Test':['abc']});
	vm.runInContext(`changeTab('rule'); deleteRows(1); changeTab('provider'); deleteRows(0)`,client);
	assert.equal(panel.preferences().ruleProviders, '{}');
});

test('concurrent saves serialize changes and stale previews cannot overwrite subsequent edits', async () => {
	const env = createEnv();
	const { client, panel, document } = await loadPanel(env);
	await panel.importFullConfig(fixture);
	const original = client.fetch;
	let resume;
	const gate = new Promise(resolve => { resume = resolve; });
	const starts = [];
	client.fetch = async (url, options) => {
		starts.push(JSON.parse(options.body).type);
		await gate;
		return original(url, options);
	};
	const first = panel.saveWorkspace(true);
	const preview = panel.refreshPreview(true);
	vm.runInContext('insertPolicy()',client);
	const second = panel.saveWorkspace(true);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(starts, ['workspace','preview']);
	resume();
	await Promise.all([first, second, preview]);
	assert.deepEqual(starts, ['workspace','preview','workspace']);
	assert.match(savedSettings(env).rules,/example.com,Manual/);
	assert.equal(document.getElementById('previewEditor').value,'');
});

test('rule drawer creates and selects a provider without losing the rule draft', async () => {
	const { client, panel } = await loadPanel(createEnv());
	await panel.importFullConfig(fixture);
	const run = code => vm.runInContext(code, client);
	run(`changeTab('rule'); openRuleDrawer(-1);
		el('newProviderForm').reset = () => {};
		el('newProviderDialog').showModal = function(){ this.open = true };
		el('newProviderDialog').close = function(){ this.open = false };`);
	assert.equal(run(`el('rdNewProvider').hidden`), true);
	run(`applyRulePreset('RULE-SET', 'custom', 'Manual'); el('rdNote').value = 'keep'; openNewProvider()`);
	assert.equal(run(`el('rdNewProvider').hidden`), false);
	assert.equal(run(`el('rpName').value`), 'custom');
	run(`el('rpName').value = 'china'; el('rpUrl').value = 'https://example.org/custom.yaml';
		el('rpBehavior').value = 'domain'; el('rpFormat').value = 'yaml'; createRuleProvider()`);
	assert.match(run(`el('rpError').textContent`), /已存在/);
	assert.equal(run(`el('newProviderDialog').open`), true);
	run(`el('rpName').value = 'custom-list'; createRuleProvider()`);
	assert.equal(run(`el('newProviderDialog').open`), false);
	assert.equal(run(`el('rdValue').value`), 'custom-list');
	assert.equal(run(`el('rdNote').value`), 'keep');
	assert.match(run(`el('ruleProviderOptions').innerHTML`), /custom-list/);
	assert.equal(run(`parseRuleProvidersClient(ruleProvidersEditor.value).find(r => r.name === 'custom-list').fields.behavior`), 'domain');
	run(`saveRuleDrawer(false)`);
	assert.match(run(`rulesEditor.value`), /RULE-SET,custom-list,Manual/);
});

test('rule drawer supports creation, editing, duplication, format validation, and dirty close guard', async () => {
	const env = createEnv();
	const { client, panel, document } = await loadPanel(env);
	await panel.importFullConfig(fixture);
	const run = code => vm.runInContext(code, client);

	// Format validation catches bad IP-CIDR and domain with protocol before saving
	run(`openRuleDrawer(-1); el('rdType').value = 'IP-CIDR'; onRuleDrawerTypeChange(true); el('rdValue').value = 'not-an-ip'; el('rdTarget').value = 'Manual';`);
	assert.ok(run(`onRuleDrawerFieldChange(true)`).some(x => x.level === 'error' && x.message.includes('IP-CIDR')));
	// Dirty guard blocks accidental close and reveals confirmation banner
	run(`attemptCloseRuleDrawer()`);
	assert.equal(document.getElementById('ruleDrawerDirtyGuard').hidden, false);
	run(`forceCloseRuleDrawer()`);
	assert.equal(document.getElementById('ruleDrawerDirtyGuard').hidden, true);

	// Create valid rule via drawer before MATCH
	run(`openRuleDrawer(-1); el('rdType').value = 'DOMAIN-SUFFIX'; onRuleDrawerTypeChange(true);
		el('rdValue').value = 'openai.com'; el('rdTarget').value = 'Manual'; el('rdNote').value = 'AI 流量';
		el('rdClientMihomo').checked = true; el('rdClientClash').checked = false; saveRuleDrawer(false);`);
	const rulesList = () => plain(run('rulePolicies'));
	const createdIndex = rulesList().findIndex(r => r.value === 'openai.com');
	assert.ok(createdIndex >= 0);
	assert.equal(rulesList()[createdIndex].note, 'AI 流量');
	assert.deepEqual(rulesList()[createdIndex].clients, ['mihomo']);
	assert.ok(createdIndex < rulesList().findIndex(r => r.type === 'MATCH'));

	// Edit existing rule and duplicate it
	run(`openRuleDrawer(${createdIndex}); el('rdTarget').value = 'Ads'; el('rdEnabled').checked = false; saveRuleDrawer(false);`);
	assert.equal(rulesList()[createdIndex].target, 'Ads');
	assert.equal(rulesList()[createdIndex].enabled, false);
	run(`insertPolicy(${createdIndex}, true)`);
	assert.equal(rulesList()[createdIndex + 1].value, 'openai.com');
	assert.equal(rulesList()[createdIndex + 1].target, 'Ads');
});

test('batch enable/disable, target/client partial failures, and delete confirmation preserve existing config', async () => {
	const env = createEnv();
	const { client, panel, document } = await loadPanel(env);
	await panel.importFullConfig(fixture.replace('  - GEOIP,CN,Local', '  - GEOSITE,cn,Local\n  - GEOIP,CN,Local'));
	const run = code => vm.runInContext(code, client);

	// Batch disable selected rules and verify disabled rules are omitted from active Clash rules output
	run(`selectRows(true); batchEnable(false);`);
	assert.ok(run(`rulePolicies.every(r => r.enabled === false)`));
	await panel.saveWorkspace(true);
	const disabledOutput = await (await savedPreview(env)).text();
	assert.deepEqual(plain(api.parsedYAMLSection(disabledOutput, 'rules')), []);

	// Re-enable all, reload, and verify partial failure when changing clients to Clash Classic on GEOSITE rule
	run(`selectRows(true); batchEnable(true);`);
	run(`selectRows(true); el('batchClientScope').value = 'clash'; batchClients();`);
	assert.match(document.getElementById('batchResultBanner').innerHTML, /跳过不兼容 1 条/);
	assert.match(document.getElementById('batchResultBanner').innerHTML, /Clash Classic 不支持规则类型 GEOSITE/);
	// The GEOSITE rule must retain its original Mihomo+Clash scope instead of being corrupted or dropped
	const geositeRule = plain(run(`rulePolicies.find(r => r.type === 'GEOSITE')`));
	assert.deepEqual(geositeRule.clients, ['mihomo', 'clash']);

	// Partial failure when setting REJECT-DROP on rules that include Clash Classic scope
	run(`selectRows(true); el('batchTarget').value = 'REJECT-DROP'; batchTarget();`);
	assert.match(document.getElementById('batchResultBanner').innerHTML, /不支持动作 REJECT-DROP/);
	assert.equal(plain(run(`rulePolicies.find(r => r.type === 'DOMAIN-SUFFIX')`)).target, 'Service 21');

	// Batch delete confirmation guard & undo
	run(`selectRows(true); requestBatchDelete();`);
	assert.equal(document.getElementById('batchDeleteConfirm').hidden, false);
	assert.match(document.getElementById('batchDeleteConfirmText').textContent, /包含兜底 MATCH 规则/);
	run(`confirmBatchDelete()`);
	assert.equal(run(`rulePolicies.length`), 0);
	run(`undoPolicy()`);
	assert.equal(run(`rulePolicies.length`), 6);
});

test('priority jump modal, sort mode guard, and rule match tester reflect exact execution order', async () => {
	const env = createEnv();
	const { client, panel, document } = await loadPanel(env);
	await panel.importFullConfig(fixture);
	const run = code => vm.runInContext(code, client);

	// Sorting by type disables accidental reordering while preserving global indices
	run(`el('ruleSortMode').value = 'type'; changeSortMode('type');`);
	assert.equal(document.getElementById('orderNoticeBar').hidden, false);
	run(`el('ruleSortMode').value = 'order'; changeSortMode('order');`);
	assert.equal(document.getElementById('orderNoticeBar').hidden, true);

	// Jump row #4 (GEOIP,CN,Local) to #1 and save
	run(`openJumpRowModal(3); el('jumpRowInput').value = '1'; submitJumpRow();`);
	assert.equal(run(`rulePolicies[0].type`), 'GEOIP');
	await panel.saveWorkspace(true);
	const output = await (await savedPreview(env)).text();
	assert.equal(plain(api.parsedYAMLSection(output, 'rules'))[0], 'GEOIP,CN,Local');

	// Rule match tester evaluates active rules top-to-bottom and skips disabled rules
	run(`el('ruleTestInput').value = 'sub.service.example'; runRuleMatchTest();`);
	assert.match(document.getElementById('ruleTesterResult').innerHTML, /DOMAIN-SUFFIX,service\.example,Service 21/);
	run(`toggleRuleEnabled(1, false); el('ruleTestInput').value = '192.168.10.20'; runRuleMatchTest();`);
	assert.match(document.getElementById('ruleTesterResult').innerHTML, /IP-CIDR,192\.168\.0\.0\/16,Local,no-resolve/);
});

test('multi-client generation and compatibility warnings handle Mihomo vs Clash Classic without silent drops', async () => {
	const env = createEnv();
	const compatFixture = fixture
		.replace('    behavior: domain\n', '    behavior: domain\n    format: mrs\n')
		.replace('  - DOMAIN-SUFFIX,service.example,Service 21', '  - DOMAIN-SUFFIX,service.example,Service 21 # @clients=mihomo\n  - GEOSITE,cn,Local\n  - DOMAIN-SUFFIX,reject.example,REJECT-DROP');
	const workspace = plain(api.workspaceFromConfig(compatFixture));
	assert.equal((await post(env, { type: 'workspace', ...workspace })).status, 200);

	// Mihomo (default) includes mrs provider, GEOSITE, REJECT-DROP, and mihomo-scoped rules
	const mihomoRes = await savedPreview(env);
	assert.equal(mihomoRes.status, 200);
	const mihomoYAML = await mihomoRes.text();
	const mihomoRules = plain(api.parsedYAMLSection(mihomoYAML, 'rules'));
	assert.ok(mihomoRules.some(r => r.startsWith('GEOSITE,cn,Local')));
	assert.ok(mihomoRules.some(r => r.endsWith(',REJECT-DROP')));
	assert.ok(mihomoRules.some(r => r.includes('service.example')));

	// Clash Classic preview & subscription report incompatibilities explicitly and omit unsafe entries
	const previewRes = await post(env, { type: 'preview', ...workspace, client: 'clash' });
	assert.equal(previewRes.status, 200);
	const previewJson = await previewRes.json();
	assert.ok(previewJson.warnings.some(w => w.message.includes('GEOSITE')));
	assert.ok(previewJson.warnings.some(w => w.message.includes('REJECT-DROP')));
	assert.ok(previewJson.warnings.some(w => w.message.includes('mrs')));
	assert.ok(previewJson.warnings.some(w => w.message.includes('vless')));
	const clashRules = plain(api.parsedYAMLSection(previewJson.config, 'rules'));
	assert.ok(!clashRules.some(r => r.startsWith('GEOSITE')));
	assert.ok(!clashRules.some(r => r.endsWith(',REJECT-DROP')));
	assert.ok(!clashRules.some(r => r.includes('service.example')));
	assert.equal(api.parsedYAMLSection(previewJson.config, 'rule-providers', null), null);

	const clashRes = await savedPreview(env,'clash');
	assert.equal(clashRes.status, 200);
	assert.ok(decodeURIComponent(clashRes.headers.get('x-config-warnings') || '').includes('GEOSITE'));
});

test('legacy rules and disabled/client-scoped YAML round-trip cleanly across save and reload', async () => {
	const env = createEnv();
	const legacyFixture = fixture.replace(
		'  - DOMAIN-SUFFIX,service.example,Service 21',
		'  # [disabled] DOMAIN-SUFFIX,paused.example,Local # pause note @clients=mihomo\n  - DOMAIN-SUFFIX,service.example,Service 21'
	);
	const workspace = plain(api.workspaceFromConfig(legacyFixture));
	assert.equal((await post(env, { type: 'workspace', ...workspace })).status, 200);

	const { client, panel } = await loadPanel(env);
	const rules = plain(vm.runInContext('rulePolicies', client));
	const paused = rules.find(r => r.value === 'paused.example');
	assert.equal(paused.enabled, false);
	assert.equal(paused.note, 'pause note');
	assert.deepEqual(paused.clients, ['mihomo']);

	const activeRule = rules.find(r => r.value === 'service.example');
	assert.equal(activeRule.enabled, true);
	assert.deepEqual(activeRule.clients, ['mihomo', 'clash']);

	// Saving and reloading preserves disabled rule without emitting it to active Clash YAML
	await panel.saveWorkspace(true);
	const downloaded = await (await savedPreview(env)).text();
	const activeOut = plain(api.parsedYAMLSection(downloaded, 'rules'));
	assert.ok(!activeOut.some(r => r.includes('paused.example')));
	assert.match(downloaded, /# \[disabled\] DOMAIN-SUFFIX,paused\.example,Local # pause note @clients=mihomo/);
});

test('invalid active rule values and providers never replace a working workspace', async () => {
	const env = createEnv();
	const workspace = plain(api.workspaceFromConfig(fixture));
	const save = preferences => post(env, { ...workspace, type: 'workspace', preferences: { ...workspace.preferences, ...preferences } });
	assert.equal((await save({})).status, 200);
	const saved = [...env.data];
	for (const rule of ['IP-CIDR,300.1.2.3/32', 'IP-CIDR6,bad:::ip/64', 'DST-PORT,9000-8000', 'DOMAIN,https://bad.example', 'DOMAIN,a,b', 'NETWORK,http']) {
		assert.equal((await save({ rules: `- ${rule},DIRECT` })).status, 400, rule);
	}
	assert.equal((await save({ ruleProviders: 'china: {type: http, behavior: domain, url: ""}' })).status, 400);
	assert.deepEqual([...env.data], saved);
	assert.equal((await save({ rules: '- IP-CIDR6,::ffff:192.0.2.1/128,DIRECT\n- DST-PORT,80/443/8000-9000,DIRECT' })).status, 200);
});

test('editor selection follows an edited row and stale delete confirmations cannot delete a new selection', async () => {
	const { client, panel, document } = await loadPanel(createEnv());
	await panel.importFullConfig(fixture);
	const run = code => vm.runInContext(code, client);
	run(`selectRows(true,0); openRuleDrawer(0); el('rdTarget').value='Ads'; saveRuleDrawer()`);
	assert.match(document.getElementById('toast').textContent, /第 1 行/);
	run(`batchEnable(false)`);
	assert.equal(run('rulePolicies[0].enabled'), false);
	run(`selectRows(true,1); requestBatchDelete(); selectCurrentPage(); confirmBatchDelete()`);
	assert.equal(run('rulePolicies.length'), 5);
	run(`selectRows(false); selectRows(true,2); changeSortMode('target'); batchMoveSelected(); movePolicy(2,0)`);
	assert.equal(run('rulePolicies[2].type'), 'IP-CIDR');
	run(`changeSortMode('order'); selectRows(true,4); batchMoveSelected()`);
	assert.equal(run('rulePolicies.at(-1).type'), 'MATCH');
});

test('scoped and disabled rules are distinct on paste and matching follows client output', async () => {
	const { client, panel, document } = await loadPanel(createEnv());
	await panel.importFullConfig(fixture);
	const run = code => vm.runInContext(code, client);
	document.getElementById('pasteInput').value = [
		'# [disabled] DOMAIN,one.test,Ads', 'DOMAIN,one.test,Ads # @clients=mihomo',
		'DOMAIN,one.test,Ads # @clients=clash', 'DOMAIN,two.test,REJECT-DROP',
		'DOMAIN,three.test,Ads # @clients=mihomo'
	].join('\n');
	run('pasteRules()');
	assert.equal(run(`rulePolicies.filter(r=>r.value==='one.test').length`), 3);
	run(`changeClientTarget('clash')`);
	for (const input of ['two.test', 'three.test']) {
		document.getElementById('ruleTestInput').value = input;
		run('runRuleMatchTest()');
		assert.match(document.getElementById('ruleTesterResult').innerHTML, /MATCH,CatchAll/);
	}
});

test('Classic removes unsupported providers even without an active reference and preserves supported ones', async () => {
	const env = createEnv();
	const workspace = plain(api.workspaceFromConfig(fixture));
	workspace.preferences.ruleProviders += '\n  extra: {type: http, url: https://rules.example/extra.mrs, behavior: domain, format: mrs}';
	workspace.preferences.rules += '\n  - RULE-SET,extra,DIRECT # @clients=mihomo';
	const result = await (await post(env, { ...workspace, type: 'preview', client: 'clash' })).json();
	assert.deepEqual(Object.keys(api.parsedYAMLSection(result.config, 'rule-providers')), ['china']);
	assert.equal(result.stats.omittedByClient, 1);
	assert.match(result.config, /RULE-SET,china,Local/);
});

test('KV outages and malformed settings are not treated as a fresh workspace', async () => {
	for (const failRead of [false, true]) {
		const env = createEnv();
		env.data.set('CONFIG.json', '{incomplete');
		if (failRead) env.KV.get = async () => { throw new Error('offline'); };
		for (const path of ['/admin', '/api/workspace']) {
			assert.equal((await env.call(path)).status, 503);
		}
		assert.equal((await post(env, { type: 'workspace', ...api.workspaceFromConfig(fixture) })).status, 503);
		assert.deepEqual([...env.data], [['CONFIG.json', '{incomplete']]);
	}
});

test('client-specific fallbacks do not shadow each other and empty output stays valid on reimport', async () => {
	const env = createEnv();
	const { client, panel, document } = await loadPanel(env);
	const run = code => vm.runInContext(code, client);
	await panel.importFullConfig(fixture.replace('  - MATCH,CatchAll', '  - MATCH,CatchAll # @clients=mihomo'));
	document.getElementById('pasteInput').value = 'MATCH,Ads # @clients=clash';
	run('pasteRules()');
	assert.doesNotMatch(document.getElementById('policyRows').innerHTML, /位于 MATCH/);
	await panel.saveWorkspace(true);
	for (const [target, name] of [['clash', 'Ads'], ['mihomo', 'CatchAll']]) {
		const response = await savedPreview(env,target);
		assert.deepEqual(plain(api.parsedYAMLSection(await response.text(), 'rules')).filter(r => r.startsWith('MATCH,')), ['MATCH,' + name]);
	}
	run('selectRows(true); batchEnable(false)');
	await panel.saveWorkspace(true);
	const disabled = await (await savedPreview(env)).text();
	await panel.importFullConfig(disabled);
	assert.equal(run('rulePolicies.filter(r=>r.enabled === false).length'), 6);
	run('selectRows(true); deleteRows()');
	await panel.saveWorkspace(true);
	const empty = await (await savedPreview(env)).text();
	assert.match(empty, /\nrules: \[\]\s*$/);
});

test('switching preview client invalidates the old download immediately, including during import', async () => {
	const env = createEnv();
	const { client, panel, document } = await loadPanel(env);
	const output = document.getElementById('previewEditor');
	const config = fixture.replace('Service 21\n  - RULE-SET', 'Service 21 # @clients=mihomo\n  - RULE-SET');
	await panel.importFullConfig(config);
	assert.match(output.value, /service\.example/);
	document.getElementById('previewClientSelect').value = 'clash';
	const next = panel.refreshPreview();
	assert.equal(output.value, '');
	await next;
	assert.doesNotMatch(output.value, /service\.example/);
	await panel.importFullConfig(config);
	assert.doesNotMatch(output.value, /service\.example/);
	await panel.refreshPreview();
	assert.match(output.value, /MATCH,CatchAll/);
	client.fetch = async () => { throw new Error('offline'); };
	await panel.refreshPreview(true);
	assert.equal(document.getElementById('previewWarningsBanner').hidden, true);
	assert.equal(output.value, '');
});

test('quoted names keep notes and client scope after edit, save and reload', async () => {
	const env = createEnv();
	const { client, panel } = await loadPanel(env);
	await panel.importFullConfig(fixture.replaceAll('Service 21', "Team's Proxy").replace("Team's Proxy\n  - RULE-SET", "Team's Proxy # my note @clients=mihomo\n  - RULE-SET"));
	vm.runInContext(`openRuleDrawer(0); saveRuleDrawer();`, client);
	await panel.saveWorkspace(true);
	const reloaded = await loadPanel(env);
	const row = vm.runInContext('rulePolicies[0]', reloaded.client);
	assert.equal(row.target, "Team's Proxy");
	assert.equal(row.note, 'my note');
	assert.deepEqual(plain(row.clients), ['mihomo']);
});

test('editing a selected rule out of a filter keeps it safe from later batch deletes', async () => {
	const { client, panel } = await loadPanel(createEnv());
	await panel.importFullConfig(fixture);
	const run = code => vm.runInContext(code, client);
	run(`el('ruleStatusFilter').value='enabled'; filterPolicies(); selectRows(true,0); toggleRuleEnabled(0,false);
		selectRows(true,1); requestBatchDelete(); confirmBatchDelete()`);
	assert.equal(run('rulePolicies.length'), 4);
	assert.equal(run('rulePolicies[0].value'), 'service.example');
	assert.equal(run('rulePolicies[0].enabled'), false);
});

test('Mihomo inline regex flags work and typos cannot broaden rule scope', async () => {
	const env = createEnv();
	const { client, panel, document } = await loadPanel(env);
	await panel.importFullConfig(fixture.replace('  - MATCH,CatchAll', '  - DOMAIN-REGEX,(?i)^FOO[.]example$,Ads # @clients=mihomo\n  - MATCH,CatchAll'));
	vm.runInContext(`el('ruleTestInput').value='foo.example';runRuleMatchTest()`, client);
	assert.match(document.getElementById('ruleTesterResult').innerHTML, /DOMAIN-REGEX/);
	const body = panel.workspaceRequestBody();
	body.preferences.rules = '- MATCH,DIRECT # @clients=clas';
	assert.equal((await post(env, body)).status, 400);
	assert.equal(env.data.size, 0);
});

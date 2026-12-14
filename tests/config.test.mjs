import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const workerSource = readFileSync(new URL('../_worker.js', import.meta.url), 'utf8');
const context = vm.createContext({ URL, Request, Response, TextEncoder, TextDecoder, atob, crypto: webcrypto });
vm.runInContext(workerSource.replace('export default {', 'const worker = {') + `
globalThis.api = { worker, workspaceFromConfig, buildClashConfig, normalizePreferences, parsedYAMLSection };
`, context);
const api = context.api;
const plain = value => JSON.parse(JSON.stringify(value));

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
	const data = new Map();
	return {
		TOKEN: 'test',
		GUESTTOKEN: 'guest',
		data,
		KV: {
			get: async key => data.get(key) ?? null,
			put: async (key, value) => { data.set(key, value); }
		}
	};
}

function post(env, body, token = 'test') {
	return api.worker.fetch(new Request('https://worker.example/' + token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	}), env);
}

async function loadPanel(env) {
	const response = await api.worker.fetch(new Request('https://worker.example/test?manage'), env);
	const html = await response.text();
	assert.equal(response.status, 200);
	const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
	const elements = new Map();
	const element = () => ({
		value: '', checked: false, innerHTML: '', textContent: '',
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
		location: { href: 'https://worker.example/test?manage', hash: '' },
		addEventListener() {}, setTimeout: () => 1, clearTimeout() {},
		fetch: (url, options) => api.worker.fetch(new Request(url, options), env)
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
	const downloaded = await api.worker.fetch(new Request('https://worker.example/test'), env);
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

	const downloaded = await api.worker.fetch(new Request('https://worker.example/sub?token=guest'), env);
	assert.equal(downloaded.status, 200);
	assert.equal(await downloaded.text(), expected);
	const browser = await api.worker.fetch(new Request('https://worker.example/test', {
		headers: { 'user-agent': 'Mozilla/5.0' }
	}), env);
	assert.equal(browser.status, 200);
	const { panel } = await loadPanel(env);
	assert.equal(panel.preferences().groups.length, 27);
	assert.ok(panel.preferences().groups.some(group => group.name === localName));
	assert.equal(env.data.get('CONFIG.json'), originalSettings);
	await panel.saveWorkspace(true);
	assert.equal(JSON.parse(env.data.get('CONFIG.json')).groups.length, 27);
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
	const downloaded = await api.worker.fetch(new Request('https://worker.example/test'), env);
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
	const downloaded = await api.worker.fetch(new Request('https://worker.example/sub?token=guest'), env);
	assert.equal(downloaded.status, 422);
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
	assert.equal((await api.worker.fetch(new Request('https://worker.example/sub?token=guest'), env)).status, 200);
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
	assert.equal((await api.worker.fetch(new Request('https://worker.example/test'), env)).status, 422);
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
	assert.equal(JSON.parse(env.data.get('CONFIG.json')).groups.length, 27);
	const reloaded = await loadPanel(env);
	assert.deepEqual(plain(reloaded.panel.preferences()), plain(panel.preferences()));
	const downloaded = await api.worker.fetch(new Request('https://worker.example/sub?token=guest'), env);
	const preview = await post(env, { ...plain(reloaded.panel.workspaceRequestBody()), type: 'preview' });
	assert.equal(downloaded.headers.get('content-type'), 'application/yaml; charset=utf-8');
	assert.equal(await downloaded.text(), (await preview.json()).config);
	assert.equal((await post(env, plain(reloaded.panel.workspaceRequestBody()), 'guest')).status, 403);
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
	const response = await api.worker.fetch(new Request('https://worker.example/sub?token=guest'), env);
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
	const saved = env.data.get('CONFIG.json');
	const download = async () => (await api.worker.fetch(new Request('https://worker.example/test'), env)).text();
	assert.deepEqual(plain(api.parsedYAMLSection(await download(), 'rules')), workspace.preferences.rules);
	for (const rules of ['- RULE-SET,missing,Manual', '- MATCH,', 'DOMAIN,missing,DIRECT', '- "MATCH,Manual', '- DOMAIN,a,DIRECT\n    - MATCH,Manual']) {
		workspace.preferences.rules = rules;
		assert.equal((await post(env, { type: 'workspace', ...workspace })).status, 400, rules);
		assert.equal(env.data.get('CONFIG.json'), saved);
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
	const output = await (await api.worker.fetch(new Request('https://worker.example/sub?token=guest'), env)).text();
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
	assert.deepEqual(starts, ['workspace','preview']);
	resume();
	await Promise.all([first, second, preview]);
	assert.deepEqual(starts, ['workspace','preview','workspace']);
	assert.match(JSON.parse(env.data.get('CONFIG.json')).rules,/example.com,Manual/);
	assert.equal(document.getElementById('previewEditor').value,'');
});

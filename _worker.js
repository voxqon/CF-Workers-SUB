const DEFAULT_TOKEN = 'auto';
const DEFAULT_NAME = 'Clash Verge Hub';
const DEFAULT_CONFIG = `mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
unified-delay: true
tcp-concurrent: true
find-process-mode: strict
global-client-fingerprint: chrome
external-controller: 127.0.0.1:9090
profile:
  store-selected: true
  store-fake-ip: true
proxies: []
proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - DIRECT
rules:
  - GEOIP,LAN,DIRECT
  - GEOIP,CN,DIRECT
  - MATCH,Proxy
`;

const DEFAULT_PREFERENCES = Object.freeze({
	useSubscriptions: true,
	useNodes: true,
	providerInterval: 3600,
	healthCheck: true,
	healthCheckURL: 'https://www.gstatic.com/generate_204',
	healthCheckInterval: 600,
	groups: [],
	ruleProviders: '',
	rules: ''
});

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const token = env.TOKEN || DEFAULT_TOKEN;
		const guest = env.GUESTTOKEN || env.GUEST || await digestToken(token);
		const requestedToken = url.searchParams.get('token') || url.pathname.split('/').filter(Boolean).pop() || '';
		const authorized = requestedToken === token || requestedToken === guest || url.pathname === '/' + token;

		if (!authorized) {
			return new Response('Clash Verge subscription endpoint', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
		}

		if (request.method === 'POST') {
			return saveRequest(request, env, requestedToken === token);
		}

		const userAgent = (request.headers.get('User-Agent') || '').toLowerCase();
		const isPanel = !url.search && (userAgent.includes('mozilla') || userAgent.includes('chrome') || userAgent.includes('safari'));
		let workspace;
		try {
			workspace = await readWorkspace(env);
		} catch {
			return jsonResponse({ success: false, message: '工作区读取失败，请检查 KV 和 CONFIG.json 后重试' }, 503);
		}
		if (isPanel || url.searchParams.has('manage')) return renderPanel(env, token, guest, request, workspace);

		const clientParam = (url.searchParams.get('client') || 'mihomo').toLowerCase();
		const targetClient = clientParam === 'clash' ? 'clash' : 'mihomo';
		const { sources, activeTemplate, settings } = workspace;
		let output;
		let warnings = [];
		try {
			const activeSources = sources ?? sourcesFromConfig(activeTemplate);
			const preferences = storedPreferences(settings, activeTemplate, activeSources);
			const built = buildClashConfigWithReport(activeSources, activeTemplate, preferences, { client: targetClient });
			output = built.config;
			warnings = built.warnings;
		} catch (error) {
			return jsonResponse({ success: false, message: error.message || '配置生成失败' }, 422);
		}
		const headers = {
			'content-type': 'application/yaml; charset=utf-8',
			'profile-update-interval': '6',
			'cache-control': 'no-store',
			'x-config-generated-at': new Date().toISOString(),
			'content-disposition': `attachment; filename*=utf-8''${encodeURIComponent(env.SUBNAME || DEFAULT_NAME)}.yaml`
		};
		if (warnings.length) headers['x-config-warnings'] = encodeURIComponent(warnings.map(w => w.message).slice(0, 8).join('; '));
		return new Response(output, { headers });
	}
};

async function saveRequest(request, env, canWrite) {
	if (!env.KV) return jsonResponse({ success: false, message: '请先绑定 KV 命名空间' }, 400);
	try {
		const data = await request.json();
		if (data.type === 'preview') {
			if (typeof data.content !== 'string' || typeof data.template !== 'string') return jsonResponse({ success: false, message: '预览数据无效' }, 400);
			const targetClient = String(data.client || 'mihomo').toLowerCase() === 'clash' ? 'clash' : 'mihomo';
			const built = buildClashConfigWithReport(data.content, data.template || DEFAULT_CONFIG, normalizePreferences(data.preferences), { client: targetClient });
			return jsonResponse({ success: true, config: built.config, warnings: built.warnings, stats: built.stats, client: targetClient });
		}
		if (data.type === 'import-config') {
			if (typeof data.content !== 'string') return jsonResponse({ success: false, message: 'YAML 内容无效' }, 400);
			const workspace = workspaceFromConfig(data.content);
			return jsonResponse({ success: true, ...workspace, config: buildClashConfig(workspace.content, workspace.template, workspace.preferences) });
		}
		if (!canWrite) return jsonResponse({ success: false, message: '访客没有写入权限' }, 403);
		if (data.type === 'workspace') {
			if (typeof data.content !== 'string' || typeof data.template !== 'string') return jsonResponse({ success: false, message: '来源或模板内容无效' }, 400);
			const preferences = normalizePreferences(data.preferences);
			if (!preferences.useSubscriptions && !preferences.useNodes) return jsonResponse({ success: false, message: '订阅源和节点记录至少启用一项' }, 400);
			buildClashConfig(data.content, data.template || DEFAULT_CONFIG, preferences);
			try {
				const oldSettings = await readSettings(env);
				const writes = await Promise.allSettled([
					env.KV.put('LINK.txt', data.content),
					env.KV.put('clash-template.yaml', data.template || DEFAULT_CONFIG),
					env.KV.put('CONFIG.json', JSON.stringify({ ...oldSettings, ...preferences }, null, 2))
				]);
				if (writes.some(result => result.status === 'rejected')) throw new Error();
			} catch {
				return jsonResponse({ success: false, message: '工作区未完整保存，请检查 KV 和 CONFIG.json 后重试' }, 503);
			}
			return jsonResponse({ success: true, message: '工作区已保存，后续订阅请求将动态生成配置' });
		}
		if (data.type === 'clash-data') {
			if (typeof data.content !== 'string' || typeof data.clashConfig !== 'string') return jsonResponse({ success: false, message: '节点或 YAML 内容无效' }, 400);
			await Promise.all([env.KV.put('LINK.txt', data.content), env.KV.put('clash-template.yaml', data.clashConfig)]);
			return jsonResponse({ success: true, message: '来源和动态模板已保存' });
		}
		if (data.type === 'clash-config') {
			if (typeof data.content !== 'string') return jsonResponse({ success: false, message: 'YAML 内容无效' }, 400);
			await env.KV.put('clash-config.yaml', data.content);
			return jsonResponse({ success: true, message: 'Clash configuration saved' });
		}
		if (data.type === 'tg-config') {
			const oldConfig = await readSettings(env);
			await env.KV.put('CONFIG.json', JSON.stringify({ ...oldConfig, ...data.config }, null, 2));
			return jsonResponse({ success: true, message: 'Notification settings saved' });
		}
		return jsonResponse({ success: false, message: '未知保存类型' }, 400);
	} catch (error) {
		return jsonResponse({ success: false, message: error.message || '请求处理失败' }, 400);
	}
}

async function readSettings(env) {
	const settings = JSON.parse(await readKV(env, 'CONFIG.json', '{}'));
	if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('CONFIG.json 格式错误');
	return settings;
}

async function readWorkspace(env) {
	const [sources, template, legacyConfig, settings] = await Promise.all([
		readKV(env, 'LINK.txt', null),
		readKV(env, 'clash-template.yaml', ''),
		readKV(env, 'clash-config.yaml', ''),
		readSettings(env)
	]);
	return { sources, activeTemplate: template || legacyConfig || DEFAULT_CONFIG, settings };
}

function renderPanel(env, token, guest, request, workspace) {
	const hasKV = !!env.KV;
	const { sources: savedSources, activeTemplate, settings } = workspace;
	let sources = savedSources ?? '';
	let preferences = normalizePreferences({
		...settings,
		ruleProviders: Object.prototype.hasOwnProperty.call(settings, 'ruleProviders') ? settings.ruleProviders : extractYAMLSection(activeTemplate, 'rule-providers'),
		rules: Object.prototype.hasOwnProperty.call(settings, 'rules') ? settings.rules : extractYAMLSection(activeTemplate, 'rules')
	});
	let config = '';
	let configError = '';
	try {
		sources = savedSources ?? sourcesFromConfig(activeTemplate);
		preferences = storedPreferences(settings, activeTemplate, sources);
		config = buildClashConfig(sources, activeTemplate, preferences);
	} catch (error) {
		configError = error.message || '配置生成失败';
	}
	const origin = new URL(request.url).origin;
	const panelURL = new URL(request.url);
	const panelToken = panelURL.searchParams.get('token') || panelURL.pathname.split('/').filter(Boolean).pop() || '';
	const canWrite = panelToken === token;
	const guestURL = origin + '/sub?token=' + encodeURIComponent(guest);
	const subscriptionURL = canWrite ? origin + '/' + token : guestURL;
	return new Response(panelHTMLV2({
		name: env.SUBNAME || DEFAULT_NAME,
		hasKV,
		sources,
		template: activeTemplate,
		config,
		configError,
		preferences,
		canWrite,
		subscriptionURL,
		guestURL,
		tg: settings
	}), { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

async function readKV(env, key, fallback) {
	if (!env.KV) return fallback;
	return await env.KV.get(key) ?? fallback;
}

function jsonResponse(value, status = 200) {
	return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

function storedPreferences(settings, template, source) {
	const ruleProviders = Object.prototype.hasOwnProperty.call(settings, 'ruleProviders') ? settings.ruleProviders : extractYAMLSection(template, 'rule-providers');
	const rules = Object.prototype.hasOwnProperty.call(settings, 'rules') ? settings.rules : extractYAMLSection(template, 'rules');
	const groups = Array.isArray(settings.groups) && settings.groups.length ? settings.groups.slice() : groupsFromConfig(template, source);
	const existing = new Set(groups.flatMap(group => [group.id, group.name]));
	const input = normalizeInput(parseInput(source));
	const builtinTargets = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL', ...input.nodes.map(node => node.name)]);
	let templateGroups;
	const restore = ref => {
		if (!ref || existing.has(ref) || builtinTargets.has(ref)) return;
		templateGroups ??= groupsFromConfig(template, source);
		let group = templateGroups.find(item => item.name === ref || item.id === ref);
		if (!group && ref === '本地直连') {
			const linkedGroups = ['手动切换', '自动选择'].filter(name => groups.some(item => item.name === name));
			group = {
				id: 'recovered-local-direct',
				name: '本地直连',
				type: 'select',
				includeDirect: true,
				excluded: input.nodes.map(node => node.sourceId),
				linkedGroups,
				proxyOrder: ['DIRECT', ...linkedGroups]
			};
		}
		if (!group) return;
		groups.push(group);
		existing.add(group.id);
		existing.add(group.name);
	};
	// Recover referenced groups before normalization can discard their missing IDs.
	for (const target of ruleTargets(normalizeRules(rules) || extractYAMLSection(template, 'rules'))) restore(target);
	for (let index = 0; index < groups.length; index++) {
		const group = groups[index];
		const refs = group.linkedGroups || group.groupRefs || group.references || [];
		if (Array.isArray(refs)) refs.forEach(restore);
	}
	return normalizePreferences({ ...settings, groups, ruleProviders, rules });
}

function normalizePreferences(value) {
	const input = value && typeof value === 'object' ? value : {};
	const interval = Number(input.providerInterval);
	const healthInterval = Number(input.healthCheckInterval);
	const groupTypes = new Set(['select', 'url-test', 'fallback', 'load-balance']);
	const lbStrategies = new Set(['consistent-hashing', 'round-robin', 'sticky-sessions']);
	const usedGroupIds = new Set();
	const groups = Array.isArray(input.groups) ? input.groups.map((group, index) => {
		const g = group && typeof group === 'object' ? group : {};
		const gInterval = Number(g.interval);
		const gTolerance = Number(g.tolerance);
		const linkedGroups = Array.isArray(g.linkedGroups) ? g.linkedGroups : Array.isArray(g.groupRefs) ? g.groupRefs : Array.isArray(g.references) ? g.references : [];
		const baseId = String(g.id || 'group-' + (index + 1)).replace(/[^\w.-]/g, '').slice(0, 48) || 'group-' + (index + 1);
		let id = baseId;
		let idSuffix = 2;
		while (usedGroupIds.has(id)) id = baseId + '-' + idSuffix++;
		usedGroupIds.add(id);
		return {
			id,
			name: String(g.name || 'Proxy Group ' + (index + 1)).trim().slice(0, 64) || 'Proxy Group ' + (index + 1),
			type: groupTypes.has(g.type) ? g.type : 'select',
			includeDirect: g.includeDirect !== false,
			includeReject: g.includeReject === true,
			excluded: Array.isArray(g.excluded) ? [...new Set(g.excluded.map(String))] : [],
			linkedGroups: [...new Set(linkedGroups.map(String).map(item => item.trim()).filter(Boolean))],
			proxyOrder: Array.isArray(g.proxyOrder) ? [...new Set(g.proxyOrder.map(String))] : [],
			providerOrder: Array.isArray(g.providerOrder) ? [...new Set(g.providerOrder.map(String))] : [],
			url: typeof g.url === 'string' && /^https?:\/\//i.test(g.url) ? g.url : '',
			interval: Number.isFinite(gInterval) && gInterval > 0 ? Math.min(86400, Math.max(60, Math.round(gInterval))) : 0,
			tolerance: g.tolerance !== null && g.tolerance !== undefined && g.tolerance !== '' && Number.isFinite(gTolerance) ? Math.min(2000, Math.max(0, Math.round(gTolerance))) : null,
			strategy: lbStrategies.has(g.strategy) ? g.strategy : '',
			lazy: g.lazy === undefined ? undefined : g.lazy !== false
		};
	}) : [];
	const groupNames = new Map(groups.map(group => [group.name, group.id]));
	groups.forEach(group => {
		group.linkedGroups = group.linkedGroups.map(ref => groupNames.get(ref) || ref).filter(ref => ref !== group.id && (groupNames.has(ref) || groups.some(item => item.id === ref)));
		group.proxyOrder = group.proxyOrder.map(ref => groupNames.get(ref) || ref);
	});
	removeCircularGroupReferences(groups);
	return {
		useSubscriptions: input.useSubscriptions !== false,
		useNodes: input.useNodes !== false,
		providerInterval: Number.isFinite(interval) ? Math.min(86400, Math.max(300, Math.round(interval))) : DEFAULT_PREFERENCES.providerInterval,
		healthCheck: input.healthCheck !== false,
		healthCheckURL: /^https?:\/\//i.test(String(input.healthCheckURL || '')) ? String(input.healthCheckURL) : DEFAULT_PREFERENCES.healthCheckURL,
		healthCheckInterval: Number.isFinite(healthInterval) ? Math.min(86400, Math.max(60, Math.round(healthInterval))) : DEFAULT_PREFERENCES.healthCheckInterval,
		groups,
		ruleProviders: normalizeRuleProviders(input.ruleProviders),
		rules: normalizeRules(input.rules)
	};
}

function removeCircularGroupReferences(groups) {
	const accepted = new Map(groups.map(group => [group.id, []]));
	const reaches = (from, target, visited = new Set()) => {
		if (from === target) return true;
		if (visited.has(from)) return false;
		visited.add(from);
		return (accepted.get(from) || []).some(next => reaches(next, target, visited));
	};
	groups.forEach(group => {
		const refs = [];
		for (const ref of group.linkedGroups) {
			if (!accepted.has(ref) || ref === group.id || reaches(ref, group.id)) continue;
			refs.push(ref);
			accepted.get(group.id).push(ref);
		}
		group.linkedGroups = refs;
	});
}

function normalizeRuleProviders(value) {
	if (typeof value === 'string') return normalizeYAMLText(value);
	if (Array.isArray(value)) {
		let output = '';
		value.forEach((item, index) => {
			if (!item || typeof item !== 'object') return;
			const name = item.name || item.id || 'provider_' + (index + 1);
			const body = { ...item };
			delete body.name;
			delete body.id;
			output += '  ' + scalar(name) + ':\n' + objectToYAML(body, 4);
		});
		return output.trimEnd();
	}
	if (value && typeof value === 'object') {
		return objectToYAML(value, 2).trimEnd();
	}
	return '';
}

function normalizeRules(value) {
	if (typeof value === 'string') return normalizeYAMLText(value);
	if (Array.isArray(value)) {
		if (!value.length) return '[]';
		return value.map(item => {
			if (typeof item === 'string' || typeof item === 'number') return '  - ' + String(item);
			if (item && typeof item === 'object') {
				if (item.rule !== undefined) return '  - ' + String(item.rule);
				if (Array.isArray(item.parts)) return '  - ' + item.parts.map(String).join(',');
			}
			throw new Error('规则列表包含无效项');
		}).join('\n');
	}
	return '';
}

function normalizeYAMLText(value) {
	const lines = String(value || '').replace(/\r\n/g, '\n').split('\n');
	while (lines.length && !lines[0].trim()) lines.shift();
	while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
	return lines.join('\n');
}

async function digestToken(value) {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
	return Array.from(new Uint8Array(bytes)).slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join('');
}

function escapeHTML(value) {
	return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function scriptJSON(value) {
	return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/`/g, '\\u0060').replace(/\$\{/g, '\\u0024{');
}

function scalar(value) {
	if (value === null || value === undefined) return 'null';
	if (typeof value === 'boolean' || typeof value === 'number') return String(value);
	return JSON.stringify(String(value));
}

function objectToYAML(value, indent = 0) {
	let output = '';
	const pad = ' '.repeat(indent);
	for (const [key, item] of Object.entries(value || {})) {
		const yamlKey = /^[A-Za-z_][\w.-]*$/.test(key) ? key : scalar(key);
		if (item && typeof item === 'object') {
			if (!Object.keys(item).length) {
				output += pad + yamlKey + ': ' + (Array.isArray(item) ? '[]' : '{}') + '\n';
				continue;
			}
			output += pad + yamlKey + ':\n';
			if (Array.isArray(item)) {
				for (const child of item) {
					if (child && typeof child === 'object') output += pad + '  -\n' + objectToYAML(child, indent + 4);
					else output += pad + '  - ' + scalar(child) + '\n';
				}
			} else output += objectToYAML(item, indent + 2);
		} else output += pad + yamlKey + ': ' + scalar(item) + '\n';
	}
	return output;
}

function stripYAMLComment(value) {
	let quote = '';
	let escaped = false;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (escaped) { escaped = false; continue; }
		if (quote === '"' && char === '\\') { escaped = true; continue; }
		if (quote) {
			if (char === quote) quote = '';
			continue;
		}
		if ((char === '"' || char === "'") && (!i || /[\s,[{:]/.test(value[i - 1]))) { quote = char; continue; }
		if (char === '#' && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i).trimEnd();
	}
	return value;
}

function splitYAMLFlow(value, delimiter) {
	const parts = [];
	let start = 0;
	let quote = '';
	let escaped = false;
	let depth = 0;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (escaped) { escaped = false; continue; }
		if (quote === '"' && char === '\\') { escaped = true; continue; }
		if (quote) {
			if (char === quote) quote = '';
			continue;
		}
		if (char === '"' || char === "'") { quote = char; continue; }
		if (char === '[' || char === '{') depth++;
		else if (char === ']' || char === '}') depth--;
		else if (char === delimiter && depth === 0) { parts.push(value.slice(start, i)); start = i + 1; }
	}
	parts.push(value.slice(start));
	return parts;
}

function splitYAMLPair(value, strictBlock) {
	let quote = '';
	let escaped = false;
	let depth = 0;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (escaped) { escaped = false; continue; }
		if (quote === '"' && char === '\\') { escaped = true; continue; }
		if (quote) {
			if (char === quote) quote = '';
			continue;
		}
		if (char === '"' || char === "'") { quote = char; continue; }
		if (char === '[' || char === '{') depth++;
		else if (char === ']' || char === '}') depth--;
		else if (char === ':' && depth === 0 && (!strictBlock || i === value.length - 1 || /\s/.test(value[i + 1]))) {
			return [value.slice(0, i).trim(), value.slice(i + 1).trim()];
		}
	}
	return null;
}

function parseYAMLScalar(value) {
	const raw = stripYAMLComment(String(value || '').trim());
	if (!raw) return '';
	if ((raw.startsWith('"') || raw.startsWith("'")) && (raw.length < 2 || !raw.endsWith(raw[0]))) throw new Error('YAML 引号未闭合');
	if (raw[0] === '"' && raw[raw.length - 1] === '"') return JSON.parse(raw);
	if (raw[0] === "'" && raw[raw.length - 1] === "'") return raw.slice(1, -1).replace(/''/g, "'");
	if (raw[0] === '[' && raw[raw.length - 1] === ']') {
		const body = raw.slice(1, -1).trim();
		return body ? splitYAMLFlow(body, ',').map(parseYAMLScalar) : [];
	}
	if (raw[0] === '{' && raw[raw.length - 1] === '}') {
		const result = Object.create(null);
		const body = raw.slice(1, -1).trim();
		if (!body) return result;
		splitYAMLFlow(body, ',').forEach(part => {
			const pair = splitYAMLPair(part, false);
			if (!pair) throw new Error('无效的 YAML 字段：' + part);
			const key = String(parseYAMLScalar(pair[0]));
			if (Object.hasOwn(result, key)) throw new Error('YAML 字段重复：' + key);
			result[key] = parseYAMLScalar(pair[1]);
		});
		return result;
	}
	if (/^(true|false)$/i.test(raw)) return raw.toLowerCase() === 'true';
	if (/^(null|~)$/i.test(raw)) return null;
	if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) return Number(raw);
	if (/^[&*!>|[\]{}]/.test(raw)) throw new Error('此 YAML 写法暂不支持导入：' + raw.slice(0, 40));
	return raw;
}

function yamlEntries(lines, start, end) {
	const entries = [];
	for (let index = start; index < end; index++) {
		const clean = stripYAMLComment(String(lines[index] || ''));
		if (!clean.trim() || /^(---|\.\.\.)\s*$/.test(clean)) continue;
		const indent = (clean.match(/^ */) || [''])[0].length;
		entries.push({ indent, text: clean.slice(indent), line: index });
	}
	return entries;
}

function parseYAMLBlock(entries, state, indent) {
	if (!entries[state.index]) return null;
	const { text } = entries[state.index];
	if (/^[\[{]/.test(text)) {
		state.index++;
		return parseYAMLScalar(text);
	}
	return /^-(?:\s|$)/.test(entries[state.index].text) ? parseYAMLSequence(entries, state, indent) : parseYAMLMapping(entries, state, indent);
}

function parseYAMLMapping(entries, state, indent) {
	const result = Object.create(null);
	while (state.index < entries.length) {
		const entry = entries[state.index];
		if (entry.indent < indent || /^-(?:\s|$)/.test(entry.text)) break;
		if (entry.indent > indent) throw new Error('YAML 缩进无效，第 ' + (entry.line + 1) + ' 行');
		const pair = splitYAMLPair(entry.text, true);
		if (!pair) throw new Error('YAML 字段无效，第 ' + (entry.line + 1) + ' 行');
		const key = String(parseYAMLScalar(pair[0]));
		if (Object.prototype.hasOwnProperty.call(result, key)) throw new Error('YAML 字段重复：' + key);
		state.index++;
		const next = entries[state.index];
		if (pair[1]) result[key] = parseYAMLScalar(pair[1]);
		else if (next && (next.indent > indent || next.indent === indent && /^-(?:\s|$)/.test(next.text))) result[key] = parseYAMLBlock(entries, state, next.indent);
		else result[key] = null;
	}
	return result;
}

function parseYAMLSequence(entries, state, indent) {
	const result = [];
	while (state.index < entries.length) {
		const entry = entries[state.index];
		if (entry.indent !== indent || !/^-(?:\s|$)/.test(entry.text)) break;
		const remainder = entry.text.replace(/^-\s*/, '');
		state.index++;
		if (!remainder) {
			result.push(state.index < entries.length && entries[state.index].indent > indent ? parseYAMLBlock(entries, state, entries[state.index].indent) : null);
			continue;
		}
		const pair = splitYAMLPair(remainder, true);
		if (!pair) { result.push(parseYAMLScalar(remainder)); continue; }
		const item = Object.create(null);
		const key = String(parseYAMLScalar(pair[0]));
		const keyIndent = indent + 2;
		if (pair[1]) item[key] = parseYAMLScalar(pair[1]);
		else if (state.index < entries.length && entries[state.index].indent > keyIndent) item[key] = parseYAMLBlock(entries, state, entries[state.index].indent);
		else item[key] = null;
		if (state.index < entries.length && entries[state.index].indent > indent) Object.assign(item, parseYAMLMapping(entries, state, entries[state.index].indent));
		result.push(item);
	}
	return result;
}

function parsedYAMLSection(config, name, fallback) {
	const lines = String(config || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
	const start = lines.findIndex(line => line.startsWith(name + ':'));
	if (start < 0) return fallback;
	const inline = stripYAMLComment(lines[start].slice(name.length + 1)).trim();
	if (inline) return parseYAMLScalar(inline);
	let end = start + 1;
	while (end < lines.length && !/^[A-Za-z_][\w.-]*\s*:/.test(lines[end])) end++;
	const entries = yamlEntries(lines, start + 1, end);
	if (!entries.length) return fallback;
	const state = { index: 0 };
	const result = parseYAMLBlock(entries, state, entries[0].indent);
	if (state.index !== entries.length) throw new Error('YAML 区块无法完整解析：' + name);
	return result;
}

function sourcesFromConfig(config) {
	const nodes = parsedYAMLSection(config, 'proxies', []);
	const providers = parsedYAMLSection(config, 'proxy-providers', {});
	if (!Array.isArray(nodes)) throw new Error('proxies 必须是节点列表');
	const sources = nodes.map(node => JSON.stringify(node));
	for (const [name, provider] of Object.entries(providers || {})) {
		if (!provider || provider.type !== 'http' || !/^https?:\/\//i.test(provider.url || '')) throw new Error('完整配置导入暂只支持 HTTP(S) 订阅源：' + name);
		sources.push(provider.url + '#' + encodeURIComponent(name));
	}
	return sources.join('\n');
}

function workspaceFromConfig(config) {
	const template = String(config || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim() + '\n';
	const content = sourcesFromConfig(template);
	const groups = groupsFromConfig(template, content);
	if (!groups.length) throw new Error('完整配置必须包含 proxy-groups');
	const providers = Object.values(parsedYAMLSection(template, 'proxy-providers', {}));
	const health = providers.find(provider => provider['health-check'])?.['health-check'];
	return {
		content,
		template,
		preferences: normalizePreferences({
			providerInterval: providers[0]?.interval,
			healthCheck: !!health && health.enable !== false,
			healthCheckURL: health?.url,
			healthCheckInterval: health?.interval,
			groups,
			ruleProviders: extractYAMLSection(template, 'rule-providers'),
			rules: extractYAMLSection(template, 'rules')
		})
	};
}

function parseInput(text) {
	const nodes = [];
	const providers = [];
	const value = String(text || '').trim();
	if (!value) return { nodes, providers };
	const addJSON = (parsed, identity) => {
		const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.proxies) ? parsed.proxies : parsed && parsed.type && parsed.server ? [parsed] : [];
		if (!list.length) throw new Error('JSON 必须是节点对象、节点数组或包含 proxies 数组');
		for (let index = 0; index < list.length; index++) {
			const node = list[index];
			if (node && typeof node === 'object') nodes.push({ name: node.name || 'JSON-' + (nodes.length + 1), node, sourceId: 'node-' + hashCode(identity + ':' + index) });
		}
	};
	try {
		addJSON(JSON.parse(value), value);
		return { nodes, providers };
	} catch (_) {}
	for (const raw of value.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith('{') || line.startsWith('[')) {
			try { addJSON(JSON.parse(line), line); } catch (_) { throw new Error('JSON 节点格式无法解析：' + line.slice(0, 40)); }
			continue;
		}
		if (/^(vless|vmess|trojan|ss|ssr|socks5?|hysteria2?|hy2|tuic|anytls|wg|wireguard):\/\//i.test(line)) {
			nodes.push({ name: nodeName(line), node: line, sourceId: 'node-' + hashCode(line) });
		} else if (/^https?:\/\//i.test(line)) {
			const hash = line.indexOf('#');
			let name = '';
			if (hash >= 0) { try { name = decodeURIComponent(line.slice(hash + 1)); } catch (_) { name = line.slice(hash + 1); } }
			const providerURL = hash < 0 ? line : line.slice(0, hash);
			providers.push({ url: providerURL, name, sourceId: 'sub-' + hashCode(providerURL) });
		} else throw new Error('不支持的输入：' + line.slice(0, 40));
	}
	return { nodes, providers };
}

function nodeName(link) {
	const hash = link.indexOf('#');
	if (hash >= 0) {
		try { return decodeURIComponent(link.slice(hash + 1)) || 'Node-' + hashCode(link); } catch (_) {}
	}
	try { const u = new URL(link); return link.split('://')[0].toUpperCase() + '-' + u.hostname + ':' + (u.port || '443'); } catch (_) { return 'Node-' + hashCode(link); }
}

function hashCode(value) {
	let hash = 0;
	for (let i = 0; i < value.length; i++) hash = ((hash << 5) - hash) + value.charCodeAt(i) | 0;
	return Math.abs(hash).toString(16).slice(0, 8);
}

function providerKey(value, index) {
	const clean = String(value || '').trim().replace(/[^\w.-]+/g, '_').replace(/^\.+|\.+$/g, '').slice(0, 42);
	return clean || 'provider_' + (index + 1);
}

function uniqueName(value, fallback, used) {
	const base = String(value || '').trim() || fallback;
	let name = base;
	let suffix = 2;
	while (used.has(name)) name = base + '-' + suffix++;
	used.add(name);
	return name;
}

function normalizeInput(parsed) {
	const usedNames = new Set();
	const nodes = parsed.nodes.map((item, index) => ({ ...item, name: uniqueName(item.name, 'Node-' + (index + 1), usedNames) }));
	const seenProviders = new Set();
	const providers = parsed.providers.filter(item => {
		const url = String(item.url || '').trim();
		if (!url || seenProviders.has(url)) return false;
		seenProviders.add(url);
		return true;
	});
	return { nodes, providers };
}

function decodeBase64(value) {
	const normalized = String(value || '').replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
	const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
	return new TextDecoder().decode(Uint8Array.from(atob(padded), character => character.charCodeAt(0)));
}

function queryParams(url) {
	return Object.fromEntries(url.searchParams.entries());
}

function linkToProxy(link, name) {
	const rawType = link.split('://')[0].toLowerCase();
	const type = rawType === 'hy2' ? 'hysteria2' : rawType === 'socks' ? 'socks5' : rawType === 'wg' ? 'wireguard' : rawType;
	let output = '  - name: ' + scalar(name) + '\n    type: ' + type + '\n';
	try {
		if (type === 'vmess') {
			const data = JSON.parse(decodeBase64(link.slice(8)));
			output += '    server: ' + scalar(data.add || data.host) + '\n    port: ' + (data.port || 443) + '\n    uuid: ' + scalar(data.id) + '\n    alterId: ' + (data.aid || 0) + '\n    cipher: ' + scalar(data.scy || 'auto') + '\n';
			if (data.tls === 'tls' || data.tls === true) output += '    tls: true\n';
			if (data.sni || data.host) output += '    servername: ' + scalar(data.sni || data.host) + '\n';
			if (data.net === 'ws') output += '    network: ws\n    ws-opts:\n      path: ' + scalar(data.path || '/') + '\n' + (data.host ? '      headers:\n        Host: ' + scalar(data.host) + '\n' : '');
			if (data.net === 'grpc') output += '    network: grpc\n    grpc-opts:\n      grpc-service-name: ' + scalar(data.path || '') + '\n';
			return output;
		}
		let u;
		const ssBody = type === 'ss' ? link.slice(5).split('#')[0] : '';
		if (type === 'ss' && !ssBody.includes('@') && !ssBody.includes(':')) u = new URL('ss://' + decodeBase64(ssBody));
		else u = new URL(link);
		output += '    server: ' + scalar(u.hostname) + '\n    port: ' + (u.port || 443) + '\n';
		const params = queryParams(u);
		if (type === 'vless') {
			output += '    uuid: ' + scalar(decodeURIComponent(u.username)) + '\n    cipher: auto\n';
			if (params.flow) output += '    flow: ' + scalar(params.flow) + '\n';
		} else if (type === 'trojan') output += '    password: ' + scalar(decodeURIComponent(u.username)) + '\n';
		else if (type === 'anytls') output += '    password: ' + scalar(decodeURIComponent(u.username || u.password || '')) + '\n';
		else if (type === 'socks5') {
			if (u.username) output += '    username: ' + scalar(decodeURIComponent(u.username)) + '\n';
			if (u.password) output += '    password: ' + scalar(decodeURIComponent(u.password)) + '\n';
		}
		else if (type === 'ss') {
			const auth = decodeURIComponent(u.username || '');
			const separator = auth.indexOf(':');
			const cipher = separator >= 0 ? auth.slice(0, separator) : auth;
			const password = separator >= 0 ? auth.slice(separator + 1) : decodeURIComponent(u.password || '');
			output += '    cipher: ' + scalar(cipher || 'aes-128-gcm') + '\n    password: ' + scalar(password) + '\n';
		}
		if (type === 'hysteria2') {
			const password = decodeURIComponent(u.username || u.password || '');
			if (password) output += '    password: ' + scalar(password) + '\n';
			if (params.obfs) output += '    obfs: ' + scalar(params.obfs) + '\n';
			if (params['obfs-password']) output += '    obfs-password: ' + scalar(params['obfs-password']) + '\n';
		}
		if (type === 'tuic') {
			output += '    uuid: ' + scalar(decodeURIComponent(u.username)) + '\n    password: ' + scalar(decodeURIComponent(u.password || '')) + '\n';
			if (params['congestion-controller']) output += '    congestion-controller: ' + scalar(params['congestion-controller']) + '\n';
			if (params['udp-relay-mode']) output += '    udp-relay-mode: ' + scalar(params['udp-relay-mode']) + '\n';
		}
		if (params.security === 'tls' || params.security === 'reality') output += '    tls: true\n';
		if (params.sni) output += '    servername: ' + scalar(params.sni) + '\n';
		if (params.fp) output += '    client-fingerprint: ' + scalar(params.fp) + '\n';
		if (params.security === 'reality' && (params.pbk || params.sid)) output += '    reality-opts:\n      public-key: ' + scalar(params.pbk || '') + '\n      short-id: ' + scalar(params.sid || '') + '\n';
		if (params.type === 'ws') output += '    network: ws\n    ws-opts:\n      path: ' + scalar(params.path || '/') + '\n';
		if (params.type === 'grpc') output += '    network: grpc\n    grpc-opts:\n      grpc-service-name: ' + scalar(params.serviceName || '') + '\n';
	} catch (error) { output += '    # parse error: ' + error.message + '\n'; }
	return output;
}

function jsonProxy(node, name) {
	const copy = { ...node, name: name || node.name || 'JSON Node' };
	const title = '  - name: ' + scalar(copy.name) + '\n';
	delete copy.name;
	return title + objectToYAML(copy, 4);
}

function extractYAMLSection(config, name) {
	const lines = String(config || '').replace(/\r\n/g, '\n').split('\n');
	const header = name + ':';
	const start = lines.findIndex(line => line.startsWith(header));
	if (start < 0) return '';
	const inline = stripYAMLComment(lines[start].slice(header.length).trim());
	if (inline && !(name === 'rules' && inline === '[]')) return inline;
	const body = [];
	for (let index = start + 1; index < lines.length; index++) {
		const line = lines[index];
		if (/^[A-Za-z_][\w.-]*\s*:/.test(line)) break;
		body.push(line);
	}
	while (body.length && !body[body.length - 1].trim()) body.pop();
	if (inline && !body.some(line => /^\s*#\s*\[disabled\]/i.test(line))) return inline;
	return body.join('\n');
}

function staticTemplateConfig(template) {
	const ignored = new Set(['proxies', 'proxy-providers', 'proxy-groups', 'rule-providers', 'rules']);
	const lines = String(template || '').replace(/\r\n/g, '\n').split('\n');
	const kept = [];
	let include = true;
	for (const line of lines) {
		const match = line.match(/^([A-Za-z_][\w.-]*)\s*:/);
		if (match) include = !ignored.has(match[1]);
		if (include) kept.push(line);
	}
	while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
	const output = kept.join('\n').trim();
	return output || [
		'mixed-port: 7890',
		'allow-lan: false',
		'mode: rule',
		'log-level: info',
		'ipv6: false',
		'unified-delay: true',
		'tcp-concurrent: true',
		'find-process-mode: strict',
		'global-client-fingerprint: chrome',
		'external-controller: 127.0.0.1:9090',
		'profile:',
		'  store-selected: true',
		'  store-fake-ip: true'
	].join('\n');
}

const CLIENT_PROFILES = {
	mihomo: {
		id: 'mihomo',
		name: 'Mihomo / Clash Verge',
		shortName: 'Mihomo',
		description: '主力内核：支持全部 Mihomo / Clash Meta 规则、GEOSITE、DOMAIN-REGEX、mrs 规则集及 REJECT-DROP / PASS 动作',
		unsupportedTypes: [],
		unsupportedActions: [],
		unsupportedProviderFormats: []
	},
	clash: {
		id: 'clash',
		name: 'Clash Classic / Premium',
		shortName: 'Clash Classic',
		description: '传统 Clash 内核：不支持 GEOSITE、DOMAIN-REGEX、PROCESS-PATH、IP-ASN、NETWORK、UID、REJECT-DROP、PASS 及 mrs 规则集',
		unsupportedTypes: ['GEOSITE', 'DOMAIN-REGEX', 'PROCESS-PATH', 'IP-ASN', 'IN-PORT', 'NETWORK', 'UID', 'SUB-RULE'],
		unsupportedActions: ['REJECT-DROP', 'PASS'],
		unsupportedProviderFormats: ['mrs']
	}
};

const RULE_TYPE_SPECS = [
	{ type: 'DOMAIN-SUFFIX', category: 'domain', label: '域名后缀', valueLabel: '域名后缀', placeholder: 'example.com', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '匹配该域名及其所有子域名' },
	{ type: 'DOMAIN', category: 'domain', label: '精确域名', valueLabel: '完整域名', placeholder: 'api.example.com', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '仅匹配完全一致的主机名' },
	{ type: 'DOMAIN-KEYWORD', category: 'domain', label: '域名关键字', valueLabel: '关键字', placeholder: 'google', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '域名包含该关键字即命中' },
	{ type: 'DOMAIN-REGEX', category: 'domain', label: '域名正则', valueLabel: '正则表达式', placeholder: '^ad\\..*\\.example\\.com$', needsValue: true, supportsNoResolve: false, clients: ['mihomo'], hint: '仅 Mihomo 支持的域名正则匹配' },
	{ type: 'RULE-SET', category: 'ruleset', label: 'Rule Provider', valueLabel: '规则集名称', placeholder: 'china', needsValue: true, supportsNoResolve: true, clients: ['mihomo', 'clash'], hint: '引用下方定义的 Rule Provider（mrs 格式仅 Mihomo 支持）' },
	{ type: 'GEOSITE', category: 'ruleset', label: 'GeoSite 分组', valueLabel: 'GeoSite 标签', placeholder: 'cn / geolocation-!cn', needsValue: true, supportsNoResolve: false, clients: ['mihomo'], hint: '仅 Mihomo 支持的内置 GeoSite 数据库分类' },
	{ type: 'GEOIP', category: 'ip', label: 'GeoIP 国家/地区', valueLabel: '国家代码', placeholder: 'CN / LAN', needsValue: true, supportsNoResolve: true, clients: ['mihomo', 'clash'], hint: '按目标 IP 所属地区匹配，建议非直连域名配合 no-resolve' },
	{ type: 'IP-CIDR', category: 'ip', label: 'IPv4 网段', valueLabel: 'IPv4 CIDR', placeholder: '192.168.0.0/16', needsValue: true, supportsNoResolve: true, clients: ['mihomo', 'clash'], hint: '匹配 IPv4 地址段，格式为 x.x.x.x/掩码' },
	{ type: 'IP-CIDR6', category: 'ip', label: 'IPv6 网段', valueLabel: 'IPv6 CIDR', placeholder: 'fc00::/7', needsValue: true, supportsNoResolve: true, clients: ['mihomo', 'clash'], hint: '匹配 IPv6 地址段，格式为前缀/掩码' },
	{ type: 'IP-ASN', category: 'ip', label: 'IP ASN', valueLabel: '自治系统号', placeholder: '13335', needsValue: true, supportsNoResolve: true, clients: ['mihomo'], hint: '仅 Mihomo 支持按自治系统编号匹配' },
	{ type: 'PROCESS-NAME', category: 'process', label: '进程名称', valueLabel: '进程名', placeholder: 'curl / chrome.exe', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '按本机发起连接的进程名匹配' },
	{ type: 'PROCESS-PATH', category: 'process', label: '进程路径', valueLabel: '可执行文件路径', placeholder: '/usr/bin/curl', needsValue: true, supportsNoResolve: false, clients: ['mihomo'], hint: '仅 Mihomo 支持按完整可执行文件路径匹配' },
	{ type: 'DST-PORT', category: 'port', label: '目标端口', valueLabel: '端口或范围', placeholder: '443 / 8000-9000', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '匹配目标端口，支持单端口或范围' },
	{ type: 'SRC-PORT', category: 'port', label: '源端口', valueLabel: '端口或范围', placeholder: '7890', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '匹配本地源端口' },
	{ type: 'NETWORK', category: 'port', label: '传输协议', valueLabel: 'tcp / udp', placeholder: 'udp', needsValue: true, supportsNoResolve: false, clients: ['mihomo'], hint: '仅 Mihomo 支持按 tcp / udp 协议分流' },
	{ type: 'MATCH', category: 'fallback', label: '兜底规则 (MATCH)', valueLabel: '无需内容', placeholder: '', needsValue: false, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '必须放在规则列表末尾，命中所有未匹配的流量' }
];

/** @param {Partial<ReturnType<typeof normalizePreferences>>} [rawPreferences] */
function buildClashConfig(source, template = DEFAULT_CONFIG, rawPreferences = DEFAULT_PREFERENCES, options = {}) {
	return buildClashConfigWithReport(source, template, rawPreferences, options).config;
}

/** @param {Partial<ReturnType<typeof normalizePreferences>>} [rawPreferences] */
function buildClashConfigWithReport(source, template = DEFAULT_CONFIG, rawPreferences = DEFAULT_PREFERENCES, options = {}) {
	const targetClient = String(options?.client || 'mihomo').toLowerCase() === 'clash' ? 'clash' : 'mihomo';
	const preferences = normalizePreferences(rawPreferences);
	const activeSource = source == null ? sourcesFromConfig(template) : source;
	const input = normalizeInput(parseInput(activeSource));
	const parsed = {
		nodes: preferences.useNodes ? input.nodes : [],
		providers: preferences.useSubscriptions ? input.providers : []
	};
	const nodeNames = parsed.nodes.map(item => item.name);
	const providerNames = proxyProviderNames(parsed);
	let output = staticTemplateConfig(template) + '\n\n';
	if (parsed.nodes.length) {
		output += 'proxies:\n';
		for (const item of parsed.nodes) output += typeof item.node === 'string' ? linkToProxy(item.node, item.name) : jsonProxy(item.node, item.name);
	} else output += 'proxies: []\n';
	if (parsed.providers.length) {
		const templateProviders = Object.entries(parsedYAMLSection(template, 'proxy-providers', {}));
		output += '\nproxy-providers:\n';
		parsed.providers.forEach((item, index) => {
			const name = providerNames[index];
			const original = templateProviders.find(([key, provider]) => key === name && provider?.url === item.url)?.[1]
				|| templateProviders.find(([, provider]) => provider?.url === item.url)?.[1];
			const provider = original ? { ...original } : { type: 'http', url: item.url, path: './providers/' + name + '.yaml' };
			provider.interval = preferences.providerInterval;
			if (preferences.healthCheck) {
				provider['health-check'] = {
					...original?.['health-check'],
					enable: true,
					url: preferences.healthCheckURL,
					interval: preferences.healthCheckInterval,
					lazy: true
				};
			} else delete provider['health-check'];
			output += '  ' + scalar(name) + ':\n';
			output += objectToYAML(provider, 4);
		});
	}
	const defaultGroups = [
		{ id: 'proxy', name: 'Proxy', type: 'select', includeDirect: true, includeReject: false, excluded: [], linkedGroups: ['automatic'], url: '', interval: 0, tolerance: 0, strategy: '', lazy: true },
		{ id: 'automatic', name: 'Automatic', type: 'url-test', includeDirect: false, includeReject: false, excluded: [], linkedGroups: [], url: '', interval: 0, tolerance: 0, strategy: '', lazy: true }
	];
	let requestedGroups = preferences.groups;
	if (!requestedGroups.length) {
		requestedGroups = normalizePreferences({ groups: groupsFromConfig(template, activeSource) }).groups;
	}
	if (!requestedGroups.length) requestedGroups = defaultGroups;
	const groups = requestedGroups;
	const usedGroupNames = new Set(nodeNames);
	for (const group of groups) {
		if (usedGroupNames.has(group.name) || /[,\n]/.test(group.name)) throw new Error('代理组名称重复或无效：' + group.name);
		usedGroupNames.add(group.name);
	}
	output += '\nproxy-groups:\n' + groupYAML(groups, parsed, providerNames, preferences);
	const hasConfiguredRuleProviders = rawPreferences && typeof rawPreferences === 'object' && String(preferences.ruleProviders || '').trim();
	const hasConfiguredRules = rawPreferences && typeof rawPreferences === 'object' && String(preferences.rules || '').trim();
	const ruleProviders = hasConfiguredRuleProviders ? preferences.ruleProviders : extractYAMLSection(template, 'rule-providers');
	const providerMap = policyProviders(ruleProviders);
	for (const [name, provider] of Object.entries(providerMap)) {
		if (provider.type === 'http' && !/^https?:\/\/[^\s/]+(?:\/\S*)?$/i.test(provider.url || '')) {
			throw new Error('Rule Provider 缺少有效的 HTTP(S) URL：' + name);
		}
	}
	let rules = hasConfiguredRules ? preferences.rules : extractYAMLSection(template, 'rules');
	const primaryGroup = groups[0] ? groups[0].name : 'Proxy';
	if (!rules) rules = '  - GEOIP,LAN,DIRECT\n  - GEOIP,CN,DIRECT\n  - MATCH,' + primaryGroup;
	else if (primaryGroup !== 'Proxy' && !hasConfiguredRules && template === DEFAULT_CONFIG) rules = rules.replace(/,Proxy(\s*)$/gm, ',' + primaryGroup + '$1');
	validateRuleTargets(rules, groups, nodeNames, providerMap);
	const compiled = compileRulesForClient(rules, providerMap, parsed, targetClient);
	let activeRuleProvidersText = ruleProviders;
	if (targetClient === 'clash' && compiled.excludedProviders.size && ruleProviders) {
		const keptProviders = Object.create(null);
		for (const [k, v] of Object.entries(providerMap)) {
			if (!compiled.excludedProviders.has(k)) keptProviders[k] = v;
		}
		activeRuleProvidersText = Object.keys(keptProviders).length ? objectToYAML(keptProviders, 2).trimEnd() : '';
	}
	if (activeRuleProvidersText) output += '\nrule-providers:\n' + indentYAMLSection(activeRuleProvidersText, 2) + '\n';
	if (!compiled.stats.included) {
		output += '\nrules: []\n' + (compiled.rulesText ? indentYAMLSection(compiled.rulesText, 2) + '\n' : '');
	} else {
		output += '\nrules:\n' + indentYAMLSection(compiled.rulesText, 2) + '\n';
	}
	return { config: output, warnings: compiled.warnings, stats: compiled.stats, client: targetClient };
}

function proxyProviderNames(parsed) {
	const usedProviderNames = new Set();
	return parsed.providers.map((item, index) => {
		const base = providerKey(item.name, index);
		let name = base;
		let suffix = 2;
		while (usedProviderNames.has(name)) name = base + '_' + suffix++;
		usedProviderNames.add(name);
		return name;
	});
}

function groupYAML(groups, parsed, providerNames, preferences) {
	let output = '';
	const groupByRef = new Map();
	groups.forEach(group => { groupByRef.set(group.id, group.name); groupByRef.set(group.name, group.name); });
	groups.forEach(group => {
		const excluded = new Set(group.excluded || []);
		const groupNodes = parsed.nodes.filter(item => !excluded.has(item.sourceId));
		const groupProviders = orderGroupEntries(parsed.providers.map((item, index) => ({ id: item.sourceId, name: providerNames[index] })).filter(item => !excluded.has(item.id)), group.providerOrder);
		const linkedGroups = [...new Set((group.linkedGroups || []).map(ref => groupByRef.get(ref)).filter(name => name && name !== group.name))];
		const entries = [];
		if (group.includeDirect) entries.push({ id: 'DIRECT', name: 'DIRECT' });
		if (group.includeReject) entries.push({ id: 'REJECT', name: 'REJECT' });
		for (const name of linkedGroups) entries.push({ id: groups.find(item => item.name === name).id, name });
		for (const item of groupNodes) entries.push({ id: item.sourceId, name: item.name });
		if (!entries.length && !groupProviders.length) entries.push({ id: 'DIRECT', name: 'DIRECT' });
		const proxyEntries = orderGroupEntries(entries, group.proxyOrder);
		output += '  - name: ' + scalar(group.name) + '\n';
		output += '    type: ' + group.type + '\n';
		if (proxyEntries.length) {
			output += '    proxies:\n';
			for (const item of proxyEntries) output += '      - ' + scalar(item.name) + '\n';
		}
		if (groupProviders.length) {
			output += '    use:\n';
			for (const item of groupProviders) output += '      - ' + scalar(item.name) + '\n';
		}
		if (group.type !== 'select') {
			const groupUrl = group.url || preferences.healthCheckURL;
			const groupInterval = group.interval || preferences.healthCheckInterval;
			output += '    url: ' + scalar(groupUrl) + '\n';
			output += '    interval: ' + groupInterval + '\n';
			if (group.lazy !== undefined) output += '    lazy: ' + group.lazy + '\n';
			if (group.type === 'url-test') {
				const groupTolerance = group.tolerance ?? 80;
				output += '    tolerance: ' + groupTolerance + '\n';
			}
			if (group.type === 'load-balance') {
				const groupStrategy = group.strategy || 'consistent-hashing';
				output += '    strategy: ' + groupStrategy + '\n';
			}
		}
	});
	return output;
}

function orderGroupEntries(entries, order = []) {
	const byId = new Map(entries.map(item => [item.id, item]));
	const ordered = [];
	for (const id of order || []) {
		if (!byId.has(id)) continue;
		ordered.push(byId.get(id));
		byId.delete(id);
	}
	return ordered.concat([...byId.values()]);
}

function indentYAMLSection(value, indent) {
	const lines = normalizeYAMLText(value).split('\n');
	const margin = lines.reduce((min, line) => line.trim() && !line.trimStart().startsWith('#') ? Math.min(min, line.search(/\S/)) : min, Infinity);
	return lines.map(line => line.trim() ? ' '.repeat(indent) + line.slice(Math.min(margin, line.search(/\S/))) : '').join('\n');
}

function policyProviders(text) {
	const body = String(text || '').trim();
	if (!body) return {};
	const map = body.startsWith('{') ? parseYAMLScalar(body) : parsedYAMLSection('rule-providers:\n' + indentYAMLSection(text, 2), 'rule-providers', {});
	if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('Rule Provider 需要 YAML 映射');
	for (const [name, item] of Object.entries(map)) {
		if (!name.trim() || !item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Rule Provider 格式错误：' + name);
	}
	return map;
}

function parseRuleCommentMeta(comment) {
	const raw = String(comment || '');
	const match = raw.match(/@clients=([a-z0-9_-]+(?:\s*,\s*[a-z0-9_-]+)*)/i);
	let clients = ['mihomo', 'clash'];
	if (match) {
		const list = match[1].split(',').map(s => s.trim().toLowerCase());
		if (list.some(c => !['mihomo', 'clash'].includes(c))) throw new Error('规则客户端范围无效：' + match[1]);
		clients = Array.from(new Set(list));
	}
	const note = (match ? raw.replace(match[0], '') : raw).replace(/^\s*#\s*/, '').trim();
	if (/@clients=/i.test(note)) throw new Error('规则客户端范围缺失或重复');
	return { note, clients };
}

function buildRuleComment(rule) {
	if (!rule || rule.mode === 'comment') return '';
	const clients = Array.isArray(rule.clients) && rule.clients.length
		? Array.from(new Set(rule.clients.filter(c => c === 'mihomo' || c === 'clash')))
		: ['mihomo', 'clash'];
	const activeClients = clients.length ? clients : ['mihomo', 'clash'];
	const isAll = activeClients.includes('mihomo') && activeClients.includes('clash');
	const note = String(rule.note !== undefined ? rule.note : parseRuleCommentMeta(rule.comment).note).replace(/[\r\n]/g, ' ').trim();
	if (!note && isAll) return '';
	const parts = [];
	if (note) parts.push(note);
	if (!isAll) parts.push('@clients=' + activeClients.join(','));
	return ' # ' + parts.join(' ');
}

function quoteRuleLine(line) {
	return /\s#|:\s|["'\n\r]/.test(line) ? scalar(line) : line;
}

function domainPattern(value) {
	// Mihomo accepts leading inline flags that JavaScript expects separately.
	const flags = value.match(/^\(\?([imsU]+)\)/);
	return flags ? new RegExp(value.slice(flags[0].length), flags[1].replace(/U/g, '')) : new RegExp(value);
}

function validateRuleFormat(rule) {
	if (!rule || rule.mode === 'comment') return [];
	const issues = [];
	const type = String(rule.type || '').toUpperCase();
	const val = String(rule.value || '').trim();
	if (type !== 'MATCH' && !val) {
		issues.push({ level: 'error', message: '缺少匹配内容' });
		return issues;
	}
	if (type === 'MATCH' && val) {
		issues.push({ level: 'error', message: 'MATCH 不应包含匹配内容' });
	}
	if (['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD'].includes(type) && val.includes(',')) {
		issues.push({ level: 'error', message: '域名匹配内容不能包含逗号' });
	}
	if (type === 'DOMAIN' || type === 'DOMAIN-SUFFIX') {
		if (/^https?:\/\//i.test(val) || val.includes('/')) {
			issues.push({ level: 'error', message: '域名规则不应包含协议头或路径（请只填域名）' });
		} else if (/\s/.test(val)) {
			issues.push({ level: 'error', message: '域名不能包含空格' });
		} else if (!val.includes('.') && val !== 'localhost') {
			issues.push({ level: 'warn', message: '域名通常应包含点号（如 example.com）' });
		}
	} else if (type === 'DOMAIN-REGEX') {
		try { domainPattern(val); } catch (_) { issues.push({ level: 'error', message: '正则表达式语法无效' }); }
	} else if (type === 'IP-CIDR') {
		if (!/^(\d{1,3}\.){3}\d{1,3}\/(\d|[12]\d|3[0-2])$/.test(val)) {
			issues.push({ level: 'error', message: 'IP-CIDR 格式应为 IPv4/掩码（如 192.168.0.0/16）' });
		} else {
			const octets = val.split('/')[0].split('.').map(Number);
			if (octets.some(n => n < 0 || n > 255)) issues.push({ level: 'error', message: 'IPv4 地址段数值超出 0-255 范围' });
		}
	} else if (type === 'IP-CIDR6') {
		const prefix = val.match(/^([a-f\d:.]+)\/(\d{1,2}|1[01]\d|12[0-8])$/i);
		try {
			if (!prefix) throw new Error();
			new URL('http://[' + prefix[1] + ']/');
		} catch {
			issues.push({ level: 'error', message: 'IP-CIDR6 格式应包含冒号与 /0-128 掩码' });
		}
	} else if (type === 'IP-ASN') {
		if (!/^\d+$/.test(val)) issues.push({ level: 'error', message: 'IP-ASN 应为纯数字 ASN 编号' });
	} else if (type === 'DST-PORT' || type === 'SRC-PORT' || type === 'IN-PORT') {
		const validPort = val.split('/').every(seg => {
			const [start, end = start] = seg.split('-').map(Number);
			return /^\d{1,5}(?:-\d{1,5})?$/.test(seg.trim()) && start >= 1 && start <= end && end <= 65535;
		});
		if (!validPort) issues.push({ level: 'error', message: '端口应为 1-65535 的数字或范围（如 443 或 8000-9000）' });
	} else if (type === 'NETWORK') {
		if (!/^(tcp|udp)$/i.test(val)) issues.push({ level: 'error', message: 'NETWORK 应为 tcp 或 udp' });
	}
	const spec = RULE_TYPE_SPECS.find(s => s.type === type);
	if (rule.noResolve && spec && !spec.supportsNoResolve) {
		issues.push({ level: 'warn', message: type + ' 通常不使用 no-resolve' });
	}
	return issues;
}

function ruleCompatibilityIssues(rule, providerMap, clientId) {
	if (!rule || rule.mode === 'comment') return [];
	const profile = CLIENT_PROFILES[clientId];
	if (!profile) return [];
	const allowed = Array.isArray(rule.clients) && rule.clients.length ? rule.clients : ['mihomo', 'clash'];
	if (!allowed.includes(clientId)) return [];
	const reasons = [];
	if (profile.unsupportedTypes.includes(rule.type)) {
		reasons.push(profile.shortName + ' 不支持规则类型 ' + rule.type);
	}
	if (profile.unsupportedActions.includes(rule.target)) {
		reasons.push(profile.shortName + ' 不支持动作 ' + rule.target);
	}
	if (rule.type === 'RULE-SET' && providerMap && Object.prototype.hasOwnProperty.call(providerMap, rule.value)) {
		const prov = providerMap[rule.value];
		const fmt = String(prov && (prov.format || (prov.fields && prov.fields.format)) || '').toLowerCase();
		if (fmt && profile.unsupportedProviderFormats.includes(fmt)) {
			reasons.push(profile.shortName + ' 不支持 ' + fmt + ' 格式的 Rule Provider (' + rule.value + ')');
		}
	}
	return reasons;
}

function compileRulesForClient(rulesText, providerMap, parsed, targetClient) {
	const rows = readRules(rulesText);
	const warnings = [];
	const excludedProviders = new Set();
	// Providers are loaded independently of the rules that reference them.
	for (const [name, provider] of Object.entries(providerMap)) {
		if (CLIENT_PROFILES[targetClient].unsupportedProviderFormats.includes(String(provider.format || '').toLowerCase())) {
			excludedProviders.add(name);
		}
	}
	const stats = { total: 0, enabled: 0, disabled: 0, included: 0, omittedByClient: 0, omittedIncompatible: 0 };
	const hasCustomScopeOrDisabled = rows.some(r => (r.mode === 'form' && r.enabled === false) || (r.mode === 'form' && Array.isArray(r.clients) && (!r.clients.includes('mihomo') || !r.clients.includes('clash'))));
	if (targetClient === 'mihomo' && !hasCustomScopeOrDisabled) {
		stats.total = rows.filter(r => r.mode === 'form').length;
		stats.enabled = stats.total;
		stats.included = stats.total;
		return { rulesText: rows.length ? rulesText : '', warnings, excludedProviders, stats };
	}
	const outputLines = [];
	rows.forEach((row, index) => {
		if (row.mode === 'comment') {
			outputLines.push('  ' + row.raw);
			return;
		}
		stats.total++;
		if (row.enabled === false) {
			stats.disabled++;
			const line = row.type + ',' + (row.type === 'MATCH' ? '' : row.value + ',') + row.target + (row.noResolve ? ',no-resolve' : '');
			outputLines.push('  # [disabled] ' + quoteRuleLine(line) + buildRuleComment(row));
			return;
		}
		stats.enabled++;
		const allowed = Array.isArray(row.clients) && row.clients.length ? row.clients : ['mihomo', 'clash'];
		if (!allowed.includes(targetClient)) {
			stats.omittedByClient++;
			return;
		}
		const compatReasons = ruleCompatibilityIssues(row, providerMap, targetClient);
		if (compatReasons.length) {
			stats.omittedIncompatible++;
			warnings.push({
				rowIndex: index,
				rule: row.type + ',' + (row.value || '') + ',' + row.target,
				message: '第 ' + (index + 1) + ' 行已略过：' + compatReasons.join('；')
			});
			outputLines.push('  # [incompatible:' + targetClient + '] ' + row.type + ',' + (row.type === 'MATCH' ? '' : row.value + ',') + row.target);
			return;
		}
		stats.included++;
		const line = row.type + ',' + (row.type === 'MATCH' ? '' : row.value + ',') + row.target + (row.noResolve ? ',no-resolve' : '');
		outputLines.push('  - ' + quoteRuleLine(line) + buildRuleComment(row));
	});
	if (targetClient === 'clash' && parsed && Array.isArray(parsed.nodes)) {
		const metaProtos = new Set();
		for (const item of parsed.nodes) {
			const raw = typeof item.node === 'string' ? item.node.split('://')[0].toLowerCase() : String(item.node?.type || '').toLowerCase();
			if (['vless', 'hysteria2', 'hy2', 'tuic', 'anytls', 'wireguard', 'wg'].includes(raw)) metaProtos.add(raw);
		}
		if (metaProtos.size) {
			warnings.push({
				rowIndex: -1,
				rule: '',
				message: '节点中包含 Clash Classic 不支持的 Mihomo 协议（' + Array.from(metaProtos).join(', ') + '），建议切换为 Mihomo / Clash Verge'
			});
		}
	}
	return { rulesText: outputLines.join('\n'), warnings, excludedProviders, stats };
}

function ruleParts(text) {
	const parts = text.split(',').map(part => part.trim());
	const noResolve = parts.at(-1).toLowerCase() === 'no-resolve';
	if (noResolve) parts.pop();
	const type = parts.shift().toUpperCase();
	const target = parts.pop();
	const value = parts.join(',');
	if (!/^[A-Z][A-Z0-9_-]*$/.test(type) || !target || (type === 'MATCH' ? parts.length || noResolve : !value) || /[\r\n]/.test(text)) throw new Error('规则格式错误：' + text.slice(0, 80));
	return { type, value, target, noResolve };
}

/** @typedef {{mode:'comment', raw:string, type:string, enabled:false} | {mode:'form', type:string, value:string, target:string, noResolve:boolean, enabled:boolean, note:string, comment:string, clients:string[]}} RuleRow */
/** @returns {RuleRow[]} */
function readRules(text, paste = false) {
	const body = String(text || '').trim();
	if (!body) return [];
	const flow = body.startsWith('[');
	const lines = flow ? parseYAMLScalar(body) : String(text).split('\n');
	/** @type {RuleRow[]} */
	const rows = [];
	let margin;
	for (const line of lines) {
		if (typeof line !== 'string') throw new Error('规则必须是字符串');
		const clean = line.trim();
		if (!clean) continue;
		if (clean.startsWith('#')) {
			const disabledMatch = clean.match(/^#\s*\[disabled\]\s+(.+)$/i);
			if (disabledMatch) {
				try {
					const inner = disabledMatch[1].trim().replace(/^-\s+/, '');
					const scalarText = stripYAMLComment(inner);
					const item = parseYAMLScalar(scalarText);
					if (typeof item === 'string' && !splitYAMLPair(scalarText, true)) {
						const comment = inner.slice(scalarText.length);
						const meta = parseRuleCommentMeta(comment);
						rows.push({ ...ruleParts(item), comment, note: meta.note, clients: meta.clients, enabled: false, mode: 'form' });
						continue;
					}
				} catch (_) {}
			}
			rows.push({ mode: 'comment', raw: clean, type: '注释', enabled: false });
			continue;
		}
		const yaml = /^-\s+/.test(clean);
		if (!flow && !paste) {
			margin ??= line.search(/\S/);
			if (line.search(/\S/) !== margin) throw new Error('规则列表缩进不一致');
		}
		if (!flow && !paste && !yaml) throw new Error('规则行应以 - 开头：' + clean.slice(0, 50));
		const raw = flow ? clean : clean.replace(/^-\s+/, '');
		const scalarText = flow ? raw : stripYAMLComment(raw);
		const item = flow ? raw : parseYAMLScalar(scalarText);
		if (typeof item !== 'string' || (!flow && splitYAMLPair(scalarText, true))) throw new Error('规则格式错误：' + clean);
		const comment = raw.slice(scalarText.length);
		const meta = parseRuleCommentMeta(comment);
		rows.push({ ...ruleParts(item), comment, note: meta.note, clients: meta.clients, enabled: true, mode: 'form' });
	}
	return rows;
}

function ruleTargets(rules) {
	return new Set(readRules(rules).flatMap(rule => rule.mode === 'form' ? [rule.target] : []));
}

function validateRuleTargets(rules, groups, nodeNames, providers) {
	const validTargets = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL', ...groups.map(group => group.name), ...nodeNames]);
	for (const [index, rule] of readRules(rules).entries()) {
		if (rule.mode === 'comment' || rule.enabled === false) continue;
		const error = validateRuleFormat(rule).find(issue => issue.level === 'error');
		if (error) throw new Error('第 ' + (index + 1) + ' 行 ' + rule.type + '：' + error.message);
		if (!validTargets.has(rule.target)) throw new Error('规则引用了不存在的代理组或节点：' + rule.target);
		if (rule.type === 'RULE-SET' && !Object.hasOwn(providers, rule.value)) throw new Error('规则引用了不存在的 Rule Provider：' + rule.value);
	}
}

function groupsFromConfig(config, source) {
	const definitions = parsedYAMLSection(config, 'proxy-groups', []);
	if (!Array.isArray(definitions)) throw new Error('proxy-groups 必须是代理组列表');
	const parsed = normalizeInput(parseInput(source));
	const nodeMap = new Map(parsed.nodes.map(item => [item.name, item.sourceId]));
	const providerNames = new Map(proxyProviderNames(parsed).map((name,i) => [name, parsed.providers[i].sourceId]));
	const groupNames = new Set(definitions.map(group => group.name).filter(Boolean));
	return definitions.map((definition, index) => {
		const name = definition.name || 'Proxy Group ' + (index + 1);
		const proxyEntries = Array.isArray(definition.proxies) ? definition.proxies : [];
		const use = Array.isArray(definition.use) ? definition.use : [];
		const linkedGroups = proxyEntries.filter(item => groupNames.has(item));
		const allowed = new Set([...proxyEntries.filter(item => !groupNames.has(item)).map(item => nodeMap.get(item)).filter(Boolean), ...use.map(item => providerNames.get(item)).filter(Boolean)]);
		const allSourceIds = [...parsed.nodes.map(item => item.sourceId), ...parsed.providers.map(item => item.sourceId)];
		return {
			id: 'imported-' + hashCode(name + ':' + index), name, type: definition.type || 'select',
			includeDirect: proxyEntries.includes('DIRECT'), includeReject: proxyEntries.includes('REJECT'),
			excluded: allSourceIds.filter(id => !allowed.has(id)), linkedGroups,
			proxyOrder: proxyEntries.map(item => nodeMap.get(item) || item),
			providerOrder: use.map(item => providerNames.get(item)).filter(Boolean),
			url: definition.url || '', interval: Number(definition.interval) || 0,
			tolerance: definition.tolerance ?? null, strategy: definition.strategy || '', lazy: definition.lazy
		};
	}).filter(group => group.name);
}

function panelHTMLV2(data) {
	const { name, hasKV, sources, template, config, configError, preferences, subscriptionURL, guestURL, canWrite } = data;
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHTML(name)} · Mihomo Hub</title>
<style>
:root {
  --bg: #070a12;
  --bg-card: rgba(15, 23, 42, 0.72);
  --bg-card-hover: rgba(24, 36, 62, 0.85);
  --bg-input: #0b1120;
  --border: rgba(255, 255, 255, 0.08);
  --border-hover: rgba(255, 255, 255, 0.16);
  --border-focus: #06b6d4;
  --text: #f8fafc;
  --text-muted: #94a3b8;
  --text-dim: #64748b;
  --cyan: #06b6d4;
  --cyan-glow: rgba(6, 182, 212, 0.28);
  --teal: #14b8a6;
  --emerald: #10b981;
  --blue: #3b82f6;
  --indigo: #6366f1;
  --purple: #a855f7;
  --amber: #f59e0b;
  --rose: #f43f5e;
  --shadow: 0 12px 35px -8px rgba(0, 0, 0, 0.5);
  --shadow-lg: 0 25px 50px -12px rgba(0, 0, 0, 0.6);
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;
  --radius-xl: 20px;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html { scroll-behavior: smooth; }
body {
  min-height: 100vh;
  background: radial-gradient(circle at 15% -5%, rgba(6, 182, 212, 0.12), transparent 42%),
              radial-gradient(circle at 85% 12%, rgba(99, 102, 241, 0.10), transparent 40%),
              radial-gradient(circle at 50% 100%, rgba(16, 185, 129, 0.06), transparent 50%),
              var(--bg);
  color: var(--text);
  font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
button, input, select, textarea { font: inherit; }
button { cursor: pointer; border: none; outline: none; background: transparent; }
input, select, textarea { outline: none; }
code, pre, .mono { font-family: "JetBrains Mono", "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace; }

/* Header */
.app-header {
  position: sticky;
  top: 0;
  z-index: 30;
  height: 64px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 0 24px;
  background: rgba(7, 10, 18, 0.82);
  border-bottom: 1px solid var(--border);
  backdrop-filter: blur(20px);
}
.brand-group {
  display: flex;
  align-items: center;
  gap: 12px;
  text-decoration: none;
}
.brand-icon {
  width: 38px;
  height: 38px;
  border-radius: 11px;
  background: linear-gradient(135deg, rgba(6, 182, 212, 0.25), rgba(99, 102, 241, 0.2));
  border: 1px solid rgba(6, 182, 212, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 0 15px var(--cyan-glow);
  color: var(--cyan);
}
.brand-title {
  font-weight: 750;
  font-size: 15px;
  letter-spacing: -0.01em;
  color: #fff;
  display: flex;
  align-items: center;
  gap: 8px;
}
.brand-sub {
  font-size: 11px;
  color: var(--text-dim);
  font-weight: 500;
  letter-spacing: 0.05em;
}

/* Badges */
.badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid transparent;
}
.badge-teal { background: rgba(20, 184, 166, 0.15); color: #2dd4bf; border-color: rgba(20, 184, 166, 0.3); }
.badge-amber { background: rgba(245, 158, 11, 0.15); color: #fbbf24; border-color: rgba(245, 158, 11, 0.3); }
.badge-blue { background: rgba(59, 130, 246, 0.15); color: #60a5fa; border-color: rgba(59, 130, 246, 0.3); }
.badge-slate { background: rgba(148, 163, 184, 0.15); color: #cbd5e1; border-color: rgba(148, 163, 184, 0.25); }
.dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.pulse-dot { width: 6px; height: 6px; border-radius: 50%; background: #2dd4bf; box-shadow: 0 0 8px #2dd4bf; }

/* Navigation */
.nav-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  background: rgba(15, 23, 42, 0.65);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 4px;
}
.nav-tab {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 14px;
  border-radius: 8px;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
  transition: all 0.18s ease;
}
.nav-tab:hover { color: #fff; background: rgba(255, 255, 255, 0.05); }
.nav-tab.active {
  background: linear-gradient(135deg, rgba(6, 182, 212, 0.18), rgba(99, 102, 241, 0.15));
  border: 1px solid rgba(6, 182, 212, 0.35);
  color: #fff;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.2);
}
.nav-tab.active svg { color: var(--cyan); }
.nav-count {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}
.nav-tab.active .nav-count {
  background: var(--cyan);
  color: #041417;
}

/* Header Actions */
.header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.save-pill {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-dim);
  padding: 0 4px;
}
.save-pill.dirty { color: var(--amber); }
.save-pill.dirty .save-dot { background: var(--amber); box-shadow: 0 0 8px var(--amber); animation: pulse 1.5s infinite; }
.save-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--emerald); }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 36px;
  padding: 0 14px;
  border-radius: 9px;
  font-size: 13px;
  font-weight: 600;
  border: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.04);
  color: var(--text);
  transition: all 0.18s ease;
  white-space: nowrap;
}
.btn:hover {
  background: rgba(255, 255, 255, 0.09);
  border-color: var(--border-hover);
  color: #fff;
  transform: translateY(-1px);
}
.btn:active { transform: translateY(0); }
.btn:disabled { opacity: 0.5; pointer-events: none; }
.btn-primary {
  background: linear-gradient(135deg, #06b6d4, #10b981);
  border-color: rgba(6, 182, 212, 0.5);
  color: #021a16;
  font-weight: 700;
  box-shadow: 0 4px 18px rgba(6, 182, 212, 0.28);
}
.btn-primary:hover {
  background: linear-gradient(135deg, #22d3ee, #34d399);
  color: #011411;
  box-shadow: 0 6px 24px rgba(6, 182, 212, 0.42);
}
.btn-verge {
  background: linear-gradient(135deg, rgba(99, 102, 241, 0.2), rgba(168, 85, 247, 0.2));
  border-color: rgba(99, 102, 241, 0.4);
  color: #c7d2fe;
}
.btn-verge:hover {
  background: linear-gradient(135deg, rgba(99, 102, 241, 0.35), rgba(168, 85, 247, 0.35));
  color: #fff;
  border-color: rgba(99, 102, 241, 0.6);
}
.btn-danger {
  background: rgba(244, 63, 94, 0.12);
  border-color: rgba(244, 63, 94, 0.3);
  color: #fb7185;
}
.btn-danger:hover {
  background: rgba(244, 63, 94, 0.22);
  border-color: rgba(244, 63, 94, 0.5);
  color: #fff;
}
.btn-sm {
  height: 29px;
  padding: 0 10px;
  border-radius: 7px;
  font-size: 12px;
  gap: 5px;
}
.btn-icon {
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: 8px;
}
.kbd-hint {
  font-size: 10px;
  font-weight: 700;
  padding: 2px 5px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.25);
  color: rgba(255, 255, 255, 0.7);
  letter-spacing: 0.05em;
  margin-left: 2px;
}

/* Layout */
.container {
  max-width: 1360px;
  margin: 0 auto;
  padding: 28px 24px 60px;
}
.view-page { display: none; }
.view-page.active {
  display: block;
  animation: fadeIn 0.22s cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes fadeIn { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }

/* Cards & Panels */
.card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow);
  backdrop-filter: blur(16px);
  overflow: hidden;
}
.card-header {
  padding: 18px 22px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.card-header h2, .card-header h3 {
  font-size: 16px;
  font-weight: 700;
  color: #fff;
  display: flex;
  align-items: center;
  gap: 9px;
}
.card-header p {
  font-size: 12px;
  color: var(--text-dim);
  margin-top: 2px;
}
.card-body { padding: 22px; }

/* Hero Subscription Card */
.hero-sub-card {
  position: relative;
  background: linear-gradient(135deg, rgba(17, 24, 39, 0.95), rgba(15, 23, 42, 0.85) 60%, rgba(6, 44, 46, 0.6));
  border: 1px solid rgba(6, 182, 212, 0.25);
  border-radius: var(--radius-xl);
  padding: 26px 28px;
  box-shadow: 0 16px 45px -10px rgba(0, 0, 0, 0.5), inset 0 0 30px rgba(6, 182, 212, 0.05);
  margin-bottom: 22px;
}
.hero-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 20px;
}
.hero-title h1 {
  font-size: 24px;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: #fff;
  display: flex;
  align-items: center;
  gap: 10px;
}
.hero-title p {
  color: var(--text-muted);
  font-size: 13px;
  margin-top: 5px;
  max-width: 680px;
}
.hero-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(6, 182, 212, 0.12);
  border: 1px solid rgba(6, 182, 212, 0.3);
  color: var(--cyan);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
}
.sub-box {
  background: rgba(7, 11, 20, 0.7);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px 18px;
  margin-top: 12px;
}
.sub-box-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 9px;
}
.sub-box-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  gap: 6px;
}
.sub-url-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.sub-url-input {
  flex: 1;
  height: 38px;
  padding: 0 12px;
  background: rgba(0, 0, 0, 0.3);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: #38bdf8;
  font-size: 12px;
  font-family: inherit;
}
.sub-quick-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

/* Metrics Grid */
.metrics-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 16px;
  margin-bottom: 22px;
}
.metric-card {
  padding: 18px 20px;
  border-radius: var(--radius-lg);
  background: var(--bg-card);
  border: 1px solid var(--border);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  transition: all 0.2s ease;
}
.metric-card:hover {
  border-color: var(--border-hover);
  transform: translateY(-2px);
}
.metric-info h4 {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-dim);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.metric-info .metric-num {
  font-size: 28px;
  font-weight: 800;
  color: #fff;
  line-height: 1.2;
  margin: 6px 0 2px;
  letter-spacing: -0.03em;
}
.metric-info p {
  font-size: 11px;
  color: var(--text-muted);
}
.metric-icon-wrap {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* Two-column layout */
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 20px;
}

/* Pipeline Flow */
.pipeline-flow {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.pipeline-step {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 16px;
  border-radius: 11px;
  background: rgba(11, 16, 28, 0.6);
  border: 1px solid var(--border);
}
.step-num {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: rgba(6, 182, 212, 0.15);
  color: var(--cyan);
  font-weight: 800;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.step-content { flex: 1; }
.step-content b { font-size: 13px; color: #fff; display: block; }
.step-content small { font-size: 11px; color: var(--text-dim); }
.step-tag {
  font-size: 10px;
  font-weight: 700;
  color: var(--text-dim);
  padding: 2px 7px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.05);
}

/* Sources Tab Toolbar */
.sources-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  margin-bottom: 16px;
}
.filter-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.filter-pill {
  padding: 5px 12px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.7);
  border: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 600;
  transition: all 0.16s ease;
}
.filter-pill:hover {
  color: #fff;
  border-color: var(--border-hover);
}
.filter-pill.active {
  background: var(--cyan);
  border-color: var(--cyan);
  color: #021a16;
  font-weight: 700;
  box-shadow: 0 2px 10px rgba(6, 182, 212, 0.25);
}
.search-input-wrap {
  position: relative;
  min-width: 260px;
}
.search-input-wrap svg {
  position: absolute;
  left: 12px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--text-dim);
  pointer-events: none;
}
.search-input {
  width: 100%;
  height: 36px;
  padding: 0 12px 0 34px;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: 9px;
  color: #fff;
  font-size: 12px;
  transition: all 0.18s ease;
}
.search-input:focus {
  border-color: var(--border-focus);
  box-shadow: 0 0 0 3px rgba(6, 182, 212, 0.12);
}

/* Batch Action Bar */
.batch-bar {
  display: none;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 18px;
  background: linear-gradient(135deg, rgba(6, 182, 212, 0.12), rgba(99, 102, 241, 0.12));
  border: 1px solid rgba(6, 182, 212, 0.3);
  border-radius: var(--radius-md);
  margin-bottom: 14px;
  animation: fadeIn 0.18s ease;
}
.batch-bar.show { display: flex; }
.batch-info {
  font-size: 13px;
  font-weight: 600;
  color: #fff;
  display: flex;
  align-items: center;
  gap: 8px;
}

/* Source Row / Cards */
.source-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.source-row {
  display: grid;
  grid-template-columns: 28px 76px minmax(160px, 0.8fr) minmax(200px, 1.4fr) 110px;
  align-items: center;
  gap: 14px;
  padding: 11px 16px;
  background: rgba(13, 19, 33, 0.7);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  transition: all 0.16s ease;
}
.source-row:hover {
  background: rgba(18, 27, 48, 0.85);
  border-color: var(--border-hover);
  transform: translateY(-1px);
}
.source-check {
  width: 16px;
  height: 16px;
  accent-color: var(--cyan);
  cursor: pointer;
}
.source-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.tag-sub { background: rgba(6, 182, 212, 0.15); color: #22d3ee; border: 1px solid rgba(6, 182, 212, 0.3); }
.tag-vless { background: rgba(99, 102, 241, 0.15); color: #818cf8; border: 1px solid rgba(99, 102, 241, 0.3); }
.tag-vmess { background: rgba(168, 85, 247, 0.15); color: #c084fc; border: 1px solid rgba(168, 85, 247, 0.3); }
.tag-trojan { background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3); }
.tag-ss { background: rgba(59, 130, 246, 0.15); color: #60a5fa; border: 1px solid rgba(59, 130, 246, 0.3); }
.tag-hy2, .tag-hysteria2 { background: rgba(16, 185, 129, 0.15); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.3); }
.tag-tuic { background: rgba(244, 63, 94, 0.15); color: #fb7185; border: 1px solid rgba(244, 63, 94, 0.3); }
.tag-json { background: rgba(14, 165, 233, 0.15); color: #38bdf8; border: 1px solid rgba(14, 165, 233, 0.3); }

.source-title-col { min-width: 0; }
.source-title-col b {
  display: block;
  font-size: 13px;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.source-title-col small {
  font-size: 11px;
  color: var(--text-dim);
}
.source-link-col {
  min-width: 0;
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 4px 8px;
  background: rgba(0, 0, 0, 0.25);
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.04);
}
.source-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
}

/* Empty State */
.empty-box {
  padding: 60px 20px;
  text-align: center;
  border: 1px dashed var(--border);
  border-radius: var(--radius-lg);
  color: var(--text-dim);
}
.empty-box svg { color: var(--text-dim); margin-bottom: 12px; }
.empty-box h4 { font-size: 16px; color: var(--text-muted); margin-bottom: 6px; }
.empty-box p { font-size: 12px; margin-bottom: 16px; }

/* Strategy Cards */
.strategy-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  margin-bottom: 22px;
}
.toggle-card {
  position: relative;
  padding: 20px 22px;
  background: rgba(13, 19, 33, 0.7);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  cursor: pointer;
  transition: all 0.2s ease;
}
.toggle-card:hover { border-color: var(--border-hover); }
.toggle-card.enabled {
  background: linear-gradient(135deg, rgba(6, 182, 212, 0.12), rgba(16, 185, 129, 0.06));
  border-color: rgba(6, 182, 212, 0.4);
  box-shadow: 0 4px 20px rgba(6, 182, 212, 0.1);
}
.toggle-card input[type="checkbox"] { position: absolute; opacity: 0; }
.toggle-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}
.toggle-switch {
  width: 42px;
  height: 24px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  position: relative;
  transition: all 0.2s ease;
}
.toggle-switch:after {
  content: "";
  position: absolute;
  left: 3px;
  top: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #cbd5e1;
  transition: all 0.2s ease;
}
.toggle-card.enabled .toggle-switch {
  background: var(--cyan);
}
.toggle-card.enabled .toggle-switch:after {
  left: 21px;
  background: #021a16;
}
.toggle-card h3 { font-size: 15px; color: #fff; margin-bottom: 4px; }
.toggle-card p { font-size: 12px; color: var(--text-muted); line-height: 1.45; }

/* Field Grids */
.fields-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 16px;
}
.form-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.form-field label {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-muted);
}
.form-field input, .form-field select {
  height: 38px;
  padding: 0 12px;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: #fff;
  font-size: 13px;
}
.form-field input:focus, .form-field select:focus {
  border-color: var(--border-focus);
  box-shadow: 0 0 0 3px rgba(6, 182, 212, 0.12);
}
.form-field small { font-size: 11px; color: var(--text-dim); }

/* Proxy Groups Manager */
.drag-handle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 46px;
  height: 26px;
  color: var(--text-dim);
  cursor: grab;
  user-select: none;
  font-size: 15px;
}
.drag-handle:active { cursor: grabbing; }
.drag-over { border-color: var(--cyan) !important; box-shadow: 0 0 0 2px rgba(6, 182, 212, .16); }
#policies { margin-bottom:20px; padding:18px; font-size:13px; color:var(--text-muted); }
[hidden] { display:none!important }
.policy-tools,.policy-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px }
#policies button:not(.btn),#policies select,#policies input:not([type=checkbox]) { border:1px solid var(--border); background:var(--bg-input); border-radius:7px; padding:5px 9px; min-width:0; color:var(--text); font:inherit; height:34px }
#policies button:not(.btn) { color:var(--text-muted); cursor:pointer; transition:all .15s ease }
#policies button:disabled { opacity:.42; cursor:default }
#policies button:not(:disabled):hover,#policies button[aria-pressed=true],#policies button[aria-expanded=true] { color:var(--cyan); background:rgba(6,182,212,.12); border-color:var(--cyan) }
#policies button.policy-delete {color:var(--rose)}
#policies button.policy-delete:not(:disabled):hover {color:#fff; background:rgba(244,63,94,.22); border-color:var(--rose)}
#policies b { color:var(--teal) }
#policies input:focus,#policies select:focus { outline:1px solid var(--cyan); border-color:var(--cyan) }
#policyQuery { flex:1 1 220px }
#policySummary { font-size:12px; color:var(--text-muted); white-space:nowrap }
#policyScroll { overflow:auto; max-height:62vh; overscroll-behavior:contain; overflow-anchor:none; border:1px solid var(--border); border-radius:10px; background:rgba(7,10,18,0.45) }
#policies table { width:100%; border-spacing:0; font-size:13px }
#policies th { position:sticky; top:0; z-index:2; text-align:left; background:#141e30; font-weight:600; font-size:12px; color:var(--text-muted); border-bottom:1px solid var(--border-hover) }
#policies :is(th,td) { padding:8px 8px; border-bottom:1px solid var(--border); vertical-align:middle }
#policies td.col-main { width:100% }
#policies tr:hover,#policies tr:has(td:first-child input:checked) { background:rgba(6,182,212,.06) }
#policies tr.drag-over { background:var(--cyan-glow) }
#policies tr.rule-row-disabled { opacity:0.62; background:rgba(15,23,42,0.4) }
#policies tr.rule-row-hit { background:rgba(16,185,129,0.12); box-shadow:inset 3px 0 0 var(--emerald) }
.policy-fields { display:grid; grid-template-columns: minmax(136px,0.9fr) minmax(180px,2.1fr) minmax(120px,1fr); align-items:center; gap:6px }
.policy-comment { grid-column:1/-1; overflow-wrap:anywhere; font-size:12px; color:var(--text-dim); font-style:italic }
.policy-actions,.drag-handle { flex-wrap:nowrap; white-space:nowrap; margin:0; gap:4px }
.policy-warning { display:block; color:var(--amber); font-size:11px; margin-top:4px }
.policy-warning.is-error { color:#fb7185 }
.rule-meta-strip { display:flex; align-items:center; flex-wrap:wrap; gap:6px; margin-top:5px }
.rule-chip { display:inline-flex; align-items:center; gap:4px; padding:1px 7px; border-radius:999px; font-size:11px; font-weight:600; border:1px solid var(--border); background:rgba(255,255,255,0.04); color:var(--text-muted) }
.rule-chip.chip-cyan { background:rgba(6,182,212,0.12); border-color:rgba(6,182,212,0.3); color:#67e8f9 }
.rule-chip.chip-indigo { background:rgba(99,102,241,0.14); border-color:rgba(99,102,241,0.35); color:#a5b4fc }
.rule-chip.chip-amber { background:rgba(245,158,11,0.14); border-color:rgba(245,158,11,0.35); color:#fcd34d }
.rule-chip.chip-emerald { background:rgba(16,185,129,0.14); border-color:rgba(16,185,129,0.35); color:#6ee7b7 }
.rule-chip.chip-rose { background:rgba(244,63,94,0.14); border-color:rgba(244,63,94,0.35); color:#fda4af }
.rule-chip.chip-slate { background:rgba(148,163,184,0.12); border-color:rgba(148,163,184,0.25); color:#cbd5e1 }
.rule-toggle { position:relative; display:inline-flex; align-items:center; cursor:pointer }
.rule-toggle input { position:absolute; opacity:0; width:0; height:0 }
.rule-toggle-track { width:34px; height:20px; border-radius:999px; background:rgba(148,163,184,0.25); border:1px solid var(--border); position:relative; transition:all .18s ease }
.rule-toggle-track:after { content:""; position:absolute; top:2px; left:2px; width:14px; height:14px; border-radius:50%; background:#cbd5e1; transition:all .18s ease }
.rule-toggle input:checked + .rule-toggle-track { background:rgba(16,185,129,0.35); border-color:var(--emerald) }
.rule-toggle input:checked + .rule-toggle-track:after { left:16px; background:#34d399 }
.rule-toggle input:focus-visible + .rule-toggle-track { outline:2px solid var(--cyan); outline-offset:2px }
.rule-header-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; padding-bottom:14px; margin-bottom:14px; border-bottom:1px solid var(--border) }
.rule-tabs-left { display:flex; align-items:center; gap:8px; flex-wrap:wrap }
.rule-stats-bar { display:flex; align-items:center; flex-wrap:wrap; gap:8px }
.stat-pill { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:999px; background:rgba(255,255,255,0.04); border:1px solid var(--border); font-size:12px; color:var(--text-muted) }
.stat-pill.clickable { cursor:pointer }
.stat-pill.clickable:hover { border-color:var(--cyan); color:#fff }
.stat-pill.has-warn { background:rgba(245,158,11,0.12); border-color:rgba(245,158,11,0.35); color:#fcd34d }
.rule-client-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; padding:10px 14px; margin-bottom:12px; border-radius:10px; background:rgba(11,17,32,0.75); border:1px solid var(--border) }
.rule-notice-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; padding:9px 13px; margin-bottom:10px; border-radius:9px; font-size:12px; border:1px solid var(--border); background:rgba(15,23,42,0.7) }
.rule-notice-bar.warn { background:rgba(245,158,11,0.1); border-color:rgba(245,158,11,0.35); color:#fde68a }
.rule-notice-bar.info { background:rgba(6,182,212,0.08); border-color:rgba(6,182,212,0.28); color:#bae6fd }
.rule-notice-bar.error { background:rgba(244,63,94,0.1); border-color:rgba(244,63,94,0.35); color:#fecdd3 }
.rule-notice-bar.success { background:rgba(16,185,129,0.1); border-color:rgba(16,185,129,0.35); color:#a7f3d0 }
.rule-tester-bar { display:flex; align-items:center; flex-wrap:wrap; gap:8px; padding:10px 14px; margin-bottom:12px; border-radius:10px; background:rgba(6,182,212,0.06); border:1px solid rgba(6,182,212,0.24) }
.rule-tester-result { font-size:12px; color:#e2e8f0; flex:1 1 100%; margin-top:4px }
.rule-filter-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px }
.rule-filter-row > select { max-width:210px }
.policy-batch-bar { display:flex; align-items:center; flex-wrap:wrap; gap:8px; padding:10px 14px; margin-bottom:10px; border-radius:10px; background:linear-gradient(135deg, rgba(6,182,212,0.13), rgba(99,102,241,0.12)); border:1px solid rgba(6,182,212,0.35) }
.batch-group { display:inline-flex; align-items:center; gap:5px; flex-wrap:wrap }
.priority-col { display:flex; flex-direction:column; align-items:flex-start; gap:2px }
.priority-sub { font-size:10px; color:var(--text-dim); padding-left:4px }
.preset-strip { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px }
.preset-btn { padding:4px 10px; border-radius:7px; border:1px solid var(--border); background:rgba(255,255,255,0.04); color:var(--text-muted); font-size:12px }
.preset-btn:hover { border-color:var(--cyan); color:#fff; background:rgba(6,182,212,0.12) }
.drawer-grid { display:grid; grid-template-columns:1fr 1fr; gap:12px }
.client-check-group { display:flex; flex-wrap:wrap; gap:10px }
.client-check-card { flex:1 1 200px; display:flex; align-items:flex-start; gap:9px; padding:10px 12px; border-radius:9px; border:1px solid var(--border); background:rgba(11,17,32,0.75); cursor:pointer }
.client-check-card:has(input:checked) { border-color:rgba(6,182,212,0.5); background:rgba(6,182,212,0.1) }
.client-check-card input { margin-top:3px; accent-color:var(--cyan) }
.yaml-preview-line { padding:8px 12px; border-radius:8px; background:#05080f; border:1px solid var(--border); color:#67e8f9; font-size:12px; overflow-x:auto; white-space:pre }
.group-manager-list { display:flex; flex-direction:column; gap:10px }
.group-row-item { background:rgba(11,16,28,0.7); border:1px solid var(--border); border-radius:12px; padding:12px 14px }
.group-row-head { display:flex; align-items:center; flex-wrap:wrap; gap:10px }
.group-row-head input, .group-row-head select { height:34px; padding:0 10px; border-radius:7px; border:1px solid var(--border); background:var(--bg-input); color:var(--text) }
#policies summary {cursor:pointer; padding:12px 0 0; color:var(--cyan)}
#policies textarea {margin:8px 0; width:100%; height:230px}
#policies #pasteInput {height:120px}
@media(max-width:960px){
  #policies {padding:10px}
  #policies table,#policies tbody {display:block}
  #policies tr {display:grid; grid-template-columns:28px 56px 44px minmax(0,1fr); align-items:center; border-bottom:1px solid var(--border); padding:4px 0}
  #policies thead {display:block; position:sticky; top:0; background:#141e30; z-index:3}
  #policies thead tr {grid-template-columns:28px 56px 44px minmax(0,1fr)}
  #policies :is(th,td) {border:0; min-width:0; padding:5px 4px}
  #policies th:last-child {display:none}
  #policies td:last-child {grid-column:1/-1; padding-top:0}
  .policy-actions {justify-content:flex-end; flex-wrap:wrap}
  .policy-fields {grid-template-columns:1fr 1fr}
  .policy-fields>:nth-child(2) {grid-row:2; grid-column:1/-1}
  #policies .policy-tabs button {padding:4px 8px; font-size:12px}
  #policySummary {margin:0}
  .drawer-grid {grid-template-columns:1fr}
  .rule-filter-row > select {max-width:none; flex:1 1 140px}
}
.group-card {
  background: rgba(11, 16, 28, 0.85);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 18px 20px;
  transition: all 0.18s ease;
}
.group-card:hover { border-color: var(--border-hover); }
.group-settings {
  margin-top: 12px;
  padding: 12px 14px;
  background: rgba(0, 0, 0, 0.25);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 8px;
}
.group-settings-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
}
.group-ref-panel {
  margin-top: 12px;
  padding: 12px 14px;
  background: rgba(0, 0, 0, 0.25);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 8px;
}
.group-ref-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 9px;
}
.group-ref-title {
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 700;
}
.group-ref-count {
  color: var(--cyan);
  font-size: 10px;
  font-weight: 700;
}
.group-ref-list {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.group-ref-option {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 30px;
  padding: 5px 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: rgba(15, 23, 42, 0.58);
  color: var(--text-muted);
  cursor: pointer;
  user-select: none;
  transition: all 0.16s ease;
}
.group-ref-option:hover {
  border-color: var(--border-hover);
  color: #fff;
}
.group-ref-option.active {
  border-color: rgba(6, 182, 212, 0.5);
  background: rgba(6, 182, 212, 0.14);
  color: #e0f2fe;
}
.group-ref-option input {
  width: 14px;
  height: 14px;
  accent-color: var(--cyan);
  cursor: pointer;
}
.group-ref-empty {
  color: var(--text-dim);
  font-size: 11px;
}
.group-setting-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.group-setting-label {
  font-size: 11px;
  color: var(--text-muted);
  font-weight: 600;
}
.group-setting-input {
  height: 32px;
  padding: 0 10px;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: 6px;
  color: #fff;
  font-size: 12px;
}
.group-setting-url { min-width: 220px; flex: 1; }
.group-setting-num { width: 90px; }
.group-setting-select { width: 160px; color: var(--cyan); }
.group-setting-toggle {
  flex-direction: row;
  align-items: center;
  gap: 6px;
  padding-bottom: 6px;
}
.group-setting-toggle input { accent-color: var(--cyan); cursor: pointer; }
.group-matrix-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin: 14px 0 10px;
  padding-top: 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.06);
}
.matrix-title {
  font-size: 12px;
  color: var(--text-muted);
  font-weight: 700;
  display: flex;
  align-items: center;
  gap: 8px;
}
.matrix-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.direct-checkbox {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
  color: var(--emerald);
  margin-right: 6px;
  cursor: pointer;
}
.direct-checkbox input { accent-color: var(--emerald); cursor: pointer; }
.reject-checkbox {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
  color: #fb7185;
  margin-right: 6px;
  cursor: pointer;
}
.reject-checkbox input { accent-color: #fb7185; cursor: pointer; }

/* Source Chips */
.source-chips-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.source-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: rgba(15, 23, 42, 0.6);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text-dim);
  font-size: 11px;
  cursor: pointer;
  user-select: none;
  transition: all 0.15s ease;
}
.source-chip:hover {
  border-color: var(--border-hover);
  color: var(--text-muted);
}
.source-chip.active {
  background: rgba(6, 182, 212, 0.15);
  border-color: rgba(6, 182, 212, 0.4);
  color: #e0f2fe;
}
.source-chip input { display: none; }
.chip-tag {
  font-size: 9px;
  font-weight: 800;
  padding: 1px 4px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.08);
}
.source-chip.active .chip-tag {
  background: var(--cyan);
  color: #021a16;
}

/* Editors Grid */
.editor-layout {
  display: grid;
  grid-template-columns: 1fr;
  min-height: 640px;
}
.code-box {
  width: 100%;
  height: 560px;
  padding: 16px 18px;
  background: #05080f;
  border: 1px solid var(--border);
  border-radius: 0 0 var(--radius-lg) var(--radius-lg);
  color: #93c5fd;
  font-size: 12px;
  line-height: 1.65;
  resize: none;
  tab-size: 2;
  white-space: pre;
}
.code-box[readonly] { color: #a5f3fc; }
.code-preview {
  margin: 0;
  overflow: auto;
  resize: none;
  color: #cbd5e1;
  cursor: text;
  user-select: text;
}
.code-preview .yaml-key { color: #67e8f9; }
.code-preview .yaml-dash { color: #94a3b8; }
.code-preview .yaml-string { color: #86efac; }
.code-preview .yaml-number { color: #fbbf24; }
.code-preview .yaml-bool { color: #c4b5fd; }
.code-preview .yaml-comment { color: #64748b; font-style: italic; }
.code-preview .yaml-url { color: #60a5fa; }

/* Modals */
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(4, 7, 13, 0.78);
  backdrop-filter: blur(8px);
  opacity: 0;
  visibility: hidden;
  transition: all 0.2s ease;
}
.modal-overlay.open { opacity: 1; visibility: visible; }
.modal-window {
  width: min(620px, 100%);
  background: #0f1626;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
  transform: scale(0.96);
  transition: all 0.2s ease;
}
.modal-overlay.open .modal-window { transform: scale(1); }
.modal-head {
  padding: 18px 24px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.modal-head h3 { font-size: 17px; font-weight: 700; color: #fff; }
.modal-body { padding: 22px 24px; }
.modal-foot {
  padding: 16px 24px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  background: rgba(0, 0, 0, 0.15);
}
.smart-import-area {
  width: 100%;
  height: 180px;
  padding: 14px;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: 10px;
  color: #fff;
  font-size: 12px;
  resize: vertical;
}
.smart-import-area:focus {
  border-color: var(--border-focus);
  box-shadow: 0 0 0 3px rgba(6, 182, 212, 0.12);
}
.stats-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  border-radius: 8px;
  background: rgba(6, 182, 212, 0.1);
  border: 1px solid rgba(6, 182, 212, 0.25);
  margin-top: 12px;
  font-size: 12px;
  color: var(--cyan);
}

/* Toast */
.config-error {
  margin-bottom: 20px;
  padding: 12px 16px;
  border-left: 3px solid var(--rose);
  background: rgba(244, 63, 94, 0.1);
  color: var(--text);
  overflow-wrap: anywhere;
}
.toast-notice {
  position: fixed;
  bottom: 24px;
  right: 24px;
  z-index: 70;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  background: #0f1c1a;
  border: 1px solid rgba(16, 185, 129, 0.4);
  color: #6ee7b7;
  border-radius: 10px;
  box-shadow: var(--shadow-lg);
  font-size: 13px;
  font-weight: 600;
  transform: translateY(12px);
  opacity: 0;
  pointer-events: none;
  transition: all 0.22s cubic-bezier(0.16, 1, 0.3, 1);
}
.toast-notice.show { transform: translateY(0); opacity: 1; }
.toast-notice.error {
  background: #251216;
  border-color: rgba(244, 63, 94, 0.4);
  color: #fda4af;
}

/* QR Code Modal Content */
.qr-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 10px 0;
}
.qr-img {
  width: 240px;
  height: 240px;
  border-radius: 14px;
  background: #fff;
  padding: 10px;
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.4);
}

/* Responsive */
@media (max-width: 1024px) {
  .metrics-grid { grid-template-columns: repeat(2, 1fr); }
  .grid-2, .strategy-grid, .editor-layout { grid-template-columns: 1fr; }
}
@media (max-width: 768px) {
  .app-header { padding: 12px 14px; height: auto; flex-direction: column; }
  .nav-tabs { width: 100%; justify-content: flex-start; overflow-x: auto; }
  .nav-tab { padding: 6px 10px; font-size: 12px; white-space: nowrap; }
  .header-actions { width: 100%; justify-content: space-between; }
  .metrics-grid { grid-template-columns: 1fr; }
  .source-row { grid-template-columns: 24px 64px 1fr auto; }
  .source-link-col { display: none; }
  .group-settings-row { flex-direction: column; }
  .group-setting-url { min-width: unset; width: 100%; }
}
select, input[data-choices] {
  min-width:0;
  padding-right:30px !important;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 14 14'%3E%3Cpath d='M3 5l4 4 4-4' stroke='%2394a3b8' stroke-width='1.7' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") !important;
  background-position:right 9px center !important;
  background-repeat:no-repeat !important;
  text-overflow:ellipsis;
  transition:border-color .15s,box-shadow .15s;
}
select { appearance:none; cursor:pointer }
select:disabled { cursor:not-allowed; opacity:.55 }
:is(select,input[data-choices]):enabled:hover { border-color:var(--border-focus) !important }
:is(select,input[data-choices]):focus { border-color:var(--cyan) !important; box-shadow:0 0 0 3px rgba(6,182,212,.14) }
select option,select optgroup { color:var(--text); background:var(--bg-input) }
.choice-menu {
  position:fixed; z-index:10000; overflow:auto; overscroll-behavior:contain;
  padding:4px; border:1px solid var(--border-hover); border-radius:10px;
  background:var(--bg-input); box-shadow:var(--shadow-lg); font-size:13px;
}
.choice-menu > div { padding:7px 10px; border-radius:6px; overflow-wrap:anywhere; color:var(--text-muted) }
.choice-menu [role=option] { color:var(--text); cursor:pointer }
.choice-menu [aria-selected=true],.choice-menu [role=option]:hover { color:#67e8f9; background:rgba(6,182,212,.15) }
@supports (appearance:base-select) {
  select,select::picker(select) { appearance:base-select }
  select::picker-icon { display:none }
  select::picker(select) {
    max-height:min(45vh,360px); max-width:calc(100vw - 16px); padding:4px;
    background:var(--bg-input); color:var(--text); border:1px solid var(--border-hover);
    border-radius:10px; box-shadow:var(--shadow-lg); overscroll-behavior:contain;
  }
  select option { padding:7px 10px; border-radius:6px; white-space:normal; overflow-wrap:anywhere }
  select option:is(:hover,:focus,:checked) { color:#67e8f9; background:#103044 }
}
</style>
</head>
<body>

<header class="app-header">
  <div class="brand-group">
    <div class="brand-icon">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
        <polyline points="2 17 12 22 22 17"></polyline>
        <polyline points="2 12 12 17 22 12"></polyline>
      </svg>
    </div>
    <div>
      <div class="brand-title">
        ${escapeHTML(name)}
        <span class="badge ${hasKV ? 'badge-teal' : 'badge-amber'}">
          <span class="${hasKV ? 'pulse-dot' : 'dot'}"></span>${hasKV ? 'KV 正常' : '未绑定 KV'}
        </span>
        <span class="badge ${canWrite ? 'badge-blue' : 'badge-slate'}">
          ${canWrite ? '管理员' : '访客'}
        </span>
      </div>
      <div class="brand-sub">DYNAMIC MIHOMO HUB</div>
    </div>
  </div>

  <nav class="nav-tabs">
    <a href="#overview" class="nav-tab" data-page="overview">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline></svg>
      <span>仪表盘</span>
    </a>
    <a href="#sources" class="nav-tab" data-page="sources">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>
      <span>来源库</span>
      <span class="nav-count" id="navSourceCount">0</span>
    </a>
    <a href="#strategy" class="nav-tab" data-page="strategy">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
      <span>生成策略</span>
    </a>
    <a href="#rules" class="nav-tab" data-page="rules">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line></svg>
      <span>规则管理</span>
      <span class="nav-count" id="navRuleCount">0</span>
    </a>
    <a href="#output" class="nav-tab" data-page="output">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>
      <span>实时配置</span>
    </a>
  </nav>

  <div class="header-actions">
    <div class="save-pill" id="saveState">
      <span class="save-dot"></span>
      <span>已同步</span>
    </div>
    <button class="btn btn-verge" onclick="importClashVerge(primaryURL)" title="一键导入到 Clash Verge / Mihomo">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
      <span>导入 Verge</span>
    </button>
    <button class="btn btn-primary" id="saveButton" onclick="saveWorkspace()" ${canWrite ? '' : 'disabled'}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>
      <span>${canWrite ? '保存工作区' : '只读访问'}</span>
      <kbd class="kbd-hint">Ctrl+S</kbd>
    </button>
  </div>
</header>

<main class="container">

  <div class="config-error" id="configErrorBanner" role="alert" ${configError ? '' : 'hidden'}>${escapeHTML(configError ? '配置生成失败：' + configError : '')}</div>

  <!-- PAGE 1: 仪表盘 OVERVIEW -->
  <section class="view-page" data-page="overview">
    <div class="hero-sub-card">
      <div class="hero-top">
        <div class="hero-title">
          <h1>
            <span>客户端订阅与快速导入</span>
            <span class="hero-badge">● 即时生成 · 零旧缓存</span>
          </h1>
          <p>把订阅源与节点视为数据资产；客户端每次请求，Worker 均按当前最新策略即时生成 Mihomo 配置。</p>
        </div>
      </div>

      <div class="sub-box">
        <div class="sub-box-head">
          <span class="sub-box-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
            主订阅地址 (推荐)
          </span>
          <span style="font-size:11px;color:var(--text-dim)">具有完整访问权限</span>
        </div>
        <div class="sub-url-row">
          <input class="sub-url-input mono" id="primaryURLInput" readonly value="${escapeHTML(subscriptionURL)}" onclick="this.select()">
          <button class="btn btn-primary btn-sm" onclick="copyText(primaryURL, this)">复制</button>
        </div>
        <div class="sub-quick-actions">
          <button class="btn btn-verge btn-sm" onclick="importClashVerge(primaryURL)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
            一键导入 Clash Verge / Mihomo
          </button>
          <button class="btn btn-sm" onclick="openQRModal(primaryURL)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"></rect><path d="M7 7h.01"></path><path d="M17 7h.01"></path><path d="M7 17h.01"></path><path d="M17 17h.01"></path></svg>
            手机扫码导入
          </button>
          <button class="btn btn-sm" onclick="downloadYAML()">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
            下载配置文件 (.yaml)
          </button>
        </div>
      </div>

      <div class="sub-box" style="margin-top:10px;">
        <div class="sub-box-head">
          <span class="sub-box-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
            访客只读订阅 (分享给他人)
          </span>
          <span style="font-size:11px;color:var(--text-dim)">只读，无管理权限</span>
        </div>
        <div class="sub-url-row">
          <input class="sub-url-input mono" readonly value="${escapeHTML(guestURL)}" onclick="this.select()">
          <button class="btn btn-sm" onclick="copyText(guestURL, this)">复制</button>
          <button class="btn btn-verge btn-sm" onclick="importClashVerge(guestURL)">导入 Verge</button>
        </div>
      </div>
    </div>

    <!-- Metrics Grid -->
    <div class="metrics-grid">
      <div class="metric-card">
        <div class="metric-info">
          <h4>远程订阅源</h4>
          <div class="metric-num" id="metricSubs">0</div>
          <p id="metricSubState">已启用拉取</p>
        </div>
        <div class="metric-icon-wrap" style="background:rgba(6,182,212,0.15);color:var(--cyan)">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 11a9 9 0 0 1 9 9"></path><path d="M4 4a16 16 0 0 1 16 16"></path><circle cx="5" cy="19" r="1"></circle></svg>
        </div>
      </div>
      <div class="metric-card">
        <div class="metric-info">
          <h4>独立节点记录</h4>
          <div class="metric-num" id="metricNodes">0</div>
          <p id="metricNodeState">已写入 proxies</p>
        </div>
        <div class="metric-icon-wrap" style="background:rgba(99,102,241,0.15);color:var(--indigo)">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
        </div>
      </div>
      <div class="metric-card">
        <div class="metric-info">
          <h4>代理路由组</h4>
          <div class="metric-num" id="metricGroups">2</div>
          <p>智能分流策略生效</p>
        </div>
        <div class="metric-icon-wrap" style="background:rgba(16,185,129,0.15);color:var(--emerald)">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>
        </div>
      </div>
      <div class="metric-card">
        <div class="metric-info">
          <h4>订阅刷新周期</h4>
          <div class="metric-num" id="metricInterval">60m</div>
          <p>Mihomo 自动测速保活</p>
        </div>
        <div class="metric-icon-wrap" style="background:rgba(245,158,11,0.15);color:var(--amber)">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>
        </div>
      </div>
    </div>

    <!-- 2 Col: Flow & Fast Nav -->
    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <div>
            <h3>数据流向与组装架构</h3>
            <p>轻量无状态架构，随开随走</p>
          </div>
        </div>
        <div class="card-body">
          <div class="pipeline-flow">
            <div class="pipeline-step">
              <span class="step-num">1</span>
              <div class="step-content">
                <b>持久化来源存储 (KV)</b>
                <small>集中收纳各家订阅与节点链接 (LINK.txt)</small>
              </div>
              <span class="step-tag">STORAGE</span>
            </div>
            <div class="pipeline-step">
              <span class="step-num">2</span>
              <div class="step-content">
                <b>策略引擎实时路由 (Policy)</b>
                <small>按策略将来源分发至对应代理组 (CONFIG.json)</small>
              </div>
              <span class="step-tag">ROUTER</span>
            </div>
            <div class="pipeline-step">
              <span class="step-num">3</span>
              <div class="step-content">
                <b>边缘即时生成 YAML (Edge Output)</b>
                <small>客户端拉取瞬间即时装配，无需定期编译任务</small>
              </div>
              <span class="step-tag">REALTIME</span>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3>常用快速入口</h3>
            <p>快速跳转工作区各模块</p>
          </div>
        </div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:10px;">
          <button class="btn" style="justify-content:space-between;padding:12px 16px;height:auto;" onclick="go('sources')">
            <div style="text-align:left;">
              <b style="color:#fff;display:block;">管理来源库</b>
              <small style="color:var(--text-dim)">添加/编辑/删除远程订阅与单节点</small>
            </div>
            <span style="color:var(--cyan)">→</span>
          </button>
          <button class="btn" style="justify-content:space-between;padding:12px 16px;height:auto;" onclick="go('strategy')">
            <div style="text-align:left;">
              <b style="color:#fff;display:block;">调整生成策略与分组</b>
              <small style="color:var(--text-dim)">管理代理组、设置健康检查与拉取周期</small>
            </div>
            <span style="color:var(--cyan)">→</span>
          </button>
          <button class="btn" style="justify-content:space-between;padding:12px 16px;height:auto;" onclick="go('rules')">
            <div style="text-align:left;">
              <b style="color:#fff;display:block;">管理分流规则与 Rule Provider</b>
              <small style="color:var(--text-dim)">搜索、筛选、批量编辑、排序优先级与客户端兼容检查</small>
            </div>
            <span style="color:var(--cyan)">→</span>
          </button>
          <button class="btn" style="justify-content:space-between;padding:12px 16px;height:auto;" onclick="go('output');refreshPreview()">
            <div style="text-align:left;">
              <b style="color:#fff;display:block;">查看实时 YAML 输出</b>
              <small style="color:var(--text-dim)">测试预览当前配置在客户端的表现</small>
            </div>
            <span style="color:var(--cyan)">→</span>
          </button>
        </div>
      </div>
    </div>
  </section>

  <!-- PAGE 2: 来源库 SOURCES -->
  <section class="view-page" data-page="sources">
    <div class="card">
      <div class="card-header">
        <div>
          <h3>来源管理库</h3>
          <p>支持多行混合批量导入，支持全部主流代理协议与 JSON 节点</p>
        </div>
        <div style="display:flex;gap:8px;">
          <button class="btn" onclick="document.getElementById('configFileInput').click()">导入完整配置</button>
          <input type="file" id="configFileInput" accept=".yaml,.yml" hidden onchange="importConfigFile(this)">
          <button class="btn btn-primary" onclick="openSmartImportModal()">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
            智能快速导入
          </button>
          <button class="btn" onclick="openSingleSubModal()">＋ 单条订阅</button>
          <button class="btn" onclick="openRawModal()" title="直接编辑原始纯文本">📝 原始编辑</button>
        </div>
      </div>

      <div class="card-body">
        <div class="sources-toolbar">
          <div class="filter-pills" id="filterPills">
            <button class="filter-pill active" onclick="setProtocolFilter('all', this)">全部 (<span id="countAll">0</span>)</button>
            <button class="filter-pill" onclick="setProtocolFilter('sub', this)">订阅 (<span id="countSub">0</span>)</button>
            <button class="filter-pill" onclick="setProtocolFilter('vless', this)">VLESS (<span id="countVless">0</span>)</button>
            <button class="filter-pill" onclick="setProtocolFilter('vmess', this)">VMess (<span id="countVmess">0</span>)</button>
            <button class="filter-pill" onclick="setProtocolFilter('trojan', this)">Trojan (<span id="countTrojan">0</span>)</button>
            <button class="filter-pill" onclick="setProtocolFilter('ss', this)">SS (<span id="countSS">0</span>)</button>
            <button class="filter-pill" onclick="setProtocolFilter('hy', this)">Hy2/TUIC (<span id="countHy">0</span>)</button>
            <button class="filter-pill" onclick="setProtocolFilter('json', this)">JSON (<span id="countJson">0</span>)</button>
          </div>
          <div class="search-input-wrap">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
            <input class="search-input" id="sourceSearch" placeholder="快速搜索名称、地址、协议..." oninput="renderSources()">
          </div>
        </div>

        <!-- Batch Action Bar -->
        <div class="batch-bar" id="batchBar">
          <div class="batch-info">
            <input type="checkbox" class="source-check" id="selectAllCheckbox" onchange="toggleSelectAll(this.checked)">
            <span>已选中 <strong id="batchSelectedCount" style="color:var(--cyan)">0</strong> 项</span>
          </div>
          <div style="display:flex;gap:8px;">
            <button class="btn btn-danger btn-sm" onclick="batchDeleteSelected()">批量删除选中项</button>
            <button class="btn btn-sm" onclick="clearBatchSelection()">取消选择</button>
          </div>
        </div>

        <div class="source-list" id="sourceList"></div>
      </div>
    </div>
  </section>

  <!-- PAGE 3: 生成策略 STRATEGY -->
  <section class="view-page" data-page="strategy">
    <!-- Toggles Grid -->
    <div class="strategy-grid">
      <label class="toggle-card" id="subscriptionCard">
        <input type="checkbox" id="useSubscriptions" onchange="strategyChanged(this)">
        <div class="toggle-card-head">
          <span class="source-tag tag-sub">PROVIDERS</span>
          <div class="toggle-switch"></div>
        </div>
        <h3>使用远程订阅源 (proxy-providers)</h3>
        <p>Worker 自动将 HTTP(S) 订阅组装成 proxy-providers，由 Mihomo 核心自动在后台拉取并解析最新节点。</p>
      </label>

      <label class="toggle-card" id="nodeCard">
        <input type="checkbox" id="useNodes" onchange="strategyChanged(this)">
        <div class="toggle-card-head">
          <span class="source-tag tag-vless">PROXIES</span>
          <div class="toggle-switch"></div>
        </div>
        <h3>使用节点记录 (proxies)</h3>
        <p>Worker 自动解析已保存的分享链接及 JSON 节点并直接写入最终 proxies 块，无需依赖外部拉取。</p>
      </label>
    </div>

    <!-- Timing & Health -->
    <div class="card" style="margin-bottom:20px;">
      <div class="card-header">
        <div>
          <h3>刷新与测速参数</h3>
          <p>控制远程订阅更新频次与自动测速策略</p>
        </div>
      </div>
      <div class="card-body">
        <div class="fields-grid">
          <div class="form-field">
            <label for="providerInterval">订阅拉取刷新间隔 (秒)</label>
            <input type="number" id="providerInterval" min="300" max="86400" step="300" oninput="markDirty()">
            <small>推荐 3600 秒 (1 小时)，范围 300–86400</small>
          </div>
          <div class="form-field">
            <label for="healthInterval">健康检查间隔 (秒)</label>
            <input type="number" id="healthInterval" min="60" max="86400" step="60" oninput="markDirty()">
            <small>用于 Automatic 测速组与各 proxy-providers</small>
          </div>
          <div class="form-field" style="grid-column:1/-1;">
            <label for="healthURL">健康检查测速 URL</label>
            <input type="url" id="healthURL" oninput="markDirty()">
            <small>要求高可用且返回 HTTP 204 的测试链接</small>
          </div>
        </div>
        <div style="margin-top:16px;display:flex;align-items:center;justify-content:space-between;padding:12px 14px;background:rgba(255,255,255,0.03);border:1px solid var(--border);border-radius:8px;">
          <div>
            <b style="font-size:13px;color:#fff;display:block;">开启 Provider 健康检查</b>
            <small style="font-size:11px;color:var(--text-dim);">若关闭，则不在 proxy-providers 中注入 health-check 块</small>
          </div>
          <input type="checkbox" id="healthCheck" style="width:18px;height:18px;accent-color:var(--cyan);" onchange="markDirty()">
        </div>
      </div>
    </div>

    <!-- Proxy Group Manager on Strategy Page -->
    <div class="card" id="groupManagerCard" style="margin-bottom:20px;">
      <div class="card-header">
        <div>
          <h3>代理组管理 (proxy-groups) <span class="badge badge-teal" id="groupManagerCount">0</span></h3>
          <p>管理策略分组、测速参数、引用关系及可用节点来源；修改后自动同步至规则策略选项</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-sm" onclick="go('rules')">管理分流规则 →</button>
          <button class="btn btn-primary btn-sm" onclick="insertGroupDirect()">＋ 新增代理组</button>
        </div>
      </div>
      <div class="card-body">
        <div id="groupManagerRows" class="group-manager-list"></div>
      </div>
    </div>

    <!-- Template Section -->
    <details class="card" style="margin-bottom:20px;">
      <summary class="card-header" style="cursor:pointer;">
        <div>
          <h3>高级：基础 YAML 模板 (clash-template.yaml)</h3>
          <p>规则和 Rule Provider 与规则管理页面双向同步。代理组支持直接编辑。替换节点或完整配置请使用导入。</p>
        </div>
        <button class="btn btn-sm" onclick="event.preventDefault();resetTemplate()">恢复推荐默认值</button>
      </summary>
      <div class="card-body" style="padding:0;">
        <textarea class="code-box" id="templateEditor" spellcheck="false" style="height:360px;border-radius:0;"></textarea>
      </div>
    </details>
  </section>

  <!-- PAGE 3B: 规则管理 RULES -->
  <section class="view-page" data-page="rules">
    <section class="card" id="policies">
      <div class="rule-header-bar">
        <div class="rule-tabs-left policy-tabs">
          <button id="ruleTab" onclick="changeTab('rule')">分流规则 <b id="ruleCount"></b></button>
          <button id="providerTab" onclick="changeTab('provider')">Rule Provider <b id="providerCount"></b></button>
          <button id="groupTab" hidden onclick="changeTab('group')">代理组 <b id="groupCount"></b></button>
        </div>
        <div class="rule-stats-bar" id="ruleStatsBar">
          <span class="stat-pill" id="statRuleEnabled">已启用 <b>0</b></span>
          <span class="stat-pill" id="statRuleDisabled">已禁用 <b>0</b></span>
          <span class="stat-pill clickable" id="statRuleWarn" onclick="filterToIssues()" title="点击仅查看存在警告或冲突的规则">异常 <b>0</b></span>
          <button type="button" onclick="go('strategy')" title="前往生成策略管理代理组">管理代理组 ↗</button>
        </div>
      </div>

      <div class="rule-client-bar" id="clientCompatBar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <label for="clientTargetSelect" style="font-size:12px;font-weight:700;color:var(--text-muted);">目标客户端兼容检查</label>
          <select id="clientTargetSelect" onchange="changeClientTarget(this.value)">
            <option value="all">全部已支持 (Mihomo + Clash)</option>
            <option value="mihomo">Mihomo / Clash Verge (主力全功能)</option>
            <option value="clash">Clash Classic / Premium (兼容检查)</option>
          </select>
          <button type="button" onclick="openClientSupportModal()">支持矩阵说明</button>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button type="button" id="ruleTesterToggle" onclick="toggleRuleTester()">规则命中检测</button>
          <button type="button" onclick="jumpToMatchRule()" id="jumpMatchBtn" title="快速定位到末尾 MATCH 规则">跳至 MATCH</button>
        </div>
      </div>

      <div id="clientCompatBanner" class="rule-notice-bar warn" role="status" hidden></div>

      <div id="ruleTesterBar" class="rule-tester-bar" hidden>
        <input type="text" id="ruleTestInput" style="flex:1 1 240px" placeholder="输入域名或 IP 测试规则匹配（如 api.example.com 或 192.168.1.10）" onkeydown="if(event.key==='Enter'){event.preventDefault();runRuleMatchTest();}">
        <button type="button" class="btn btn-primary btn-sm" onclick="runRuleMatchTest()">测试命中</button>
        <button type="button" onclick="clearRuleMatchTest()">清除高亮</button>
        <div id="ruleTesterResult" class="rule-tester-result"></div>
      </div>

      <div class="policy-tools">
        <input type="search" id="policyQuery" placeholder="搜索规则内容、备注、类型或策略… (按 / 聚焦)" aria-label="搜索规则或配置" oninput="filterPolicies()">
        <button type="button" class="btn btn-primary btn-sm" id="addPolicyBtn" onclick="openPrimaryAdd()">＋ 新增规则</button>
        <button type="button" id="pasteToggle" onclick="togglePasteBox()">粘贴导入</button>
        <button type="button" id="policyUndo" onclick="undoPolicy()">撤销</button>
        <span id="policySummary"></span>
        <select id="policyPageSize" aria-label="每页条数" onchange="changePageSize(this.value)">
          <option value="40">40 条/页</option>
          <option value="80">80 条/页</option>
          <option value="150">150 条/页</option>
          <option value="300">300 条/页</option>
        </select>
        <button type="button" id="policyPrev" onclick="shiftPage(-1)">上一页</button>
        <button type="button" id="policyNext" onclick="shiftPage(1)">下一页</button>
      </div>

      <div class="rule-filter-row" id="ruleFilterRow">
        <select id="policyType" aria-label="规则类型或分类" onchange="filterPolicies()"></select>
        <select id="ruleStatusFilter" aria-label="启用状态筛选" onchange="filterPolicies()">
          <option value="">全部状态</option>
          <option value="enabled">仅已启用</option>
          <option value="disabled">仅已禁用</option>
        </select>
        <select id="ruleTargetFilter" aria-label="目标策略筛选" onchange="filterPolicies()">
          <option value="">全部策略</option>
        </select>
        <select id="ruleClientFilter" aria-label="适用客户端筛选" onchange="filterPolicies()">
          <option value="">全部客户端范围</option>
          <option value="all">Mihomo + Clash 通用</option>
          <option value="mihomo-only">仅 Mihomo</option>
          <option value="clash-only">仅 Clash Classic</option>
          <option value="clash-incompat">含 Clash 兼容问题</option>
        </select>
        <select id="ruleSortMode" aria-label="排序方式" onchange="changeSortMode(this.value)">
          <option value="order">按匹配顺序 (优先级 1→N)</option>
          <option value="type">按规则类型分组</option>
          <option value="target">按目标策略分组</option>
          <option value="status">按启用状态排序</option>
        </select>
        <button type="button" id="clearRuleFiltersBtn" hidden onclick="resetRuleFilters()">清空筛选</button>
      </div>

      <div id="orderNoticeBar" class="rule-notice-bar info" hidden></div>

      <div id="pasteBox" hidden style="margin-bottom:12px;">
        <textarea class="code-box" id="pasteInput" placeholder="每行一条，支持 Clash YAML 列表（如 - DOMAIN-SUFFIX,example.com,Proxy）。自动跳过重复规则，插入 MATCH 前。"></textarea>
        <div class="policy-tools" style="margin-top:6px;margin-bottom:4px;">
          <label for="pasteClientScope" style="font-size:12px;">导入后适用客户端：</label>
          <select id="pasteClientScope">
            <option value="all">全部已支持 (Mihomo + Clash)</option>
            <option value="mihomo">仅 Mihomo / Clash Verge</option>
            <option value="clash">仅 Clash Classic</option>
          </select>
          <button type="button" class="btn btn-primary btn-sm" onclick="pasteRules()">确认导入</button>
          <button type="button" onclick="el('pasteBox').hidden=true">收起</button>
        </div>
      </div>

      <div id="policyBatch" class="policy-batch-bar" hidden>
        <div class="batch-group">
          <b id="policyPicked">已选 0</b>
          <button type="button" onclick="selectCurrentPage(true)">选本页</button>
          <button type="button" onclick="selectRows(true)">全选筛选结果</button>
        </div>
        <div id="policyRoute" class="batch-group">
          <button type="button" onclick="batchEnable(true)">批量启用</button>
          <button type="button" onclick="batchEnable(false)">批量禁用</button>
          <input id="batchTarget" data-choices="rulePolicyOptions" autocomplete="off" placeholder="目标策略" aria-label="批量目标策略" style="width:130px;">
          <button type="button" onclick="batchTarget()">改策略</button>
          <select id="batchClientScope" aria-label="批量修改适用客户端">
            <option value="all">Mihomo + Clash</option>
            <option value="mihomo">仅 Mihomo</option>
            <option value="clash">仅 Clash Classic</option>
          </select>
          <button type="button" onclick="batchClients()">改客户端</button>
          <select id="batchMovePos" aria-label="批量移动位置">
            <option value="top">置顶 (第 1 行)</option>
            <option value="before-match">移至 MATCH 前</option>
          </select>
          <button type="button" id="batchMoveBtn" onclick="batchMoveSelected()">移动</button>
        </div>
        <div class="batch-group" style="margin-left:auto;">
          <button type="button" class="policy-delete" onclick="requestBatchDelete()">批量删除</button>
          <button type="button" onclick="selectRows(false)">取消选择</button>
        </div>
      </div>

      <div id="batchDeleteConfirm" class="rule-notice-bar error" role="alert" hidden>
        <span id="batchDeleteConfirmText">确认删除选中规则？</span>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-danger btn-sm" onclick="confirmBatchDelete()">确认删除</button>
          <button type="button" class="btn btn-sm" onclick="cancelBatchDelete()">取消</button>
        </div>
      </div>

      <div id="batchResultBanner" class="rule-notice-bar success" role="status" hidden></div>

      <datalist id="rulePolicyOptions"></datalist><datalist id="ruleProviderOptions"></datalist>
      <div id="policyScroll">
        <table>
          <thead>
            <tr>
              <th><input type="checkbox" id="policyAll" aria-label="全选所有筛选结果" title="全选所有筛选结果（含其他页）" onchange="selectRows(this.checked)"></th>
              <th>优先级</th>
              <th id="policyStatusCol">启用</th>
              <th id="policyHeading"></th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody id="policyRows"></tbody>
        </table>
      </div>
      <details id="ruleYaml"><summary>编辑分流规则 YAML</summary><textarea class="code-box mono" id="rulesEditor" spellcheck="false"></textarea></details>
      <details id="providerYaml"><summary>编辑 Rule Provider YAML</summary><textarea class="code-box mono" id="ruleProvidersEditor" spellcheck="false"></textarea></details>
    </section>
  </section>

  <!-- PAGE 4: 实时输出 OUTPUT -->
  <section class="view-page" data-page="output">
    <div class="card">
      <div class="card-header">
        <div>
          <h3>实时渲染预览 (Live YAML)</h3>
          <p id="previewStatus">已与服务端逻辑完全对齐</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <select id="previewClientSelect" aria-label="预览目标客户端" style="height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg-input);color:var(--text);font-size:12px;" onchange="refreshPreview()">
            <option value="mihomo">Mihomo / Clash Verge</option>
            <option value="clash">Clash Classic / Premium</option>
          </select>
          <button class="btn btn-sm" onclick="refreshPreview()">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
            重新生成
          </button>
          <button class="btn btn-primary btn-sm" onclick="copyText(previewEditor.value, this)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>
            复制 YAML
          </button>
          <button class="btn btn-sm" onclick="downloadYAML()">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
            下载文件
          </button>
        </div>
      </div>
      <div id="previewWarningsBanner" class="rule-notice-bar warn" style="margin:12px 16px 0;" hidden></div>
      <div class="card-body" style="padding:0;">
        <div class="editor-layout">
          <div>
            <div style="padding:10px 16px;background:rgba(0,0,0,0.3);border-bottom:1px solid var(--border);font-size:12px;font-weight:700;color:var(--text-muted);" id="previewHeaderLabel">
              动态装配结果 (Mihomo Configuration)
            </div>
            <pre class="code-box code-preview mono" id="previewCode" aria-label="动态装配结果"></pre>
            <textarea id="previewEditor" style="display:none;" aria-hidden="true"></textarea>
          </div>
        </div>
      </div>
    </div>
  </section>

</main>

<!-- Hidden Backing Storage for LINK.txt -->
<textarea id="sourceEditor" style="display:none;"></textarea>

<!-- MODAL 1: 智能快速导入 -->
<div class="modal-overlay" id="smartImportModal" onclick="if(event.target===this)closeModal()">
  <div class="modal-window">
    <div class="modal-head">
      <h3>智能快速导入</h3>
      <button class="btn btn-icon" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body">
      <p style="font-size:12px;color:var(--text-muted);margin-bottom:12px;">
        智能识别混合文本。支持订阅链接、协议节点、JSON，以及 Clash / Mihomo 的 proxies YAML：
      </p>
      <textarea class="smart-import-area mono" id="smartImportInput" placeholder="支持混合粘贴，也可直接粘贴完整配置中的 proxies: 区块：
https://example.com/api/v1/client/subscribe?token=...#我的机场
vless://...#新加坡节点
{ &quot;name&quot;: &quot;JSONNode&quot;, &quot;type&quot;: &quot;ss&quot;, ... }

proxies:
  - name: 香港节点
    type: ss
    server: 1.2.3.4
    port: 443
    cipher: aes-128-gcm
    password: example" oninput="updateImportStats()"></textarea>

      <div class="stats-banner" id="importStatsBanner">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>
        <span id="importStatsText">等待输入内容…</span>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitSmartImport()">
        立即导入所有来源
        <kbd class="kbd-hint">Ctrl+Enter</kbd>
      </button>
    </div>
  </div>
</div>

<!-- MODAL 2: 单条订阅 -->
<div class="modal-overlay" id="singleSubModal" onclick="if(event.target===this)closeModal()">
  <div class="modal-window">
    <div class="modal-head">
      <h3>添加单条远程订阅</h3>
      <button class="btn btn-icon" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body">
      <div class="form-field" style="margin-bottom:14px;">
        <label>订阅地址 (URL)</label>
        <input type="url" id="singleSubURL" placeholder="https://example.com/subscribe?token=...">
      </div>
      <div class="form-field">
        <label>备注名称 (可选)</label>
        <input type="text" id="singleSubName" maxlength="48" placeholder="例如：主力机场-季付">
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitSingleSub()">保存订阅</button>
    </div>
  </div>
</div>

<!-- MODAL 3: 单条编辑 -->
<div class="modal-overlay" id="editModal" onclick="if(event.target===this)closeModal()">
  <div class="modal-window">
    <div class="modal-head">
      <h3 id="editModalTitle">编辑来源</h3>
      <button class="btn btn-icon" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body">
      <div class="form-field">
        <label>完整链接 / 节点文本</label>
        <textarea class="smart-import-area mono" id="editModalInput" style="height:120px;"></textarea>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="submitEdit()">保存修改</button>
    </div>
  </div>
</div>

<!-- MODAL 4: 原始纯文本 (LINK.txt) -->
<div class="modal-overlay" id="rawModal" onclick="if(event.target===this)closeModal()">
  <div class="modal-window" style="width:min(760px, 95%);">
    <div class="modal-head">
      <h3>编辑原始 LINK.txt</h3>
      <button class="btn btn-icon" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body">
      <p style="font-size:12px;color:var(--text-dim);margin-bottom:10px;">
        每行一条记录；修改将直接反映在来源列表中。
      </p>
      <textarea class="smart-import-area mono" id="rawModalText" style="height:340px;"></textarea>
    </div>
    <div class="modal-foot">
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="applyRawEditor()">应用并更新</button>
    </div>
  </div>
</div>

<!-- MODAL 5: 二维码 -->
<div class="modal-overlay" id="qrModal" onclick="if(event.target===this)closeModal()">
  <div class="modal-window" style="width:360px;">
    <div class="modal-head">
      <h3>手机扫码导入</h3>
      <button class="btn btn-icon" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body qr-container">
      <img id="qrImage" class="qr-img" src="" alt="QR Code">
      <p style="font-size:12px;color:var(--text-muted);text-align:center;">
        使用 Shadowrocket、Clash 或支持扫描订阅的客户端扫码添加
      </p>
      <button class="btn btn-sm" onclick="copyText(activeQRURL, this)">复制该订阅链接</button>
    </div>
  </div>
</div>

<!-- MODAL 6: 规则创建/编辑抽屉 -->
<div class="modal-overlay" id="ruleEditorModal" role="dialog" aria-modal="true" aria-labelledby="ruleDrawerTitle" onclick="if(event.target===this)attemptCloseRuleDrawer()">
  <div class="modal-window" style="width:min(720px, 98%);max-height:92vh;display:flex;flex-direction:column;">
    <div class="modal-head">
      <h3 id="ruleDrawerTitle">新建分流规则</h3>
      <button type="button" class="btn btn-icon" aria-label="关闭" onclick="attemptCloseRuleDrawer()">×</button>
    </div>
    <div id="ruleDrawerDirtyGuard" class="rule-notice-bar warn" role="alert" style="margin:12px 16px 0;" hidden>
      <span>当前规则有未保存修改，确定放弃修改吗？</span>
      <div style="display:flex;flex-wrap:wrap;gap:6px;">
        <button type="button" class="btn btn-sm" onclick="el('ruleDrawerDirtyGuard').hidden=true">继续编辑</button>
        <button type="button" class="btn btn-danger btn-sm" onclick="forceCloseRuleDrawer()">放弃修改</button>
        <button type="button" class="btn btn-primary btn-sm" onclick="saveRuleDrawer(false)">保存并关闭</button>
      </div>
    </div>
    <div class="modal-body" style="overflow-y:auto;">
      <div id="rulePresetStrip" class="preset-strip">
        <span style="font-size:12px;color:var(--text-dim);align-self:center;">常用模板：</span>
        <button type="button" class="preset-btn" onclick="applyRulePreset('DOMAIN-SUFFIX','example.com','Proxy')">域名后缀走代理</button>
        <button type="button" class="preset-btn" onclick="applyRulePreset('DOMAIN-SUFFIX','cn','DIRECT')">国内后缀直连</button>
        <button type="button" class="preset-btn" onclick="applyRulePreset('DOMAIN-KEYWORD','ad','REJECT')">关键字拦截</button>
        <button type="button" class="preset-btn" onclick="applyRulePreset('IP-CIDR','192.168.0.0/16','DIRECT',true)">局域网 IP 直连</button>
        <button type="button" class="preset-btn" onclick="applyRulePreset('RULE-SET','','DIRECT',true)">Rule Provider 规则集</button>
      </div>

      <div class="drawer-grid">
        <div class="form-field">
          <label for="rdType">规则类型 *</label>
          <select id="rdType" onchange="onRuleDrawerTypeChange()"></select>
          <small id="rdTypeHint"></small>
        </div>

        <div class="form-field">
          <label for="rdTarget">目标动作 / 策略 *</label>
          <input type="text" id="rdTarget" data-choices="rulePolicyOptions" autocomplete="off" placeholder="选择代理组或内置动作 (如 DIRECT)" oninput="onRuleDrawerFieldChange()">
          <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:2px;" id="rdQuickTargets"></div>
        </div>
      </div>

      <div class="form-field" id="rdValueWrap" style="margin-top:12px;">
        <label for="rdValue" id="rdValueLabel">匹配内容 *</label>
        <input type="text" id="rdValue" autocomplete="off" placeholder="example.com" oninput="onRuleDrawerFieldChange()">
        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:4px;" id="rdValueHints"></div>
      </div>

      <div class="drawer-grid" style="margin-top:12px;">
        <div class="form-field">
          <label for="rdNote">规则备注 / 说明（可选）</label>
          <input type="text" id="rdNote" maxlength="120" placeholder="例如：流媒体分流 / 公司内网" oninput="onRuleDrawerFieldChange()">
        </div>

        <div class="form-field" id="rdPositionWrap">
          <label for="rdPosition">插入位置</label>
          <select id="rdPosition" onchange="onRuleDrawerFieldChange()">
            <option value="before-match">MATCH 规则之前（推荐）</option>
            <option value="top">列表顶部（最高优先级 #1）</option>
            <option value="bottom">列表末尾</option>
          </select>
        </div>
      </div>

      <div style="margin-top:12px;display:flex;align-items:center;flex-wrap:wrap;gap:16px;">
        <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
          <input type="checkbox" id="rdEnabled" checked onchange="onRuleDrawerFieldChange()">
          <span>立即启用此规则</span>
        </label>
        <label id="rdNoResolveWrap" style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
          <input type="checkbox" id="rdNoResolve" onchange="onRuleDrawerFieldChange()">
          <span>no-resolve（跳过 DNS 解析直接匹配 IP）</span>
        </label>
      </div>

      <div class="form-field" style="margin-top:14px;">
        <label>适用客户端</label>
        <div class="client-check-group">
          <label class="client-check-card">
            <input type="checkbox" id="rdClientMihomo" checked onchange="onRuleDrawerFieldChange()">
            <div>
              <b style="display:block;font-size:13px;color:#fff;">Mihomo / Clash Verge</b>
              <small style="font-size:11px;color:var(--text-dim);">支持全部规则、GEOSITE、DOMAIN-REGEX、REJECT-DROP、PASS 与 mrs</small>
            </div>
          </label>
          <label class="client-check-card">
            <input type="checkbox" id="rdClientClash" checked onchange="onRuleDrawerFieldChange()">
            <div>
              <b style="display:block;font-size:13px;color:#fff;">Clash Classic / Premium</b>
              <small style="font-size:11px;color:var(--text-dim);">仅支持标准 Clash 规则；不支持 GEOSITE / 正则 / REJECT-DROP / mrs</small>
            </div>
          </label>
        </div>
      </div>

      <div id="rdCompatBox" class="rule-notice-bar warn" style="margin-top:12px;" hidden></div>
      <div id="rdValidationBox" class="rule-notice-bar error" style="margin-top:10px;" hidden></div>

      <div class="form-field" style="margin-top:12px;">
        <label>将生成的 YAML 预览</label>
        <div class="yaml-preview-line mono" id="rdYamlPreview"></div>
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" onclick="attemptCloseRuleDrawer()">取消</button>
      <button type="button" class="btn" id="rdSaveAndNextBtn" onclick="saveRuleDrawer(true)">保存并继续添加</button>
      <button type="button" class="btn btn-primary" onclick="saveRuleDrawer(false)">保存规则 <kbd class="kbd-hint">Ctrl+Enter</kbd></button>
    </div>
  </div>
</div>

<!-- MODAL 7: 移动到指定行 -->
<div class="modal-overlay" id="jumpRowModal" role="dialog" aria-modal="true" onclick="if(event.target===this)closeModal()">
  <div class="modal-window" style="width:min(420px, 95%);">
    <div class="modal-head">
      <h3 id="jumpRowTitle">调整规则全局优先级</h3>
      <button type="button" class="btn btn-icon" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body">
      <div class="form-field">
        <label for="jumpRowInput" id="jumpRowLabel">目标全局位置 (1–N)</label>
        <input type="number" id="jumpRowInput" min="1" step="1" onkeydown="if(event.key==='Enter'){event.preventDefault();submitJumpRow();}">
        <small>Clash 按自上而下顺序匹配规则，第 1 行优先级最高，MATCH 应保持在最后。</small>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">
        <button type="button" class="btn btn-sm" onclick="el('jumpRowInput').value=1">置顶 (#1)</button>
        <button type="button" class="btn btn-sm" onclick="setJumpBeforeMatch()">移至 MATCH 前</button>
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" onclick="closeModal()">取消</button>
      <button type="button" class="btn btn-primary" onclick="submitJumpRow()">确认移动</button>
    </div>
  </div>
</div>

<!-- MODAL 8: 客户端支持矩阵说明 -->
<div class="modal-overlay" id="clientSupportModal" role="dialog" aria-modal="true" onclick="if(event.target===this)closeModal()">
  <div class="modal-window" style="width:min(640px, 96%);">
    <div class="modal-head">
      <h3>多客户端支持与兼容说明</h3>
      <button type="button" class="btn btn-icon" onclick="closeModal()">×</button>
    </div>
    <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;font-size:13px;color:var(--text-muted);">
      <div class="rule-notice-bar info" style="margin:0;">
        <div>
          <b style="color:#fff;display:block;margin-bottom:4px;">1. 已原生适配的客户端内核</b>
          <div>• <b>Mihomo / Clash Verge（默认主力）</b>：支持全部规则类型、<code>GEOSITE</code>、<code>DOMAIN-REGEX</code>、<code>PROCESS-PATH</code>、<code>IP-ASN</code>、<code>REJECT-DROP</code>、<code>PASS</code> 与 <code>mrs</code> 规则集。默认订阅地址直接输出此格式。</div>
          <div style="margin-top:4px;">• <b>Clash Classic / Premium（兼容输出）</b>：可通过订阅参数 <code>?client=clash</code> 或在「实时配置」切换客户端预览获取。系统会提前拦截或标注不兼容项，不会静默丢弃或生成崩溃语法。</div>
        </div>
      </div>
      <div class="rule-notice-bar warn" style="margin:0;">
        <div>
          <b style="color:#fff;display:block;margin-bottom:4px;">2. 暂未提供原生配置生成的客户端（待确认）</b>
          <div>当前代码库仅实现 Clash / Mihomo YAML 构建逻辑（<code>buildClashConfig</code>），尚未包含 <b>Surge、Loon、Quantumult X、Shadowrocket (.conf)、sing-box (JSON)、Stash</b> 的专属配置格式生成器与节点转换器。二维码弹窗仅用于扫描 Clash 订阅链接，不假定上述格式已支持。</div>
        </div>
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn btn-primary" onclick="closeModal()">我知道了</button>
    </div>
  </div>
</div>

<div class="toast-notice" id="toast"></div>

<div id="choiceMenu" class="choice-menu" role="listbox" hidden></div>
<script>
const CLIENT_PROFILES = ${scriptJSON(CLIENT_PROFILES)};
const RULE_TYPE_SPECS = ${scriptJSON(RULE_TYPE_SPECS)};
// Share the Worker YAML parser with the inline editor.
${[scalar, objectToYAML, normalizeYAMLText, stripYAMLComment, splitYAMLFlow, splitYAMLPair, parseYAMLScalar, yamlEntries, parseYAMLBlock, parseYAMLMapping, parseYAMLSequence, parsedYAMLSection, extractYAMLSection, indentYAMLSection, policyProviders, parseRuleCommentMeta, buildRuleComment, quoteRuleLine, domainPattern, validateRuleFormat, ruleCompatibilityIssues, ruleParts, readRules, parseInput, nodeName, hashCode, providerKey, uniqueName, normalizeInput, proxyProviderNames, groupYAML, orderGroupEntries, groupsFromConfig].join('\n')}
const NL = String.fromCharCode(10);
const endpoint = location.href.split('#')[0];
const primaryURL = ${scriptJSON(subscriptionURL)};
const guestURL = ${scriptJSON(guestURL)};
const initialSources = ${scriptJSON(sources || '')};
const initialTemplate = ${scriptJSON(template || DEFAULT_CONFIG)};
const initialConfig = ${scriptJSON(config ?? DEFAULT_CONFIG)};
const initialConfigError = ${scriptJSON(configError || '')};
const defaultTemplate = ${scriptJSON(staticTemplateConfig(''))};
const initialPreferences = ${scriptJSON(preferences)};
const canWrite = ${canWrite ? 'true' : 'false'};
const subName = ${scriptJSON(name)};

const sourceEditor = document.getElementById('sourceEditor');
const templateEditor = document.getElementById('templateEditor');
const previewEditor = document.getElementById('previewEditor');
const previewCode = document.getElementById('previewCode');
const ruleProvidersEditor = document.getElementById('ruleProvidersEditor');
const rulesEditor = document.getElementById('rulesEditor');

function normalizeGroups(value) {
  const groups = Array.isArray(value) ? value : [];
  const types = new Set(['select', 'url-test', 'fallback', 'load-balance']);
  const strategies = new Set(['consistent-hashing', 'round-robin', 'sticky-sessions']);
  const usedIds = new Set();
  const normalized = groups.map(function(item, index) {
    const group = item && typeof item === 'object' ? item : {};
    const interval = Number(group.interval);
    const tolerance = Number(group.tolerance);
    const baseId = String(group.id || 'group-' + (index + 1)).replace(/[^\\w.-]/g, '').slice(0, 48) || 'group-' + (index + 1);
    let id = baseId;
    let idSuffix = 2;
    while (usedIds.has(id)) id = baseId + '-' + idSuffix++;
    usedIds.add(id);
    return {
      id: id,
      name: String(group.name || 'Proxy Group ' + (index + 1)).trim().slice(0, 64) || 'Proxy Group ' + (index + 1),
      type: types.has(group.type) ? group.type : 'select',
      includeDirect: group.includeDirect !== false,
      includeReject: group.includeReject === true,
      excluded: Array.isArray(group.excluded) ? Array.from(new Set(group.excluded.map(String))) : [],
      linkedGroups: Array.isArray(group.linkedGroups) ? Array.from(new Set(group.linkedGroups.map(String).map(function(ref) { return ref.trim(); }).filter(Boolean))) : [],
      proxyOrder: Array.isArray(group.proxyOrder) ? group.proxyOrder.slice() : [],
      providerOrder: Array.isArray(group.providerOrder) ? group.providerOrder.slice() : [],
      url: typeof group.url === 'string' && /^https?:\\/\\//i.test(group.url) ? group.url : '',
      interval: Number.isFinite(interval) && interval > 0 ? Math.min(86400, Math.max(60, Math.round(interval))) : 0,
      tolerance: group.tolerance !== null && group.tolerance !== undefined && group.tolerance !== '' && Number.isFinite(tolerance) ? Math.min(2000, Math.max(0, Math.round(tolerance))) : null,
      strategy: strategies.has(group.strategy) ? group.strategy : '',
      lazy: group.lazy === undefined ? undefined : group.lazy !== false
    };
  });
  if (normalized.length) {
    const byName = new Map(normalized.map(function(group) { return [group.name, group.id]; }));
    normalized.forEach(function(group) {
      group.linkedGroups = group.linkedGroups.map(function(ref) { return byName.get(ref) || ref; }).filter(function(ref) {
        return ref !== group.id && normalized.some(function(item) { return item.id === ref; });
      });
      group.proxyOrder = group.proxyOrder.map(function(ref) { return byName.get(ref) || ref; });
    });
    removeCircularGroupReferencesClient(normalized);
    return normalized;
  }
  return [{
    id: 'group-1',
    name: 'Proxy',
    type: 'select',
    includeDirect: true,
    includeReject: false,
    excluded: [],
    linkedGroups: [],
    url: '',
    interval: 0,
    tolerance: 0,
    strategy: '',
    lazy: true
  }];
}

function removeCircularGroupReferencesClient(groups) {
  const accepted = new Map(groups.map(function(group) { return [group.id, []]; }));
  function reaches(from, target, visited) {
    if (from === target) return true;
    visited = visited || new Set();
    if (visited.has(from)) return false;
    visited.add(from);
    return (accepted.get(from) || []).some(function(next) { return reaches(next, target, visited); });
  }
  groups.forEach(function(group) {
    const refs = [];
    group.linkedGroups.forEach(function(ref) {
      if (!accepted.has(ref) || ref === group.id || reaches(ref, group.id)) return;
      refs.push(ref);
      accepted.get(group.id).push(ref);
    });
    group.linkedGroups = refs;
  });
}

const el = id => document.getElementById(id);
// Share one popup across the drawer, batch controls and dynamically rendered rows.
const choiceMenu = el('choiceMenu');
let choiceInput = null;
function closeChoices() {
  if (!choiceInput) return;
  choiceInput.setAttribute('aria-expanded','false');
  choiceInput.removeAttribute('aria-activedescendant');
  choiceMenu.hidden = true;
  choiceInput = null;
}
function highlightChoice(option) {
  choiceMenu.querySelector('[aria-selected=true]')?.setAttribute('aria-selected','false');
  if (!option) return;
  option.setAttribute('aria-selected','true');
  choiceInput.setAttribute('aria-activedescendant',option.id);
  option.scrollIntoView({block:'nearest'});
}
function showChoices(input, filter = '') {
  closeChoices();
  choiceInput = input;
  input.setAttribute('role','combobox');
  input.setAttribute('aria-controls','choiceMenu');
  input.setAttribute('aria-autocomplete','list');
  input.setAttribute('aria-expanded','true');
  const source = el(input.dataset.choices).options;
  const keyword = filter.trim().toLowerCase();
  const values = Array.from(source, o => o.value).filter(v => v && v.toLowerCase().includes(keyword));
  choiceMenu.innerHTML = values.map((v,i) => '<div role="option" id="choice-'+i+'">'+escapeText(v)+'</div>').join('') ||
    '<div>' + (source.length ? '没有匹配项' : '暂无可选项') + '</div>';
  const rect = input.getBoundingClientRect();
  const width = Math.min(innerWidth-16, Math.max(rect.width,220));
  const below = innerHeight-rect.bottom;
  const up = below < 240 && rect.top > below;
  Object.assign(choiceMenu.style,{
    width:width+'px', left:Math.min(rect.left,innerWidth-width-8)+'px',
    top:up ? 'auto' : rect.bottom+4+'px', bottom:up ? innerHeight-rect.top+4+'px' : 'auto',
    maxHeight:Math.min(300,(up ? rect.top : below)-12)+'px'
  });
  choiceMenu.hidden = false;
  choiceMenu.scrollTop = 0;
  const index = values.indexOf(input.value);
  if (index >= 0 || (keyword && values.length)) highlightChoice(choiceMenu.children[Math.max(0,index)]);
}
function chooseOption(option) {
  const input = choiceInput;
  closeChoices();
  input.value = option.textContent;
  input.dispatchEvent(new Event('input',{bubbles:true}));
}
choiceMenu.addEventListener('mousedown',e => e.preventDefault());
choiceMenu.addEventListener('click',e => {
  if (choiceInput && e.target.matches('[role=option]')) chooseOption(e.target);
});
document.addEventListener('click',e => {
  if (e.target.matches('input[data-choices]')) {
    if (choiceInput === e.target) closeChoices();
    else showChoices(e.target);
  }
});
document.addEventListener('input',e => {
  if (e.isTrusted && e.target.matches('input[data-choices]')) showChoices(e.target,e.target.value);
});
document.addEventListener('focusout',e => {
  if (e.target === choiceInput) closeChoices();
  if (e.target.matches('input[data-choices]')) {
    for (const attr of ['role','aria-expanded','aria-controls','aria-autocomplete']) e.target.removeAttribute(attr);
  }
});
document.addEventListener('scroll',e => {
  if (e.target !== choiceMenu) closeChoices();
},true);
addEventListener('resize',closeChoices);
document.addEventListener('keydown',e => {
  if (e.isComposing || e.ctrlKey || e.metaKey || !e.target.matches?.('input[data-choices]')) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!choiceInput) showChoices(e.target);
    const current = choiceMenu.querySelector('[aria-selected=true]');
    const next = e.key === 'ArrowDown' ? current?.nextElementSibling || choiceMenu.firstElementChild
      : current?.previousElementSibling || choiceMenu.lastElementChild;
    if (next?.matches('[role=option]')) highlightChoice(next);
  } else if (choiceInput && e.key === 'Escape') closeChoices();
  else if (choiceInput && e.key === 'Enter') {
    const current = choiceMenu.querySelector('[aria-selected=true]');
    if (current) chooseOption(current);
  } else return;
  e.preventDefault();
  e.stopPropagation();
},true);
const RULE_TYPES = RULE_TYPE_SPECS.map(s => s.type);
const builtins = ['DIRECT','REJECT','REJECT-DROP','PASS','COMPATIBLE','GLOBAL'];
const tabs = ['group','provider','rule'];
let pageSize = 40;
let tab = 'rule', page = 0, matches = [], activeDrag = null;
let clientTarget = 'all', sortMode = 'order', lastCheckedMatchPos = -1;
let ruleTestMatchIndex = -1;
let jumpTargetIndex = -1;
let ruleDrawerIndex = -1, ruleDrawerDirty = false;
const picked = new Set(), expanded = new Set(), historyStack = [];
const errors = {};
function items(kind = tab) {
  return kind === 'group' ? groupPolicies : kind === 'provider' ? ruleProviderPolicies : rulePolicies;
}
function serializeRuleClient(r) {
  if (r.mode === 'comment') return r.raw;
  return r.type + ',' + (r.type === 'MATCH' ? '' : r.value + ',') + r.target + (r.noResolve ? ',no-resolve' : '');
}
function ruleIdentity(row) {
  if (row.mode === 'comment') return row.raw;
  return JSON.stringify([serializeRuleClient(row), row.enabled !== false, [...row.clients].sort()]);
}
function activeClientsFor(row, providers) {
  if (row.mode !== 'form' || !row.enabled) return [];
  return row.clients.filter(client => !ruleCompatibilityIssues(row, providers, client).length);
}
function conflictingMatch(rows, draft, except = -1) {
  if (draft.type !== 'MATCH' || !draft.enabled) return -1;
  const providers = providerMapFromPolicies();
  const clients = activeClientsFor(draft, providers);
  return rows.findIndex((r,i) => i !== except && r.type === 'MATCH' && activeClientsFor(r, providers).some(client => clients.includes(client)));
}
function serializeRulesClient(rows) {
  return rows.map(r => {
    const line = serializeRuleClient(r);
    if (r.mode === 'comment') return '  ' + line;
    const quoted = quoteRuleLine(line);
    const cmt = buildRuleComment(r);
    return (r.enabled === false ? '  # [disabled] ' : '  - ') + quoted + cmt;
  }).join(NL) || '[]';
}
function parseRuleProvidersClient(text) {
  return Object.entries(policyProviders(text)).map(([name, fields]) => ({name, fields}));
}
function serializeRuleProvidersClient(rows) {
  return rows.map(row => objectToYAML({[row.name]:row.fields}, 2).trimEnd()).join(NL) || '{}';
}
function syncPolicyEditorsFromState() {
  const providers = ruleProvidersEditor.value.trim() ? ruleProvidersEditor.value : (extractYAMLSection(templateEditor.value, 'rule-providers') ? '{}' : '');
  return { providers, rules: rulesEditor.value.trim() ? rulesEditor.value : '[]' };
}
function readEditor(kind) {
  try {
    if (kind === 'rule') rulePolicies = readRules(rulesEditor.value);
    else ruleProviderPolicies = parseRuleProvidersClient(ruleProvidersEditor.value);
    delete errors[kind];
  } catch (e) {
    errors[kind] = e.message;
    if (kind === 'rule') rulePolicies = []; else ruleProviderPolicies = [];
  }
}
function checkpoint() {
  historyStack.push({groups:JSON.stringify(groupPolicies), rules:rulesEditor.value, providers:ruleProvidersEditor.value, tab, page});
  if (historyStack.length > 30) historyStack.shift();
  el('policyUndo').disabled = false;
}
function undoPolicy() {
  const old = historyStack.pop();
  if (!old) return;
  groupPolicies = JSON.parse(old.groups);
  rulesEditor.value = old.rules;
  ruleProvidersEditor.value = old.providers;
  readEditor('rule'); readEditor('provider');
  expanded.clear(); picked.clear();
  if (old.tab !== tab) changeTab(old.tab);
  page = old.page;
  commitPolicy('raw');
  showBatchResult('已撤销上一步操作', 'info');
}
function commitPolicy(kind = tab, draw = true) {
  cancelBatchDelete();
  lastCheckedMatchPos = -1;
  ruleTestMatchIndex = -1;
  el('ruleTesterResult').textContent = '';
  if (kind === 'rule') rulesEditor.value = serializeRulesClient(rulePolicies);
  if (kind === 'provider') ruleProvidersEditor.value = serializeRuleProvidersClient(ruleProviderPolicies);
  if (draw) renderPolicies();
  markDirty();
}
function changeTab(kind) {
  tab = kind;
  el('policyQuery').value = el('policyType').value = '';
  if (el('ruleStatusFilter')) el('ruleStatusFilter').value = '';
  if (el('ruleTargetFilter')) el('ruleTargetFilter').value = '';
  if (el('ruleClientFilter')) el('ruleClientFilter').value = '';
  el('pasteBox').hidden = true;
  if (el('batchDeleteConfirm')) el('batchDeleteConfirm').hidden = true;
  if (el('batchResultBanner')) el('batchResultBanner').hidden = true;
  filterPolicies();
}
function filterPolicies() {
  page = 0; picked.clear(); lastCheckedMatchPos = -1;
  if (el('batchDeleteConfirm')) el('batchDeleteConfirm').hidden = true;
  renderPolicies();
  el('policyScroll').scrollTop = 0;
}
function shiftPage(step) {
  page += step; renderPolicies(); el('policyScroll').scrollTop = 0;
}
function changePageSize(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 10) return;
  pageSize = n;
  page = 0;
  renderPolicies();
}
function changeClientTarget(val) {
  clientTarget = val || 'all';
  ruleTestMatchIndex = -1;
  el('ruleTesterResult').textContent = '';
  filterPolicies();
}
function changeSortMode(val) {
  sortMode = val || 'order';
  lastCheckedMatchPos = -1;
  activeDrag = null;
  page = 0;
  renderPolicies();
}
function resetRuleFilters() {
  el('policyQuery').value = '';
  el('policyType').value = '';
  if (el('ruleStatusFilter')) el('ruleStatusFilter').value = '';
  if (el('ruleTargetFilter')) el('ruleTargetFilter').value = '';
  if (el('ruleClientFilter')) el('ruleClientFilter').value = '';
  sortMode = 'order';
  if (el('ruleSortMode')) el('ruleSortMode').value = 'order';
  filterPolicies();
}
function filterToIssues() {
  if (tab !== 'rule') changeTab('rule');
  el('policyType').value = '异常';
  filterPolicies();
}
function togglePasteBox() {
  el('pasteBox').hidden = !el('pasteBox').hidden;
  if (!el('pasteBox').hidden) el('pasteInput').focus?.();
}
function selectRows(checked, index) {
  for (const i of index == null ? matches : [index]) {
    const row = items()[i];
    if (checked) picked.add(row); else picked.delete(row);
  }
  if (el('batchDeleteConfirm')) el('batchDeleteConfirm').hidden = true;
  if (index == null) renderPolicies(); else selectionState();
}
function selectCurrentPage(checked = true) {
  cancelBatchDelete();
  const start = page * pageSize;
  for (const i of matches.slice(start, start + pageSize)) {
    const row = items()[i];
    if (checked) picked.add(row); else picked.delete(row);
  }
  renderPolicies();
}
function handleRowCheckClick(event, i) {
  cancelBatchDelete();
  const checked = !!event.target.checked;
  const pos = matches.indexOf(i);
  if (event.shiftKey && lastCheckedMatchPos >= 0 && pos >= 0) {
    const from = Math.min(lastCheckedMatchPos, pos);
    const to = Math.max(lastCheckedMatchPos, pos);
    for (let k = from; k <= to; k++) {
      const row = items()[matches[k]];
      if (checked) picked.add(row); else picked.delete(row);
    }
    lastCheckedMatchPos = pos;
    renderPolicies();
    return;
  }
  lastCheckedMatchPos = pos;
  selectRows(checked, i);
}
function selectionState() {
  el('policyAll').checked = !!matches.length && matches.every(i => picked.has(items()[i]));
  el('policyAll').indeterminate = !!picked.size && !el('policyAll').checked;
  el('policyBatch').hidden = !picked.size;
  el('policyPicked').textContent = '已选 ' + picked.size;
  el('policyRoute').hidden = tab !== 'rule';
}
function showBatchResult(summary, tone = 'success', failures = []) {
  const banner = el('batchResultBanner');
  if (!banner) return;
  if (!summary) { banner.hidden = true; return; }
  const detailHtml = failures.length
    ? '<div style="margin-top:6px;font-size:11px;opacity:0.92;">' + failures.slice(0, 8).map(f => '• ' + escapeText(f)).join('<br>') + (failures.length > 8 ? '<br>… 另有 ' + (failures.length - 8) + ' 项' : '') + '</div>'
    : '';
  banner.className = 'rule-notice-bar ' + tone;
  banner.innerHTML = '<div><b>' + escapeText(summary) + '</b>' + detailHtml + '</div><button type="button" class="btn btn-sm" onclick="el(\\'batchResultBanner\\').hidden=true">关闭</button>';
  banner.hidden = false;
}
function providerMapFromPolicies() {
  const map = Object.create(null);
  for (const p of ruleProviderPolicies) map[p.name] = p.fields || {};
  return map;
}
function batchEnable(enable) {
  if (!picked.size || tab !== 'rule') return;
  const failures = [];
  let updated = 0;
  checkpoint();
  rulePolicies.forEach((row, idx) => {
    if (!picked.has(row)) return;
    if (row.mode === 'comment') {
      failures.push('第 ' + (idx + 1) + ' 行为纯注释，已跳过');
      return;
    }
    row.enabled = !!enable;
    updated++;
  });
  if (!updated) {
    historyStack.pop();
    showBatchResult('没有可' + (enable ? '启用' : '禁用') + '的规则', 'warn', failures);
    return;
  }
  picked.clear();
  commitPolicy();
  const label = enable ? '启用' : '禁用';
  showBatchResult('批量' + label + '完成：成功 ' + updated + ' 条' + (failures.length ? '，跳过 ' + failures.length + ' 条' : ''), failures.length ? 'warn' : 'success', failures);
}
function batchTarget() {
  const name = el('batchTarget').value.trim();
  if (!name || name.includes(',')) return toast('请输入有效策略',true);
  const targets = new Set([...builtins, ...groupPolicies.map(g => g.name), ...policyNodes()]);
  if (!targets.has(name)) return toast('目标策略不存在：' + name, true);
  checkpoint();
  const failures = [];
  let updated = 0;
  rulePolicies.forEach((row, idx) => {
    if (!picked.has(row)) return;
    if (row.mode === 'comment') {
      failures.push('第 ' + (idx + 1) + ' 行为纯注释，无法修改策略');
      return;
    }
    const prevTarget = row.target;
    row.target = name;
    const clients = Array.isArray(row.clients) && row.clients.length ? row.clients : ['mihomo', 'clash'];
    if (clients.includes('clash') && CLIENT_PROFILES.clash.unsupportedActions.includes(name)) {
      row.target = prevTarget;
      failures.push('第 ' + (idx + 1) + ' 行 (' + serializeRuleClient(row) + ')：包含 Clash Classic 范围，不支持动作 ' + name + '（已保留原策略 ' + prevTarget + '）');
      return;
    }
    updated++;
  });
  if (!updated) {
    historyStack.pop();
    showBatchResult('批量修改策略未更新任何规则', 'warn', failures);
    return toast(failures[0] || '未修改任何规则', true);
  }
  picked.clear();
  commitPolicy();
  showBatchResult('批量修改策略为「' + name + '」：成功 ' + updated + ' 条' + (failures.length ? '，失败 ' + failures.length + ' 条' : ''), failures.length ? 'warn' : 'success', failures);
}
function batchClients() {
  if (!picked.size || tab !== 'rule') return;
  const scope = el('batchClientScope')?.value || 'all';
  const nextClients = scope === 'mihomo' ? ['mihomo'] : scope === 'clash' ? ['clash'] : ['mihomo', 'clash'];
  const providerMap = providerMapFromPolicies();
  checkpoint();
  const failures = [];
  let updated = 0;
  rulePolicies.forEach((row, idx) => {
    if (!picked.has(row)) return;
    if (row.mode === 'comment') {
      failures.push('第 ' + (idx + 1) + ' 行为纯注释，已跳过');
      return;
    }
    if (nextClients.includes('clash')) {
      const testRow = { ...row, clients: nextClients };
      const reasons = ruleCompatibilityIssues(testRow, providerMap, 'clash');
      if (reasons.length) {
        failures.push('第 ' + (idx + 1) + ' 行 (' + serializeRuleClient(row) + ')：' + reasons.join('；'));
        return;
      }
    }
    row.clients = nextClients.slice();
    row.comment = buildRuleComment(row);
    updated++;
  });
  if (!updated) {
    historyStack.pop();
    showBatchResult('批量修改适用客户端未成功：所选规则均存在兼容性限制', 'error', failures);
    return;
  }
  picked.clear();
  commitPolicy();
  const label = scope === 'mihomo' ? '仅 Mihomo' : scope === 'clash' ? '仅 Clash Classic' : 'Mihomo + Clash';
  showBatchResult('批量修改客户端为「' + label + '」：成功 ' + updated + ' 条' + (failures.length ? '，跳过不兼容 ' + failures.length + ' 条' : ''), failures.length ? 'warn' : 'success', failures);
}
function batchMoveSelected() {
  if (!picked.size || tab !== 'rule' || sortMode !== 'order') return;
  const posMode = el('batchMovePos')?.value || 'top';
  const selectedRows = rulePolicies.filter(r => picked.has(r) && r.type !== 'MATCH');
  if (!selectedRows.length) return toast('兜底 MATCH 不参与批量移动', true);
  checkpoint();
  const remaining = rulePolicies.filter(r => !picked.has(r) || r.type === 'MATCH');
  if (posMode === 'top') {
    rulePolicies = selectedRows.concat(remaining);
  } else {
    const matchAt = remaining.findIndex(r => r.type === 'MATCH');
    const at = matchAt < 0 ? remaining.length : matchAt;
    rulePolicies = remaining.slice(0, at).concat(selectedRows, remaining.slice(at));
  }
  commitPolicy();
  showBatchResult('已将 ' + selectedRows.length + ' 条规则移动至' + (posMode === 'top' ? '列表顶部' : ' MATCH 规则前'), 'success');
}
function fixIncompatibleToMihomo() {
  const providerMap = providerMapFromPolicies();
  let fixed = 0;
  checkpoint();
  rulePolicies.forEach(row => {
    if (row.mode === 'comment') return;
    if (ruleCompatibilityIssues(row, providerMap, 'clash').length) {
      row.clients = ['mihomo'];
      row.comment = buildRuleComment(row);
      fixed++;
    }
  });
  if (!fixed) { historyStack.pop(); return toast('没有需要调整的 Clash 不兼容规则'); }
  commitPolicy();
  showBatchResult('已将 ' + fixed + ' 条不兼容 Clash Classic 的规则设为「仅 Mihomo / Clash Verge」', 'success');
}
function requestBatchDelete() {
  if (!picked.size) return;
  const box = el('batchDeleteConfirm');
  if (!box) return deleteRows();
  const hasMatch = tab === 'rule' && [...picked].some(r => r.type === 'MATCH');
  el('batchDeleteConfirmText').textContent = '确认删除选中的 ' + picked.size + ' 项' + (hasMatch ? '（注意：包含兜底 MATCH 规则！）' : '') + '？删除后可通过「撤销」恢复。';
  box.hidden = false;
}
function confirmBatchDelete() {
  if (el('batchDeleteConfirm').hidden) return;
  cancelBatchDelete();
  deleteRows();
}
function cancelBatchDelete() {
  if (el('batchDeleteConfirm')) el('batchDeleteConfirm').hidden = true;
}
function deleteRows(index) {
  const doomed = index == null ? picked : new Set([items()[index]]);
  if (!doomed.size) return;
  if (tab !== 'rule') {
    if (errors.rule || errors.provider || errors.group) return toast('请先修复 YAML', true);
    const names = new Set([...doomed].map(row => row.name));
    const ref = rulePolicies.findIndex(r => tab === 'group' ? names.has(r.target) : r.type === 'RULE-SET' && names.has(r.value));
    if (ref >= 0) return toast('第 ' + (ref+1) + ' 条规则仍在引用，请先调整规则', true);
    if (tab === 'group' && ruleProviderPolicies.some(p=>names.has(p.fields.proxy))) return toast('Rule Provider 仍在引用该代理组',true);
    if (tab === 'group' && doomed.size >= groupPolicies.length) return toast('至少保留一个代理组', true);
  }
  checkpoint();
  const deletedCount = doomed.size;
  const kept = items().filter(row => !doomed.has(row));
  if (tab === 'group') {
    const ids = new Set([...doomed].map(g => g.id));
    groupPolicies = kept;
    for (const group of kept) {
      group.linkedGroups = group.linkedGroups.filter(id => !ids.has(id));
      group.proxyOrder = (group.proxyOrder || []).filter(id => !ids.has(id));
    }
  } else if (tab === 'provider') ruleProviderPolicies = kept;
  else rulePolicies = kept;
  for (const row of doomed) { picked.delete(row); expanded.delete(row); }
  commitPolicy();
  if (index == null) showBatchResult('已删除 ' + deletedCount + ' 项（可点击「撤销」恢复）', 'info');
}
function renamePolicy(i, input) {
  const row = items()[i], name = input.value.trim();
  input.value = name;
  if (name === row.name) return;
  if (errors.rule || errors.provider || errors.group || !name || name.includes(',') || items().some(r => r.name === name) || (tab === 'group' && builtins.includes(name))) {
    input.value = row.name;
    return toast(errors.rule || '名称为空、重复或包含逗号',true);
  }
  checkpoint();
  let changed = false;
  for (const r of rulePolicies) {
    if (tab === 'group' && r.target === row.name) { r.target = name; changed = true; }
    if (tab === 'provider' && r.type === 'RULE-SET' && r.value === row.name) { r.value = name; changed = true; }
  }
  if (tab === 'group') {
    for (const provider of ruleProviderPolicies) {
      if (provider.fields.proxy === row.name) {
        provider.fields.proxy = name;
        ruleProvidersEditor.value = serializeRuleProvidersClient(ruleProviderPolicies);
      }
    }
  }
  row.name = name;
  if (changed) rulesEditor.value = serializeRulesClient(rulePolicies);
  commitPolicy();
}
function insertionIndex() {
  const i = rulePolicies.findIndex(r => r.type === 'MATCH');
  return i < 0 ? rulePolicies.length : i;
}
function reveal(row) {
  el('policyQuery').value = el('policyType').value = '';
  if (el('ruleStatusFilter')) el('ruleStatusFilter').value = '';
  if (el('ruleTargetFilter')) el('ruleTargetFilter').value = '';
  if (el('ruleClientFilter')) el('ruleClientFilter').value = '';
  sortMode = 'order';
  if (el('ruleSortMode')) el('ruleSortMode').value = 'order';
  picked.clear();
  const i = items().indexOf(row);
  page = Math.floor(i / pageSize);
  commitPolicy();
  const node = el('policyRow'+i);
  node?.scrollIntoView?.({block:'nearest'});
  node?.querySelector('[data-edit]')?.focus?.({preventScroll:true});
}
function openPrimaryAdd() {
  if (tab === 'rule') return openRuleDrawer(-1);
  return insertPolicy();
}
function insertPolicy(i, copy = false) {
  if (errors[tab]) return toast(errors[tab],true);
  checkpoint();
  const list = items();
  let n = list.length+1, row;
  if (tab === 'rule') {
    if (copy) {
      const src = list[i];
      row = { ...src, clients: Array.isArray(src.clients) ? src.clients.slice() : ['mihomo', 'clash'] };
    } else {
      row = { ...ruleParts('DOMAIN-SUFFIX,example.com,' + groupPolicies[0].name), enabled: true, note: '', clients: ['mihomo', 'clash'], comment: '', mode: 'form' };
    }
    if (copy && row.type === 'MATCH') { historyStack.pop(); return toast('只应保留一条 MATCH',true); }
    if (copy) i++;
    if (i == null) i = insertionIndex();
  } else if (tab === 'provider') {
    while (list.some(r => r.name === 'ruleset-'+n)) n++;
    row = {name:'ruleset-'+n, fields:{type:'http',behavior:'classical',url:'',path:'./ruleset/ruleset-'+n+'.yaml',interval:86400}};
  } else {
    while (list.some(r => r.name === 'Proxy Group '+n)) n++;
    row = normalizeGroups([{name:'Proxy Group '+n, id:'group-'+Date.now().toString(36)+'-'+n}])[0];
  }
  list.splice(i ?? list.length,0,row);
  reveal(row);
}
function pasteRules() {
  if (errors.rule) return toast(errors.rule,true);
  try {
    const scope = el('pasteClientScope')?.value || 'all';
    const scopeClients = scope === 'mihomo' ? ['mihomo'] : scope === 'clash' ? ['clash'] : ['mihomo', 'clash'];
    const rows = readRules(el('pasteInput').value.replace(/^\\s*rules:\\s*/,''),true);
    const existing = new Set(rulePolicies.map(ruleIdentity));
    const added = rows.filter(r => {
      if (r.mode === 'form' && scope !== 'all' && (!r.clients || (r.clients.includes('mihomo') && r.clients.includes('clash')))) {
        r.clients = scopeClients.slice();
        r.comment = buildRuleComment(r);
      }
      const key = ruleIdentity(r);
      if (existing.has(key)) return false;
      existing.add(key);
      return true;
    });
    if (!added.length) return toast('没有新规则，已跳过重复项');
    const fallbacks = rulePolicies.filter(r => r.type === 'MATCH');
    for (const row of added) {
      if (row.type !== 'MATCH') continue;
      if (conflictingMatch(fallbacks, row) >= 0) throw Error('同一客户端只应启用一条 MATCH');
      fallbacks.push(row);
    }
    checkpoint();
    const at = insertionIndex();
    rulePolicies = rulePolicies.slice(0,at).concat(added.filter(r => r.type !== 'MATCH'),rulePolicies.slice(at),added.filter(r => r.type === 'MATCH'));
    el('pasteInput').value = ''; el('pasteBox').hidden = true;
    reveal(added[0]);
    const skipped = rows.length - added.length;
    toast('已导入 '+added.length+' 条，跳过重复 '+skipped+' 条');
    showBatchResult('粘贴导入完成：新增 ' + added.length + ' 条' + (skipped ? '，跳过重复 ' + skipped + ' 条' : ''), 'success');
  } catch (e) { toast(e.message,true); }
}
function movePolicy(from, to, filtered = true) {
  if (tab === 'rule' && sortMode !== 'order') return;
  const list = items();
  if (!Number.isInteger(to) || to < 0 || to >= list.length || from === to) return;
  const slots = filtered ? matches : list.map((_,i) => i);
  const start = slots.indexOf(from), end = slots.indexOf(to);
  if (start < 0 || end < 0) return;
  checkpoint();
  const rows = slots.map(i => list[i]);
  rows.splice(end,0,rows.splice(start,1)[0]);
  slots.forEach((i,k) => list[i] = rows[k]);
  if (filtered) page = Math.floor(end / pageSize);
  commitPolicy();
}
function jumpPolicy(i) {
  openJumpRowModal(i);
}
function openJumpRowModal(i) {
  if (tab === 'rule' && sortMode !== 'order') return;
  const list = items();
  if (i < 0 || i >= list.length) return;
  jumpTargetIndex = i;
  if (el('jumpRowTitle')) el('jumpRowTitle').textContent = '移动第 ' + (i + 1) + ' 行优先级';
  if (el('jumpRowLabel')) el('jumpRowLabel').textContent = '目标全局位置（1–' + list.length + '）：';
  const input = el('jumpRowInput');
  if (input) {
    input.max = String(list.length);
    input.value = String(i + 1);
  }
  el('jumpRowModal')?.classList?.add('open');
  setTimeout(() => el('jumpRowInput')?.focus?.(), 60);
}
function setJumpBeforeMatch() {
  const idx = insertionIndex();
  const pos = jumpTargetIndex >= 0 && jumpTargetIndex < idx ? idx : idx + 1;
  if (el('jumpRowInput')) el('jumpRowInput').value = String(Math.max(1, Math.min(items().length, pos)));
}
function submitJumpRow() {
  const n = Number(el('jumpRowInput')?.value);
  if (!Number.isInteger(n) || n < 1 || n > items().length) return toast('位置超出范围（1–' + items().length + '）', true);
  const from = jumpTargetIndex;
  closeModal();
  movePolicy(from, n - 1, false);
  resetRuleFilters();
  page = Math.floor((n - 1) / pageSize);
  renderPolicies();
  el('policyRow' + (n - 1))?.scrollIntoView?.({block:'nearest'});
  toast('已移动到第 ' + n + ' 行');
}
function jumpToMatchRule() {
  if (tab !== 'rule') changeTab('rule');
  const idx = rulePolicies.findIndex(r => r.type === 'MATCH');
  if (idx < 0) return toast('当前列表尚未设置 MATCH 兜底规则', true);
  resetRuleFilters();
  page = Math.floor(idx / pageSize);
  renderPolicies();
  el('policyRow' + idx)?.scrollIntoView?.({block:'center'});
}
function beginDrag(i,event) {
  if (tab === 'rule' && sortMode !== 'order') {
    event.preventDefault?.();
    return toast('请先切回「按匹配顺序」视图再调整优先级', true);
  }
  activeDrag = items()[i];
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain',String(i));
}
function finishDrag(i,event) {
  if (!activeDrag) return;
  event.preventDefault();
  event.currentTarget.classList.remove('drag-over');
  const from = items().indexOf(activeDrag);
  activeDrag = null;
  movePolicy(from,i);
}
function toggleRuleEnabled(i, checked) {
  const row = rulePolicies[i];
  if (!row || row.mode === 'comment') return;
  checkpoint();
  row.enabled = !!checked;
  commitPolicy();
}
function computeRuleWarnings(row, seen, targets, providers, providerMap) {
  const issues = [];
  const text = ruleIdentity(row);
  if (seen.has(text)) issues.push({ level: 'warn', text: '重复规则' });
  seen.add(text);
  if (!targets.has(row.target)) issues.push({ level: 'error', text: '策略不存在' });
  if (row.type === 'RULE-SET' && !providers.has(row.value)) issues.push({ level: 'error', text: 'Provider 不存在' });
  for (const f of validateRuleFormat(row)) issues.push({ level: f.level, text: f.message });
  if (clientTarget === 'clash' || clientTarget === 'all') {
    for (const c of ruleCompatibilityIssues(row, providerMap, 'clash')) issues.push({ level: 'warn', text: c });
  }
  return issues;
}
function editPolicy(i, field, input) {
  const row = items()[i], obj = row.fields || row;
  if (!input.dataset.started) { checkpoint(); input.dataset.started = '1'; }
  const value = input.type === 'checkbox' ? input.checked : input.value;
  if (field === 'interval') {
    if (!value) delete obj.interval; else obj.interval = Number(value);
  } else if (field === 'format' && !value) delete obj.format;
  else obj[field] = value;
  if (tab === 'rule' && field === 'type' && value === 'MATCH') { row.value = ''; row.noResolve = false; }
  commitPolicy(tab,field === 'type');
  if (tab === 'rule' && field !== 'type') {
    const warning = el('policyRow'+i)?.querySelector('.policy-warning');
    if (warning) {
      const targets = new Set([...builtins, ...groupPolicies.map(g => g.name), ...policyNodes()]);
      const providers = new Set(ruleProviderPolicies.map(r => r.name));
      const key = ruleIdentity(row);
      const duplicate = rulePolicies.some(other => other !== row && key === ruleIdentity(other));
      const missing = row.type === 'RULE-SET' && !providers.has(row.value);
      const invalid = !targets.has(row.target);
      const fmtMsgs = validateRuleFormat(row).map(x => x.message);
      const compatMsgs = (clientTarget === 'clash' || clientTarget === 'all') ? ruleCompatibilityIssues(row, providerMapFromPolicies(), 'clash') : [];
      warning.textContent = [missing && 'Provider 不存在', invalid && '策略不存在', duplicate && '重复规则', ...fmtMsgs, ...compatMsgs].filter(Boolean).join(' · ');
    }
  }
}
function options(values, current) {
  return [...new Set(values.concat(current ?? []))].map(v => '<option value="'+escapeText(v)+'"'+(v === current ? ' selected' : '')+'>'+escapeText(v || '默认')+'</option>').join('');
}
function policyRow(row,i,position,warning,catalog,meta = {}) {
  const obj = row.fields || row;
  const open = expanded.has(row);
  const input = (key,label,attrs='') => \`<input data-edit aria-label="\${label}" placeholder="\${label}" value="\${escapeText(String(obj[key] ?? ''))}" \${attrs} oninput="editPolicy(\${i},'\${key}',this)" onblur="delete this.dataset.started">\`;
  const select = (key,label,values) => \`<select aria-label="\${label}" onchange="editPolicy(\${i},'\${key}',this);delete this.dataset.started">\${options(values,obj[key] || '')}</select>\`;
  const name = \`<input data-edit aria-label="名称" \${tab === 'group' ? 'maxlength="64"' : ''} value="\${escapeText(row.name)}" onchange="renamePolicy(\${i},this)" onkeydown="if(event.key==='Enter')this.blur()">\`;
  let fields, detail = '', statusCell = '';
  const canReorder = tab !== 'rule' || sortMode === 'order';
  if (tab === 'group') {
    statusCell = '<td><span class="rule-chip chip-cyan">启用</span></td>';
    fields = name + select('type','类型',['select','url-test','fallback','load-balance']) + \`<span>引用 \${row.linkedGroups.length} 组 · 来源 \${catalog.filter(s=>s.ids.every(id=>!row.excluded.includes(id))).length}</span>\`;
    if (open) detail = groupDetail(row,i,catalog);
  } else if (tab === 'provider') {
    const refCount = meta.providerRefs ? (meta.providerRefs.get(row.name) || 0) : 0;
    const isMrs = String(obj.format || '').toLowerCase() === 'mrs';
    statusCell = '<td><span class="rule-chip ' + (isMrs ? 'chip-indigo' : 'chip-emerald') + '">' + (isMrs ? '仅 Mihomo' : '通用') + '</span></td>';
    fields = name + select('behavior','行为',['classical','ipcidr','domain']) + (obj.type === 'file' ? input('path','路径') : obj.type === 'inline' ? '<span>内联规则 · YAML 编辑</span>' : input('url','URL'));
    detail = open ? '<div class="policy-tools">'+select('type','来源类型',['http','file','inline'])+select('format','格式',['','yaml','text','mrs'])+input('path','路径')+input('interval','间隔（秒）','type="number" min="1"')+'</div><small>被 '+refCount+' 条规则引用 · '+(isMrs ? 'mrs 二进制格式仅 Mihomo 支持，Clash Classic 不支持' : '其他字段可在下方 YAML 中编辑')+'</small>' : '';
  } else if (row.mode === 'comment') {
    statusCell = '<td><span class="rule-chip chip-slate">注释</span></td>';
    fields = '<span class="policy-comment">'+escapeText(row.raw)+'</span>';
  } else {
    const isEnabled = row.enabled !== false;
    statusCell = \`<td><label class="rule-toggle" title="\${isEnabled ? '点击禁用此规则' : '点击启用此规则'}"><input type="checkbox" aria-label="启用第 \${i+1} 行" \${isEnabled ? 'checked' : ''} onchange="toggleRuleEnabled(\${i}, this.checked)"><span class="rule-toggle-track"></span></label></td>\`;
    fields = select('type','规则类型',RULE_TYPES) + (row.type === 'RULE-SET'
      ? input('value','规则集名称','data-choices="ruleProviderOptions" autocomplete="off"')
      : input('value','匹配内容',row.type === 'MATCH' ? 'disabled' : '')) +
      input('target','策略','data-choices="rulePolicyOptions" autocomplete="off"');
    const clients = Array.isArray(row.clients) && row.clients.length ? row.clients : ['mihomo', 'clash'];
    const clientBadge = clients.includes('mihomo') && clients.includes('clash')
      ? '<span class="rule-chip chip-slate">Mihomo + Clash</span>'
      : clients.includes('mihomo')
      ? '<span class="rule-chip chip-indigo">仅 Mihomo</span>'
      : '<span class="rule-chip chip-amber">仅 Clash</span>';
    const noteText = row.note || parseRuleCommentMeta(row.comment).note;
    const chips = [
      !isEnabled ? '<span class="rule-chip chip-slate">已禁用</span>' : '',
      row.type === 'MATCH' ? '<span class="rule-chip chip-emerald">兜底 MATCH</span>' : '',
      meta.afterMatch ? '<span class="rule-chip chip-rose">位于 MATCH 后 · 不生效</span>' : '',
      row.noResolve ? '<span class="rule-chip chip-cyan">no-resolve</span>' : '',
      clientBadge,
      noteText ? '<span class="rule-chip"># ' + escapeText(noteText) + '</span>' : ''
    ].filter(Boolean).join('');
    fields += chips ? '<div class="rule-meta-strip" style="grid-column:1/-1;">' + chips + '</div>' : '';
    if (open && row.type !== 'MATCH') detail = \`<label><input type="checkbox" \${row.noResolve?'checked':''} onchange="editPolicy(\${i},'noResolve',this);delete this.dataset.started"> no-resolve</label>\`;
  }
  const rowClasses = [];
  if (tab === 'rule' && row.enabled === false && row.mode !== 'comment') rowClasses.push('rule-row-disabled');
  if (tab === 'rule' && i === ruleTestMatchIndex) rowClasses.push('rule-row-hit');
  const prioritySub = meta.isFiltered && tab === 'rule' ? '<span class="priority-sub">筛选 #' + (position + 1) + '</span>' : '';
  return \`<tr id="policyRow\${i}" class="\${rowClasses.join(' ')}" ondragover="if(activeDrag){event.preventDefault();this.classList.add('drag-over')}" ondragleave="this.classList.remove('drag-over')" ondrop="finishDrag(\${i},event)">
    <td><input type="checkbox" aria-label="选择第 \${i+1} 行" \${picked.has(row)?'checked':''} onclick="handleRowCheckClick(event,\${i})"></td>
    <td><div class="priority-col"><span class="drag-handle" draggable="\${canReorder ? 'true' : 'false'}" ondragstart="beginDrag(\${i},event)" ondragend="activeDrag=null" title="\${canReorder ? '拖动排序（优先级 #' + (i+1) + '）' : '切回按匹配顺序后可拖动'}">⠿ \${i+1}</span>\${prioritySub}</div></td>
    \${statusCell}
    <td class="col-main"><div class="policy-fields">\${fields}</div><small class="policy-warning\${meta.hasError ? ' is-error' : ''}">\${escapeText(warning)}</small></td>
    <td><div class="policy-actions">
      \${tab==='rule' && row.mode!=='comment' ? '<button type="button" title="完整编辑" onclick="openRuleDrawer('+i+')">编辑</button>' : ''}
      <button type="button" title="上移" onclick="movePolicy(\${i},\${matches[position-1]})" \${position && canReorder ?'':'disabled'}>↑</button>
      <button type="button" title="下移" onclick="movePolicy(\${i},\${matches[position+1]})" \${position+1<matches.length && canReorder ?'':'disabled'}>↓</button>
      <button type="button" title="移到指定行" onclick="jumpPolicy(\${i})" \${canReorder ? '' : 'disabled'}>移动</button>
      <button type="button" title="在此行前插入" onclick="insertPolicy(\${i})">插入</button>
      \${tab==='rule'?'<button type="button" title="复制一条相似规则" onclick="insertPolicy('+i+',true)">复制</button>':''}
      \${tab==='rule' && (row.type==='MATCH'||row.mode==='comment')?'':\`<button type="button" aria-expanded="\${open}" onclick="toggleDetail(\${i})">\${open?'收起':row.noResolve?'NR ✓':'高级'}</button>\`}
      <button type="button" title="删除" class="policy-delete" onclick="deleteRows(\${i})">×</button>
    </div></td></tr>\` + (detail ? '<tr><td class="policy-detail" colspan="5">'+detail+'</td></tr>' : '');
}
function toggleDetail(i) {
  const row = items()[i];
  if (expanded.has(row)) expanded.delete(row); else expanded.add(row);
  renderPolicies();
}
function policyNodes() {
  if (!el('useNodes').checked) return [];
  try { return normalizeInput(parseInput(sourceEditor.value)).nodes.map(n=>n.name); }
  catch { return []; }
}
function renderPolicies() {
  const list = items(), catalog = sourceCatalog();
  el('batchMoveBtn').disabled = el('batchMovePos').disabled = sortMode !== 'order';
  const targets = new Set([...builtins,...groupPolicies.map(g=>g.name),...policyNodes()]);
  const providers = new Set(ruleProviderPolicies.map(r=>r.name));
  const providerMap = providerMapFromPolicies();
  el('rulePolicyOptions').innerHTML = options([...targets]);
  el('ruleProviderOptions').innerHTML = options([...providers]);
  for (const kind of tabs) {
    el(kind+'Count').textContent = items(kind).length;
    el(kind+'Tab').setAttribute('aria-pressed',String(tab===kind));
  }
  if (el('navRuleCount')) el('navRuleCount').textContent = rulePolicies.filter(r => r.mode !== 'comment').length;
  el('policyUndo').disabled = !historyStack.length;
  el('ruleYaml').hidden = tab !== 'rule';
  el('providerYaml').hidden = tab !== 'provider';
  el('pasteToggle').hidden = tab !== 'rule';
  if (el('ruleFilterRow')) el('ruleFilterRow').hidden = tab !== 'rule';
  if (el('clientCompatBar')) el('clientCompatBar').hidden = tab === 'group';
  if (el('ruleStatsBar')) el('ruleStatsBar').hidden = tab !== 'rule';
  if (el('addPolicyBtn')) el('addPolicyBtn').textContent = tab === 'rule' ? '＋ 新增规则' : tab === 'provider' ? '＋ 新增 Rule Provider' : '＋ 新增代理组';
  if (el('policyStatusCol')) el('policyStatusCol').textContent = tab === 'rule' ? '启用' : tab === 'provider' ? '兼容' : '状态';
  el('policyHeading').textContent = {rule:'规则类型 / 匹配内容 / 目标策略',group:'名称 / 类型 / 分配',provider:'名称 / 行为 / 来源'}[tab];
  const q = el('policyQuery').value.trim().toLowerCase();
  const category = el('policyType').value;
  const statusFilter = el('ruleStatusFilter')?.value || '';
  const targetFilter = el('ruleTargetFilter')?.value || '';
  const clientFilter = el('ruleClientFilter')?.value || '';
  if (el('ruleTargetFilter')) {
    const usedTargets = new Set(rulePolicies.filter(r => r.mode !== 'comment').map(r => r.target).filter(Boolean));
    el('ruleTargetFilter').innerHTML = '<option value="">全部策略</option>' + options([...usedTargets, ...targets], targetFilter || undefined);
  }
  const types = new Set(), seen = new Set(), warnings = [], hasErrors = [];
  const matchedClients = new Set(), afterMatch = new Set();
  const providerRefs = new Map();
  if (tab === 'provider') {
    for (const r of rulePolicies) {
      if (r.type === 'RULE-SET' && r.value) providerRefs.set(r.value, (providerRefs.get(r.value) || 0) + 1);
    }
  }
  let enabledCount = 0, disabledCount = 0, warnCount = 0, clashIncompatCount = 0;
  matches = [];
  list.forEach((r,i) => {
    const type = r.fields?.behavior || r.type || '其他';
    types.add(type);
    const noteText = r.mode === 'form' ? (r.note || parseRuleCommentMeta(r.comment).note) : '';
    const text = tab==='rule' ? (serializeRuleClient(r) + ' ' + noteText) : r.name+' '+type+' '+(r.fields ? JSON.stringify(r.fields) : r.url);
    let rowIssues = [];
    if (tab==='rule' && r.mode!=='comment') {
      if (r.enabled === false) disabledCount++; else enabledCount++;
      rowIssues = computeRuleWarnings(r, seen, targets, providers, providerMap);
      const active = activeClientsFor(r, providerMap).filter(c => clientTarget === 'all' || c === clientTarget);
      const blocked = active.filter(c => matchedClients.has(c));
      if (blocked.length) {
        if (blocked.length === active.length) afterMatch.add(i);
        rowIssues.push({ level: 'warn', text: blocked.map(c => CLIENT_PROFILES[c].shortName).join('、') + ' 下位于 MATCH 之后，不会执行' });
      }
      if (r.type === 'MATCH') active.forEach(c => matchedClients.add(c));
      if (rowIssues.length) warnCount++;
      if (ruleCompatibilityIssues(r, providerMap, 'clash').length) clashIncompatCount++;
    } else if (tab === 'provider') {
      const fmt = String(r.fields?.format || '').toLowerCase();
      if (r.fields?.type === 'http' && !/^https?:\\/\\//i.test(r.fields?.url || '')) rowIssues.push({ level: 'error', text: '缺少有效的 HTTP(S) URL' });
      if (fmt === 'mrs' && (clientTarget === 'clash' || clientTarget === 'all')) rowIssues.push({ level: 'warn', text: 'Clash Classic 不支持 mrs 格式' });
    }
    warnings[i] = rowIssues.map(x => x.text).join(' · ');
    hasErrors[i] = rowIssues.some(x => x.level === 'error');
    const clients = Array.isArray(r.clients) && r.clients.length ? r.clients : ['mihomo', 'clash'];
    const isAllClients = clients.includes('mihomo') && clients.includes('clash');
    let pass = text.toLowerCase().includes(q);
    if (pass && category) {
      if (category === '异常') pass = rowIssues.length > 0;
      else if (category === '重复规则') pass = rowIssues.some(x => x.text === '重复规则');
      else pass = type === category;
    }
    if (pass && tab === 'rule' && statusFilter) {
      if (statusFilter === 'enabled') pass = r.mode !== 'comment' && r.enabled !== false;
      else if (statusFilter === 'disabled') pass = r.mode !== 'comment' && r.enabled === false;
    }
    if (pass && tab === 'rule' && targetFilter) pass = r.target === targetFilter;
    if (pass && tab === 'rule' && clientFilter) {
      if (clientFilter === 'all') pass = isAllClients;
      else if (clientFilter === 'mihomo-only') pass = clients.includes('mihomo') && !clients.includes('clash');
      else if (clientFilter === 'clash-only') pass = clients.includes('clash') && !clients.includes('mihomo');
      else if (clientFilter === 'clash-incompat') pass = ruleCompatibilityIssues(r, providerMap, 'clash').length > 0;
    }
    if (pass) matches.push(i);
  });
  // Keep selections across pages, but never act on rows hidden by an edit.
  if (picked.size) {
    const visible = new Set(matches.map(i => list[i]));
    for (const row of picked) {
      if (!visible.has(row)) { picked.delete(row); cancelBatchDelete(); }
    }
  }
  if (tab === 'rule' && sortMode !== 'order') {
    matches.sort((a, b) => {
      const ra = list[a], rb = list[b];
      if (sortMode === 'type') return String(ra.type || '').localeCompare(String(rb.type || '')) || a - b;
      if (sortMode === 'target') return String(ra.target || '').localeCompare(String(rb.target || '')) || a - b;
      if (sortMode === 'status') return ((rb.enabled !== false ? 1 : 0) - (ra.enabled !== false ? 1 : 0)) || a - b;
      return a - b;
    });
  }
  if (el('statRuleEnabled')) el('statRuleEnabled').innerHTML = '已启用 <b>' + enabledCount + '</b>';
  if (el('statRuleDisabled')) el('statRuleDisabled').innerHTML = '已禁用 <b>' + disabledCount + '</b>';
  if (el('statRuleWarn')) {
    el('statRuleWarn').innerHTML = '异常 <b>' + warnCount + '</b>';
    el('statRuleWarn').classList.toggle('has-warn', warnCount > 0);
  }
  const compatBanner = el('clientCompatBanner');
  if (compatBanner) {
    if (tab !== 'group' && (clientTarget === 'clash' || clientTarget === 'all') && clashIncompatCount > 0) {
      compatBanner.innerHTML = '<div><b>兼容提示：</b>当前有 <b>' + clashIncompatCount + '</b> 条规则在 <b>Clash Classic</b> 下不受支持（已标注原因）。Mihomo / Clash Verge 可正常使用。</div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn btn-sm" onclick="el(\\'ruleClientFilter\\').value=\\'clash-incompat\\';filterPolicies()">筛选不兼容项</button><button type="button" class="btn btn-sm" onclick="fixIncompatibleToMihomo()">设为仅 Mihomo</button></div>';
      compatBanner.hidden = false;
    } else {
      compatBanner.hidden = true;
    }
  }
  const isFiltered = !!(q || category || statusFilter || targetFilter || clientFilter);
  if (el('clearRuleFiltersBtn')) el('clearRuleFiltersBtn').hidden = !isFiltered && sortMode === 'order';
  const orderNotice = el('orderNoticeBar');
  if (orderNotice) {
    if (tab === 'rule' && sortMode !== 'order') {
      orderNotice.className = 'rule-notice-bar warn';
      orderNotice.innerHTML = '<span>当前处于分组/查看排序模式，拖拽和上下移动已暂停以避免误改执行顺序。</span><button type="button" class="btn btn-sm" onclick="el(\\'ruleSortMode\\').value=\\'order\\';changeSortMode(\\'order\\')">切回匹配顺序</button>';
      orderNotice.hidden = false;
    } else if (tab === 'rule' && isFiltered) {
      orderNotice.className = 'rule-notice-bar info';
      orderNotice.innerHTML = '<span>当前筛选显示 <b>' + matches.length + ' / ' + list.length + '</b> 条规则：拖拽或上下移动将在筛选命中的槽位之间调整顺序，未命中规则的相对位置保持不变；精确调整全局行号请点「移动」。</span>';
      orderNotice.hidden = false;
    } else {
      orderNotice.hidden = true;
    }
  }
  el('policyType').innerHTML = '<option value="">全部分类</option>'+options([...types,...(tab==='rule'?['异常','重复规则']:[])],category || undefined);
  const pages = Math.max(1,Math.ceil(matches.length/pageSize));
  page = Math.max(0,Math.min(page,pages-1));
  const start = page*pageSize;
  el('policySummary').textContent = matches.length+' 条 · '+(page+1)+' / '+pages+' 页';
  el('policyPrev').disabled = !page;
  el('policyNext').disabled = page+1===pages;
  const root = el('policyRows'), scroll = el('policyScroll');
  const top = scroll.scrollTop, left = scroll.scrollLeft;
  const emptyAction = !list.length && tab === 'rule' && !errors[tab]
    ? '<tr><td colspan="5" style="text-align:center;padding:28px 12px;">暂无分流规则 · <button type="button" class="btn btn-primary btn-sm" onclick="openRuleDrawer(-1)">＋ 新建第一条规则</button> <button type="button" class="btn btn-sm" onclick="togglePasteBox()">粘贴批量导入</button></td></tr>'
    : '<tr><td colspan="5" style="text-align:center;padding:24px 12px;">'+escapeText(errors[tab] || (isFiltered ? '没有符合筛选条件的规则' : '暂无记录，点击新增开始编辑'))+(isFiltered ? ' <button type="button" class="btn btn-sm" onclick="resetRuleFilters()">清空筛选</button>' : '')+'</td></tr>';
  root.innerHTML = matches.slice(start,start+pageSize).map((i,j)=>policyRow(list[i],i,start+j,warnings[i],catalog,{
    isFiltered,
    afterMatch: afterMatch.has(i),
    hasError: hasErrors[i],
    providerRefs
  })).join('') || emptyAction;
  scroll.scrollTop = top; scroll.scrollLeft = left;
  selectionState();
  renderGroupManager(catalog);
}
function renderGroupManager(catalog) {
  const container = el('groupManagerRows');
  if (!container) return;
  if (el('groupManagerCount')) el('groupManagerCount').textContent = groupPolicies.length;
  if (!groupPolicies.length) {
    container.innerHTML = '<div class="empty-box"><h4>暂无代理组</h4><p>点击右上角「新增代理组」创建策略组</p></div>';
    return;
  }
  const cat = catalog || sourceCatalog();
  container.innerHTML = groupPolicies.map((g, idx) => {
    const open = expanded.has(g);
    const usedCount = cat.filter(s => s.ids.every(id => !g.excluded.includes(id))).length;
    return '<div class="group-row-item">' +
      '<div class="group-row-head">' +
        '<span class="badge badge-slate">#' + (idx + 1) + '</span>' +
        '<input type="text" maxlength="64" aria-label="代理组名称" value="' + escapeText(g.name) + '" onchange="renameGroupDirect(' + idx + ', this)" onkeydown="if(event.key===\\'Enter\\')this.blur()">' +
        '<select aria-label="代理组类型" onchange="changeGroupTypeDirect(' + idx + ', this.value)">' + options(['select','url-test','fallback','load-balance'], g.type) + '</select>' +
        '<span style="font-size:12px;color:var(--text-muted);">引用 ' + g.linkedGroups.length + ' 组 · 来源 ' + usedCount + '/' + cat.length + '</span>' +
        '<div style="margin-left:auto;display:flex;gap:6px;">' +
          '<button type="button" class="btn btn-sm" onclick="moveGroupDirect(' + idx + ',' + (idx - 1) + ')" ' + (idx ? '' : 'disabled') + '>↑</button>' +
          '<button type="button" class="btn btn-sm" onclick="moveGroupDirect(' + idx + ',' + (idx + 1) + ')" ' + (idx + 1 < groupPolicies.length ? '' : 'disabled') + '>↓</button>' +
          '<button type="button" class="btn btn-sm" aria-expanded="' + open + '" onclick="toggleGroupExpandDirect(' + idx + ')">' + (open ? '收起详情' : '配置成员') + '</button>' +
          '<button type="button" class="btn btn-danger btn-sm" onclick="deleteGroupDirect(' + idx + ')">删除</button>' +
        '</div>' +
      '</div>' +
      (open ? '<div style="margin-top:12px;">' + groupDetail(g, idx, cat) + '</div>' : '') +
    '</div>';
  }).join('');
}
function insertGroupDirect() {
  const prevTab = tab;
  tab = 'group';
  insertPolicy();
  tab = prevTab;
  renderPolicies();
}
function renameGroupDirect(idx, input) {
  const prevTab = tab;
  tab = 'group';
  renamePolicy(idx, input);
  tab = prevTab;
  renderPolicies();
}
function changeGroupTypeDirect(idx, val) {
  checkpoint();
  groupPolicies[idx].type = val;
  commitPolicy('group');
  renderPolicies();
}
function moveGroupDirect(from, to) {
  if (to < 0 || to >= groupPolicies.length || from === to) return;
  checkpoint();
  const moved = groupPolicies.splice(from, 1)[0];
  groupPolicies.splice(to, 0, moved);
  commitPolicy('group');
  renderPolicies();
}
function toggleGroupExpandDirect(idx) {
  const g = groupPolicies[idx];
  if (!g) return;
  if (expanded.has(g)) expanded.delete(g); else expanded.add(g);
  renderGroupManager();
}
function deleteGroupDirect(idx) {
  const prevTab = tab;
  tab = 'group';
  deleteRows(idx);
  tab = prevTab;
  renderPolicies();
}

// Rule Editor Drawer Controllers
function populateRuleDrawerOptions() {
  const typeSel = el('rdType');
  if (!typeSel) return;
  const groups = {
    domain: '域名匹配',
    ruleset: '规则集与 Geo',
    ip: 'IP 与 ASN',
    process: '进程匹配',
    port: '端口与协议',
    fallback: '兜底规则'
  };
  let html = '';
  for (const [cat, title] of Object.entries(groups)) {
    const specs = RULE_TYPE_SPECS.filter(s => s.category === cat);
    if (!specs.length) continue;
    html += '<optgroup label="' + title + '">' + specs.map(s => '<option value="' + s.type + '">' + s.type + ' · ' + s.label + '</option>').join('') + '</optgroup>';
  }
  typeSel.innerHTML = html;
}
function openRuleDrawer(index = -1) {
  if (errors.rule) return toast(errors.rule, true);
  populateRuleDrawerOptions();
  ruleDrawerIndex = index;
  ruleDrawerDirty = false;
  if (el('ruleDrawerDirtyGuard')) el('ruleDrawerDirtyGuard').hidden = true;
  const isEdit = index >= 0 && rulePolicies[index] && rulePolicies[index].mode !== 'comment';
  const row = isEdit ? rulePolicies[index] : {
    type: 'DOMAIN-SUFFIX',
    value: '',
    target: groupPolicies[0]?.name || 'DIRECT',
    noResolve: false,
    enabled: true,
    note: '',
    clients: ['mihomo', 'clash']
  };
  if (el('ruleDrawerTitle')) el('ruleDrawerTitle').textContent = isEdit ? '编辑规则 #' + (index + 1) : '新建分流规则';
  if (el('rulePresetStrip')) el('rulePresetStrip').hidden = isEdit;
  if (el('rdPositionWrap')) el('rdPositionWrap').hidden = isEdit;
  if (el('rdSaveAndNextBtn')) el('rdSaveAndNextBtn').hidden = isEdit;
  el('rdType').value = row.type || 'DOMAIN-SUFFIX';
  if (!el('rdType').value) {
    el('rdType').innerHTML += '<option value="' + escapeText(row.type) + '">' + escapeText(row.type) + '</option>';
    el('rdType').value = row.type;
  }
  el('rdValue').value = row.value || '';
  el('rdTarget').value = row.target || (groupPolicies[0]?.name || 'DIRECT');
  el('rdNote').value = row.note !== undefined ? row.note : parseRuleCommentMeta(row.comment).note;
  el('rdEnabled').checked = row.enabled !== false;
  el('rdNoResolve').checked = !!row.noResolve;
  const clients = Array.isArray(row.clients) && row.clients.length ? row.clients : ['mihomo', 'clash'];
  el('rdClientMihomo').checked = clients.includes('mihomo');
  el('rdClientClash').checked = clients.includes('clash');
  if (el('rdPosition')) el('rdPosition').value = 'before-match';
  renderQuickTargetChips();
  onRuleDrawerTypeChange(false);
  ruleDrawerDirty = false;
  el('ruleEditorModal')?.classList?.add('open');
  setTimeout(() => (row.type === 'MATCH' ? el('rdTarget') : el('rdValue'))?.focus?.(), 60);
}
function renderQuickTargetChips() {
  const wrap = el('rdQuickTargets');
  if (!wrap) return;
  const list = ['DIRECT', 'REJECT', 'REJECT-DROP', ...groupPolicies.slice(0, 5).map(g => g.name)];
  wrap.innerHTML = [...new Set(list)].map(t => '<button type="button" class="preset-btn" onclick="el(\\'rdTarget\\').value=this.textContent;onRuleDrawerFieldChange()">' + escapeText(t) + '</button>').join('');
}
function applyRulePreset(type, value, target, noResolve = false) {
  el('rdType').value = type;
  el('rdValue').value = value;
  el('rdTarget').value = target === 'Proxy' && groupPolicies[0] ? groupPolicies[0].name : target;
  el('rdNoResolve').checked = !!noResolve;
  onRuleDrawerTypeChange(true);
  if (!value) el('rdValue')?.focus?.();
}
function onRuleDrawerTypeChange(markModified = true) {
  const type = el('rdType').value;
  const spec = RULE_TYPE_SPECS.find(s => s.type === type) || { label: type, valueLabel: '匹配内容', placeholder: '', needsValue: type !== 'MATCH', supportsNoResolve: false, hint: '' };
  if (el('rdTypeHint')) el('rdTypeHint').textContent = spec.hint || '';
  if (el('rdValueWrap')) el('rdValueWrap').hidden = !spec.needsValue;
  if (el('rdValueLabel')) el('rdValueLabel').textContent = (spec.valueLabel || '匹配内容') + (spec.needsValue ? ' *' : '');
  if (el('rdValue')) el('rdValue').placeholder = spec.placeholder || '';
  if (type === 'RULE-SET') el('rdValue').dataset.choices = 'ruleProviderOptions';
  else delete el('rdValue').dataset.choices;
  if (!spec.needsValue) el('rdValue').value = '';
  if (el('rdNoResolveWrap')) el('rdNoResolveWrap').hidden = !spec.supportsNoResolve;
  if (!spec.supportsNoResolve) el('rdNoResolve').checked = false;
  const hintsWrap = el('rdValueHints');
  if (hintsWrap) {
    let hints = [];
    if (type === 'RULE-SET') {
      hintsWrap.textContent = ruleProviderPolicies.length ? '点击展开全部规则集，输入关键词筛选' : '暂无规则集，请先在 Rule Provider 中添加';
    } else if (type === 'GEOIP') hints = ['CN', 'LAN', 'PRIVATE'];
    else if (type === 'GEOSITE') hints = ['cn', 'geolocation-!cn', 'category-ads-all'];
    else if (type === 'NETWORK') hints = ['tcp', 'udp'];
    if (type !== 'RULE-SET') hintsWrap.innerHTML = hints.map(h => '<button type="button" class="preset-btn" onclick="el(\\'rdValue\\').value=this.textContent;onRuleDrawerFieldChange()">' + escapeText(h) + '</button>').join('');
  }
  onRuleDrawerFieldChange(markModified);
}
function draftRuleFromDrawer() {
  const clients = [];
  if (el('rdClientMihomo').checked) clients.push('mihomo');
  if (el('rdClientClash').checked) clients.push('clash');
  const type = el('rdType').value.trim().toUpperCase();
  return {
    mode: 'form',
    type,
    value: type === 'MATCH' ? '' : el('rdValue').value.trim(),
    target: el('rdTarget').value.trim(),
    noResolve: type === 'MATCH' ? false : el('rdNoResolve').checked,
    enabled: el('rdEnabled').checked,
    note: el('rdNote').value.trim(),
    clients: clients.length ? clients : ['mihomo', 'clash']
  };
}
function onRuleDrawerFieldChange(markModified = true) {
  if (markModified) ruleDrawerDirty = true;
  const draft = draftRuleFromDrawer();
  const cmt = buildRuleComment(draft);
  const line = serializeRuleClient(draft);
  const quoted = quoteRuleLine(line);
  if (el('rdYamlPreview')) el('rdYamlPreview').textContent = (draft.enabled ? '  - ' : '  # [disabled] ') + quoted + cmt;
  const valIssues = [];
  if (/@clients=/i.test(draft.note)) valIssues.push({ level: 'error', message: '请通过客户端选项设置适用范围，备注不能包含 @clients=' });
  if (draft.type !== 'MATCH' && !draft.value) valIssues.push({ level: 'error', message: '请填写匹配内容' });
  if (!draft.target || draft.target.includes(',')) valIssues.push({ level: 'error', message: '请填写有效的目标策略（不能包含逗号）' });
  const targets = new Set([...builtins, ...groupPolicies.map(g => g.name), ...policyNodes()]);
  if (draft.target && !targets.has(draft.target)) valIssues.push({ level: 'error', message: '目标策略不存在：' + draft.target });
  const providers = new Set(ruleProviderPolicies.map(r => r.name));
  if (draft.type === 'RULE-SET' && draft.value && !providers.has(draft.value)) valIssues.push({ level: 'error', message: '引用的 Rule Provider 不存在：' + draft.value });
  valIssues.push(...validateRuleFormat(draft));
  if (!el('rdClientMihomo').checked && !el('rdClientClash').checked) valIssues.push({ level: 'error', message: '请至少选择一个适用客户端' });
  const key = ruleIdentity(draft);
  const dupAt = rulePolicies.findIndex((r, idx) => idx !== ruleDrawerIndex && r.mode !== 'comment' && ruleIdentity(r) === key);
  if (dupAt >= 0) valIssues.push({ level: 'warn', message: '第 ' + (dupAt + 1) + ' 行已存在完全相同的规则' });
  if (draft.type === 'MATCH') {
    const otherMatch = conflictingMatch(rulePolicies, draft, ruleDrawerIndex);
    if (otherMatch >= 0) valIssues.push({ level: 'error', message: '第 ' + (otherMatch + 1) + ' 行已有相同客户端的 MATCH 规则' });
  }
  const valBox = el('rdValidationBox');
  if (valBox) {
    if (valIssues.length) {
      const hasErr = valIssues.some(x => x.level === 'error');
      valBox.className = 'rule-notice-bar ' + (hasErr ? 'error' : 'warn');
      valBox.innerHTML = '<div>' + valIssues.map(x => '• ' + escapeText(x.message)).join('<br>') + '</div>';
      valBox.hidden = false;
    } else {
      valBox.hidden = true;
    }
  }
  const compatBox = el('rdCompatBox');
  if (compatBox) {
    const compatReasons = draft.clients.includes('clash') ? ruleCompatibilityIssues(draft, providerMapFromPolicies(), 'clash') : [];
    if (compatReasons.length) {
      compatBox.innerHTML = '<div><b>多客户端兼容提醒：</b>' + escapeText(compatReasons.join('；')) + '</div>' +
        '<button type="button" class="btn btn-sm" onclick="el(\\'rdClientClash\\').checked=false;el(\\'rdClientMihomo\\').checked=true;onRuleDrawerFieldChange()">仅勾选兼容客户端 (Mihomo)</button>';
      compatBox.hidden = false;
    } else {
      compatBox.hidden = true;
    }
  }
  return valIssues;
}
function saveRuleDrawer(addAnother = false) {
  const issues = onRuleDrawerFieldChange(false);
  const firstError = issues.find(x => x.level === 'error');
  if (firstError) return toast(firstError.message, true);
  const draft = draftRuleFromDrawer();
  draft.comment = buildRuleComment(draft);
  checkpoint();
  if (ruleDrawerIndex >= 0 && rulePolicies[ruleDrawerIndex]) {
    const rowNumber = ruleDrawerIndex + 1;
    Object.assign(rulePolicies[ruleDrawerIndex], draft);
    commitPolicy();
    ruleDrawerDirty = false;
    closeModal();
    toast('已更新第 ' + rowNumber + ' 行规则');
    return;
  }
  const pos = el('rdPosition')?.value || 'before-match';
  let insertAt = insertionIndex();
  if (draft.type === 'MATCH' || pos === 'bottom') insertAt = rulePolicies.length;
  else if (pos === 'top') insertAt = 0;
  rulePolicies.splice(insertAt, 0, draft);
  commitPolicy();
  ruleDrawerDirty = false;
  if (addAnother) {
    el('ruleDrawerDirtyGuard').hidden = true;
    el('rdValue').value = '';
    el('rdNote').value = '';
    onRuleDrawerFieldChange(false);
    el('rdValue')?.focus?.();
    toast('已添加规则（第 ' + (insertAt + 1) + ' 行），可继续添加下一条');
  } else {
    closeModal();
    toast('已添加新规则（第 ' + (insertAt + 1) + ' 行）');
  }
}
function attemptCloseRuleDrawer() {
  if (ruleDrawerDirty && el('ruleDrawerDirtyGuard')) {
    el('ruleDrawerDirtyGuard').hidden = false;
    return;
  }
  forceCloseRuleDrawer();
}
function forceCloseRuleDrawer() {
  ruleDrawerDirty = false;
  if (el('ruleDrawerDirtyGuard')) el('ruleDrawerDirtyGuard').hidden = true;
  closeModal();
}
function openClientSupportModal() {
  el('clientSupportModal')?.classList?.add('open');
}

// Rule Match Tester (Top-to-Bottom Execution Check)
function toggleRuleTester() {
  const bar = el('ruleTesterBar');
  if (!bar) return;
  bar.hidden = !bar.hidden;
  if (!bar.hidden) el('ruleTestInput')?.focus?.();
  else clearRuleMatchTest();
}
function clearRuleMatchTest() {
  ruleTestMatchIndex = -1;
  if (el('ruleTesterResult')) el('ruleTesterResult').textContent = '';
  renderPolicies();
}
function ipv4ToNum(ip) {
  const parts = String(ip).trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}
function matchIPv4CIDR(ip, cidr) {
  const [net, bitsStr] = String(cidr).split('/');
  const ipNum = ipv4ToNum(ip), netNum = ipv4ToNum(net);
  const bits = Number(bitsStr);
  if (ipNum == null || netNum == null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}
function runRuleMatchTest() {
  const input = String(el('ruleTestInput')?.value || '').trim().toLowerCase();
  if (!input) return toast('请输入要测试的域名或 IPv4 地址', true);
  const isIPv4 = ipv4ToNum(input) !== null;
  const skippedExternal = [];
  const client = clientTarget === 'all' ? (el('previewClientSelect').value || 'mihomo') : clientTarget;
  const providers = providerMapFromPolicies();
  let hitIndex = -1;
  for (let i = 0; i < rulePolicies.length; i++) {
    const r = rulePolicies[i];
    if (r.mode === 'comment' || r.enabled === false) continue;
    if (!r.clients.includes(client) || ruleCompatibilityIssues(r, providers, client).length) continue;
    const v = String(r.value || '').trim().toLowerCase();
    if (r.type === 'MATCH') { hitIndex = i; break; }
    if (r.type === 'RULE-SET' || r.type === 'GEOSITE' || r.type === 'GEOIP' || r.type === 'IP-ASN') {
      skippedExternal.push('#' + (i + 1) + ' ' + r.type + '(' + r.value + ')');
      continue;
    }
    if (!isIPv4) {
      if (r.type === 'DOMAIN' && input === v) { hitIndex = i; break; }
      if (r.type === 'DOMAIN-SUFFIX' && (input === v || input.endsWith('.' + v))) { hitIndex = i; break; }
      if (r.type === 'DOMAIN-KEYWORD' && input.includes(v)) { hitIndex = i; break; }
      if (r.type === 'DOMAIN-REGEX') {
        try { if (domainPattern(r.value).test(input)) { hitIndex = i; break; } } catch (_) {}
      }
    } else if (r.type === 'IP-CIDR' && matchIPv4CIDR(input, v)) {
      hitIndex = i; break;
    }
  }
  ruleTestMatchIndex = hitIndex;
  const res = el('ruleTesterResult');
  if (hitIndex >= 0) {
    const hit = rulePolicies[hitIndex];
    if (res) res.innerHTML = '命中第 <b>#' + (hitIndex + 1) + '</b> 行：<code>' + escapeText(serializeRuleClient(hit)) + '</code> → 目标策略 <b>' + escapeText(hit.target) + '</b>' +
      (skippedExternal.length ? ' <span style="color:var(--amber)">（注意：此前经过了需要外部数据库的规则：' + escapeText(skippedExternal.slice(0, 4).join('、')) + (skippedExternal.length > 4 ? ' 等' : '') + '）</span>' : '');
    resetRuleFilters();
    page = Math.floor(hitIndex / pageSize);
    renderPolicies();
    el('policyRow' + hitIndex)?.scrollIntoView?.({block:'center'});
  } else {
    if (res) res.textContent = '未命中任何本地可评估的规则' + (skippedExternal.length ? '（跳过了外部规则集/Geo 规则：' + skippedExternal.slice(0, 5).join('、') + '）' : '');
    renderPolicies();
  }
}

let editingIndex = -1;
let previewTimer = 0;
let previewRequestId = 0, importRequestId = 0;
let workspaceSaveTimer = 0;
let workspaceSaveInProgress = false;
let workspaceRevision = 0;
let savedWorkspaceRevision = 0;
let activeFilter = 'all';
let selectedIndices = new Set();
let activeQRURL = primaryURL;
let groupPolicies = normalizeGroups(initialPreferences.groups);
let ruleProviderPolicies = [], rulePolicies = [];

// Initialize State
sourceEditor.value = initialSources;
templateEditor.value = initialTemplate;
previewEditor.value = initialConfig;
renderPreviewConfig(initialConfig);
renderConfigError(initialConfigError);
ruleProvidersEditor.value = initialPreferences.ruleProviders || extractYAMLSection(initialTemplate, 'rule-providers');
rulesEditor.value = initialPreferences.rules || extractYAMLSection(initialTemplate, 'rules');
readEditor('provider'); readEditor('rule');

function highlightYAMLValue(value) {
  const pattern = /("(?:\\\\.|[^"\\\\])*"|'(?:''|[^'])*'|https?:\\/\\/[^\\s,\\]}]+|\\b(?:true|false|null|yes|no)\\b|-?(?:\\d+\\.?\\d*|\\.\\d+))/gi;
  let output = '';
  let last = 0;
  let match;
  while ((match = pattern.exec(value))) {
    output += escapeText(value.slice(last, match.index));
    const token = match[0];
    let cls = 'yaml-string';
    if (/^https?:\\/\\//i.test(token)) cls = 'yaml-url';
    else if (/^-?(?:\\d+\\.?\\d*|\\.\\d+)$/.test(token)) cls = 'yaml-number';
    else if (/^(true|false|null|yes|no)$/i.test(token)) cls = 'yaml-bool';
    output += '<span class="' + cls + '">' + escapeText(token) + '</span>';
    last = match.index + token.length;
  }
  return output + escapeText(value.slice(last));
}

function highlightYAMLLine(line) {
  let quote = '';
  let escaped = false;
  let commentAt = -1;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (escaped) { escaped = false; continue; }
    if (quote === '"' && char === '\\\\') { escaped = true; continue; }
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '#' && (index === 0 || /\\s/.test(line[index - 1]))) { commentAt = index; break; }
  }
  const body = commentAt >= 0 ? line.slice(0, commentAt) : line;
  const comment = commentAt >= 0 ? line.slice(commentAt) : '';
  const keyMatch = body.match(/^(\\s*)(-\\s+)?([^:\\s][^:]*)(:)(.*)$/);
  let output;
  if (keyMatch) {
    output = escapeText(keyMatch[1]);
    if (keyMatch[2]) output += '<span class="yaml-dash">' + escapeText(keyMatch[2]) + '</span>';
    output += '<span class="yaml-key">' + escapeText(keyMatch[3]) + '</span>:';
    output += highlightYAMLValue(keyMatch[5]);
  } else {
    output = highlightYAMLValue(body);
  }
  if (comment) output += '<span class="yaml-comment">' + escapeText(comment) + '</span>';
  return output || ' ';
}

function renderPreviewConfig(value) {
  const text = String(value || '');
  if (!text) el('previewWarningsBanner').hidden = true;
  previewEditor.value = text;
  if (previewCode) previewCode.innerHTML = text.split(NL).map(highlightYAMLLine).join(NL);
}

function renderConfigError(message) {
  const banner = document.getElementById('configErrorBanner');
  banner.hidden = !message;
  banner.textContent = message ? '配置生成失败：' + message : '';
  document.getElementById('previewStatus').textContent = message ? '生成失败: ' + message : '已按当前编辑策略实时生成';
  if (message) renderPreviewConfig('');
}

document.getElementById('useSubscriptions').checked = initialPreferences.useSubscriptions;
document.getElementById('useNodes').checked = initialPreferences.useNodes;
document.getElementById('providerInterval').value = initialPreferences.providerInterval;
document.getElementById('healthCheck').checked = initialPreferences.healthCheck;
document.getElementById('healthURL').value = initialPreferences.healthCheckURL;
document.getElementById('healthInterval').value = initialPreferences.healthCheckInterval;

// Routing
function go(page) { location.hash = page; }
function route() {
  const hash = (location.hash || '#overview').slice(1);
  const page = ['overview', 'sources', 'strategy', 'rules', 'output'].includes(hash) ? hash : 'overview';
  document.querySelectorAll('.view-page').forEach(function(p) { p.classList.toggle('active', p.dataset.page === page); });
  document.querySelectorAll('.nav-tab').forEach(function(t) { t.classList.toggle('active', t.dataset.page === page); });
  if (page === 'output') refreshPreview(true);
}
addEventListener('hashchange', route);

// Toast
function toast(message, isError) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = 'toast-notice show' + (isError ? ' error' : '');
  clearTimeout(el.timer);
  el.timer = setTimeout(function() { el.className = 'toast-notice'; }, 2600);
}

// Copy
function copyText(value, btn) {
  const originalText = btn ? btn.innerHTML : '';
  const performCopy = function() {
    if (btn) {
      btn.innerHTML = '已复制 ✓';
      setTimeout(function() { btn.innerHTML = originalText; }, 1800);
    }
    toast('已复制到剪贴板');
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value).then(performCopy).catch(function() { fallbackCopy(value, performCopy); });
  } else {
    fallbackCopy(value, performCopy);
  }
}
function fallbackCopy(value, callback) {
  const area = document.createElement('textarea');
  area.value = value;
  document.body.appendChild(area);
  area.select();
  document.execCommand('copy');
  area.remove();
  if (callback) callback();
  else toast('已复制到剪贴板');
}

// Client Links
function importClashVerge(url) {
  const vergeURL = 'clash://install-config?url=' + encodeURIComponent(url) + '&name=' + encodeURIComponent(subName || 'Mihomo Hub');
  window.location.href = vergeURL;
  toast('已尝试唤起 Clash Verge 导入配置');
}
function downloadYAML() {
  const text = previewEditor.value;
  if (!text.trim()) return toast('当前没有有效配置，请先修复配置错误', true);
  const blob = new Blob([text], { type: 'application/yaml;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (subName || 'clash-config') + '.yaml';
  a.click();
  URL.revokeObjectURL(a.href);
  toast('已启动配置文件下载');
}
function openQRModal(url) {
  activeQRURL = url;
  const qrImg = document.getElementById('qrImage');
  qrImg.src = 'https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=10&data=' + encodeURIComponent(url);
  document.getElementById('qrModal').classList.add('open');
}

// Parsing & Models
function lines() {
  return sourceEditor.value.split(/\\r?\\n/).map(function(x) { return x.trim(); }).filter(Boolean);
}
function nodeLike(value) {
  return /^(vless|vmess|trojan|ss|ssr|socks5?|hysteria2?|hy2|tuic|anytls|wg|wireguard):\\/\\//i.test(value) || value[0] === '{' || value[0] === '[';
}

${[stripYAMLComment, splitYAMLFlow, splitYAMLPair, parseYAMLScalar, yamlEntries, parseYAMLBlock, parseYAMLMapping, parseYAMLSequence].map(fn => fn.toString()).join('\n')}

function proxyNodesFromObjectClient(value) {
  const list = Array.isArray(value) ? value : value && Array.isArray(value.proxies) ? value.proxies : value && value.type && value.server ? [value] : [];
  return list.filter(function(node) { return node && typeof node === 'object' && !Array.isArray(node) && node.type && (node.server || node.type === 'direct'); });
}

function parseProxyYAMLClient(value) {
  const lines = String(value || '').replace(/\\r\\n/g, '\\n').split('\\n');
  let header = -1;
  let headerIndent = 0;
  let inlineValue = '';
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(/^(\\s*)proxies\\s*:\\s*(.*?)\\s*$/);
    if (match) { header = index; headerIndent = match[1].replace(/\\t/g, '  ').length; inlineValue = match[2]; break; }
  }
  let start = header + 1;
  let end = lines.length;
  let found = header >= 0;
  if (found) {
    for (let index = start; index < lines.length; index++) {
      if (!stripYAMLComment(lines[index]).trim()) continue;
      const indent = (lines[index].replace(/\\t/g, '  ').match(/^ */) || [''])[0].length;
      if (indent <= headerIndent) { end = index; break; }
    }
  } else {
    const first = lines.findIndex(function(line) { return stripYAMLComment(line).trim(); });
    if (first < 0 || !/^\\s*-(?:\\s|$)/.test(lines[first])) return { found: false, nodes: [], consumed: new Set(), error: '' };
    start = first;
    found = true;
  }
  const consumed = new Set();
  for (let index = header >= 0 ? header : start; index < end; index++) consumed.add(index);
  try {
    let parsed;
    if (inlineValue) parsed = parseYAMLScalar(inlineValue);
    else {
      const entries = yamlEntries(lines, start, end);
      if (!entries.length) return { found: found, nodes: [], consumed: consumed, error: '' };
      parsed = parseYAMLBlock(entries, { index: 0 }, entries[0].indent);
    }
    const nodes = proxyNodesFromObjectClient(parsed);
    if (!nodes.length && found) return { found: true, nodes: [], consumed: consumed, error: '检测到 proxies YAML，但没有解析出有效节点' };
    return { found: found, nodes: nodes, consumed: consumed, error: '' };
  } catch (error) {
    return { found: found, nodes: [], consumed: consumed, error: 'proxies YAML 解析失败：' + (error.message || '格式无效') };
  }
}

function analyzeSmartImport(value) {
  const text = String(value || '');
  const trimmed = text.trim();
  const result = { items: [], subscriptions: 0, nodes: 0, yamlNodes: 0, invalid: 0, error: '' };
  if (!trimmed) return result;
  if (trimmed[0] === '{' || trimmed[0] === '[') {
    try {
      const parsed = JSON.parse(trimmed);
      const nodes = proxyNodesFromObjectClient(parsed);
      if (nodes.length) {
        result.items.push(JSON.stringify(parsed));
        result.nodes = nodes.length;
        return result;
      }
    } catch (_) {}
  }
  const yaml = parseProxyYAMLClient(text);
  if (yaml.error) result.error = yaml.error;
  yaml.nodes.forEach(function(node) { result.items.push(JSON.stringify(node)); });
  result.nodes += yaml.nodes.length;
  result.yamlNodes = yaml.nodes.length;
  const inputLines = text.replace(/\\r\\n/g, '\\n').split('\\n');
  inputLines.forEach(function(raw, index) {
    if (yaml.consumed.has(index)) return;
    const item = raw.trim();
    if (!item || item[0] === '#') return;
    if (/^https?:\\/\\//i.test(item)) { result.items.push(item); result.subscriptions++; return; }
    if (/^(vless|vmess|trojan|ss|ssr|socks5?|hysteria2?|hy2|tuic|anytls|wg|wireguard):\\/\\//i.test(item)) { result.items.push(item); result.nodes++; return; }
    if (item[0] === '{' || item[0] === '[') {
      try {
        const parsed = JSON.parse(item);
        const nodes = proxyNodesFromObjectClient(parsed);
        if (nodes.length) { result.items.push(JSON.stringify(parsed)); result.nodes += nodes.length; return; }
      } catch (_) {}
    }
    if (yaml.found && (/^[A-Za-z_][\\w.-]*\\s*:/.test(item) || /^-\\s/.test(item) || /^\\s/.test(raw))) return;
    result.invalid++;
  });
  result.items = Array.from(new Set(result.items));
  return result;
}

function getName(value) {
  if (/^https?:\\/\\//i.test(value)) {
    const i = value.indexOf('#');
    if (i >= 0) {
      try { return decodeURIComponent(value.slice(i + 1)) || '未命名订阅'; } catch (e) { return value.slice(i + 1); }
    }
    try { return new URL(value).hostname; } catch (e) { return '未命名订阅'; }
  }
  if (value[0] === '{' || value[0] === '[') {
    try {
      const data = JSON.parse(value);
      const items = Array.isArray(data) ? data : (data.proxies || [data]);
      return (items[0] && items[0].name) || 'JSON 节点';
    } catch (e) { return 'JSON 节点'; }
  }
  const hash = value.indexOf('#');
  if (hash >= 0) {
    try { return decodeURIComponent(value.slice(hash + 1)) || '未命名节点'; } catch (e) {}
  }
  try {
    const u = new URL(value);
    return value.split('://')[0].toUpperCase() + ' · ' + u.hostname + ':' + (u.port || '443');
  } catch (e) { return '未命名节点'; }
}
function details(value) {
  if (/^https?:\\/\\//i.test(value)) return { type: 'SUB', tagClass: 'tag-sub', kind: '远程订阅', name: getName(value) };
  if (value[0] === '{' || value[0] === '[') return { type: 'JSON', tagClass: 'tag-json', kind: '节点配置', name: getName(value) };
  const rawType = (value.split('://')[0] || 'NODE').toUpperCase();
  let tagClass = 'tag-sub';
  if (rawType === 'VLESS') tagClass = 'tag-vless';
  else if (rawType === 'VMESS') tagClass = 'tag-vmess';
  else if (rawType === 'TROJAN') tagClass = 'tag-trojan';
  else if (rawType.indexOf('SS') === 0) tagClass = 'tag-ss';
  else if (rawType.indexOf('HY') === 0) tagClass = 'tag-hy2';
  else if (rawType === 'TUIC') tagClass = 'tag-tuic';
  return { type: rawType.slice(0, 7), tagClass: tagClass, kind: '单节点', name: getName(value) };
}
function hashId(value) {
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = ((hash << 5) - hash) + value.charCodeAt(i) | 0;
  return Math.abs(hash).toString(16).slice(0, 8);
}
function sourceIds(value) {
  if (/^https?:\\/\\//i.test(value)) {
    const hash = value.indexOf('#');
    const url = hash < 0 ? value : value.slice(0, hash);
    return ['sub-' + hashId(url)];
  }
  if (value[0] === '{' || value[0] === '[') {
    try {
      const data = JSON.parse(value);
      const items = Array.isArray(data) ? data : (data && Array.isArray(data.proxies) ? data.proxies : [data]);
      return items.map(function(_, index) { return 'node-' + hashId(value + ':' + index); });
    } catch (e) { return ['node-' + hashId(value)]; }
  }
  return ['node-' + hashId(value)];
}
function sourceCatalog() {
  return lines().map(function(value, index) {
    const info = details(value);
    return {
      index: index,
      value: value,
      ids: sourceIds(value),
      name: info.name,
      type: info.type,
      tagClass: info.tagClass,
      kind: info.kind
    };
  });
}

// Protocol Filtering
function setProtocolFilter(filter, btn) {
  activeFilter = filter;
  document.querySelectorAll('.filter-pill').forEach(function(el) { el.classList.remove('active'); });
  if (btn) btn.classList.add('active');
  renderSources();
}

function matchesFilter(item, query) {
  if (query) {
    const text = (item.name + ' ' + item.type + ' ' + item.value).toLowerCase();
    if (text.indexOf(query) === -1) return false;
  }
  if (activeFilter === 'all') return true;
  if (activeFilter === 'sub') return item.type === 'SUB';
  if (activeFilter === 'vless') return item.type === 'VLESS';
  if (activeFilter === 'vmess') return item.type === 'VMESS';
  if (activeFilter === 'trojan') return item.type === 'TROJAN';
  if (activeFilter === 'ss') return item.type.indexOf('SS') === 0;
  if (activeFilter === 'hy') return item.type.indexOf('HY') === 0 || item.type === 'TUIC';
  if (activeFilter === 'json') return item.type === 'JSON';
  return true;
}

// Render Sources List
function renderSources() {
  const all = sourceCatalog();
  const query = (document.getElementById('sourceSearch').value || '').trim().toLowerCase();
  const filtered = all.filter(function(item) { return matchesFilter(item, query); });
  const list = document.getElementById('sourceList');

  // Update Counters
  let subs = 0, vless = 0, vmess = 0, trojan = 0, ss = 0, hy = 0, json = 0;
  all.forEach(function(item) {
    if (item.type === 'SUB') subs++;
    else if (item.type === 'VLESS') vless++;
    else if (item.type === 'VMESS') vmess++;
    else if (item.type === 'TROJAN') trojan++;
    else if (item.type.indexOf('SS') === 0) ss++;
    else if (item.type.indexOf('HY') === 0 || item.type === 'TUIC') hy++;
    else if (item.type === 'JSON') json++;
  });
  document.getElementById('countAll').textContent = all.length;
  document.getElementById('countSub').textContent = subs;
  document.getElementById('countVless').textContent = vless;
  document.getElementById('countVmess').textContent = vmess;
  document.getElementById('countTrojan').textContent = trojan;
  document.getElementById('countSS').textContent = ss;
  document.getElementById('countHy').textContent = hy;
  document.getElementById('countJson').textContent = json;
  document.getElementById('navSourceCount').textContent = all.length;

  updateBatchBar();

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-box">' +
      '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="10"></circle><line x1="8" y1="12" x2="16" y2="12"></line></svg>' +
      '<h4>' + (all.length ? '没有符合筛选条件的来源' : '来源库暂无数据') + '</h4>' +
      '<p>' + (all.length ? '尝试清空搜索框或切换分类筛选' : '点击上方“智能快速导入”直接粘贴你的订阅或节点') + '</p>' +
      (all.length ? '' : '<button class="btn btn-primary btn-sm" onclick="openSmartImportModal()">立即导入</button>') +
      '</div>';
    updateMetrics();
    return;
  }

  list.innerHTML = filtered.map(function(item) {
    const isSelected = selectedIndices.has(item.index);
    return '<div class="source-row">' +
      '<input type="checkbox" class="source-check" ' + (isSelected ? 'checked' : '') + ' onchange="toggleSelectSource(' + item.index + ', this.checked)">' +
      '<div><span class="source-tag ' + item.tagClass + '">' + escapeText(item.type) + '</span></div>' +
      '<div class="source-title-col">' +
        '<b title="' + escapeText(item.name) + '">' + escapeText(item.name) + '</b>' +
        '<small>' + escapeText(item.kind) + '</small>' +
      '</div>' +
      '<div class="source-link-col mono" title="' + escapeText(item.value) + '">' + escapeText(item.value) + '</div>' +
      '<div class="source-actions">' +
        '<button class="btn btn-icon btn-sm" title="复制链接" onclick="copySourceLink(' + item.index + ', this)">' +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>' +
        '</button>' +
        '<button class="btn btn-icon btn-sm" title="编辑" onclick="openEditModal(' + item.index + ')">' +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>' +
        '</button>' +
        '<button class="btn btn-icon btn-sm btn-danger" title="删除" onclick="removeSource(' + item.index + ')">' +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>' +
        '</button>' +
      '</div>' +
    '</div>';
  }).join('');

  updateMetrics();
}

function copySourceLink(index, btn) {
  const all = lines();
  if (index >= 0 && index < all.length) {
    copyText(all[index], btn);
  }
}

// Batch Selection Operations
function toggleSelectSource(index, checked) {
  if (checked) selectedIndices.add(index);
  else selectedIndices.delete(index);
  updateBatchBar();
}
function toggleSelectAll(checked) {
  const query = (document.getElementById('sourceSearch').value || '').trim().toLowerCase();
  const filtered = sourceCatalog().filter(function(item) { return matchesFilter(item, query); });
  filtered.forEach(function(item) {
    if (checked) selectedIndices.add(item.index);
    else selectedIndices.delete(item.index);
  });
  renderSources();
}
function clearBatchSelection() {
  selectedIndices.clear();
  renderSources();
}
function updateBatchBar() {
  const bar = document.getElementById('batchBar');
  const countEl = document.getElementById('batchSelectedCount');
  countEl.textContent = selectedIndices.size;
  if (selectedIndices.size > 0) {
    bar.classList.add('show');
  } else {
    bar.classList.remove('show');
  }
}
function batchDeleteSelected() {
  if (!selectedIndices.size) return;
  if (!confirm('确定删除选中的 ' + selectedIndices.size + ' 项来源吗？')) return;
  const currentLines = lines();
  const newLines = currentLines.filter(function(_, idx) { return !selectedIndices.has(idx); });
  selectedIndices.clear();
  sourceEditor.value = newLines.join(NL);
  renderSources();
  renderPolicies();
  markDirty();
  toast('已批量删除选中来源');
}

// Metrics Update
function updateMetrics() {
  const all = lines();
  let nodes = 0, subs = 0;
  all.forEach(function(x) { if (/^https?:\\/\\//i.test(x)) subs++; else nodes++; });
  const useSubs = document.getElementById('useSubscriptions').checked;
  const useNodes = document.getElementById('useNodes').checked;

  document.getElementById('metricSubs').textContent = subs;
  document.getElementById('metricNodes').textContent = nodes;
  document.getElementById('metricSubState').textContent = useSubs ? '已启用拉取' : '已暂停输出';
  document.getElementById('metricNodeState').textContent = useNodes ? '已写入 proxies' : '已暂停输出';
  document.getElementById('metricGroups').textContent = groupPolicies.length;

  const seconds = Number(document.getElementById('providerInterval').value) || 3600;
  document.getElementById('metricInterval').textContent = seconds >= 3600 ? (Math.round(seconds / 3600 * 10) / 10) + 'h' : Math.round(seconds / 60) + 'm';

  document.getElementById('subscriptionCard').classList.toggle('enabled', useSubs);
  document.getElementById('nodeCard').classList.toggle('enabled', useNodes);
}

// Generation Strategy
function strategyChanged(input) {
  const useSubs = document.getElementById('useSubscriptions').checked;
  const useNodes = document.getElementById('useNodes').checked;
  if (!useSubs && !useNodes) {
    input.checked = true;
    toast('订阅源和节点记录至少需要启用一项', true);
    return;
  }
  updateMetrics();
  markDirty();
  schedulePreview();
}

function preferences() {
  const policyEditors = syncPolicyEditorsFromState();
  return {
    useSubscriptions: document.getElementById('useSubscriptions').checked,
    useNodes: document.getElementById('useNodes').checked,
    providerInterval: Number(document.getElementById('providerInterval').value),
    healthCheck: document.getElementById('healthCheck').checked,
    healthCheckURL: document.getElementById('healthURL').value.trim(),
    healthCheckInterval: Number(document.getElementById('healthInterval').value),
    groups: groupPolicies.map(function(group) {
      return {
        id: group.id,
        name: String(group.name || '').trim(),
        type: group.type,
        includeDirect: group.includeDirect !== false,
        includeReject: group.includeReject === true,
        excluded: Array.isArray(group.excluded) ? group.excluded.slice() : [],
        linkedGroups: Array.isArray(group.linkedGroups) ? group.linkedGroups.slice() : [],
        proxyOrder: Array.isArray(group.proxyOrder) ? group.proxyOrder.slice() : [],
        providerOrder: Array.isArray(group.providerOrder) ? group.providerOrder.slice() : [],
        url: group.url || '',
        interval: Number(group.interval) || 0,
        tolerance: group.tolerance,
        strategy: group.strategy || '',
        lazy: group.lazy
      };
    }),
    ruleProviders: policyEditors.providers,
    rules: policyEditors.rules
  };
}

// Keep template policy blocks in sync without touching source definitions or static fields.
function currentGroupYAML() {
  const parsed = normalizeInput(parseInput(sourceEditor.value));
  return groupYAML(groupPolicies,parsed,proxyProviderNames(parsed),preferences()).trimEnd();
}
function syncTemplatePolicies() {
  if (errors.group) return;
  let groups;
  try { groups = currentGroupYAML(); } catch { return; }
  const {providers, rules} = syncPolicyEditorsFromState();
  const lines = templateEditor.value.split(NL);
  const output = [];
  let skip = false;
  for (const line of lines) {
    if (/^[A-Za-z_][\\w.-]*\\s*:/.test(line)) skip = /^(proxy-groups|rules|rule-providers)\\s*:/.test(line);
    if (!skip) output.push(line);
  }
  const providerBlock = providers ? 'rule-providers:' + NL + indentYAMLSection(providers,2) + NL : '';
  templateEditor.value = output.join(NL).trimEnd() + NL + 'proxy-groups:' + NL + groups + NL + providerBlock + 'rules:' + NL + indentYAMLSection(rules,2) + NL;
}

let templateTimer;
function markDirty(fromTemplate = false) {
  clearTimeout(templateTimer);
  templateTimer = 0;
  if (!fromTemplate && !errors.rule && !errors.provider) {
    templateTimer = setTimeout(() => { templateTimer = 0; syncTemplatePolicies(); }, 150);
  }
  workspaceRevision++;
  previewRequestId++;
  if (previewEditor.value) renderPreviewConfig('');
  el('previewStatus').textContent = '正在更新预览…';
  const pill = document.getElementById('saveState');
  pill.className = 'save-pill dirty';
  pill.querySelector('span:last-child').textContent = '未保存更改';
  updateMetrics();
  schedulePreview();
  queueWorkspaceSave();
}

function queueWorkspaceSave() {
  if (!canWrite) return;
  clearTimeout(workspaceSaveTimer);
  workspaceSaveTimer = setTimeout(function() {
    if (workspaceSaveInProgress) {
      queueWorkspaceSave();
      return;
    }
    saveWorkspace(true);
  }, 1200);
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(function() { refreshPreview(true); }, 450);
}

function workspaceRequestBody(prefs) {
  if (errors.group) throw new Error(errors.group);
  if (templateTimer && !errors.rule && !errors.provider) {
    clearTimeout(templateTimer);
    templateTimer = 0;
    syncTemplatePolicies();
  }
  return {
    type: 'workspace',
    content: sourceEditor.value,
    template: templateEditor.value,
    preferences: prefs || preferences()
  };
}

function groupDetail(group,gIdx,catalog) {
    const allowedCount = catalog.filter(function(src) {
      return src.ids.every(function(id) { return group.excluded.indexOf(id) === -1; });
    }).length;

    const chips = catalog.length ? catalog.map(function(src, sIdx) {
      const allowed = src.ids.every(function(id) { return group.excluded.indexOf(id) === -1; });
      return '<label class="source-chip ' + (allowed ? 'active' : '') + '">' +
        '<input type="checkbox" ' + (allowed ? 'checked' : '') + ' onchange="toggleGroupSource(' + gIdx + ', ' + sIdx + ', this.checked)">' +
        '<span class="chip-tag">' + escapeText(src.type) + '</span>' +
        '<span title="' + escapeText(src.value) + '">' + escapeText(src.name) + '</span>' +
      '</label>';
    }).join('') : '<div style="color:var(--text-dim);font-size:12px;padding:8px 0;">来源库为空，请先在“来源库”中添加内容。</div>';

    return '<div class="group-card">' +
      (function() {
        const refs = groupPolicies.filter(function(other, otherIdx) { return otherIdx !== gIdx; });
        const selectedCount = refs.filter(function(other) { return group.linkedGroups.indexOf(other.id) >= 0 || group.linkedGroups.indexOf(other.name) >= 0; }).length;
        const refOptions = refs.length ? refs.map(function(other) {
          const selected = group.linkedGroups.indexOf(other.id) >= 0 || group.linkedGroups.indexOf(other.name) >= 0;
          return '<label class="group-ref-option ' + (selected ? 'active' : '') + '">' +
            '<input type="checkbox" ' + (selected ? 'checked' : '') + ' onchange="updateLinkedGroups(' + gIdx + ', &quot;' + escapeText(other.id) + '&quot;, this.checked)">' +
            '<span>' + escapeText(other.name) + '</span>' +
          '</label>';
        }).join('') : '<span class="group-ref-empty">暂无其他代理组可引用</span>';
        return '<div class="group-ref-panel">' +
          '<div class="group-ref-panel-head">' +
            '<span class="group-ref-title">引用其他代理组</span>' +
            '<span class="group-ref-count">' + (selectedCount ? '已引用 ' + selectedCount + ' 个' : '未引用') + '</span>' +
          '</div>' +
          '<div class="group-ref-list">' + refOptions + '</div>' +
        '</div>';
      })() +
      (group.type !== 'select' ? (
      '<div class="group-settings">' +
        '<div class="group-settings-row">' +
          '<label class="group-setting-item">' +
            '<span class="group-setting-label">测速 URL</span>' +
            '<input class="group-setting-input group-setting-url" type="text" value="' + escapeText(group.url || '') + '" placeholder="留空使用全局设置" oninput="updateGroupField(' + gIdx + ', \\\'url\\\', this.value)">' +
          '</label>' +
          '<label class="group-setting-item">' +
            '<span class="group-setting-label">测速间隔(秒)</span>' +
            '<input class="group-setting-input group-setting-num" type="number" min="60" max="86400" value="' + (group.interval || '') + '" placeholder="全局" oninput="updateGroupField(' + gIdx + ', \\\'interval\\\', this.value)">' +
          '</label>' +
          (group.type === 'url-test' ?
          '<label class="group-setting-item">' +
            '<span class="group-setting-label">容差(ms)</span>' +
            '<input class="group-setting-input group-setting-num" type="number" min="0" max="2000" value="' + (group.tolerance == null ? '' : group.tolerance) + '" placeholder="80" oninput="updateGroupField(' + gIdx + ', \\\'tolerance\\\', this.value)">' +
          '</label>' : '') +
          (group.type === 'load-balance' ?
          '<label class="group-setting-item">' +
            '<span class="group-setting-label">均衡策略</span>' +
            '<select class="group-setting-input group-setting-select" onchange="updateGroupField(' + gIdx + ', \\\'strategy\\\', this.value)">' +
              '<option value="" ' + (!group.strategy ? 'selected' : '') + '>默认 consistent-hashing</option>' +
              '<option value="consistent-hashing" ' + (group.strategy === 'consistent-hashing' ? 'selected' : '') + '>consistent-hashing</option>' +
              '<option value="round-robin" ' + (group.strategy === 'round-robin' ? 'selected' : '') + '>round-robin</option>' +
              '<option value="sticky-sessions" ' + (group.strategy === 'sticky-sessions' ? 'selected' : '') + '>sticky-sessions</option>' +
            '</select>' +
          '</label>' : '') +
          '<label class="group-setting-item group-setting-toggle">' +
            '<input type="checkbox" ' + (group.lazy !== false ? 'checked' : '') + ' onchange="updateGroupField(' + gIdx + ', \\\'lazy\\\', this.checked)">' +
            '<span class="group-setting-label">Lazy</span>' +
          '</label>' +
        '</div>' +
      '</div>') : '') +
      '<div class="group-matrix-head">' +
        '<div class="matrix-title">' +
          '<span>允许分配的来源</span>' +
          '<span class="badge badge-teal">' + allowedCount + ' / ' + catalog.length + '</span>' +
        '</div>' +
        '<div class="matrix-actions">' +
          '<label class="direct-checkbox">' +
            '<input type="checkbox" ' + (group.includeDirect ? 'checked' : '') + ' onchange="toggleDirect(' + gIdx + ', this.checked)">' +
            'DIRECT 直连' +
          '</label>' +
          '<label class="reject-checkbox">' +
            '<input type="checkbox" ' + (group.includeReject ? 'checked' : '') + ' onchange="toggleReject(' + gIdx + ', this.checked)">' +
            'REJECT 拒绝' +
          '</label>' +
          '<button class="btn btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \\\'all\\\')">全选</button>' +
          '<button class="btn btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \\\'sub\\\')">仅订阅</button>' +
          '<button class="btn btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \\\'node\\\')">仅节点</button>' +
          '<button class="btn btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \\\'invert\\\')">反选</button>' +
          '<button class="btn btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \\\'none\\\')">清空</button>' +
        '</div>' +
      '</div>' +
      '<div class="source-chips-grid">' + chips + '</div>' +
      '</div>';
}

function toggleDirect(idx, checked) { checkpoint(); groupPolicies[idx].includeDirect = checked; markDirty(); }
function toggleReject(idx, checked) { checkpoint(); groupPolicies[idx].includeReject = checked; markDirty(); }
function updateLinkedGroups(idx, refId, checked) {
  checkpoint();
  const group = groupPolicies[idx];
  if (!group || !refId) return;
  const previous = group.linkedGroups.slice();
  const refs = new Set(group.linkedGroups);
  if (checked) refs.add(refId);
  else refs.delete(refId);
  group.linkedGroups = Array.from(refs);
  const graph = new Map(groupPolicies.map(g => [g.id,g.linkedGroups]));
  const seen = new Set();
  function loops(id) {
    if (id === group.id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (graph.get(id)||[]).some(loops);
  }
  if (checked && loops(refId)) { group.linkedGroups = previous; renderPolicies(); }
  const accepted = group.linkedGroups.indexOf(refId) >= 0;
  if (checked && !accepted) toast('检测到循环引用，已自动忽略这条引用', true);
  if (previous.join(',') !== group.linkedGroups.join(',')) renderPolicies();
  markDirty();
}
function updateGroupField(idx, field, val) {
  checkpoint();
  var group = groupPolicies[idx];
  if (!group) return;
  if (field === 'url') group.url = val;
  else if (field === 'interval') group.interval = val ? Number(val) : 0;
  else if (field === 'tolerance') group.tolerance = val === '' ? null : Number(val);
  else if (field === 'strategy') group.strategy = val;
  else if (field === 'lazy') group.lazy = !!val;
  markDirty();
}
function toggleGroupSource(gIdx, sIdx, checked) {
  checkpoint();
  const source = sourceCatalog()[sIdx];
  const group = groupPolicies[gIdx];
  if (!source || !group) return;
  const ids = new Set(group.excluded);
  source.ids.forEach(function(id) { if (checked) ids.delete(id); else ids.add(id); });
  group.excluded = Array.from(ids);
  renderPolicies();
  markDirty();
}
function setGroupSourcesFilter(idx, filterType) {
  checkpoint();
  const group = groupPolicies[idx];
  if (!group) return;
  const catalog = sourceCatalog();
  const excluded = new Set(group.excluded);

  catalog.forEach(function(source) {
    let shouldInclude = false;
    if (filterType === 'all') shouldInclude = true;
    else if (filterType === 'none') shouldInclude = false;
    else if (filterType === 'sub') shouldInclude = source.type === 'SUB';
    else if (filterType === 'node') shouldInclude = source.type !== 'SUB';
    else if (filterType === 'invert') shouldInclude = source.ids.some(function(id) { return excluded.has(id); });

    source.ids.forEach(function(id) {
      if (shouldInclude) excluded.delete(id);
      else excluded.add(id);
    });
  });

  group.excluded = Array.from(excluded);
  renderPolicies();
  markDirty();
}
// Modal Controllers
function closeModal() {
  document.querySelectorAll('.modal-overlay').forEach(function(el) { el.classList.remove('open'); });
  editingIndex = -1;
  ruleDrawerDirty = false;
  ruleDrawerIndex = -1;
  jumpTargetIndex = -1;
}
function openSmartImportModal() {
  editingIndex = -1;
  const input = document.getElementById('smartImportInput');
  input.value = '';
  updateImportStats();
  document.getElementById('smartImportModal').classList.add('open');
  setTimeout(function() { input.focus(); }, 80);
}
function updateImportStats() {
  const val = document.getElementById('smartImportInput').value;
  const analysis = analyzeSmartImport(val);
  const banner = document.getElementById('importStatsText');
  if (!val.trim()) {
    banner.textContent = '等待输入内容…';
  } else if (analysis.error && !analysis.items.length) {
    banner.textContent = analysis.error;
  } else {
    banner.textContent = '检测到: ' + analysis.subscriptions + ' 个订阅源，' + analysis.nodes + ' 个节点' +
      (analysis.yamlNodes ? '（其中 ' + analysis.yamlNodes + ' 个来自 proxies YAML）' : '') +
      (analysis.invalid ? '，忽略 ' + analysis.invalid + ' 行未识别内容' : '');
  }
}
async function importConfigFile(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    await importFullConfig(await file.text());
  } catch (error) {
    toast(error.message || '配置导入失败', true);
  } finally {
    input.value = '';
  }
}

async function importFullConfig(content) {
  if (!canWrite) throw new Error('当前为只读访客，无权导入');
  const importId = ++importRequestId;
  const revisionAtStart = workspaceRevision;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'import-config', content: content })
  });
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(data.message || '配置导入失败');
  if (importId !== importRequestId || workspaceRevision !== revisionAtStart) throw new Error('工作区已发生修改，请重新导入配置');
  clearTimeout(workspaceSaveTimer);
  sourceEditor.value = data.content;
  templateEditor.value = data.template;
  const prefs = data.preferences;
  groupPolicies = normalizeGroups(prefs.groups);
  ruleProvidersEditor.value = prefs.ruleProviders || '';
  rulesEditor.value = prefs.rules || '';
  readEditor('provider'); readEditor('rule');
  delete errors.group;
  historyStack.length = 0; expanded.clear();
  document.getElementById('useSubscriptions').checked = prefs.useSubscriptions;
  document.getElementById('useNodes').checked = prefs.useNodes;
  document.getElementById('providerInterval').value = prefs.providerInterval;
  document.getElementById('healthCheck').checked = prefs.healthCheck;
  document.getElementById('healthURL').value = prefs.healthCheckURL;
  document.getElementById('healthInterval').value = prefs.healthCheckInterval;
  selectedIndices.clear();
  closeModal();
  renderSources();
  changeTab(tab);
  markDirty();
  if (el('previewClientSelect').value === 'clash') {
    clearTimeout(previewTimer);
    await refreshPreview(true);
  } else {
    renderPreviewConfig(data.config);
    renderConfigError('');
  }
  toast('已导入完整配置：' + groupPolicies.length + ' 个代理组');
}

async function submitSmartImport() {
  const text = document.getElementById('smartImportInput').value;
  if (!text.trim()) return toast('请输入至少一条内容', true);
  if (/^proxy-groups\\s*:/m.test(text)) {
    try { await importFullConfig(text); } catch (error) { toast(error.message || '配置导入失败', true); }
    return;
  }
  const analysis = analyzeSmartImport(text);
  if (analysis.error && !analysis.items.length) return toast(analysis.error, true);
  if (!analysis.items.length) return toast('未识别到有效的订阅、节点链接或 proxies YAML', true);

  const current = lines();
  current.push.apply(current, analysis.items);
  sourceEditor.value = current.join(NL);

  closeModal();
  renderSources();
  renderPolicies();
  markDirty();
  toast('成功导入 ' + analysis.subscriptions + ' 个订阅源和 ' + analysis.nodes + ' 个节点');
}

function openSingleSubModal() {
  document.getElementById('singleSubURL').value = '';
  document.getElementById('singleSubName').value = '';
  document.getElementById('singleSubModal').classList.add('open');
}
function submitSingleSub() {
  const url = document.getElementById('singleSubURL').value.trim();
  const subLabel = document.getElementById('singleSubName').value.trim();
  if (!/^https?:\\/\\//i.test(url)) return toast('请输入有效的 HTTP(S) 订阅地址', true);

  const finalStr = url + (subLabel ? '#' + encodeURIComponent(subLabel) : '');
  const current = lines();
  current.push(finalStr);
  sourceEditor.value = current.join(NL);

  closeModal();
  renderSources();
  renderPolicies();
  markDirty();
  toast('已添加远程订阅');
}

function openEditModal(index) {
  const all = lines();
  if (index < 0 || index >= all.length) return;
  editingIndex = index;
  document.getElementById('editModalInput').value = all[index];
  document.getElementById('editModal').classList.add('open');
}
function submitEdit() {
  if (editingIndex < 0) return;
  const val = document.getElementById('editModalInput').value.trim();
  if (!val) return toast('内容不能为空', true);

  const all = lines();
  all[editingIndex] = val;
  sourceEditor.value = all.join(NL);

  closeModal();
  renderSources();
  renderPolicies();
  markDirty();
  toast('已更新来源');
}

function openRawModal() {
  document.getElementById('rawModalText').value = sourceEditor.value;
  document.getElementById('rawModal').classList.add('open');
}
function applyRawEditor() {
  sourceEditor.value = document.getElementById('rawModalText').value;
  closeModal();
  renderSources();
  renderPolicies();
  markDirty();
  toast('已从原始文本应用来源');
}

function removeSource(index) {
  const all = lines();
  if (index < 0 || index >= all.length) return;
  all.splice(index, 1);
  selectedIndices.delete(index);
  sourceEditor.value = all.join(NL);
  renderSources();
  renderPolicies();
  markDirty();
  toast('已删除该来源');
}

function resetTemplate() {
  if (!confirm('确定要重置 YAML 模板为推荐默认配置吗？')) return;
  templateEditor.value = defaultTemplate + NL + NL + 'rules:' + NL + '  - GEOIP,LAN,DIRECT' + NL + '  - GEOIP,CN,DIRECT' + NL + '  - MATCH,' + groupPolicies[0].name + NL;
  ruleProvidersEditor.value = '';
  rulesEditor.value = extractYAMLSection(templateEditor.value, 'rules');
  readEditor('provider'); readEditor('rule');
  delete errors.group;
  historyStack.length = 0; expanded.clear(); changeTab(tab);
  markDirty();
  toast('已重置模板为推荐默认值');
}

// Server Communication
async function refreshPreview(silent) {
  const requestId = ++previewRequestId;
  const status = document.getElementById('previewStatus');
  const client = el('previewClientSelect')?.value || 'mihomo';
  renderPreviewConfig('');
  status.textContent = '服务端实时生成中…';
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({...workspaceRequestBody(), type:'preview', client})
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || '生成失败');
    if (requestId !== previewRequestId) return;
    renderPreviewConfig(data.config);
    renderConfigError('');
    if (el('previewHeaderLabel')) {
      el('previewHeaderLabel').textContent = '动态装配结果 (' + (client === 'clash' ? 'Clash Classic / Premium 兼容模式' : 'Mihomo / Clash Verge Configuration') + ')';
    }
    const warnBanner = el('previewWarningsBanner');
    if (warnBanner) {
      if (Array.isArray(data.warnings) && data.warnings.length) {
        warnBanner.innerHTML = '<div><b>客户端兼容提醒 (' + escapeText(client === 'clash' ? 'Clash Classic' : 'Mihomo') + ')：</b><br>' + data.warnings.map(w => '• ' + escapeText(w.message)).join('<br>') + '</div>';
        warnBanner.hidden = false;
      } else {
        warnBanner.hidden = true;
      }
    }
    status.textContent = '已按当前编辑策略实时生成';
    if (!silent) toast('已重新生成配置预览');
  } catch (err) {
    if (requestId !== previewRequestId) return;
    renderConfigError(err.message);
    if (!silent) toast(err.message, true);
  }
}

async function saveWorkspace(silent) {
  if (!canWrite) return toast('当前为只读访客，无权保存', true);
  if (!silent) el('policies').querySelector?.('input[aria-label=名称]:focus')?.blur?.();
  if (workspaceSaveInProgress) {
    await workspaceSaveInProgress;
    if (workspaceRevision === savedWorkspaceRevision) return;
    return saveWorkspace(silent);
  }
  clearTimeout(workspaceSaveTimer);
  const prefs = preferences();
  const revisionAtStart = workspaceRevision;
  if (!prefs.useSubscriptions && !prefs.useNodes) return toast('订阅源和节点至少需要启用一项', true);

  const btn = document.getElementById('saveButton');
  let release;
  workspaceSaveInProgress = new Promise(resolve => { release = resolve; });
  if (!silent) {
    btn.disabled = true;
    btn.innerHTML = '<span class="dot pulse-dot"></span> 保存中…';
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(workspaceRequestBody(prefs))
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || '保存失败');

    const pill = document.getElementById('saveState');
    savedWorkspaceRevision = revisionAtStart;
    pill.className = workspaceRevision === revisionAtStart ? 'save-pill' : 'save-pill dirty';
    pill.querySelector('span:last-child').textContent = workspaceRevision === revisionAtStart ? '已同步' : '未保存更改';

    if (workspaceRevision !== savedWorkspaceRevision) queueWorkspaceSave();
    else if (!silent) toast('工作区已成功保存！');
  } catch (err) {
    if (revisionAtStart !== workspaceRevision) return;
    el('saveState').querySelector('span:last-child').textContent = '保存失败';
    toast(silent ? '自动保存失败：' + err.message : err.message, true);
  } finally {
    workspaceSaveInProgress = false;
    release();
    if (!silent) {
      btn.disabled = false;
      btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 12 16 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg><span>保存工作区</span><kbd class="kbd-hint">Ctrl+S</kbd>';
    }
  }
}

function flushWorkspaceSave() {
  if (!canWrite || workspaceSaveInProgress || workspaceRevision === savedWorkspaceRevision) return;
  clearTimeout(workspaceSaveTimer);
  if (Object.keys(errors).length) return;
  const body = JSON.stringify(workspaceRequestBody());
  if (new TextEncoder().encode(body).length > 60 * 1024) return;
  try {
    fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body,
      keepalive: true
    }).catch(function() {});
  } catch (_) {}
}

// Global Listeners & Hotkeys
function escapeText(val) {
  return String(val || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

document.addEventListener('keydown', function(e) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveWorkspace();
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    const activeModal = document.querySelector?.('.modal-overlay.open');
    if (activeModal) {
      if (activeModal.id === 'smartImportModal') submitSmartImport();
      else if (activeModal.id === 'singleSubModal') submitSingleSub();
      else if (activeModal.id === 'editModal') submitEdit();
      else if (activeModal.id === 'rawModal') applyRawEditor();
      else if (activeModal.id === 'ruleEditorModal') saveRuleDrawer(false);
      else if (activeModal.id === 'jumpRowModal') submitJumpRow();
    }
  } else if (e.key === 'Escape') {
    const activeModal = document.querySelector?.('.modal-overlay.open');
    if (activeModal && activeModal.id === 'ruleEditorModal') attemptCloseRuleDrawer();
    else closeModal();
  } else if (e.key === '/' && !['INPUT','TEXTAREA','SELECT'].includes(document.activeElement?.tagName)) {
    if (location.hash === '#rules') {
      e.preventDefault();
      el('policyQuery')?.focus?.();
    }
  }
});
addEventListener('beforeunload', e => {
  if (canWrite && workspaceRevision !== savedWorkspaceRevision) { e.preventDefault(); e.returnValue = ''; }
});
addEventListener('pagehide', flushWorkspaceSave);

let previousGroups;
templateEditor.addEventListener('focus', () => {
  if (templateTimer) {
    clearTimeout(templateTimer); templateTimer = 0;
    syncTemplatePolicies();
  }
  previousGroups = extractYAMLSection(templateEditor.value,'proxy-groups');
});
templateEditor.addEventListener('input', function() {
  const rawGroups = extractYAMLSection(templateEditor.value,'proxy-groups');
  if (rawGroups !== previousGroups) {
    try {
      const groups = groupsFromConfig(templateEditor.value,sourceEditor.value);
      if (!groups.length) throw new Error('至少保留一个代理组');
      groupPolicies = normalizeGroups(groups);
      previousGroups = rawGroups;
    } catch (err) {
      errors.group = err.message;
      renderConfigError(err.message); markDirty(true); return;
    }
  }
  delete errors.group;
  rulesEditor.value = extractYAMLSection(templateEditor.value,'rules') || '[]';
  ruleProvidersEditor.value = extractYAMLSection(templateEditor.value,'rule-providers') || '{}';
  readEditor('provider'); readEditor('rule');
  picked.clear(); expanded.clear(); renderPolicies(); markDirty(true);
});
for (const [kind, editor] of [['provider',ruleProvidersEditor],['rule',rulesEditor]]) {
  editor.addEventListener('beforeinput', () => {
    if (!editor.dataset.started) { checkpoint(); editor.dataset.started = '1'; }
  });
  editor.addEventListener('blur', () => { delete editor.dataset.started; });
  editor.addEventListener('input', () => {
    readEditor(kind); picked.clear(); expanded.clear(); commitPolicy('raw');
  });
}
['providerInterval', 'healthURL', 'healthInterval'].forEach(function(id) {
  document.getElementById(id).addEventListener('change', updateMetrics);
});

// Boot
if (!errors.rule && !errors.provider) syncTemplatePolicies();
renderSources();
renderPolicies();
updateMetrics();
route();
</script>
</body>
</html>`;
}

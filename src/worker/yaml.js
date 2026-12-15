import { CLIENT_PROFILES, DEFAULT_CONFIG, DEFAULT_PREFERENCES, RULE_TYPE_SPECS } from './constants.js';

export function storedPreferences(settings, template, source) {
	const ruleProviders = Object.prototype.hasOwnProperty.call(settings, 'ruleProviders') ? settings.ruleProviders : extractYAMLSection(template, 'rule-providers');
	const rules = Object.prototype.hasOwnProperty.call(settings, 'rules') ? settings.rules : extractYAMLSection(template, 'rules');
	const groups = Array.isArray(settings.groups) && settings.groups.length ? settings.groups.slice() : template === DEFAULT_CONFIG ? [] : groupsFromConfig(template, source);
	const existing = new Set(groups.flatMap(group => [group.id, group.name]));
	const input = normalizeInput(parseInput(source));
	if (template === DEFAULT_CONFIG && !groups.length) return normalizePreferences({ ...settings, ruleProviders, rules });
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
	const preferences = normalizePreferences({ ...settings, groups, ruleProviders, rules });
	// Older workspaces identified subscriptions by URL alone.
	const byURL = new Map();
	for (const item of input.providers) {
		const legacyId = 'sub-' + hashCode(item.url);
		if (!byURL.has(legacyId)) byURL.set(legacyId, []);
		byURL.get(legacyId).push(item.sourceId);
	}
	for (const group of preferences.groups) {
		group.excluded = group.excluded.flatMap(id => byURL.get(id) || [id]);
		group.providerOrder = group.providerOrder.flatMap(id => byURL.get(id) || [id]);
	}
	return preferences;
}

export function normalizePreferences(value) {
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

export function removeCircularGroupReferences(groups) {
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

export function normalizeRuleProviders(value) {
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

export function normalizeRules(value) {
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

export function normalizeYAMLText(value) {
	const lines = String(value || '').replace(/\r\n/g, '\n').split('\n');
	while (lines.length && !lines[0].trim()) lines.shift();
	while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
	return lines.join('\n');
}

export function escapeHTML(value) {
	return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function scriptJSON(value) {
	return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/`/g, '\\u0060').replace(/\$\{/g, '\\u0024{');
}

export function scalar(value) {
	if (value === null || value === undefined) return 'null';
	if (typeof value === 'boolean' || typeof value === 'number') return String(value);
	return JSON.stringify(String(value));
}

export function objectToYAML(value, indent = 0) {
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

export function stripYAMLComment(value) {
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

export function splitYAMLFlow(value, delimiter) {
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

export function splitYAMLPair(value, strictBlock) {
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

export function parseYAMLScalar(value) {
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

export function yamlEntries(lines, start, end) {
	const entries = [];
	for (let index = start; index < end; index++) {
		const clean = stripYAMLComment(String(lines[index] || ''));
		if (!clean.trim() || /^(---|\.\.\.)\s*$/.test(clean)) continue;
		const indent = (clean.match(/^ */) || [''])[0].length;
		entries.push({ indent, text: clean.slice(indent), line: index });
	}
	return entries;
}

export function parseYAMLBlock(entries, state, indent) {
	if (!entries[state.index]) return null;
	const { text } = entries[state.index];
	if (/^[\[{]/.test(text)) {
		state.index++;
		return parseYAMLScalar(text);
	}
	return /^-(?:\s|$)/.test(entries[state.index].text) ? parseYAMLSequence(entries, state, indent) : parseYAMLMapping(entries, state, indent);
}

export function parseYAMLMapping(entries, state, indent) {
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

export function parseYAMLSequence(entries, state, indent) {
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

export function parsedYAMLSection(config, name, fallback) {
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

export function sourcesFromConfig(config) {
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

export function workspaceFromConfig(config) {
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

export function subscriptionSource(line) {
	const hash = line.indexOf('#');
	const url = hash < 0 ? line : line.slice(0, hash);
	let name = hash < 0 ? '' : line.slice(hash + 1);
	try { name = decodeURIComponent(name); } catch { /* Keep literal labels. */ }
	return { url, name, sourceId: 'sub-' + hashCode(url) + '-' + name };
}

export function parseInput(text) {
	const nodes = [];
	const providers = [];
	const value = String(text || '').trim();
	if (!value) return { nodes, providers };
	const addJSON = (parsed, identity) => {
		const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.proxies) ? parsed.proxies : parsed?.type ? [parsed] : [];
		if (!list.length) throw new Error('JSON 必须是节点对象、节点数组或包含 proxies 数组');
		for (let index = 0; index < list.length; index++) {
			const node = list[index];
			if (!node?.type || Array.isArray(node)) throw new Error('JSON 节点缺少类型');
			nodes.push({ name: node.name || 'JSON-' + (nodes.length + 1), node, sourceId: 'node-' + hashCode(identity + ':' + index) });
		}
	};
	if (value.startsWith('{') || value.startsWith('[')) {
		let parsed;
		try { parsed = JSON.parse(value); } catch (_) { /* Mixed sources are parsed line by line. */ }
		if (parsed !== undefined) {
			addJSON(parsed, value);
			return { nodes, providers };
		}
	}
	for (const raw of value.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith('{') || line.startsWith('[')) {
			try { addJSON(JSON.parse(line), line); } catch (_) { throw new Error('JSON 节点格式无法解析'); }
			continue;
		}
		if (/^(vless|vmess|trojan|ss|ssr|socks5?|hysteria2?|hy2|tuic|anytls|wg|wireguard):\/\//i.test(line)) {
			nodes.push({ name: nodeName(line), node: line, sourceId: 'node-' + hashCode(line) });
		} else if (/^https?:\/\//i.test(line)) {
			const provider = subscriptionSource(line);
			try {
				if (/\s/.test(provider.url) || !new URL(provider.url).hostname) throw new Error();
			} catch { throw new Error('订阅地址无效，请检查 HTTP(S) 地址'); }
			providers.push(provider);
		} else throw new Error('不支持的输入：' + line.slice(0, 40));
	}
	return { nodes, providers };
}

export function nodeName(link) {
	const hash = link.indexOf('#');
	if (hash >= 0) {
		try { return decodeURIComponent(link.slice(hash + 1)) || 'Node-' + hashCode(link); } catch (_) {}
	}
	try { const u = new URL(link); return link.split('://')[0].toUpperCase() + '-' + u.hostname + ':' + (u.port || '443'); } catch (_) { return 'Node-' + hashCode(link); }
}

export function hashCode(value) {
	let hash = 0;
	for (let i = 0; i < value.length; i++) hash = ((hash << 5) - hash) + value.charCodeAt(i) | 0;
	return Math.abs(hash).toString(16).slice(0, 8);
}

export function providerKey(value, index) {
	const clean = String(value || '').trim().replace(/[^\w.-]+/g, '_').replace(/^\.+|\.+$/g, '').slice(0, 42);
	if (clean && clean === value) return clean;
	return (clean || 'provider_' + (index + 1)) + '-' + hashCode(value);
}

export function uniqueName(value, fallback, used) {
	const base = String(value || '').trim() || fallback;
	let name = base;
	let suffix = 2;
	while (used.has(name)) name = base + '-' + suffix++;
	used.add(name);
	return name;
}

export function normalizeInput(parsed) {
	const usedNames = new Set();
	const nodes = parsed.nodes.map((item, index) => ({ ...item, name: uniqueName(item.name, 'Node-' + (index + 1), usedNames) }));
	const seenProviders = new Set();
	const providers = parsed.providers.filter(item => {
		const identity = JSON.stringify([item.url, item.name]);
		if (!item.url || seenProviders.has(identity)) return false;
		seenProviders.add(identity);
		return true;
	});
	return { nodes, providers };
}

export function decodeBase64(value) {
	const normalized = String(value || '').replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
	const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
	return new TextDecoder().decode(Uint8Array.from(atob(padded), character => character.charCodeAt(0)));
}

export function queryParams(url) {
	return Object.fromEntries(url.searchParams.entries());
}

export function linkToProxy(link, name) {
	const rawType = link.split('://')[0].toLowerCase();
	const type = rawType === 'hy2' ? 'hysteria2' : rawType === 'socks' ? 'socks5' : rawType === 'wg' ? 'wireguard' : rawType;
	let output = '  - name: ' + scalar(name) + '\n    type: ' + type + '\n';
	try {
		if (type === 'vmess') {
			const data = JSON.parse(decodeBase64(link.slice(8).split('#')[0]));
			if (!(data.add || data.host) || !data.id) throw new Error();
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
		if (!u.hostname) throw new Error();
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
			let auth = decodeURIComponent(u.username || '');
			if (!u.password && !auth.includes(':')) auth = decodeBase64(auth);
			const separator = auth.indexOf(':');
			const cipher = separator >= 0 ? auth.slice(0, separator) : auth;
			const password = separator >= 0 ? auth.slice(separator + 1) : decodeURIComponent(u.password || '');
			if (!cipher || !password) throw new Error();
			output += '    cipher: ' + scalar(cipher) + '\n    password: ' + scalar(password) + '\n';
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
	} catch { throw new Error(type.toUpperCase() + ' 节点链接无法解析，请检查地址及认证信息'); }
	return output;
}

export function jsonProxy(node, name) {
	const copy = { ...node, name: name || node.name || 'JSON Node' };
	const title = '  - name: ' + scalar(copy.name) + '\n';
	delete copy.name;
	return title + objectToYAML(copy, 4);
}

export function extractYAMLSection(config, name) {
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

export function staticTemplateConfig(template) {
	const ignored = new Set(['proxies', 'proxy-providers', 'proxy-groups', 'rule-providers', 'rules', 'global-client-fingerprint']);
	const lines = String(template || '').replace(/\r\n/g, '\n').split('\n');
	const kept = [];
	let include = true;
	for (const line of lines) {
		const match = line.match(/^(["']?)([A-Za-z_][\w.-]*)\1\s*:/);
		if (match) include = !ignored.has(match[2]);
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
		'external-controller: 127.0.0.1:9090',
		'profile:',
		'  store-selected: true',
		'  store-fake-ip: true'
	].join('\n');
}

/** @param {Partial<ReturnType<typeof normalizePreferences>>} [rawPreferences] */
export function buildClashConfig(source, template = DEFAULT_CONFIG, rawPreferences = DEFAULT_PREFERENCES, options = {}) {
	return buildClashConfigWithReport(source, template, rawPreferences, options).config;
}

/** @param {Partial<ReturnType<typeof normalizePreferences>>} [rawPreferences] */
export function buildClashConfigWithReport(source, template = DEFAULT_CONFIG, rawPreferences = DEFAULT_PREFERENCES, options = {}) {
	const targetClient = String(options?.client || 'mihomo').toLowerCase() === 'clash' ? 'clash' : 'mihomo';
	const preferences = normalizePreferences(rawPreferences);
	const activeSource = source == null ? sourcesFromConfig(template) : source;
	const input = options?.input ?? normalizeInput(parseInput(activeSource));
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
			const provider = original ? { ...original } : { type: 'http', url: item.url, path: './providers/' + providerKey(name, index) + '.yaml' };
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
	if (!requestedGroups.length && template !== DEFAULT_CONFIG) {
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
	const rows = readRules(rules);
	const activeRows = options?.blocked ? rows.filter(row => row.mode === 'form' && row.enabled && !options.blocked.has(row.target)) : rows;
	validateRuleTargets(rules, groups, nodeNames, providerMap, activeRows);
	const compiled = compileRulesForClient(rules, providerMap, parsed, targetClient, activeRows, !!options?.blocked);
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

export function proxyProviderNames(parsed) {
	const usedProviderNames = new Set();
	return parsed.providers.map((item, index) => {
		// Group use entries reference YAML keys, not sanitized cache filenames.
		const base = item.name || 'provider_' + (index + 1);
		let name = base;
		let suffix = 2;
		while (usedProviderNames.has(name)) name = base + '_' + suffix++;
		usedProviderNames.add(name);
		return name;
	});
}

export function groupYAML(groups, parsed, providerNames, preferences) {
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

export function orderGroupEntries(entries, order = []) {
	const byId = new Map(entries.map(item => [item.id, item]));
	const ordered = [];
	for (const id of order || []) {
		if (!byId.has(id)) continue;
		ordered.push(byId.get(id));
		byId.delete(id);
	}
	return ordered.concat([...byId.values()]);
}

export function indentYAMLSection(value, indent) {
	const lines = normalizeYAMLText(value).split('\n');
	const margin = lines.reduce((min, line) => line.trim() && !line.trimStart().startsWith('#') ? Math.min(min, line.search(/\S/)) : min, Infinity);
	return lines.map(line => line.trim() ? ' '.repeat(indent) + line.slice(Math.min(margin, line.search(/\S/))) : '').join('\n');
}

export function policyProviders(text) {
	const body = String(text || '').trim();
	if (!body) return {};
	const map = body.startsWith('{') ? parseYAMLScalar(body) : parsedYAMLSection('rule-providers:\n' + indentYAMLSection(text, 2), 'rule-providers', {});
	if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('Rule Provider 需要 YAML 映射');
	for (const [name, item] of Object.entries(map)) {
		if (!name.trim() || !item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Rule Provider 格式错误：' + name);
	}
	return map;
}

export function parseRuleCommentMeta(comment) {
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

export function buildRuleComment(rule) {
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

export function quoteRuleLine(line) {
	return /\s#|:\s|["'\n\r]/.test(line) ? scalar(line) : line;
}

export function domainPattern(value) {
	// Mihomo accepts leading inline flags that JavaScript expects separately.
	const flags = value.match(/^\(\?([imsU]+)\)/);
	return flags ? new RegExp(value.slice(flags[0].length), flags[1].replace(/U/g, '')) : new RegExp(value);
}

export function validateRuleFormat(rule) {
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

export function ruleCompatibilityIssues(rule, providerMap, clientId) {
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

export function compileRulesForClient(rulesText, providerMap, parsed, targetClient, rows = readRules(rulesText), subscription = false) {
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
	if (!subscription && targetClient === 'mihomo' && !hasCustomScopeOrDisabled) {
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
			if (!subscription) outputLines.push('  # [incompatible:' + targetClient + '] ' + row.type + ',' + (row.type === 'MATCH' ? '' : row.value + ',') + row.target);
			return;
		}
		stats.included++;
		const line = row.type + ',' + (row.type === 'MATCH' ? '' : row.value + ',') + row.target + (row.noResolve ? ',no-resolve' : '');
		outputLines.push('  - ' + (subscription ? scalar(line) : quoteRuleLine(line) + buildRuleComment(row)));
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

export function ruleParts(text) {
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
export function readRules(text, paste = false) {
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

export function ruleTargets(rules) {
	return new Set(readRules(rules).flatMap(rule => rule.mode === 'form' ? [rule.target] : []));
}

export function validateRuleTargets(rules, groups, nodeNames, providers, rows = readRules(rules)) {
	const validTargets = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL', ...groups.map(group => group.name), ...nodeNames]);
	for (const [index, rule] of rows.entries()) {
		if (rule.mode === 'comment' || rule.enabled === false) continue;
		const error = validateRuleFormat(rule).find(issue => issue.level === 'error');
		if (error) throw new Error('第 ' + (index + 1) + ' 行 ' + rule.type + '：' + error.message);
		if (!validTargets.has(rule.target)) throw new Error('规则引用了不存在的代理组或节点：' + rule.target);
		if (rule.type === 'RULE-SET' && !Object.hasOwn(providers, rule.value)) throw new Error('规则引用了不存在的 Rule Provider：' + rule.value);
	}
}

export function groupsFromConfig(config, source) {
	const definitions = parsedYAMLSection(config, 'proxy-groups', []);
	if (!Array.isArray(definitions)) throw new Error('proxy-groups 必须是代理组列表');
	const parsed = normalizeInput(parseInput(source));
	const nodeMap = new Map(parsed.nodes.map(item => [item.name, item.sourceId]));
	const providerNames = new Map(proxyProviderNames(parsed).map((name, i) => [name, parsed.providers[i].sourceId]));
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

import { DEFAULT_CONFIG, DEFAULT_NAME, DEFAULT_TOKEN } from './constants.js';
import {
	buildClashConfig,
	buildClashConfigWithReport,
	digestToken,
	extractYAMLSection,
	normalizePreferences,
	sourcesFromConfig,
	storedPreferences,
	workspaceFromConfig
} from './yaml.js';
import { panelHTMLV2 } from './template.js';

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

export async function saveRequest(request, env, canWrite) {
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

export async function readSettings(env) {
	const settings = JSON.parse(await readKV(env, 'CONFIG.json', '{}'));
	if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('CONFIG.json 格式错误');
	return settings;
}

export async function readWorkspace(env) {
	const [sources, template, legacyConfig, settings] = await Promise.all([
		readKV(env, 'LINK.txt', null),
		readKV(env, 'clash-template.yaml', ''),
		readKV(env, 'clash-config.yaml', ''),
		readSettings(env)
	]);
	return { sources, activeTemplate: template || legacyConfig || DEFAULT_CONFIG, settings };
}

export function renderPanel(env, token, guest, request, workspace) {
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

export async function readKV(env, key, fallback) {
	if (!env.KV) return fallback;
	return await env.KV.get(key) ?? fallback;
}

export function jsonResponse(value, status = 200) {
	return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

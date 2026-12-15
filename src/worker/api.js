import { DEFAULT_CONFIG, DEFAULT_NAME } from './constants.js';
import {
	buildClashConfig,
	buildClashConfigWithReport,
	extractYAMLSection,
	normalizePreferences,
	sourcesFromConfig,
	storedPreferences,
	workspaceFromConfig
} from './yaml.js';
import { panelHTMLV2 } from './template.js';

const routes = new Map(Object.entries({
	'/login': ['GET'], '/admin': ['GET'], '/sub': ['GET'],
	'/api/session': ['GET'], '/api/login': ['POST'], '/api/logout': ['POST'],
	'/api/workspace': ['GET','PUT'], '/api/preview': ['POST'], '/api/import-config': ['POST'],
	'/api/catalog': ['GET'], '/api/catalog/refresh': ['POST'], '/api/tokens/preview': ['POST'], '/api/tokens': ['GET','POST']
}));
export default {
	async fetch(request, env) {
		let res;
		try { res = await route(request, env); } catch { res = problem(503, '服务暂不可用，请检查配置与存储'); }
		const response = new Response(res.body, res);
		for (const [key,value] of Object.entries({
			'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
			'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff'
		})) response.headers.set(key,value);
		return response;
	}
};
async function route(request, env) {
	const { pathname: path, searchParams: params, origin } = new URL(request.url);
	if (params.has('manage') || (path !== '/sub' && params.has('token'))) return problem(404);
	const methods = routes.get(path) || (/^\/api\/tokens\/[a-f0-9-]{36}(\/reset)?$/.test(path) && (path.endsWith('/reset') ? ['POST'] : ['PATCH','DELETE']));
	if (!methods) return problem(404);
	if (!methods.includes(request.method)) return problem(405);
	for (const k of params.keys()) if (path !== '/sub' || !['token','client'].includes(k) || params.getAll(k).length !== 1) return problem(400);
	if (params.has('client') && !['clash','mihomo'].includes(params.get('client'))) return problem(400);
	if (!env.PUBLIC_ORIGIN) return problem(503);
	if (!origin.startsWith('https://') || origin !== env.PUBLIC_ORIGIN) return problem(403);
	verifier(env);
	if (path === '/login') return loginPage();
	return env.STATE.get(env.STATE.idFromName('workspace')).fetch(request);
}
function draft(path, data) {
	try {
		if (typeof data.content !== 'string') return problem(400);
		if (path === '/api/preview') {
			if (typeof data.template !== 'string') return problem(400);
			const client = data.client === 'clash' ? 'clash' : 'mihomo';
			const built = buildClashConfigWithReport(data.content, data.template || DEFAULT_CONFIG, normalizePreferences(data.preferences), { client });
			return jsonResponse({ success: true, config: built.config, warnings: built.warnings, stats: built.stats, client });
		}
		const workspace = workspaceFromConfig(data.content);
		return jsonResponse({ success: true, ...workspace, config: buildClashConfig(workspace.content, workspace.template, workspace.preferences) });
	} catch (error) { return problem(400, error.message); }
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

export function renderPanel(env, workspace, rev) {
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
	const nonce = randomSecret();
	return new Response(panelHTMLV2({ nonce,
		name: env.SUBNAME || DEFAULT_NAME,
		hasKV,
		sources,
		template: activeTemplate,
		config,
		configError,
		preferences, rev
	}), { headers: pageHeaders(nonce) });
}

export async function readKV(env, key, fallback) {
	if (!env.KV) return fallback;
	return await env.KV.get(key) ?? fallback;
}

export function jsonResponse(value, status = 200) {
	return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

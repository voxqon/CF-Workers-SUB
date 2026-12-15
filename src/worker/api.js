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
	'/admin': ['GET'], '/sub': ['GET'],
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
function welcome() {
	return new Response(`<!DOCTYPE html>
<html><head><title>Welcome to nginx!</title>
<style>html { color-scheme: light dark; } body { width: 35em; max-width: 90%; margin: 0 auto; font-family: Tahoma, Verdana, Arial, sans-serif; }</style></head>
<body><h1>Welcome to nginx!</h1>
<p>If you see this page, the nginx web server is successfully installed and working. Further configuration is required.</p>
<p>For online documentation and support please refer to <a href="http://nginx.org/">nginx.org</a>.<br/>
Commercial support is available at <a href="http://nginx.com/">nginx.com</a>.</p>
<p><em>Thank you for using nginx.</em></p></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
function routePath(pathname, env) {
	if (pathname === '/sub') return '/sub';
	const base = env.ADMIN_PATH;
	if (typeof base !== 'string' || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(base) || /^\/sub(?:\/|$)/.test(base)) return null;
	if (pathname === base) return '/admin';
	return pathname.startsWith(base + '/api/') ? pathname.slice(base.length) : null;
}
async function route(request, env) {
	const { pathname, searchParams: params, origin } = new URL(request.url);
	const path = routePath(pathname, env);
	if (!path || (path === '/sub' ? !params.has('token') : params.size)) return welcome();
	const methods = routes.get(path) || (/^\/api\/tokens\/[a-f0-9-]{36}(\/reset)?$/.test(path) && (path.endsWith('/reset') ? ['POST'] : ['PATCH','DELETE']));
	if (!methods) return welcome();
	if (!methods.includes(request.method)) return problem(405);
	for (const k of params.keys()) if (path !== '/sub' || !['token','client'].includes(k) || params.getAll(k).length !== 1) return problem(400);
	if (params.has('client') && !['clash','mihomo'].includes(params.get('client'))) return problem(400);
	if (!env.PUBLIC_ORIGIN) return problem(503);
	if (!origin.startsWith('https://') || origin !== env.PUBLIC_ORIGIN) return problem(403);
	verifier(env);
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

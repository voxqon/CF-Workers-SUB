import { fixtureEnv, client as makeClient } from './helpers.mjs';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { buildWorkerSource } from '../scripts/build.mjs';

const workerSource = readFileSync(new URL('../_worker.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const workerCtx = vm.createContext({ URL, Request, Response, TextEncoder, TextDecoder, atob, btoa, crypto: webcrypto });
vm.runInContext(workerSource.replace('export { WorkspaceState };','globalThis.State = WorkspaceState;').replace('export default {', 'const worker = {') + '\nglobalThis.worker = worker;', workerCtx);

async function fetchPanelHTML() {
 const env = fixtureEnv(workerCtx.State);
 env.SUBNAME = 'Apple Hub';
 const client = makeClient(req => workerCtx.worker.fetch(req, env));
 await client.login();
 const res = await client.call('/admin');
assert.equal(res.status, 200);
	return res.text();
}

async function fetchLoginHTML() {
 const env = fixtureEnv(workerCtx.State);
 const client = makeClient(req => workerCtx.worker.fetch(req, env));
 const res = await client.call('/admin');
 assert.equal(res.status, 200);
 return res.text();
}

function makeBrowserMock({ savedTheme = null, systemDark = false, throwStorage = false } = {}) {
	const storage = new Map();
	if (savedTheme !== null) storage.set('cf_sub_theme_mode', savedTheme);
	const listeners = new Set();
	const attrs = new Map();
	const classes = new Set();
	const metaScheme = { content: 'light dark', setAttribute(k, v) { if (k === 'content') this.content = v; } };
	const metaTheme = { content: '#F5F5F7', setAttribute(k, v) { if (k === 'content') this.content = v; } };
	const elements = new Map();
	const makeEl = () => ({
		value: '', checked: false, innerHTML: '', textContent: '', hidden: false,
		dataset: {}, style: { setProperty() {} },
		classList: { add() {}, remove() {}, toggle() {} },
		addEventListener() {}, setAttribute() {}, removeAttribute() {},
		querySelector() { return makeEl(); }
	});
	const docEl = {
		style: { colorScheme: '' },
		classList: { add: c => classes.add(c), contains: c => classes.has(c) },
		setAttribute: (k, v) => attrs.set(k, v),
		getAttribute: k => attrs.get(k) ?? null
	};
	const mql = {
		matches: systemDark,
		addEventListener(type, fn) { if (type === 'change') listeners.add(fn); },
		removeEventListener(type, fn) { listeners.delete(fn); }
	};
	const localStorage = throwStorage ? {
		getItem() { throw new Error('SecurityError'); },
		setItem() { throw new Error('SecurityError'); }
	} : {
		getItem: k => storage.get(k) ?? null,
		setItem: (k, v) => { storage.set(k, String(v)); }
	};
	const document = {
		documentElement: docEl,
		body: { appendChild() {} },
		getElementById(id) {
			if (!elements.has(id)) elements.set(id, makeEl());
			return elements.get(id);
		},
		querySelector(sel) {
			if (sel === 'meta[name="color-scheme"]') return metaScheme;
			if (sel === 'meta[name="theme-color"]') return metaTheme;
			return null;
		},
		querySelectorAll: () => [],
		addEventListener() {}
	};
	const windowObj = {
		matchMedia: () => mql,
		location: { href: 'https://worker.example/admin-token?manage', hash: '' }
	};
	const ctx = vm.createContext({
		URL, TextEncoder, TextDecoder, document, window: windowObj, localStorage,
		location: windowObj.location,
		matchMedia: windowObj.matchMedia,
		addEventListener() {}, setTimeout: () => 1, clearTimeout() {},
		requestAnimationFrame: cb => cb(),
		fetch: async () => new Response(JSON.stringify({ success: true, config: '' })),
		Event: class { constructor(t) { this.type = t; } }
	});
	return {
		ctx, attrs, classes, metaScheme, metaTheme, storage,
		triggerSystemDark(nextDark) {
			mql.matches = nextDark;
			for (const fn of listeners) fn({ matches: nextDark });
		}
	};
}

test('_worker.js matches generated output from src/ via scripts/build.mjs', () => {
	assert.equal(workerSource, buildWorkerSource());
});

test('rendered HTML avoids external QR leaks, native confirm, emoji icons, and includes Apple responsiveness', async () => {
	const html = await fetchPanelHTML();
	assert.doesNotMatch(html, /api\.qrserver\.com/i);
	assert.doesNotMatch(html, /\bconfirm\s*\(/);
	assert.doesNotMatch(html, /📝|⠿/);
	assert.match(html, /viewport-fit=cover/);
	assert.match(html, /env\(safe-area-inset-bottom\)/);
	assert.match(html, /prefers-reduced-motion/);
	assert.match(html, /@supports not \(\(backdrop-filter:/);
	assert.match(html, /@media \(prefers-color-scheme: dark\)/);
	assert.match(html, /:root\[data-theme="dark"\]/);
	assert.match(html, /<script data-theme-init nonce="[^"]+">[\s\S]+?<\/script>/);
	assert.ok(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/));
});

test('head FOUC script resolves theme before paint across stored preferences and storage failures', async () => {
	const html = await fetchPanelHTML();
	const headScript = html.match(/<script data-theme-init nonce="[^"]+">([\s\S]*?)<\/script>/)[1];

	// Default -> system (light when systemDark=false, dark when systemDark=true)
	const sysLight = makeBrowserMock({ savedTheme: null, systemDark: false });
	vm.runInContext(headScript, sysLight.ctx);
	assert.equal(sysLight.attrs.get('data-theme-mode'), 'system');
	assert.equal(sysLight.attrs.get('data-theme'), 'light');
	assert.equal(sysLight.metaTheme.content, '#F5F5F7');
	assert.equal(sysLight.metaScheme.content, 'light');
	assert.equal(sysLight.classes.has('theme-transitions'), true);

	const sysDark = makeBrowserMock({ savedTheme: null, systemDark: true });
	vm.runInContext(headScript, sysDark.ctx);
	assert.equal(sysDark.attrs.get('data-theme-mode'), 'system');
	assert.equal(sysDark.attrs.get('data-theme'), 'dark');
	assert.equal(sysDark.metaTheme.content, '#000000');
	assert.equal(sysDark.metaScheme.content, 'dark');

	// Explicit override ignores OS setting
	const forcedLight = makeBrowserMock({ savedTheme: 'light', systemDark: true });
	vm.runInContext(headScript, forcedLight.ctx);
	assert.equal(forcedLight.attrs.get('data-theme-mode'), 'light');
	assert.equal(forcedLight.attrs.get('data-theme'), 'light');

	// Blocked localStorage falls back gracefully without throwing
	const blocked = makeBrowserMock({ systemDark: true, throwStorage: true });
	vm.runInContext(headScript, blocked.ctx);
	assert.equal(blocked.attrs.get('data-theme-mode'), 'system');
	assert.equal(blocked.attrs.get('data-theme'), 'dark');
});

test('runtime theme manager tracks OS changes in system mode, persists overrides, and generates local QR SVG', async () => {
	const html = await fetchPanelHTML();
	const headScript = html.match(/<script data-theme-init nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
	const appScript = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];

	const env = makeBrowserMock({ systemDark: false });
	vm.runInContext(headScript, env.ctx);
	vm.runInContext(appScript + '\nglobalThis.uiApi = { setThemeMode, getThemeMode, getResolvedTheme, renderQRCodeSVG, qrBuildMatrix, openQRModal };', env.ctx);

	const { uiApi } = env.ctx;
	assert.equal(uiApi.getThemeMode(), 'system');
	assert.equal(uiApi.getResolvedTheme(), 'light');

	// Live OS theme change updates automatically when in system mode
	env.triggerSystemDark(true);
	assert.equal(env.attrs.get('data-theme'), 'dark');
	assert.equal(env.metaTheme.content, '#000000');
	assert.equal(env.metaScheme.content, 'dark');

	// Manual switch overrides system and persists
	uiApi.setThemeMode('light');
	assert.equal(env.storage.get('cf_sub_theme_mode'), 'light');
	assert.equal(env.attrs.get('data-theme'), 'light');
	assert.equal(env.metaTheme.content, '#F5F5F7');

	// OS changes do NOT override manual selection
	env.triggerSystemDark(false);
	env.triggerSystemDark(true);
	assert.equal(env.attrs.get('data-theme'), 'light');

	// Returning to system immediately adopts current OS preference
	uiApi.setThemeMode('system');
	assert.equal(env.attrs.get('data-theme'), 'dark');

	// Local QR generation validates matrix finder patterns across short and long URLs
	for (const url of [
		'https://example.com/auto',
		'https://sub.example.com/sub?token=0123456789abcdef0123456789abcdef',
		'https://clash.very-long-domain.example.org/api/v1/sub?token=longtoken_1234567890&client=mihomo&note=' + encodeURIComponent('中文订阅标签')
	]) {
		const matrix = uiApi.qrBuildMatrix(url);
		assert.ok(matrix && matrix.size >= 21);
		// Top-left 7x7 finder corners must be dark
		assert.equal(matrix.modules[0][0], 1);
		assert.equal(matrix.modules[0][6], 1);
		assert.equal(matrix.modules[6][0], 1);
		assert.equal(matrix.modules[3][3], 1);
		const svg = uiApi.renderQRCodeSVG(url);
		assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"/);
		assert.match(svg, /<path d="M/);
	}

	// Storage failure in runtime degrades gracefully to in-memory preference
	const blocked = makeBrowserMock({ systemDark: false, throwStorage: true });
	vm.runInContext(headScript, blocked.ctx);
	vm.runInContext(appScript + '\nglobalThis.uiApi = { setThemeMode, getThemeMode, getResolvedTheme };', blocked.ctx);
	blocked.ctx.uiApi.setThemeMode('dark');
	assert.equal(blocked.ctx.uiApi.getThemeMode(), 'dark');
	assert.equal(blocked.attrs.get('data-theme'), 'dark');
});

test('refactored login page matches Apple design tokens, CSP, FOUC theme script, and unique submit button contract', async () => {
	const html = await fetchLoginHTML();
	assert.match(html, /管理员登录/);
	assert.match(html, /class="login-brand-kicker"/);
	assert.match(html, /viewport-fit=cover/);
	assert.match(html, /env\(safe-area-inset-bottom\)/);
	assert.match(html, /prefers-reduced-motion/);
	assert.match(html, /@supports not \(\(backdrop-filter:/);
	assert.match(html, /@media \(prefers-color-scheme: dark\)/);
	assert.match(html, /:root\[data-theme="dark"\]/);
	assert.doesNotMatch(html, /\son[a-z]+=/i);
	assert.match(html, /name="username"/);
	assert.match(html, /name="password"/);
	const buttons = html.match(/<button\b/g) || [];
	assert.equal(buttons.length, 1);

	const headMatch = html.match(/<script data-theme-init nonce="([^"]+)">([\s\S]+?)<\/script>/);
	assert.ok(headMatch);
	const nonce = headMatch[1];
	const bodyScriptMatch = html.match(new RegExp(`<script nonce="${nonce}">([\\s\\S]+?)<\\/script>`));
	assert.ok(bodyScriptMatch);

	const env = makeBrowserMock({ savedTheme: 'dark', systemDark: false });
	vm.runInContext(headMatch[2], env.ctx);
	assert.equal(env.attrs.get('data-theme-mode'), 'dark');
	assert.equal(env.attrs.get('data-theme'), 'dark');
	assert.equal(env.metaTheme.content, '#000000');

	const sysEnv = makeBrowserMock({ savedTheme: null, systemDark: true });
	vm.runInContext(headMatch[2], sysEnv.ctx);
	assert.equal(sysEnv.attrs.get('data-theme'), 'dark');
	assert.equal(sysEnv.metaScheme.content, 'dark');
});

test('refactored token page and QR modal expose required controls, theme tokens, and client switcher', async () => {
	const html = await fetchPanelHTML();
	assert.match(html, /id="tokenCreate"/);
	assert.match(html, /id="tokenReload"/);
	assert.match(html, /id="tokenFilterPills"/);
	assert.match(html, /id="tokenSearch"/);
	assert.match(html, /id="tokenList"/);
	assert.match(html, /id="tokenMetricTotal"/);
	assert.match(html, /id="tokenHeadCount"/);
	assert.match(html, /class="token-create-strip"/);
	assert.doesNotMatch(html, /token-choice-id/);
	assert.match(html, /id="qrOneTimeWarn"/);
	assert.match(html, /id="qrClientSeg"/);
	assert.match(html, /id="qrTokenBadge"/);

	const appScript = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
	const headScript = html.match(/<script data-theme-init nonce="[^"]+">([\s\S]+?)<\/script>/)[1];
	const env = makeBrowserMock({ systemDark: false });
	vm.runInContext(headScript, env.ctx);
	vm.runInContext(appScript + '\nglobalThis.tokenApi = { openQRModal, switchQRClient, clearSecret, inspectTokenHealth, getActiveQRURL: () => activeQRURL };', env.ctx);

	env.ctx.tokenApi.openQRModal('https://worker.example/sub?token=s1.id.secret&client=mihomo', { tokenName: 'iPhone', secret: 's1.id.secret' });
	assert.equal(env.ctx.tokenApi.getActiveQRURL(), 'https://worker.example/sub?token=s1.id.secret&client=mihomo');
	env.ctx.tokenApi.switchQRClient('clash');
	assert.equal(env.ctx.tokenApi.getActiveQRURL(), 'https://worker.example/sub?token=s1.id.secret&client=clash');
	env.ctx.tokenApi.clearSecret();
	assert.equal(env.ctx.tokenApi.getActiveQRURL(), '');

	const health = env.ctx.tokenApi.inspectTokenHealth(
		{ enabled: true, count: 0, acl: { mode: 'except', ids: ['missing-node'], providers: [] } },
		{ nodes: [{ id: 'n1', name: 'Node 1' }], providers: [] }
	);
	assert.equal(health.hasIssues, true);
	assert.deepEqual(health.missingNodes, ['missing-node']);
	assert.equal(health.needsConfig, true);
});

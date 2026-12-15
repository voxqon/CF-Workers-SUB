// All requests for this deployment share one SQLite-backed object.
export class WorkspaceState {
	constructor(ctx, env) {
		this.db = ctx.storage;
		this.env = env;
		this.epoch = Number(env.ADMIN_EPOCH);
	}
	async fetch(request) {
		const { db, env, epoch } = this;
		const url = new URL(request.url);
		const path = url.pathname;
		const credentials = await sha(JSON.stringify([env.ADMIN_USER, env.ADMIN_VERIFIER]));
		const ready = await db.transaction(async tx => {
			const floor = await tx.get('epoch') || 0;
			if (floor >= epoch) return floor === epoch && credentials === await tx.get('credentials');
			for (const key of (await tx.list({ prefix: 'session:' })).keys()) await tx.delete(key);
			await tx.put({ epoch, credentials });
			return true;
		});
		if (!ready) return problem(503);
		if (path === '/sub') return download(this, url);
		const cookie = request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-session=([\w-]{43})(?:;|$)/)?.[1];
		const sid = 'session:' + await sha(cookie || '');
		const write = request.method !== 'GET';
		const authenticated = fn => db.transaction(async tx => {
			const session = await tx.get(sid);
			const failure = validateSession(session, epoch, request);
			if (failure) return path === '/admin' ? new Response(null, { status: 303, headers: { Location: '/login' } }) : failure;
			await tx.put(sid, { ...session, last: Date.now() });
			return fn(tx, session);
		});
		if (path !== '/api/login') {
			const failure = await authenticated(() => null);
			if (failure) return failure;
		}
		let data = {};
		if (write) {
			if (request.headers.get('Origin') !== env.PUBLIC_ORIGIN || request.headers.get('X-Requested-With') !== 'MihomoHub') return problem(403);
			if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) return problem(415);
			try { data = await request.json(); } catch { return problem(400); }
			if (!data || typeof data !== 'object' || Array.isArray(data)) return problem(400);
		}
		if (path === '/api/login') return login(this, request, data, sid);
		if (path === '/api/session') return authenticated((tx, s) => jsonResponse({ csrf: s.csrf }));
		if (path === '/api/logout') return authenticated(async tx => {
			await tx.delete(sid);
			const res = jsonResponse({ success: true });
			res.headers.set('Set-Cookie', sessionCookie(''));
			return res;
		});
		if (path === '/api/preview' || path === '/api/import-config') return draft(path, data);
		const pointer = await db.get('workspace');
		const rev = pointer?.rev || 0;
		if (path === '/api/workspace' && write) {
			const failure = matchVersion(request, rev);
			if (failure) return failure;
			return publish(env, data, pointer, authenticated);
		}
		if (path === '/admin' || path === '/api/workspace') {
			const ws = await snapshot(env, pointer);
			return path === '/admin' ? renderPanel(env, ws, rev) : jsonResponse({ ...ws, rev });
		}
		return tokenAPI(this, authenticated, request, path, data, pointer);
	}
}
function matchVersion(request, rev) {
	const tag = request.headers.get('If-Match');
	if (tag === null) return problem(428, '缺少版本');
	if (tag !== `"${rev}"`) return problem(412, '数据已更新，请重新加载后确认');
}
async function snapshot(env, pointer) {
	if (!pointer) return readWorkspace(env);
	const raw = await env.KV.get(pointer.key);
	if (!raw || await sha(raw) !== pointer.digest) throw new Error('Snapshot unavailable');
	return JSON.parse(raw);
}
async function publish(env, data, pointer, authenticated) {
	if (typeof data.content !== 'string' || typeof data.template !== 'string') return problem(400);
	const activeTemplate = data.template || DEFAULT_CONFIG;
	let prefs;
	try {
		prefs = normalizePreferences(data.preferences);
		if (!prefs.useSubscriptions && !prefs.useNodes) return problem(400, '请至少启用一项来源');
		buildClashConfig(data.content, activeTemplate, prefs);
	} catch (error) { return problem(400, error.message); }
	const old = await snapshot(env, pointer);
	const workspace = { sources: data.content, activeTemplate, settings: { ...old.settings, ...prefs } };
	let prior = [];
	try { prior = await manualNodes(env, old); } catch { /* A broken legacy source can still be repaired. */ }
	const ids = new Map(prior.map(n => [n.fingerprint, n.id]));
	const nextNodes = await manualNodes(env, workspace, ids);
	workspace.identities = Object.fromEntries(nextNodes.map(n => [n.fingerprint, n.id]));
	const raw = JSON.stringify(workspace);
	const next = { key: 'ws:v2:' + crypto.randomUUID(), rev: (pointer?.rev || 0) + 1, digest: await sha(raw) };
	await env.KV.put(next.key, raw);
	return authenticated(async tx => {
		if ((await tx.get('workspace'))?.key !== pointer?.key) return problem(412, '工作区已更新，请重新加载');
		await tx.put('workspace', next);
		return jsonResponse({ success: true, rev: next.rev });
	});
}
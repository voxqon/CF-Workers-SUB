function publicToken({ id, name, enabled, rev, generation, acl }) {
	return { id, name, enabled, rev, generation, acl };
}
async function sourceEntries(env, ws, previous) {
	const input = normalizeInput(parseInput(ws.sources ?? sourcesFromConfig(ws.activeTemplate)));
	const nodes = [];
	const seen = new Set();
	for (const item of input.nodes) {
		const { node, name } = item;
		const identity = typeof node === 'string' ? node.split('#')[0] : JSON.stringify({ ...node, name: undefined });
		const fingerprint = await mac(env.IDENTITY_KEY, 'manual:' + identity);
		const id = previous ? previous.get(fingerprint) || crypto.randomUUID() : ws.identities?.[fingerprint] || fingerprint;
		if (previous) previous.set(fingerprint, id);
		if (!seen.has(id)) nodes.push({ id, name, item, fingerprint });
		seen.add(id);
	}
	for (const item of input.providers) {
		const { url, name } = item;
		const fingerprint = await mac(env.IDENTITY_KEY, 'provider:' + JSON.stringify([url, name]));
		const id = previous ? previous.get(fingerprint) || crypto.randomUUID() : ws.identities?.[fingerprint] || fingerprint;
		nodes.push({ id, name: name || new URL(url).hostname, item, fingerprint, remote: true });
	}
	return nodes;
}
async function catalog(env, pointer, workspace) {
	const ws = workspace ?? await snapshot(env, pointer);
	const nodes = await sourceEntries(env, ws);
	const { useNodes, useSubscriptions } = normalizePreferences(ws.settings);
	return { nodes: nodes.filter(n => !n.remote), providers: nodes.filter(n => n.remote), enabled: useNodes, useSubscriptions, rev: pointer?.rev || 0 };
}
function permitted(cat, acl) {
	if (!Array.isArray(acl?.ids) || !['only','except'].includes(acl.mode)) return [];
	if (acl.mode === 'except' && acl.ids.some(id => !cat.nodes.some(n => n.id === id))) return [];
	const nodes = cat.enabled ? cat.nodes.filter(n => acl.ids.includes(n.id) === (acl.mode === 'only')) : [];
	return cat.useSubscriptions ? nodes.concat(cat.providers.filter(p => acl.providers?.includes(p.id))) : nodes;
}
async function tokenAPI(state, authenticated, request, path, data, pointer) {
	const { env } = state;
	const method = request.method;
	const preview = path === '/api/tokens/preview';
	const refresh = path === '/api/catalog/refresh';
	const create = path === '/api/tokens' && method === 'POST';
	const reset = path.endsWith('/reset');
	const id = create ? crypto.randomUUID() : path.split('/')[3];
	const key = 'token:' + id;
	const secret = create || reset ? `s1.${id}.${randomSecret()}` : null;
	const digest = secret && await mac(env.TOKEN_PEPPER, secret);
	const requestId = request.headers.get('Idempotency-Key');
	if (create && !/^[a-f0-9-]{36}$/.test(requestId)) return problem(400, '需要请求 ID');
	if (refresh && Object.keys(data).length) return problem(400);
	const cat = method === 'GET' || refresh || preview || data.acl !== undefined ? await catalog(env, pointer) : null;
	return authenticated(async tx => {
		if (cat && (await tx.get('workspace'))?.key !== pointer?.key) return problem(409, '目录已变化');
		if (path === '/api/catalog' || refresh) return jsonResponse({ rev: cat.rev, enabled: cat.enabled, useSubscriptions: cat.useSubscriptions, providers: cat.providers.map(({id,name}) => ({id,name})), nodes: cat.nodes.map(({id,name}) => ({id,name})) });
		if (method === 'GET') {
			const tokens = Array.from((await tx.list({ prefix: 'token:' })).values(), t => ({ ...publicToken(t), count: t.enabled ? permitted(cat, t.acl).length : 0 }));
			return jsonResponse({ tokens, rev: cat.rev });
		}
		const current = await tx.get(key);
		if (!preview && !create) {
			if (!current) return problem(404);
			const failure = matchVersion(request, current.rev);
			if (failure) return failure;
		}
		const fields = create ? ['name'] : method === 'PATCH' ? ['name','enabled','acl'] : preview ? ['acl'] : [];
		if (Object.keys(data).some(k => !fields.includes(k))) return problem(400);
		if (preview || data.acl !== undefined) {
			if (request.headers.get('X-Catalog-Version') !== String(cat.rev) || request.headers.get('X-Workspace-Version') !== String(cat.rev)) return problem(409, '请重新加载目录并确认权限');
			const acl = data.acl;
			if (!['only','except'].includes(acl?.mode) || !Array.isArray(acl.ids) || Object.keys(acl).some(k => !['mode','ids','providers'].includes(k)) ||
				(acl.providers !== undefined && (!Array.isArray(acl.providers) || acl.providers.some(x => !cat.providers.some(p => p.id === x)))) || acl.ids.some(x => !cat.nodes.some(n => n.id === x))) return problem(400, '无效的节点权限');
			if (preview) return jsonResponse({ ids: permitted(cat, acl).map(n => n.id) });
		}
		if (method === 'DELETE') {
			await tx.delete(key);
			await tx.put('deleted:' + id, true);
			return new Response(null, { status: 204 });
		}
		const token = create ? { id, name: data.name, enabled: false, acl: { mode: 'only', ids: [] }, rev: 1, generation: 1, digest } : { ...current, ...data, rev: current.rev + 1 };
		if (typeof token.name !== 'string' || !token.name.trim() || token.name.length > 80 || typeof token.enabled !== 'boolean') return problem(400, '请检查名称和状态');
		if (create) {
			if (current || await tx.get('deleted:' + id) || await tx.get('created:' + requestId)) return problem(409, '请求重复，请检查列表');
			await tx.put('created:' + requestId, id);
		}
		if (reset) { token.digest = digest; token.generation++; }
		await tx.put(key, token);
		return jsonResponse({ ...publicToken(token), ...(secret ? { secret } : {}) }, create ? 201 : 200);
	});
}
async function download({ db, env }, url) {
	const secret = url.searchParams.get('token');
	const match = /^s1\.([a-f0-9-]{36})\.[\w-]{43}$/.exec(secret);
	if (!match) return problem(404);
	const key = 'token:' + match[1];
	const digest = await mac(env.TOKEN_PEPPER, secret);
	const check = () => db.transaction(async tx => {
		const token = await tx.get(key);
		if (!token?.enabled || !equal(token.digest, digest)) return null;
		return { token, pointer: await tx.get('workspace') };
	});
	for (let attempt = 0; attempt < 2; attempt++) {
		const before = await check();
		if (!before) return problem(404);
		const ws = await snapshot(env, before.pointer);
		const cat = await catalog(env, before.pointer, ws);
		const allowed = permitted(cat, before.token.acl);
		if (!allowed.length) return problem(403, '无可用来源，请检查 Token 的订阅源、节点授权和生成策略');
		const source = ws.sources ?? sourcesFromConfig(ws.activeTemplate);
		const prefs = storedPreferences(ws.settings, ws.activeTemplate, source);
		const input = {
			nodes: allowed.filter(n => !n.remote).map(n => n.item),
			providers: allowed.filter(n => n.remote).map(n => n.item)
		};
		const blocked = new Set(cat.nodes.filter(n => !allowed.includes(n)).map(n => n.name));
		// Keep the public base independent of admin-only template fields.
		const output = buildClashConfigWithReport(source, DEFAULT_CONFIG, prefs, {
			client: url.searchParams.get('client'), input, blocked
		}).config;
		const after = await check();
		if (!after || before.token.generation !== after.token.generation) return problem(404);
		if (before.token.rev === after.token.rev && before.pointer?.key === after.pointer?.key) {
			return new Response(output, { headers: { 'Content-Type': 'application/yaml; charset=utf-8', 'Content-Disposition': `attachment; filename*=utf-8''${encodeURIComponent(env.SUBNAME || DEFAULT_NAME)}.yaml`, 'profile-update-interval': '6' } });
		}
	}
	return problem(503);
}

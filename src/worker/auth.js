const encoder = new TextEncoder();
function base64url(bytes) {
	return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function randomSecret() { return base64url(crypto.getRandomValues(new Uint8Array(32))); }
async function sha(value) { return base64url(await crypto.subtle.digest('SHA-256', encoder.encode(value))); }
async function mac(secret, value) {
	const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return base64url(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}
function equal(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
	if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b));
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}
function verifier(env) {
	const record = /^pbkdf2-sha256\$(100000|600000)\$([\w-]{22})\$([\w-]{43})$/.exec(env.ADMIN_VERIFIER);
	if (!record || !env.ADMIN_USER?.trim() || !env.KV || !env.STATE || !/^[1-9]\d*$/.test(env.ADMIN_EPOCH) ||
		!Number.isSafeInteger(Number(env.ADMIN_EPOCH)) || env.IDENTITY_KEY === env.TOKEN_PEPPER ||
		![env.IDENTITY_KEY, env.TOKEN_PEPPER].every(key => typeof key === 'string' && key.length >= 32)) throw new Error('Configuration');
	return record;
}
function sessionCookie(value) {
	return '__Host-session=' + value + '; Secure; HttpOnly; SameSite=Strict; Path=/' + (value ? '' : '; Max-Age=0');
}
function problem(status, message = '请求被拒绝') { return jsonResponse({ success: false, message }, status); }
function validateSession(session, epoch, request) {
	const now = Date.now();
	if (!session || session.epoch !== epoch || now - session.last >= 1800000 || now - session.start >= 28800000) return problem(401, '凭据错误或会话已失效');
	if (request.method !== 'GET' && !equal(session.csrf, request.headers.get('X-CSRF-Token'))) return problem(403, '会话校验失败，请重新加载');
}
async function login(state, request, data, previous) {
	const { env, db, epoch } = state;
	const ip = await sha(request.headers.get('CF-Connecting-IP') || 'unknown');
	const wait = await db.transaction(async tx => {
		const now = Date.now();
		const attempts = (await tx.get('attempts') || []).filter(a => now - a.time < 600000);
		const local = attempts.filter(a => a.ip === ip);
		const limit = local.length >= 5 ? local : attempts.length >= 30 ? attempts : null;
		if (limit) return Math.ceil((limit[0].time + 600000 - now) / 1000);
		await tx.put('attempts', [...attempts, { ip, time: now }]);
	});
	if (wait) {
		const res = problem(429, '尝试次数过多，请稍后重试');
		res.headers.set('Retry-After', String(wait));
		return res;
	}
	const [, count, salt, expected] = verifier(env);
	const bytes = Uint8Array.from(atob(salt.replaceAll('-', '+').replaceAll('_', '/') + '=='), c => c.charCodeAt(0));
	const key = await crypto.subtle.importKey('raw', encoder.encode(typeof data.password === 'string' ? data.password : ''), 'PBKDF2', false, ['deriveBits']);
	const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: bytes, iterations: Number(count) }, key, 256);
	const correctUser = equal(await sha(String(data.username)), await sha(env.ADMIN_USER));
	if (!equal(base64url(bits), expected) || !correctUser || typeof data.username !== 'string' || !data.password) return problem(401, '凭据错误或会话已失效');
	const secret = randomSecret();
	const id = 'session:' + await sha(secret);
	const csrf = randomSecret();
	return db.transaction(async tx => {
		if (await tx.get('epoch') !== epoch) return problem(401);
		const now = Date.now();
		for (const [k, s] of await tx.list({ prefix: 'session:' })) {
			if (k === previous || now - s.last >= 1800000 || now - s.start >= 28800000) await tx.delete(k);
		}
		await tx.put(id, { epoch, start: now, last: now, csrf });
		const res = jsonResponse({ success: true });
		res.headers.set('Set-Cookie', sessionCookie(secret));
		return res;
	});
}

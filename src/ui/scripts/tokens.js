let csrfPromise;
let sessionEnded = false;
function clearSecret() {
  activeQRURL = '';
  for (const id of ['qrContainer','qrUrlPreview']) if (el(id)) el(id).textContent = '';
}
function leavePanel() {
  sessionEnded = true;
  clearSecret();
  location.replace(location.pathname);
}
async function adminRequest(path, options = {}) {
  if (sessionEnded) throw new Error('请重新登录');
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'MihomoHub', ...options.headers };
  if (options.method && options.method !== 'GET') {
    csrfPromise ??= adminRequest('/api/session').then(async res => {
      if (!res.ok) throw new Error('会话校验失败');
      return (await res.json()).csrf;
    }).catch(error => { csrfPromise = null; throw error; });
    headers['X-CSRF-Token'] = await csrfPromise;
    if (path === '/api/workspace') headers['If-Match'] = `"${serverRevision}"`;
  }
  const res = await fetch(location.pathname + path, { ...options, headers });
  if (res.status === 401) leavePanel();
  return res;
}
async function tokenRequest(path, method = 'GET', body, headers) {
  const res = await adminRequest('/api/' + path, { method, headers, body: JSON.stringify(body) });
  if (res.status === 204) return;
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || '操作失败');
  return data;
}
async function tokenAction(button, fn) {
  if (button.disabled) return;
  button.disabled = true;
  try { await fn(); } catch (err) { toast(err.message, true); }
  finally { button.disabled = false; }
}
async function loadTokens() {
  const [list, catalog] = await Promise.all([tokenRequest('tokens'),tokenRequest('catalog')]);
  if (list.rev !== catalog.rev) throw new Error('目录已变化，请刷新列表');
  const root = el('tokenList');
  root.textContent = list.tokens.length ? '' : '尚未创建 Token';
  for (const t of list.tokens) {
    const card = document.createElement('details');
    card.innerHTML = `<summary>${escapeText(t.name)} · ${t.id.slice(0,8)} · ${t.enabled ? (t.count ? '订阅可用' : '无可用来源') : '已停用'} · ${t.count} 个来源 · v${t.rev}</summary>
      <div class="token-row"><input aria-label="修改名称" maxlength="80" value="${escapeText(t.name)}"><select aria-label="授权方式"><option value="only">仅允许选中项</option><option value="except">全部允许，排除选中项（含未来新增）</option></select></div>
      <h4>手动节点${catalog.enabled ? '' : '（生成策略已关闭）'}</h4>
      <div class="token-choices">${catalog.nodes.map(n => `<label><input type="checkbox" value="${n.id}" ${t.acl.ids.includes(n.id) ? 'checked' : ''}>${escapeText(n.name)} · ${n.id.slice(0,6)}</label>`).join('') || '请先保存手动节点'}</div>
      <h4>远程订阅源${catalog.useSubscriptions ? '' : '（生成策略已关闭）'}</h4>
      <p>只分发勾选的订阅源。客户端可见上游完整链接，能直接获取其中的全部节点。</p>
      <div class="token-choices providers">${catalog.providers.map(n => `<label><input type="checkbox" value="${n.id}" ${t.acl.providers?.includes(n.id) ? 'checked' : ''}>${escapeText(n.name)} · ${n.id.slice(0,6)}</label>`).join('') || '请先保存远程订阅源'}</div>
      <div class="token-row"><button data-action="preview">预览权限</button><button data-action="save">保存修改</button><button data-action="toggle">${t.enabled ? '停用订阅' : '启用订阅'}</button><button data-action="reset">重置</button><button data-action="delete">删除</button></div><output></output>`;
    const missing = t.acl.ids.filter(id => !catalog.nodes.some(n => n.id === id));
    if (missing.length) card.querySelector('output').textContent = `${missing.length} 个节点已失配。排除模式已暂停，请核对后重新保存权限。`;
    if (t.acl.providers?.some(id => !catalog.providers.some(p => p.id === id))) card.querySelector('output').textContent += ' 订阅源已变更，请重新选择。';
    card.querySelector('select').value = t.acl.mode;
    for (const btn of card.querySelectorAll('button')) btn.className = 'btn btn-secondary btn-sm';
    card.addEventListener('click', event => {
      const action = event.target.dataset.action;
      if (!action) return;
      tokenAction(event.target, async () => {
        const headers = { 'If-Match': `"${t.rev}"`, 'X-Catalog-Version': String(catalog.rev), 'X-Workspace-Version': String(catalog.rev) };
        const acl = { mode: card.querySelector('select').value, ids: Array.from(card.querySelectorAll('.token-choices:not(.providers) input:checked'), input => input.value), providers: Array.from(card.querySelectorAll('.providers input:checked'), input => input.value) };
        const path = 'tokens/' + t.id;
        if (action === 'preview') {
          const result = await tokenRequest('tokens/preview','POST',{ acl },headers);
          card.querySelector('output').textContent = '启用后可用：' + (catalog.nodes.concat(catalog.providers).filter(n => result.ids.includes(n.id)).map(n => n.name).join('、') || '无');
          return;
        }
        if (action === 'save' || (action === 'toggle' && !t.enabled)) {
          if (action === 'toggle') {
            const result = await tokenRequest('tokens/preview','POST',{ acl },headers);
            if (!result.ids.length) throw new Error('请先选择可用来源，并检查生成策略中的来源开关');
          }
          if (acl.mode === 'except' && !(await openConfirmModal({ message: '允许所有未勾选手动节点，包括未来新增节点？', danger: true }))) return;
          await tokenRequest(path,'PATCH',{ name: card.querySelector('input').value, acl, enabled: action === 'toggle' || t.enabled },headers);
        } else if (action === 'toggle') await tokenRequest(path,'PATCH',{ enabled: !t.enabled },headers);
        else {
          if (!(await openConfirmModal({ message: `${action === 'reset' ? '重置' : '删除'} ${t.name}？旧链接将永久失效。`, danger: true }))) return;
          if (action === 'delete') await tokenRequest(path,'DELETE',{},headers);
          else showSecret(await tokenRequest(path + '/reset','POST',{},headers));
        }
        await loadTokens();
      });
    });
    root.append(card);
  }
}
function showSecret(result) {
  openQRModal(location.origin + '/sub?token=' + result.secret + '&client=mihomo');
}
document.addEventListener('DOMContentLoaded', () => {
  el('logoutButton').onclick = e => tokenAction(e.currentTarget, async () => {
    await tokenRequest('logout','POST',{});
    leavePanel();
  });
  el('tokenReload').onclick = () => tokenAction(el('tokenReload'),loadTokens);
  el('tokenCreate').onsubmit = function(e) {
    e.preventDefault();
    tokenAction(this.querySelector('button'), async () => {
      const input = this.querySelector('input');
      showSecret(await tokenRequest('tokens','POST',{ name: input.value },{ 'Idempotency-Key': crypto.randomUUID() }));
      input.value = '';
      await loadTokens();
    });
  };
  if (location.hash === '#tokens') el('tokenReload').click();
  addEventListener('pagehide', clearSecret);
  addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
});
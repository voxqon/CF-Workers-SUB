let csrfPromise;
let sessionEnded = false;
let tokensLoadPromise = null;
const tokenPageState = {
  tokens: [],
  catalog: null,
  filter: 'all',
  query: '',
  loading: false,
  loadError: ''
};

function clearSecret() {
  if (typeof activeQRURL !== 'undefined') activeQRURL = '';
  if (typeof activeQRSecret !== 'undefined') activeQRSecret = '';
  for (const id of ['qrContainer', 'qrUrlPreview']) if (el(id)) el(id).textContent = '';
  if (el('qrOneTimeWarn')) el('qrOneTimeWarn').hidden = true;
  if (el('qrClientSeg')) el('qrClientSeg').hidden = true;
  if (el('qrTokenBadge')) {
    el('qrTokenBadge').hidden = true;
    el('qrTokenBadge').textContent = '';
  }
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
  if (button && button.disabled) return;
  if (button) {
    button.disabled = true;
    button.classList?.add('is-loading');
  }
  try { await fn(); } catch (err) { toast(err.message || '操作失败', true); }
  finally {
    if (button) {
      button.disabled = false;
      button.classList?.remove('is-loading');
    }
  }
}

function inspectTokenHealth(t, catalog) {
  const nodes = catalog?.nodes || [];
  const providers = catalog?.providers || [];
  const missingNodes = (t.acl?.ids || []).filter(id => !nodes.some(n => n.id === id));
  const missingProviders = (t.acl?.providers || []).filter(id => !providers.some(p => p.id === id));
  const hasIssues = missingNodes.length > 0 || missingProviders.length > 0;
  const hasAnySelection = (t.acl?.ids?.length || 0) > 0 || (t.acl?.providers?.length || 0) > 0;
  const needsConfig = hasIssues || (t.enabled && t.count === 0) || (!t.enabled && t.acl?.mode === 'only' && !hasAnySelection);
  return { missingNodes, missingProviders, hasIssues, needsConfig };
}

function renderTokenNotices() {
  const box = el('tokenNotices');
  if (!box) return;
  const catalog = tokenPageState.catalog;
  const notices = [];

  if (typeof workspaceRevision !== 'undefined' && typeof savedWorkspaceRevision !== 'undefined' && workspaceRevision !== savedWorkspaceRevision) {
    notices.push(
      '<div class="rule-notice-bar warn">' +
        '<div><b>工作区存在未保存更改</b>：当前 Token 可选目录仅包含已保存的来源；如需授权新增节点或订阅，请先保存工作区。</div>' +
        '<button type="button" class="btn btn-primary btn-sm" data-token-notice="save-workspace">保存工作区并同步</button>' +
      '</div>'
    );
  }

  if (catalog && (!catalog.enabled || !catalog.useSubscriptions)) {
    const paused = [!catalog.enabled ? '独立节点' : '', !catalog.useSubscriptions ? '远程订阅源' : ''].filter(Boolean).join('、');
    notices.push(
      '<div class="rule-notice-bar info">' +
        '<div><b>生成策略提醒</b>：「' + escapeText(paused) + '」当前已在生成策略中关闭，对应类型不会随 Token 订阅下发。</div>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-token-notice="go-strategy">前往生成策略</button>' +
      '</div>'
    );
  }

  box.innerHTML = notices.join('');
}

function renderTokenSummary() {
  const tokens = tokenPageState.tokens;
  const catalog = tokenPageState.catalog;
  const enabledList = tokens.filter(t => t.enabled);
  const readyCount = enabledList.filter(t => t.count > 0).length;
  const disabledCount = tokens.length - enabledList.length;
  const warnCount = catalog ? tokens.filter(t => inspectTokenHealth(t, catalog).needsConfig).length : 0;

  if (el('tokenMetricTotal')) el('tokenMetricTotal').textContent = tokens.length;
  if (el('tokenHeadCount')) el('tokenHeadCount').textContent = tokens.length;
  if (el('tokenMetricRev')) el('tokenMetricRev').textContent = '目录版本 v' + (catalog ? catalog.rev : 0);
  if (el('tokenMetricEnabled')) el('tokenMetricEnabled').textContent = enabledList.length;
  if (el('tokenMetricReady')) el('tokenMetricReady').textContent = '可用订阅 ' + readyCount + ' 个';
  if (el('tokenMetricNodes')) el('tokenMetricNodes').textContent = catalog ? catalog.nodes.length : 0;
  if (el('tokenMetricNodesState')) el('tokenMetricNodesState').textContent = catalog ? (catalog.enabled ? '策略已启用' : '策略已关闭') : '已保存手动节点';
  if (el('tokenMetricProviders')) el('tokenMetricProviders').textContent = catalog ? catalog.providers.length : 0;
  if (el('tokenMetricProvidersState')) el('tokenMetricProvidersState').textContent = catalog ? (catalog.useSubscriptions ? '策略已启用' : '策略已关闭') : '已保存远程订阅';

  if (el('tokenFilterAllCount')) el('tokenFilterAllCount').textContent = tokens.length;
  if (el('tokenFilterEnabledCount')) el('tokenFilterEnabledCount').textContent = enabledList.length;
  if (el('tokenFilterDisabledCount')) el('tokenFilterDisabledCount').textContent = disabledCount;
  if (el('tokenFilterWarnCount')) el('tokenFilterWarnCount').textContent = warnCount;

  renderTokenNotices();
}

function setTokenFilter(filter) {
  tokenPageState.filter = filter || 'all';
  document.querySelectorAll?.('[data-token-filter]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset?.tokenFilter === tokenPageState.filter);
  });
  document.querySelectorAll?.('[data-token-metric]').forEach(card => {
    card.classList.toggle('is-active', card.dataset?.tokenMetric === tokenPageState.filter);
  });
  renderTokenList();
}

function tokenModeHintText(mode) {
  return mode === 'except'
    ? '排除模式：默认允许全部手动节点（含未来新增节点），仅排除下方勾选的节点。'
    : '白名单模式：仅允许下方明确勾选的手动节点；新增节点默认不授予权限。';
}

function setCardOutput(card, message, tone = 'info') {
  const out = card.querySelector('output');
  if (!out) return;
  if (!message) {
    out.textContent = '';
    out.removeAttribute('data-tone');
    out.className = 'token-output';
    return;
  }
  out.dataset.tone = tone;
  out.className = 'token-output rule-notice-bar ' + tone;
  out.textContent = message;
}

function syncCardSelections(card) {
  const mode = card.querySelector('select[aria-label="授权方式"]')?.value || 'only';
  const isExcept = mode === 'except';
  const nodeTotal = card.querySelectorAll('.token-choices:not(.providers) input[type="checkbox"]').length;
  const nodeChecked = card.querySelectorAll('.token-choices:not(.providers) input[type="checkbox"]:checked').length;
  const provTotal = card.querySelectorAll('.token-choices.providers input[type="checkbox"]').length;
  const provChecked = card.querySelectorAll('.token-choices.providers input[type="checkbox"]:checked').length;

  const nodeCounter = card.querySelector('[data-scope-count="nodes"]');
  if (nodeCounter) {
    nodeCounter.textContent = (isExcept ? '排除 ' : '允许 ') + nodeChecked + ' / ' + nodeTotal;
    nodeCounter.className = 'pill tabular ' + (isExcept ? (nodeChecked ? 'pill-danger' : 'pill-neutral') : (nodeChecked ? 'pill-accent' : 'pill-neutral'));
  }
  const provCounter = card.querySelector('[data-scope-count="providers"]');
  if (provCounter) {
    provCounter.textContent = '允许 ' + provChecked + ' / ' + provTotal;
    provCounter.className = 'pill tabular ' + (provChecked ? 'pill-accent' : 'pill-neutral');
  }

  card.querySelectorAll('.token-choice-chip').forEach(chip => {
    const cb = chip.querySelector('input[type="checkbox"]');
    if (!cb) return;
    const inProviders = !!chip.closest('.token-choices.providers');
    const excluded = isExcept && !inProviders && cb.checked;
    chip.classList.toggle('is-checked', cb.checked);
    chip.classList.toggle('is-excluded', excluded);
    const badge = chip.querySelector('.token-choice-exclude-tag');
    if (badge) badge.hidden = !excluded;
  });
}

function buildTokenChoiceHTML(items, selectedIds, emptyMessage, options = {}) {
  if (!items.length) {
    return '<div class="token-choices-empty">' + escapeText(emptyMessage) + '</div>';
  }
  const isProvider = options.kind === 'provider';
  const isExcept = !!options.isExcept;
  const chips = items.map(n => {
    const checked = selectedIds.includes(n.id);
    const excluded = isExcept && !isProvider && checked;
    return '<label class="token-choice-chip' + (checked ? ' is-checked' : '') + (excluded ? ' is-excluded' : '') + '" data-choice-label="' + escapeText(n.name.toLowerCase()) + '">' +
      '<input type="checkbox" class="apple-check" value="' + escapeText(n.id) + '"' + (checked ? ' checked' : '') + '>' +
      (isProvider ? '<span class="chip-tag">SUB</span>' : '') +
      '<span class="token-choice-label" title="' + escapeText(n.name) + '">' + escapeText(n.name) + '</span>' +
      (!isProvider ? '<span class="token-choice-exclude-tag"' + (excluded ? '' : ' hidden') + '>排除</span>' : '') +
    '</label>';
  }).join('');
  return chips + '<div class="token-choices-empty token-search-empty" hidden>没有匹配的筛选结果</div>';
}

function buildTokenCard(t, catalog) {
  const health = inspectTokenHealth(t, catalog);
  const card = document.createElement('details');
  card.className = 'disclosure-card group-row-item token-card';
  const statusTone = !t.enabled ? 'tone-neutral' : (t.count > 0 && !health.hasIssues ? 'tone-success' : 'tone-warning');
  const statusPill = t.enabled
    ? (t.count > 0
      ? '<span class="pill pill-success"><span class="status-dot is-live"></span><span>订阅可用</span></span>'
      : '<span class="pill pill-warning"><span class="status-dot is-warn"></span><span>无可用来源</span></span>')
    : '<span class="pill pill-neutral">已停用</span>';
  const countPillClass = t.count > 0 ? 'pill-accent' : 'pill-neutral';
  const initialSnapshot = JSON.stringify({
    name: t.name,
    mode: t.acl.mode,
    ids: [...(t.acl.ids || [])].sort(),
    providers: [...(t.acl.providers || [])].sort()
  });

  card.innerHTML =
    '<summary class="token-card-summary">' +
      '<div class="token-summary-left">' +
        '<span class="disclosure-chevron" aria-hidden="true">' + iconSVG('chevronRight', 16) + '</span>' +
        '<span class="token-status-badge ' + statusTone + '" aria-hidden="true">' + iconSVG('key', 16) + '</span>' +
        '<div class="token-summary-main">' +
          '<div class="token-summary-title-row">' +
            '<span class="token-summary-name">' + escapeText(t.name) + '</span>' +
            '<span class="pill pill-warning token-dirty-pill" hidden>未保存</span>' +
            (health.hasIssues ? '<span class="pill pill-danger">需核对</span>' : '') +
          '</div>' +
          '<div class="token-summary-sub">' +
            '<span class="mono">ID ' + escapeText(t.id.slice(0, 8)) + '</span>' +
            '<span>·</span>' +
            '<span>第 ' + t.generation + ' 代密钥</span>' +
            '<span>·</span>' +
            '<span>' + (t.acl.mode === 'except' ? '排除模式' : '白名单模式') + '</span>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="token-summary-pills">' +
        statusPill +
        '<span class="pill ' + countPillClass + ' tabular">' + t.count + ' 个来源</span>' +
        '<span class="pill pill-neutral mono tabular">v' + t.rev + '</span>' +
      '</div>' +
    '</summary>' +
    '<div class="group-card token-card-body">' +
      '<div class="group-ref-panel token-editor-panel">' +
        '<div class="fields-grid">' +
          '<div class="form-field">' +
            '<label>Token 名称</label>' +
            '<input class="input" aria-label="修改名称" maxlength="80" value="' + escapeText(t.name) + '">' +
          '</div>' +
          '<div class="form-field">' +
            '<label>手动节点授权方式</label>' +
            '<select class="apple-select" aria-label="授权方式">' +
              '<option value="only">仅允许选中项（白名单）</option>' +
              '<option value="except">全部允许，排除选中项（含未来新增）</option>' +
            '</select>' +
          '</div>' +
        '</div>' +
        '<p class="token-mode-hint">' + escapeText(tokenModeHintText(t.acl.mode)) + '</p>' +
      '</div>' +
      '<output class="token-output" role="status"></output>' +
      '<div class="group-ref-panel token-scope-panel">' +
        '<div class="group-matrix-head">' +
          '<div class="matrix-title">' +
            '<span>手动节点</span>' +
            '<span class="pill ' + (catalog.enabled ? 'pill-success' : 'pill-warning') + '">' + (catalog.enabled ? '策略已开启' : '策略已关闭') + '</span>' +
            '<span class="pill pill-neutral tabular" data-scope-count="nodes">允许 0 / ' + catalog.nodes.length + '</span>' +
          '</div>' +
          '<div class="matrix-actions">' +
            (catalog.nodes.length > 6 ? '<input type="search" class="input token-choice-search" data-scope-search="nodes" placeholder="筛选节点…" aria-label="筛选手动节点">' : '') +
            (catalog.nodes.length ? (
              '<button type="button" class="btn btn-secondary btn-sm" data-scope-select="nodes:all">全选</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-scope-select="nodes:invert">反选</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-scope-select="nodes:none">清空</button>'
            ) : '') +
          '</div>' +
        '</div>' +
        '<div class="token-choices" data-scope="nodes">' +
          buildTokenChoiceHTML(catalog.nodes, t.acl.ids || [], '暂无已保存的手动节点，请先在「来源库」添加并保存工作区', { kind: 'node', isExcept: t.acl.mode === 'except' }) +
        '</div>' +
      '</div>' +
      '<div class="group-ref-panel token-scope-panel">' +
        '<div class="group-matrix-head token-provider-head">' +
          '<div class="matrix-title">' +
            '<span>远程订阅源</span>' +
            '<span class="pill ' + (catalog.useSubscriptions ? 'pill-success' : 'pill-warning') + '">' + (catalog.useSubscriptions ? '策略已开启' : '策略已关闭') + '</span>' +
            '<span class="pill pill-neutral tabular" data-scope-count="providers">允许 0 / ' + catalog.providers.length + '</span>' +
          '</div>' +
          '<div class="matrix-actions">' +
            (catalog.providers.length > 6 ? '<input type="search" class="input token-choice-search" data-scope-search="providers" placeholder="筛选订阅…" aria-label="筛选远程订阅源">' : '') +
            (catalog.providers.length ? (
              '<button type="button" class="btn btn-secondary btn-sm" data-scope-select="providers:all">全选</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-scope-select="providers:invert">反选</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-scope-select="providers:none">清空</button>'
            ) : '') +
          '</div>' +
        '</div>' +
        '<p class="token-scope-note">始终采用白名单授权：仅分发勾选的订阅源，客户端获取配置时可见上游完整链接。</p>' +
        '<div class="token-choices providers" data-scope="providers">' +
          buildTokenChoiceHTML(catalog.providers, t.acl.providers || [], '暂无已保存的远程订阅源，请先在「来源库」添加并保存工作区', { kind: 'provider', isExcept: false }) +
        '</div>' +
      '</div>' +
      '<div class="token-card-actions">' +
        '<div class="token-actions-group">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-action="preview">' + iconSVG('target', 14) + '<span>预览权限</span></button>' +
          '<button type="button" class="btn btn-primary btn-sm" data-action="save">' + iconSVG('save', 14) + '<span>保存修改</span></button>' +
          '<button type="button" class="btn ' + (t.enabled ? 'btn-secondary' : 'btn-tinted') + ' btn-sm" data-action="toggle">' + iconSVG('power', 14) + '<span>' + (t.enabled ? '停用订阅' : '启用订阅') + '</span></button>' +
        '</div>' +
        '<div class="token-actions-group">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-action="reset">' + iconSVG('refresh', 14) + '<span>重置密钥</span></button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-action="delete">' + iconSVG('trash', 14) + '<span>删除</span></button>' +
        '</div>' +
      '</div>' +
    '</div>';

  const selectEl = card.querySelector('select');
  if (selectEl) selectEl.value = t.acl.mode;
  syncCardSelections(card);

  const warnings = [];
  if (health.missingNodes.length) {
    warnings.push(
      t.acl.mode === 'except'
        ? health.missingNodes.length + ' 个手动节点已失配，排除模式已自动暂停；请核对后重新保存权限。'
        : health.missingNodes.length + ' 个已勾选手动节点已从目录移除，保存后将清理失效引用。'
    );
  }
  if (health.missingProviders.length) {
    warnings.push(health.missingProviders.length + ' 个已授权订阅源已变更或移除，请重新核对勾选。');
  }
  if (warnings.length) setCardOutput(card, warnings.join(' '), 'warn');

  function readCardDraft() {
    return {
      name: card.querySelector('input[aria-label="修改名称"]')?.value ?? t.name,
      acl: {
        mode: card.querySelector('select')?.value || t.acl.mode,
        ids: Array.from(card.querySelectorAll('.token-choices:not(.providers) input[type="checkbox"]:checked'), input => input.value),
        providers: Array.from(card.querySelectorAll('.token-choices.providers input[type="checkbox"]:checked'), input => input.value)
      }
    };
  }

  function updateCardDirty() {
    const draft = readCardDraft();
    const snap = JSON.stringify({
      name: draft.name,
      mode: draft.acl.mode,
      ids: [...draft.acl.ids].sort(),
      providers: [...draft.acl.providers].sort()
    });
    const dirty = snap !== initialSnapshot;
    const dirtyPill = card.querySelector('.token-dirty-pill');
    if (dirtyPill) dirtyPill.hidden = !dirty;
    card.classList.toggle('is-dirty', dirty);
  }

  card.addEventListener('input', event => {
    const searchInput = event.target.closest?.('[data-scope-search]');
    if (searchInput) {
      const scope = searchInput.getAttribute('data-scope-search');
      const kw = searchInput.value.trim().toLowerCase();
      const scopeBox = card.querySelector('.token-choices[data-scope="' + scope + '"]');
      let visibleCount = 0;
      scopeBox?.querySelectorAll('.token-choice-chip').forEach(chip => {
        const label = chip.getAttribute('data-choice-label') || '';
        const hide = !!(kw && !label.includes(kw));
        chip.hidden = hide;
        if (!hide) visibleCount++;
      });
      const emptySearch = scopeBox?.querySelector('.token-search-empty');
      if (emptySearch) emptySearch.hidden = visibleCount > 0;
      return;
    }
    if (event.target.matches?.('input[aria-label="修改名称"]')) {
      event.target.classList.remove('is-error');
    }
    updateCardDirty();
  });

  card.addEventListener('change', event => {
    if (event.target.matches?.('select[aria-label="授权方式"]')) {
      const hint = card.querySelector('.token-mode-hint');
      if (hint) hint.textContent = tokenModeHintText(event.target.value);
      syncCardSelections(card);
    }
    if (event.target.matches?.('.token-choices input[type="checkbox"]')) {
      syncCardSelections(card);
    }
    updateCardDirty();
  });

  card.addEventListener('click', event => {
    const scopeBtn = event.target.closest?.('[data-scope-select]');
    if (scopeBtn) {
      const [scope, op] = scopeBtn.getAttribute('data-scope-select').split(':');
      const chips = Array.from(card.querySelectorAll('.token-choices[data-scope="' + scope + '"] .token-choice-chip'));
      const visible = chips.filter(chip => !chip.hidden);
      const targets = visible.length ? visible : chips;
      targets.forEach(chip => {
        const cb = chip.querySelector('input[type="checkbox"]');
        if (!cb) return;
        if (op === 'all') cb.checked = true;
        else if (op === 'none') cb.checked = false;
        else if (op === 'invert') cb.checked = !cb.checked;
      });
      syncCardSelections(card);
      updateCardDirty();
      return;
    }

    const actionBtn = event.target.closest?.('[data-action]');
    if (!actionBtn) return;
    const action = actionBtn.dataset.action;

    tokenAction(actionBtn, async () => {
      const headers = {
        'If-Match': `"${t.rev}"`,
        'X-Catalog-Version': String(catalog.rev),
        'X-Workspace-Version': String(catalog.rev)
      };
      const draft = readCardDraft();
      const acl = draft.acl;
      const path = 'tokens/' + t.id;

      if (action === 'preview') {
        const result = await tokenRequest('tokens/preview', 'POST', { acl }, headers);
        const names = catalog.nodes.concat(catalog.providers).filter(n => result.ids.includes(n.id)).map(n => n.name);
        setCardOutput(
          card,
          names.length ? '启用后可用（' + names.length + ' 项）：' + names.join('、') : '启用后当前无可用来源（请检查勾选与生成策略开关）',
          names.length ? 'info' : 'warn'
        );
        return;
      }

      if (action === 'save' || (action === 'toggle' && !t.enabled)) {
        if (!draft.name.trim()) {
          const nameInput = card.querySelector('input[aria-label="修改名称"]');
          nameInput?.classList.add('is-error');
          nameInput?.focus();
          throw new Error('请输入 Token 名称');
        }
        if (action === 'toggle') {
          const result = await tokenRequest('tokens/preview', 'POST', { acl }, headers);
          if (!result.ids.length) throw new Error('请先选择可用来源，并检查生成策略中的来源开关');
        }
        if (acl.mode === 'except' && !(await openConfirmModal({
          title: '确认排除模式授权',
          message: '将允许所有未勾选的手动节点，包括未来新增的节点。确定继续保存吗？',
          confirmText: '确认授权',
          cancelText: '取消',
          danger: true
        }))) return;
        await tokenRequest(path, 'PATCH', {
          name: draft.name,
          acl,
          enabled: action === 'toggle' || t.enabled
        }, headers);
        toast(action === 'toggle' ? '已启用订阅「' + (draft.name.trim() || t.name) + '」' : 'Token「' + (draft.name.trim() || t.name) + '」修改已保存');
      } else if (action === 'toggle') {
        await tokenRequest(path, 'PATCH', { enabled: !t.enabled }, headers);
        toast('已停用订阅「' + t.name + '」');
      } else {
        const isReset = action === 'reset';
        if (!(await openConfirmModal({
          title: isReset ? '重置订阅密钥' : '删除订阅 Token',
          message: isReset
            ? '确定重置「' + t.name + '」的密钥吗？旧订阅链接将永久失效，原有名称、状态与授权配置会保留。'
            : '确定永久删除「' + t.name + '」吗？该链接将立即失效且无法恢复。',
          confirmText: isReset ? '确认重置' : '确认删除',
          cancelText: '取消',
          danger: true
        }))) return;
        if (action === 'delete') {
          await tokenRequest(path, 'DELETE', {}, headers);
          toast('已删除 Token「' + t.name + '」');
        } else {
          showSecret(await tokenRequest(path + '/reset', 'POST', {}, headers));
          toast('已重置密钥，旧链接已失效');
        }
      }
      await loadTokens(true);
    });
  });

  return card;
}

function renderTokenList() {
  const root = el('tokenList');
  if (!root) return;

  if (tokenPageState.loading && !tokenPageState.catalog) {
    root.innerHTML =
      '<div class="skeleton-wrap token-skeleton">' +
        '<div class="skeleton-line" style="width:36%;"></div>' +
        '<div class="skeleton-line" style="width:68%;"></div>' +
        '<div class="skeleton-line" style="width:52%;"></div>' +
      '</div>';
    return;
  }

  if (tokenPageState.loadError && !tokenPageState.catalog) {
    root.innerHTML =
      '<div class="empty-box">' +
        '<div class="empty-icon">' + iconSVG('alert', 22) + '</div>' +
        '<h4>Token 列表加载失败</h4>' +
        '<p>' + escapeText(tokenPageState.loadError) + '</p>' +
        '<button type="button" class="btn btn-primary btn-sm" data-token-retry>重新加载</button>' +
      '</div>';
    return;
  }

  const tokens = tokenPageState.tokens;
  const catalog = tokenPageState.catalog || { rev: 0, enabled: true, useSubscriptions: true, nodes: [], providers: [] };
  const query = tokenPageState.query.trim().toLowerCase();
  const filter = tokenPageState.filter;

  if (el('tokenSearchClear')) el('tokenSearchClear').hidden = !query;

  const filtered = tokens.filter(t => {
    if (query) {
      const hay = (t.name + ' ' + t.id).toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (filter === 'enabled') return !!t.enabled;
    if (filter === 'disabled') return !t.enabled;
    if (filter === 'warn') return inspectTokenHealth(t, catalog).needsConfig;
    return true;
  });

  if (!tokens.length) {
    root.innerHTML =
      '<div class="empty-box">' +
        '<div class="empty-icon">' + iconSVG('key', 22) + '</div>' +
        '<h4>尚未创建订阅 Token</h4>' +
        '<p>在上方输入设备或使用方名称即可签发专属订阅密钥，并可为每个 Token 单独分配可用节点和订阅源。</p>' +
        '<button type="button" class="btn btn-primary btn-sm" data-token-focus-create>立即创建一个</button>' +
      '</div>';
    return;
  }

  if (!filtered.length) {
    root.innerHTML =
      '<div class="empty-box">' +
        '<div class="empty-icon">' + iconSVG('search', 22) + '</div>' +
        '<h4>没有符合筛选条件的 Token</h4>' +
        '<p>尝试清空搜索关键词或切换状态筛选标签</p>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-token-reset-filter>显示全部 Token</button>' +
      '</div>';
    return;
  }

  root.textContent = '';
  for (const t of filtered) {
    root.append(buildTokenCard(t, catalog));
  }
}

async function loadTokens(silent = false) {
  if (tokensLoadPromise) return tokensLoadPromise;
  tokenPageState.loading = true;
  tokenPageState.loadError = '';
  if (!tokenPageState.catalog) renderTokenList();

  tokensLoadPromise = (async () => {
    try {
      const [list, catalog] = await Promise.all([tokenRequest('tokens'), tokenRequest('catalog')]);
      if (list.rev !== catalog.rev) throw new Error('目录已变化，请刷新列表');
      tokenPageState.tokens = list.tokens || [];
      tokenPageState.catalog = catalog;
      tokenPageState.loading = false;
      renderTokenSummary();
      renderTokenList();
      if (!silent) toast('已刷新 Token 列表', 'info');
    } catch (err) {
      tokenPageState.loading = false;
      tokenPageState.loadError = err.message || '加载失败';
      renderTokenList();
      throw err;
    } finally {
      tokensLoadPromise = null;
    }
  })();

  return tokensLoadPromise;
}

function showSecret(result) {
  openQRModal(location.origin + '/sub?token=' + result.secret + '&client=mihomo', {
    tokenName: result.name,
    secret: result.secret
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const logoutBtn = el('logoutButton');
  if (logoutBtn) {
    logoutBtn.onclick = e => tokenAction(e.currentTarget, async () => {
      await tokenRequest('logout', 'POST', {});
      leavePanel();
    });
  }

  const reloadBtn = el('tokenReload');
  if (reloadBtn) {
    reloadBtn.onclick = e => {
      const isTrusted = !!(e && e.isTrusted);
      return tokenAction(reloadBtn, () => loadTokens(!isTrusted));
    };
  }

  const createForm = el('tokenCreate');
  if (createForm) {
    createForm.onsubmit = function (e) {
      e.preventDefault();
      tokenAction(this.querySelector('button[type="submit"], button'), async () => {
        const input = this.querySelector('input');
        const created = await tokenRequest('tokens', 'POST', { name: input.value }, { 'Idempotency-Key': crypto.randomUUID() });
        showSecret(created);
        input.value = '';
        await loadTokens(true);
      });
    };
  }

  const filterWrap = el('tokenFilterPills');
  if (filterWrap) {
    filterWrap.addEventListener('click', e => {
      const pill = e.target.closest?.('[data-token-filter]');
      if (pill) setTokenFilter(pill.dataset.tokenFilter);
    });
  }

  document.querySelectorAll?.('[data-token-metric]').forEach(card => {
    card.addEventListener('click', () => setTokenFilter(card.dataset.tokenMetric));
  });

  const searchInput = el('tokenSearch');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      tokenPageState.query = searchInput.value;
      renderTokenList();
    });
  }

  const searchClear = el('tokenSearchClear');
  if (searchClear) {
    searchClear.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      tokenPageState.query = '';
      renderTokenList();
    });
  }

  const notices = el('tokenNotices');
  if (notices) {
    notices.addEventListener('click', e => {
      const btn = e.target.closest?.('[data-token-notice]');
      if (!btn) return;
      const act = btn.dataset.tokenNotice;
      if (act === 'go-strategy' && typeof go === 'function') go('strategy');
      else if (act === 'save-workspace' && typeof saveWorkspace === 'function') {
        tokenAction(btn, async () => {
          await saveWorkspace(false);
          await loadTokens(true);
        });
      }
    });
  }

  const listEl = el('tokenList');
  if (listEl) {
    listEl.addEventListener('click', e => {
      if (e.target.closest?.('[data-token-focus-create]')) {
        el('tokenCreate')?.querySelector('input')?.focus();
      } else if (e.target.closest?.('[data-token-reset-filter]')) {
        if (searchInput) searchInput.value = '';
        tokenPageState.query = '';
        setTokenFilter('all');
      } else if (e.target.closest?.('[data-token-retry]')) {
        el('tokenReload')?.click();
      }
    });
  }

  if (location.hash === '#tokens') loadTokens(true).catch(err => toast(err.message, true));
  addEventListener('pagehide', clearSecret);
  addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
});

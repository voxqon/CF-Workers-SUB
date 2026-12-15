const sourceEditor = el('sourceEditor');
const templateEditor = el('templateEditor');
const previewEditor = el('previewEditor');
const previewCode = el('previewCode');
const ruleProvidersEditor = el('ruleProvidersEditor');
const rulesEditor = el('rulesEditor');

function normalizeGroups(value) {
  const groups = Array.isArray(value) ? value : [];
  const types = new Set(['select', 'url-test', 'fallback', 'load-balance']);
  const strategies = new Set(['consistent-hashing', 'round-robin', 'sticky-sessions']);
  const usedIds = new Set();
  const normalized = groups.map(function (item, index) {
    const group = item && typeof item === 'object' ? item : {};
    const interval = Number(group.interval);
    const tolerance = Number(group.tolerance);
    const baseId = String(group.id || 'group-' + (index + 1)).replace(/[^\w.-]/g, '').slice(0, 48) || 'group-' + (index + 1);
    let id = baseId;
    let idSuffix = 2;
    while (usedIds.has(id)) id = baseId + '-' + idSuffix++;
    usedIds.add(id);
    return {
      id: id,
      name: String(group.name || 'Proxy Group ' + (index + 1)).trim().slice(0, 64) || 'Proxy Group ' + (index + 1),
      type: types.has(group.type) ? group.type : 'select',
      includeDirect: group.includeDirect !== false,
      includeReject: group.includeReject === true,
      excluded: Array.isArray(group.excluded) ? Array.from(new Set(group.excluded.map(String))) : [],
      linkedGroups: Array.isArray(group.linkedGroups) ? Array.from(new Set(group.linkedGroups.map(String).map(function (ref) { return ref.trim(); }).filter(Boolean))) : [],
      proxyOrder: Array.isArray(group.proxyOrder) ? group.proxyOrder.slice() : [],
      providerOrder: Array.isArray(group.providerOrder) ? group.providerOrder.slice() : [],
      url: typeof group.url === 'string' && /^https?:\/\//i.test(group.url) ? group.url : '',
      interval: Number.isFinite(interval) && interval > 0 ? Math.min(86400, Math.max(60, Math.round(interval))) : 0,
      tolerance: group.tolerance !== null && group.tolerance !== undefined && group.tolerance !== '' && Number.isFinite(tolerance) ? Math.min(2000, Math.max(0, Math.round(tolerance))) : null,
      strategy: strategies.has(group.strategy) ? group.strategy : '',
      lazy: group.lazy === undefined ? undefined : group.lazy !== false
    };
  });
  if (normalized.length) {
    const byName = new Map(normalized.map(function (group) { return [group.name, group.id]; }));
    normalized.forEach(function (group) {
      group.linkedGroups = group.linkedGroups.map(function (ref) { return byName.get(ref) || ref; }).filter(function (ref) {
        return ref !== group.id && normalized.some(function (item) { return item.id === ref; });
      });
      group.proxyOrder = group.proxyOrder.map(function (ref) { return byName.get(ref) || ref; });
    });
    removeCircularGroupReferencesClient(normalized);
    return normalized;
  }
  return [{
    id: 'group-1',
    name: 'Proxy',
    type: 'select',
    includeDirect: true,
    includeReject: false,
    excluded: [],
    linkedGroups: [],
    url: '',
    interval: 0,
    tolerance: 0,
    strategy: '',
    lazy: true
  }];
}

function removeCircularGroupReferencesClient(groups) {
  const accepted = new Map(groups.map(function (group) { return [group.id, []]; }));
  function reaches(from, target, visited) {
    if (from === target) return true;
    visited = visited || new Set();
    if (visited.has(from)) return false;
    visited.add(from);
    return (accepted.get(from) || []).some(function (next) { return reaches(next, target, visited); });
  }
  groups.forEach(function (group) {
    const refs = [];
    group.linkedGroups.forEach(function (ref) {
      if (!accepted.has(ref) || ref === group.id || reaches(ref, group.id)) return;
      refs.push(ref);
      accepted.get(group.id).push(ref);
    });
    group.linkedGroups = refs;
  });
}

const RULE_TYPES = RULE_TYPE_SPECS.map(s => s.type);
const builtins = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL'];
const tabs = ['group', 'provider', 'rule'];
let pageSize = 40;
let tab = 'rule', page = 0, matches = [], activeDrag = null;
let clientTarget = 'all', sortMode = 'order', lastCheckedMatchPos = -1;
let ruleTestMatchIndex = -1;
let jumpTargetIndex = -1;
let ruleDrawerIndex = -1, ruleDrawerDirty = false;
const picked = new Set(), expanded = new Set(), historyStack = [];
const errors = {};
const groupSourceQueries = new Map();

function items(kind = tab) {
  return kind === 'group' ? groupPolicies : kind === 'provider' ? ruleProviderPolicies : rulePolicies;
}
function serializeRuleClient(r) {
  if (r.mode === 'comment') return r.raw;
  return r.type + ',' + (r.type === 'MATCH' ? '' : r.value + ',') + r.target + (r.noResolve ? ',no-resolve' : '');
}
function ruleIdentity(row) {
  if (row.mode === 'comment') return row.raw;
  return JSON.stringify([serializeRuleClient(row), row.enabled !== false, [...row.clients].sort()]);
}
function activeClientsFor(row, providers) {
  if (row.mode !== 'form' || !row.enabled) return [];
  return row.clients.filter(client => !ruleCompatibilityIssues(row, providers, client).length);
}
function conflictingMatch(rows, draft, except = -1) {
  if (draft.type !== 'MATCH' || !draft.enabled) return -1;
  const providers = providerMapFromPolicies();
  const clients = activeClientsFor(draft, providers);
  return rows.findIndex((r, i) => i !== except && r.type === 'MATCH' && activeClientsFor(r, providers).some(client => clients.includes(client)));
}
function serializeRulesClient(rows) {
  return rows.map(r => {
    const line = serializeRuleClient(r);
    if (r.mode === 'comment') return '  ' + line;
    const quoted = quoteRuleLine(line);
    const cmt = buildRuleComment(r);
    return (r.enabled === false ? '  # [disabled] ' : '  - ') + quoted + cmt;
  }).join(NL) || '[]';
}
function parseRuleProvidersClient(text) {
  return Object.entries(policyProviders(text)).map(([name, fields]) => ({ name, fields }));
}
function serializeRuleProvidersClient(rows) {
  return rows.map(row => objectToYAML({ [row.name]: row.fields }, 2).trimEnd()).join(NL) || '{}';
}
function syncPolicyEditorsFromState() {
  const providers = ruleProvidersEditor.value.trim() ? ruleProvidersEditor.value : (extractYAMLSection(templateEditor.value, 'rule-providers') ? '{}' : '');
  return { providers, rules: rulesEditor.value.trim() ? rulesEditor.value : '[]' };
}
function readEditor(kind) {
  try {
    if (kind === 'rule') rulePolicies = readRules(rulesEditor.value);
    else ruleProviderPolicies = parseRuleProvidersClient(ruleProvidersEditor.value);
    delete errors[kind];
  } catch (e) {
    errors[kind] = e.message;
    if (kind === 'rule') rulePolicies = []; else ruleProviderPolicies = [];
  }
}
function checkpoint() {
  historyStack.push({ groups: JSON.stringify(groupPolicies), rules: rulesEditor.value, providers: ruleProvidersEditor.value, tab, page });
  if (historyStack.length > 30) historyStack.shift();
  if (el('policyUndo')) el('policyUndo').disabled = false;
}
function undoPolicy() {
  const old = historyStack.pop();
  if (!old) return;
  groupPolicies = JSON.parse(old.groups);
  rulesEditor.value = old.rules;
  ruleProvidersEditor.value = old.providers;
  readEditor('rule'); readEditor('provider');
  expanded.clear(); picked.clear();
  if (old.tab !== tab) changeTab(old.tab);
  page = old.page;
  commitPolicy('raw');
  showBatchResult('已撤销上一步操作', 'info');
}
function commitPolicy(kind = tab, draw = true) {
  cancelBatchDelete();
  lastCheckedMatchPos = -1;
  ruleTestMatchIndex = -1;
  if (el('ruleTesterResult')) el('ruleTesterResult').textContent = '';
  if (kind === 'rule') rulesEditor.value = serializeRulesClient(rulePolicies);
  if (kind === 'provider') ruleProvidersEditor.value = serializeRuleProvidersClient(ruleProviderPolicies);
  if (draw) renderPolicies();
  markDirty();
}
function changeTab(kind) {
  tab = kind;
  if (el('policyQuery')) el('policyQuery').value = '';
  if (el('policyType')) el('policyType').value = '';
  if (el('ruleStatusFilter')) el('ruleStatusFilter').value = '';
  if (el('ruleTargetFilter')) el('ruleTargetFilter').value = '';
  if (el('ruleClientFilter')) el('ruleClientFilter').value = '';
  if (el('pasteBox')) el('pasteBox').hidden = true;
  if (el('batchDeleteConfirm')) el('batchDeleteConfirm').hidden = true;
  if (el('batchResultBanner')) el('batchResultBanner').hidden = true;
  filterPolicies();
}
function filterPolicies() {
  page = 0; picked.clear(); lastCheckedMatchPos = -1;
  if (el('batchDeleteConfirm')) el('batchDeleteConfirm').hidden = true;
  renderPolicies();
  if (el('policyScroll')) el('policyScroll').scrollTop = 0;
}
function shiftPage(step) {
  page += step; renderPolicies();
  if (el('policyScroll')) el('policyScroll').scrollTop = 0;
}
function changePageSize(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 10) return;
  pageSize = n;
  page = 0;
  renderPolicies();
}
function changeClientTarget(val) {
  clientTarget = val || 'all';
  ruleTestMatchIndex = -1;
  if (el('ruleTesterResult')) el('ruleTesterResult').textContent = '';
  filterPolicies();
}
function changeSortMode(val) {
  sortMode = val || 'order';
  lastCheckedMatchPos = -1;
  activeDrag = null;
  page = 0;
  renderPolicies();
}
function resetRuleFilters() {
  if (el('policyQuery')) el('policyQuery').value = '';
  if (el('policyType')) el('policyType').value = '';
  if (el('ruleStatusFilter')) el('ruleStatusFilter').value = '';
  if (el('ruleTargetFilter')) el('ruleTargetFilter').value = '';
  if (el('ruleClientFilter')) el('ruleClientFilter').value = '';
  sortMode = 'order';
  if (el('ruleSortMode')) el('ruleSortMode').value = 'order';
  filterPolicies();
}
function toggleRuleFiltersMobile() {
  const row = el('ruleFilterRow');
  const btn = el('ruleFilterToggleBtn');
  if (!row || !row.classList) return;
  const open = !row.classList.contains('is-open');
  row.classList.toggle('is-open', open);
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}
function filterToIssues() {
  if (tab !== 'rule') changeTab('rule');
  if (el('policyType')) el('policyType').value = '异常';
  filterPolicies();
}
function togglePasteBox() {
  if (!el('pasteBox')) return;
  el('pasteBox').hidden = !el('pasteBox').hidden;
  if (!el('pasteBox').hidden) el('pasteInput')?.focus?.();
}
function selectRows(checked, index) {
  for (const i of index == null ? matches : [index]) {
    const row = items()[i];
    if (checked) picked.add(row); else picked.delete(row);
  }
  if (el('batchDeleteConfirm')) el('batchDeleteConfirm').hidden = true;
  if (index == null) renderPolicies(); else selectionState();
}
function selectCurrentPage(checked = true) {
  cancelBatchDelete();
  const start = page * pageSize;
  for (const i of matches.slice(start, start + pageSize)) {
    const row = items()[i];
    if (checked) picked.add(row); else picked.delete(row);
  }
  renderPolicies();
}
function handleRowCheckClick(event, i) {
  cancelBatchDelete();
  const checked = !!event.target.checked;
  const pos = matches.indexOf(i);
  if (event.shiftKey && lastCheckedMatchPos >= 0 && pos >= 0) {
    const from = Math.min(lastCheckedMatchPos, pos);
    const to = Math.max(lastCheckedMatchPos, pos);
    for (let k = from; k <= to; k++) {
      const row = items()[matches[k]];
      if (checked) picked.add(row); else picked.delete(row);
    }
    lastCheckedMatchPos = pos;
    renderPolicies();
    return;
  }
  lastCheckedMatchPos = pos;
  selectRows(checked, i);
}
function selectionState() {
  if (el('policyAll')) {
    el('policyAll').checked = !!matches.length && matches.every(i => picked.has(items()[i]));
    el('policyAll').indeterminate = !!picked.size && !el('policyAll').checked;
  }
  if (el('policyBatch')) el('policyBatch').hidden = !picked.size;
  if (el('policyPicked')) el('policyPicked').textContent = '已选 ' + picked.size;
  if (el('policyRoute')) el('policyRoute').hidden = tab !== 'rule';
}
function showBatchResult(summary, tone = 'success', failures = []) {
  const banner = el('batchResultBanner');
  if (!banner) return;
  if (!summary) { banner.hidden = true; return; }
  const detailHtml = failures.length
    ? '<div style="margin-top:6px;font-size:12px;opacity:0.92;">' + failures.slice(0, 8).map(f => '• ' + escapeText(f)).join('<br>') + (failures.length > 8 ? '<br>… 另有 ' + (failures.length - 8) + ' 项' : '') + '</div>'
    : '';
  banner.className = 'rule-notice-bar ' + tone;
  banner.innerHTML = '<div><b>' + escapeText(summary) + '</b>' + detailHtml + '</div><button type="button" class="btn btn-secondary btn-sm" onclick="el(\'batchResultBanner\').hidden=true">关闭</button>';
  banner.hidden = false;
}
function providerMapFromPolicies() {
  const map = Object.create(null);
  for (const p of ruleProviderPolicies) map[p.name] = p.fields || {};
  return map;
}
function batchEnable(enable) {
  if (!picked.size || tab !== 'rule') return;
  const failures = [];
  let updated = 0;
  checkpoint();
  rulePolicies.forEach((row, idx) => {
    if (!picked.has(row)) return;
    if (row.mode === 'comment') {
      failures.push('第 ' + (idx + 1) + ' 行为纯注释，已跳过');
      return;
    }
    row.enabled = !!enable;
    updated++;
  });
  if (!updated) {
    historyStack.pop();
    showBatchResult('没有可' + (enable ? '启用' : '禁用') + '的规则', 'warn', failures);
    return;
  }
  picked.clear();
  commitPolicy();
  const label = enable ? '启用' : '禁用';
  showBatchResult('批量' + label + '完成：成功 ' + updated + ' 条' + (failures.length ? '，跳过 ' + failures.length + ' 条' : ''), failures.length ? 'warn' : 'success', failures);
}
function batchTarget() {
  const name = el('batchTarget').value.trim();
  if (!name || name.includes(',')) return toast('请输入有效策略', true);
  const targets = new Set([...builtins, ...groupPolicies.map(g => g.name), ...policyNodes()]);
  if (!targets.has(name)) return toast('目标策略不存在：' + name, true);
  checkpoint();
  const failures = [];
  let updated = 0;
  rulePolicies.forEach((row, idx) => {
    if (!picked.has(row)) return;
    if (row.mode === 'comment') {
      failures.push('第 ' + (idx + 1) + ' 行为纯注释，无法修改策略');
      return;
    }
    const prevTarget = row.target;
    row.target = name;
    const clients = Array.isArray(row.clients) && row.clients.length ? row.clients : ['mihomo', 'clash'];
    if (clients.includes('clash') && CLIENT_PROFILES.clash.unsupportedActions.includes(name)) {
      row.target = prevTarget;
      failures.push('第 ' + (idx + 1) + ' 行 (' + serializeRuleClient(row) + ')：包含 Clash Classic 范围，不支持动作 ' + name + '（已保留原策略 ' + prevTarget + '）');
      return;
    }
    updated++;
  });
  if (!updated) {
    historyStack.pop();
    showBatchResult('批量修改策略未更新任何规则', 'warn', failures);
    return toast(failures[0] || '未修改任何规则', true);
  }
  picked.clear();
  commitPolicy();
  showBatchResult('批量修改策略为「' + name + '」：成功 ' + updated + ' 条' + (failures.length ? '，失败 ' + failures.length + ' 条' : ''), failures.length ? 'warn' : 'success', failures);
}
function batchClients() {
  if (!picked.size || tab !== 'rule') return;
  const scope = el('batchClientScope')?.value || 'all';
  const nextClients = scope === 'mihomo' ? ['mihomo'] : scope === 'clash' ? ['clash'] : ['mihomo', 'clash'];
  const providerMap = providerMapFromPolicies();
  checkpoint();
  const failures = [];
  let updated = 0;
  rulePolicies.forEach((row, idx) => {
    if (!picked.has(row)) return;
    if (row.mode === 'comment') {
      failures.push('第 ' + (idx + 1) + ' 行为纯注释，已跳过');
      return;
    }
    if (nextClients.includes('clash')) {
      const testRow = { ...row, clients: nextClients };
      const reasons = ruleCompatibilityIssues(testRow, providerMap, 'clash');
      if (reasons.length) {
        failures.push('第 ' + (idx + 1) + ' 行 (' + serializeRuleClient(row) + ')：' + reasons.join('；'));
        return;
      }
    }
    row.clients = nextClients.slice();
    row.comment = buildRuleComment(row);
    updated++;
  });
  if (!updated) {
    historyStack.pop();
    showBatchResult('批量修改适用客户端未成功：所选规则均存在兼容性限制', 'error', failures);
    return;
  }
  picked.clear();
  commitPolicy();
  const label = scope === 'mihomo' ? '仅 Mihomo' : scope === 'clash' ? '仅 Clash Classic' : 'Mihomo + Clash';
  showBatchResult('批量修改客户端为「' + label + '」：成功 ' + updated + ' 条' + (failures.length ? '，跳过不兼容 ' + failures.length + ' 条' : ''), failures.length ? 'warn' : 'success', failures);
}
function batchMoveSelected() {
  if (!picked.size || tab !== 'rule' || sortMode !== 'order') return;
  const posMode = el('batchMovePos')?.value || 'top';
  const selectedRows = rulePolicies.filter(r => picked.has(r) && r.type !== 'MATCH');
  if (!selectedRows.length) return toast('兜底 MATCH 不参与批量移动', true);
  checkpoint();
  const remaining = rulePolicies.filter(r => !picked.has(r) || r.type === 'MATCH');
  if (posMode === 'top') {
    rulePolicies = selectedRows.concat(remaining);
  } else {
    const matchAt = remaining.findIndex(r => r.type === 'MATCH');
    const at = matchAt < 0 ? remaining.length : matchAt;
    rulePolicies = remaining.slice(0, at).concat(selectedRows, remaining.slice(at));
  }
  commitPolicy();
  showBatchResult('已将 ' + selectedRows.length + ' 条规则移动至' + (posMode === 'top' ? '列表顶部' : ' MATCH 规则前'), 'success');
}
function fixIncompatibleToMihomo() {
  const providerMap = providerMapFromPolicies();
  let fixed = 0;
  checkpoint();
  rulePolicies.forEach(row => {
    if (row.mode === 'comment') return;
    if (ruleCompatibilityIssues(row, providerMap, 'clash').length) {
      row.clients = ['mihomo'];
      row.comment = buildRuleComment(row);
      fixed++;
    }
  });
  if (!fixed) { historyStack.pop(); return toast('没有需要调整的 Clash 不兼容规则'); }
  commitPolicy();
  showBatchResult('已将 ' + fixed + ' 条不兼容 Clash Classic 的规则设为「仅 Mihomo / Clash Verge」', 'success');
}
function requestBatchDelete() {
  if (!picked.size) return;
  const box = el('batchDeleteConfirm');
  if (!box) return deleteRows();
  const hasMatch = tab === 'rule' && [...picked].some(r => r.type === 'MATCH');
  if (el('batchDeleteConfirmText')) {
    el('batchDeleteConfirmText').textContent = '确认删除选中的 ' + picked.size + ' 项' + (hasMatch ? '（注意：包含兜底 MATCH 规则！）' : '') + '？删除后可通过「撤销」恢复。';
  }
  box.hidden = false;
}
function confirmBatchDelete() {
  if (el('batchDeleteConfirm').hidden) return;
  cancelBatchDelete();
  deleteRows();
}
function cancelBatchDelete() {
  if (el('batchDeleteConfirm')) el('batchDeleteConfirm').hidden = true;
}
function deleteRows(index) {
  const doomed = index == null ? picked : new Set([items()[index]]);
  if (!doomed.size) return;
  if (tab !== 'rule') {
    if (errors.rule || errors.provider || errors.group) return toast('请先修复 YAML', true);
    const names = new Set([...doomed].map(row => row.name));
    const ref = rulePolicies.findIndex(r => tab === 'group' ? names.has(r.target) : r.type === 'RULE-SET' && names.has(r.value));
    if (ref >= 0) return toast('第 ' + (ref + 1) + ' 条规则仍在引用，请先调整规则', true);
    if (tab === 'group' && ruleProviderPolicies.some(p => names.has(p.fields.proxy))) return toast('Rule Provider 仍在引用该代理组', true);
    if (tab === 'group' && doomed.size >= groupPolicies.length) return toast('至少保留一个代理组', true);
  }
  checkpoint();
  const deletedCount = doomed.size;
  const kept = items().filter(row => !doomed.has(row));
  if (tab === 'group') {
    const ids = new Set([...doomed].map(g => g.id));
    groupPolicies = kept;
    for (const group of kept) {
      group.linkedGroups = group.linkedGroups.filter(id => !ids.has(id));
      group.proxyOrder = (group.proxyOrder || []).filter(id => !ids.has(id));
    }
  } else if (tab === 'provider') ruleProviderPolicies = kept;
  else rulePolicies = kept;
  for (const row of doomed) { picked.delete(row); expanded.delete(row); }
  commitPolicy();
  if (index == null) showBatchResult('已删除 ' + deletedCount + ' 项（可点击「撤销」恢复）', 'info');
}
function renamePolicy(i, input) {
  const row = items()[i], name = input.value.trim();
  input.value = name;
  if (name === row.name) return;
  if (errors.rule || errors.provider || errors.group || !name || name.includes(',') || items().some(r => r.name === name) || (tab === 'group' && builtins.includes(name))) {
    input.value = row.name;
    return toast(errors.rule || '名称为空、重复或包含逗号', true);
  }
  checkpoint();
  let changed = false;
  for (const r of rulePolicies) {
    if (tab === 'group' && r.target === row.name) { r.target = name; changed = true; }
    if (tab === 'provider' && r.type === 'RULE-SET' && r.value === row.name) { r.value = name; changed = true; }
  }
  if (tab === 'group') {
    for (const provider of ruleProviderPolicies) {
      if (provider.fields.proxy === row.name) {
        provider.fields.proxy = name;
        ruleProvidersEditor.value = serializeRuleProvidersClient(ruleProviderPolicies);
      }
    }
  }
  row.name = name;
  if (changed) rulesEditor.value = serializeRulesClient(rulePolicies);
  commitPolicy();
}
function insertionIndex() {
  const i = rulePolicies.findIndex(r => r.type === 'MATCH');
  return i < 0 ? rulePolicies.length : i;
}
function reveal(row) {
  if (el('policyQuery')) el('policyQuery').value = '';
  if (el('policyType')) el('policyType').value = '';
  if (el('ruleStatusFilter')) el('ruleStatusFilter').value = '';
  if (el('ruleTargetFilter')) el('ruleTargetFilter').value = '';
  if (el('ruleClientFilter')) el('ruleClientFilter').value = '';
  sortMode = 'order';
  if (el('ruleSortMode')) el('ruleSortMode').value = 'order';
  picked.clear();
  const i = items().indexOf(row);
  page = Math.floor(i / pageSize);
  commitPolicy();
  const node = el('policyRow' + i);
  node?.scrollIntoView?.({ block: 'nearest' });
  node?.querySelector?.('[data-edit]')?.focus?.({ preventScroll: true });
}
function openPrimaryAdd() {
  if (tab === 'rule') return openRuleDrawer(-1);
  return insertPolicy();
}
function insertPolicy(i, copy = false) {
  if (errors[tab]) return toast(errors[tab], true);
  checkpoint();
  const list = items();
  let n = list.length + 1, row;
  if (tab === 'rule') {
    if (copy) {
      const src = list[i];
      row = { ...src, clients: Array.isArray(src.clients) ? src.clients.slice() : ['mihomo', 'clash'] };
    } else {
      row = { ...ruleParts('DOMAIN-SUFFIX,example.com,' + groupPolicies[0].name), enabled: true, note: '', clients: ['mihomo', 'clash'], comment: '', mode: 'form' };
    }
    if (copy && row.type === 'MATCH') { historyStack.pop(); return toast('只应保留一条 MATCH', true); }
    if (copy) i++;
    if (i == null) i = insertionIndex();
  } else if (tab === 'provider') {
    while (list.some(r => r.name === 'ruleset-' + n)) n++;
    row = { name: 'ruleset-' + n, fields: { type: 'http', behavior: 'classical', url: '', path: './ruleset/ruleset-' + n + '.yaml', interval: 86400 } };
  } else {
    while (list.some(r => r.name === 'Proxy Group ' + n)) n++;
    row = normalizeGroups([{ name: 'Proxy Group ' + n, id: 'group-' + Date.now().toString(36) + '-' + n }])[0];
  }
  list.splice(i ?? list.length, 0, row);
  reveal(row);
}
function pasteRules() {
  if (errors.rule) return toast(errors.rule, true);
  try {
    const scope = el('pasteClientScope')?.value || 'all';
    const scopeClients = scope === 'mihomo' ? ['mihomo'] : scope === 'clash' ? ['clash'] : ['mihomo', 'clash'];
    const rows = readRules(el('pasteInput').value.replace(/^\s*rules:\s*/, ''), true);
    const existing = new Set(rulePolicies.map(ruleIdentity));
    const added = rows.filter(r => {
      if (r.mode === 'form' && scope !== 'all' && (!r.clients || (r.clients.includes('mihomo') && r.clients.includes('clash')))) {
        r.clients = scopeClients.slice();
        r.comment = buildRuleComment(r);
      }
      const key = ruleIdentity(r);
      if (existing.has(key)) return false;
      existing.add(key);
      return true;
    });
    if (!added.length) return toast('没有新规则，已跳过重复项');
    const fallbacks = rulePolicies.filter(r => r.type === 'MATCH');
    for (const row of added) {
      if (row.type !== 'MATCH') continue;
      if (conflictingMatch(fallbacks, row) >= 0) throw Error('同一客户端只应启用一条 MATCH');
      fallbacks.push(row);
    }
    checkpoint();
    const at = insertionIndex();
    rulePolicies = rulePolicies.slice(0, at).concat(added.filter(r => r.type !== 'MATCH'), rulePolicies.slice(at), added.filter(r => r.type === 'MATCH'));
    el('pasteInput').value = '';
    if (el('pasteBox')) el('pasteBox').hidden = true;
    reveal(added[0]);
    const skipped = rows.length - added.length;
    toast('已导入 ' + added.length + ' 条，跳过重复 ' + skipped + ' 条');
    showBatchResult('粘贴导入完成：新增 ' + added.length + ' 条' + (skipped ? '，跳过重复 ' + skipped + ' 条' : ''), 'success');
  } catch (e) { toast(e.message, true); }
}
function movePolicy(from, to, filtered = true) {
  if (tab === 'rule' && sortMode !== 'order') return;
  const list = items();
  if (!Number.isInteger(to) || to < 0 || to >= list.length || from === to) return;
  const slots = filtered ? matches : list.map((_, i) => i);
  const start = slots.indexOf(from), end = slots.indexOf(to);
  if (start < 0 || end < 0) return;
  checkpoint();
  const rows = slots.map(i => list[i]);
  rows.splice(end, 0, rows.splice(start, 1)[0]);
  slots.forEach((i, k) => list[i] = rows[k]);
  if (filtered) page = Math.floor(end / pageSize);
  commitPolicy();
}
function jumpPolicy(i) {
  openJumpRowModal(i);
}
function openJumpRowModal(i) {
  if (tab === 'rule' && sortMode !== 'order') return;
  const list = items();
  if (i < 0 || i >= list.length) return;
  jumpTargetIndex = i;
  if (el('jumpRowTitle')) el('jumpRowTitle').textContent = '移动第 ' + (i + 1) + ' 行优先级';
  if (el('jumpRowLabel')) el('jumpRowLabel').textContent = '目标全局位置（1–' + list.length + '）：';
  const input = el('jumpRowInput');
  if (input) {
    input.max = String(list.length);
    input.value = String(i + 1);
  }
  el('jumpRowModal')?.classList?.add('open');
  setTimeout(() => el('jumpRowInput')?.focus?.(), 60);
}
function setJumpBeforeMatch() {
  const idx = insertionIndex();
  const pos = jumpTargetIndex >= 0 && jumpTargetIndex < idx ? idx : idx + 1;
  if (el('jumpRowInput')) el('jumpRowInput').value = String(Math.max(1, Math.min(items().length, pos)));
}
function submitJumpRow() {
  const n = Number(el('jumpRowInput')?.value);
  if (!Number.isInteger(n) || n < 1 || n > items().length) return toast('位置超出范围（1–' + items().length + '）', true);
  const from = jumpTargetIndex;
  closeModal();
  movePolicy(from, n - 1, false);
  resetRuleFilters();
  page = Math.floor((n - 1) / pageSize);
  renderPolicies();
  el('policyRow' + (n - 1))?.scrollIntoView?.({ block: 'nearest' });
  toast('已移动到第 ' + n + ' 行');
}
function jumpToMatchRule() {
  if (tab !== 'rule') changeTab('rule');
  const idx = rulePolicies.findIndex(r => r.type === 'MATCH');
  if (idx < 0) return toast('当前列表尚未设置 MATCH 兜底规则', true);
  resetRuleFilters();
  page = Math.floor(idx / pageSize);
  renderPolicies();
  el('policyRow' + idx)?.scrollIntoView?.({ block: 'center' });
}
function beginDrag(i, event) {
  if (tab === 'rule' && sortMode !== 'order') {
    event.preventDefault?.();
    return toast('请先切回「按匹配顺序」视图再调整优先级', true);
  }
  activeDrag = items()[i];
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(i));
  }
}
function finishDrag(i, event) {
  if (!activeDrag) return;
  event.preventDefault();
  event.currentTarget?.classList?.remove('drag-over');
  const from = items().indexOf(activeDrag);
  activeDrag = null;
  movePolicy(from, i);
}
function toggleRuleEnabled(i, checked) {
  const row = rulePolicies[i];
  if (!row || row.mode === 'comment') return;
  checkpoint();
  row.enabled = !!checked;
  commitPolicy();
}
function computeRuleWarnings(row, seen, targets, providers, providerMap) {
  const issues = [];
  const text = ruleIdentity(row);
  if (seen.has(text)) issues.push({ level: 'warn', text: '重复规则' });
  seen.add(text);
  if (!targets.has(row.target)) issues.push({ level: 'error', text: '策略不存在' });
  if (row.type === 'RULE-SET' && !providers.has(row.value)) issues.push({ level: 'error', text: 'Provider 不存在' });
  for (const f of validateRuleFormat(row)) issues.push({ level: f.level, text: f.message });
  if (clientTarget === 'clash' || clientTarget === 'all') {
    for (const c of ruleCompatibilityIssues(row, providerMap, 'clash')) issues.push({ level: 'warn', text: c });
  }
  return issues;
}
function editPolicy(i, field, input) {
  const row = items()[i], obj = row.fields || row;
  if (!input.dataset.started) { checkpoint(); input.dataset.started = '1'; }
  const value = input.type === 'checkbox' ? input.checked : input.value;
  if (field === 'interval') {
    if (!value) delete obj.interval; else obj.interval = Number(value);
  } else if (field === 'format' && !value) delete obj.format;
  else obj[field] = value;
  if (tab === 'rule' && field === 'type' && value === 'MATCH') { row.value = ''; row.noResolve = false; }
  commitPolicy(tab, field === 'type');
  if (tab === 'rule' && field !== 'type') {
    const warning = el('policyRow' + i)?.querySelector?.('.policy-warning');
    if (warning) {
      const targets = new Set([...builtins, ...groupPolicies.map(g => g.name), ...policyNodes()]);
      const providers = new Set(ruleProviderPolicies.map(r => r.name));
      const key = ruleIdentity(row);
      const duplicate = rulePolicies.some(other => other !== row && key === ruleIdentity(other));
      const missing = row.type === 'RULE-SET' && !providers.has(row.value);
      const invalid = !targets.has(row.target);
      const fmtMsgs = validateRuleFormat(row).map(x => x.message);
      const compatMsgs = (clientTarget === 'clash' || clientTarget === 'all') ? ruleCompatibilityIssues(row, providerMapFromPolicies(), 'clash') : [];
      warning.textContent = [missing && 'Provider 不存在', invalid && '策略不存在', duplicate && '重复规则', ...fmtMsgs, ...compatMsgs].filter(Boolean).join(' · ');
    }
  }
}
function options(values, current) {
  return [...new Set(values.concat(current ?? []))].map(v => '<option value="' + escapeText(v) + '"' + (v === current ? ' selected' : '') + '>' + escapeText(v || '默认') + '</option>').join('');
}
function policyRow(row, i, position, warning, catalog, meta = {}) {
  const obj = row.fields || row;
  const open = expanded.has(row);
  const input = (key, label, attrs = '') => `<input data-edit aria-label="${label}" placeholder="${label}" value="${escapeText(String(obj[key] ?? ''))}" ${attrs} oninput="editPolicy(${i},'${key}',this)" onblur="delete this.dataset.started">`;
  const select = (key, label, values) => `<select aria-label="${label}" onchange="editPolicy(${i},'${key}',this);delete this.dataset.started">${options(values, obj[key] || '')}</select>`;
  const name = `<input data-edit aria-label="名称" ${tab === 'group' ? 'maxlength="64"' : ''} value="${escapeText(row.name)}" onchange="renamePolicy(${i},this)" onkeydown="if(event.key==='Enter')this.blur()">`;
  let fields, detail = '', statusCell = '';
  const canReorder = tab !== 'rule' || sortMode === 'order';
  if (tab === 'group') {
    statusCell = '<td><span class="rule-chip chip-cyan">启用</span></td>';
    fields = name + select('type', '类型', ['select', 'url-test', 'fallback', 'load-balance']) + `<span>引用 ${row.linkedGroups.length} 组 · 来源 ${catalog.filter(s => s.ids.every(id => !row.excluded.includes(id))).length}</span>`;
    if (open) detail = groupDetail(row, i, catalog);
  } else if (tab === 'provider') {
    const refCount = meta.providerRefs ? (meta.providerRefs.get(row.name) || 0) : 0;
    const isMrs = String(obj.format || '').toLowerCase() === 'mrs';
    statusCell = '<td><span class="rule-chip ' + (isMrs ? 'chip-indigo' : 'chip-emerald') + '">' + (isMrs ? '仅 Mihomo' : '通用') + '</span></td>';
    fields = name + select('behavior', '行为', ['classical', 'ipcidr', 'domain']) + (obj.type === 'file' ? input('path', '路径') : obj.type === 'inline' ? '<span>内联规则 · YAML 编辑</span>' : input('url', 'URL'));
    detail = open ? '<div class="policy-tools">' + select('type', '来源类型', ['http', 'file', 'inline']) + select('format', '格式', ['', 'yaml', 'text', 'mrs']) + input('path', '路径') + input('interval', '间隔（秒）', 'type="number" min="1"') + '</div><small style="color:var(--text-secondary);">被 ' + refCount + ' 条规则引用 · ' + (isMrs ? 'mrs 二进制格式仅 Mihomo 支持，Clash Classic 不支持' : '其他字段可在下方 YAML 中编辑') + '</small>' : '';
  } else if (row.mode === 'comment') {
    statusCell = '<td><span class="rule-chip chip-slate">注释</span></td>';
    fields = '<span class="policy-comment">' + escapeText(row.raw) + '</span>';
  } else {
    const isEnabled = row.enabled !== false;
    statusCell = `<td><label class="ios-switch ios-switch-sm" title="${isEnabled ? '点击禁用此规则' : '点击启用此规则'}"><input type="checkbox" aria-label="启用第 ${i + 1} 行" ${isEnabled ? 'checked' : ''} onchange="toggleRuleEnabled(${i}, this.checked)"><span class="ios-switch-track"></span></label></td>`;
    fields = select('type', '规则类型', RULE_TYPES) + (row.type === 'RULE-SET'
      ? input('value', '规则集名称', 'data-choices="ruleProviderOptions" autocomplete="off"')
      : input('value', '匹配内容', row.type === 'MATCH' ? 'disabled' : '')) +
      input('target', '策略', 'data-choices="rulePolicyOptions" autocomplete="off"');
    const clients = Array.isArray(row.clients) && row.clients.length ? row.clients : ['mihomo', 'clash'];
    const clientBadge = clients.includes('mihomo') && clients.includes('clash')
      ? '<span class="rule-chip chip-slate">Mihomo + Clash</span>'
      : clients.includes('mihomo')
      ? '<span class="rule-chip chip-indigo">仅 Mihomo</span>'
      : '<span class="rule-chip chip-amber">仅 Clash</span>';
    const noteText = row.note || parseRuleCommentMeta(row.comment).note;
    const chips = [
      !isEnabled ? '<span class="rule-chip chip-slate">已禁用</span>' : '',
      row.type === 'MATCH' ? '<span class="rule-chip chip-emerald">兜底 MATCH</span>' : '',
      meta.afterMatch ? '<span class="rule-chip chip-rose">位于 MATCH 后 · 不生效</span>' : '',
      row.noResolve ? '<span class="rule-chip chip-cyan">no-resolve</span>' : '',
      clientBadge,
      noteText ? '<span class="rule-chip"># ' + escapeText(noteText) + '</span>' : ''
    ].filter(Boolean).join('');
    fields += chips ? '<div class="rule-meta-strip" style="grid-column:1/-1;">' + chips + '</div>' : '';
    if (open && row.type !== 'MATCH') detail = `<label style="display:inline-flex;align-items:center;gap:8px;font-size:13px;"><input type="checkbox" class="apple-check" ${row.noResolve ? 'checked' : ''} onchange="editPolicy(${i},'noResolve',this);delete this.dataset.started"> no-resolve（跳过 DNS 解析）</label>`;
  }
  const rowClasses = [];
  if (tab === 'rule' && row.enabled === false && row.mode !== 'comment') rowClasses.push('rule-row-disabled');
  if (tab === 'rule' && i === ruleTestMatchIndex) rowClasses.push('rule-row-hit');
  const prioritySub = meta.isFiltered && tab === 'rule' ? '<span class="priority-sub">筛选 #' + (position + 1) + '</span>' : '';
  return `<tr id="policyRow${i}" class="${rowClasses.join(' ')}" ondragover="if(activeDrag){event.preventDefault();this.classList.add('drag-over')}" ondragleave="this.classList.remove('drag-over')" ondrop="finishDrag(${i},event)">
    <td><input type="checkbox" class="apple-check" aria-label="选择第 ${i + 1} 行" ${picked.has(row) ? 'checked' : ''} onclick="handleRowCheckClick(event,${i})"></td>
    <td><div class="priority-col"><span class="drag-handle" draggable="${canReorder ? 'true' : 'false'}" ondragstart="beginDrag(${i},event)" ondragend="activeDrag=null" title="${canReorder ? '拖动排序（优先级 #' + (i + 1) + '）' : '切回按匹配顺序后可拖动'}">${iconSVG('grip', 14)}<span>${i + 1}</span></span>${prioritySub}</div></td>
    ${statusCell}
    <td class="col-main"><div class="policy-fields">${fields}</div><small class="policy-warning${meta.hasError ? ' is-error' : ''}">${escapeText(warning)}</small></td>
    <td><div class="policy-actions">
      ${tab === 'rule' && row.mode !== 'comment' ? '<button type="button" title="完整编辑" onclick="openRuleDrawer(' + i + ')">编辑</button>' : ''}
      <button type="button" title="上移" aria-label="上移" onclick="movePolicy(${i},${matches[position - 1]})" ${position && canReorder ? '' : 'disabled'}>${iconSVG('arrowUp', 13)}</button>
      <button type="button" title="下移" aria-label="下移" onclick="movePolicy(${i},${matches[position + 1]})" ${position + 1 < matches.length && canReorder ? '' : 'disabled'}>${iconSVG('arrowDown', 13)}</button>
      <button type="button" title="移到指定行" onclick="jumpPolicy(${i})" ${canReorder ? '' : 'disabled'}>移动</button>
      <button type="button" title="在此行前插入" onclick="insertPolicy(${i})">插入</button>
      ${tab === 'rule' ? '<button type="button" title="复制一条相似规则" onclick="insertPolicy(' + i + ',true)">复制</button>' : ''}
      ${tab === 'rule' && (row.type === 'MATCH' || row.mode === 'comment') ? '' : `<button type="button" aria-expanded="${open}" onclick="toggleDetail(${i})">${open ? '收起' : row.noResolve ? 'NR ✓' : '高级'}</button>`}
      <button type="button" title="删除" aria-label="删除" class="policy-delete" onclick="deleteRows(${i})">${iconSVG('x', 13)}</button>
    </div></td></tr>` + (detail ? '<tr><td class="policy-detail" colspan="5">' + detail + '</td></tr>' : '');
}
function toggleDetail(i) {
  const row = items()[i];
  if (expanded.has(row)) expanded.delete(row); else expanded.add(row);
  renderPolicies();
}
function policyNodes() {
  if (!el('useNodes')?.checked) return [];
  try { return normalizeInput(parseInput(sourceEditor.value)).nodes.map(n => n.name); }
  catch { return []; }
}
function renderPolicies() {
  const list = items(), catalog = sourceCatalog();
  if (el('batchMoveBtn')) el('batchMoveBtn').disabled = sortMode !== 'order';
  if (el('batchMovePos')) el('batchMovePos').disabled = sortMode !== 'order';
  const targets = new Set([...builtins, ...groupPolicies.map(g => g.name), ...policyNodes()]);
  const providers = new Set(ruleProviderPolicies.map(r => r.name));
  const providerMap = providerMapFromPolicies();
  if (el('rulePolicyOptions')) el('rulePolicyOptions').innerHTML = options([...targets]);
  if (el('ruleProviderOptions')) el('ruleProviderOptions').innerHTML = options([...providers]);
  for (const kind of tabs) {
    if (el(kind + 'Count')) el(kind + 'Count').textContent = items(kind).length;
    el(kind + 'Tab')?.setAttribute('aria-pressed', String(tab === kind));
  }
  const tabsSeg = el('policyTabsSeg');
  if (tabsSeg && tabsSeg.style) {
    tabsSeg.style.setProperty('--seg-index', tab === 'provider' ? '1' : '0');
  }
  const activeRuleCount = rulePolicies.filter(r => r.mode !== 'comment').length;
  const disabledCount = rulePolicies.filter(r => r.mode === 'form' && r.enabled === false).length;
  const enabledCount = activeRuleCount - disabledCount;
  if (el('navRuleCount')) el('navRuleCount').textContent = activeRuleCount;
  if (el('mobileRuleCount')) el('mobileRuleCount').textContent = activeRuleCount;
  if (el('policyUndo')) el('policyUndo').disabled = !historyStack.length;
  if (el('ruleYaml')) el('ruleYaml').hidden = tab !== 'rule';
  if (el('providerYaml')) el('providerYaml').hidden = tab !== 'provider';
  if (el('pasteToggle')) el('pasteToggle').hidden = tab !== 'rule';
  if (el('ruleFilterRow')) el('ruleFilterRow').hidden = tab !== 'rule';
  if (el('ruleFilterToggleBtn')) el('ruleFilterToggleBtn').hidden = tab !== 'rule';
  if (el('clientCompatBar')) el('clientCompatBar').hidden = tab === 'group';
  if (el('ruleStatsBar')) el('ruleStatsBar').hidden = tab !== 'rule';
  if (el('addPolicyBtn')) el('addPolicyBtn').textContent = tab === 'rule' ? '＋ 新增规则' : tab === 'provider' ? '＋ 新增 Rule Provider' : '＋ 新增代理组';
  if (el('policyStatusCol')) el('policyStatusCol').textContent = tab === 'rule' ? '启用' : tab === 'provider' ? '兼容' : '状态';
  if (el('policyHeading')) el('policyHeading').textContent = { rule: '规则类型 / 匹配内容 / 目标策略', group: '名称 / 类型 / 分配', provider: '名称 / 行为 / 来源' }[tab];
  const q = (el('policyQuery')?.value || '').trim().toLowerCase();
  const category = el('policyType')?.value || '';
  const statusFilter = el('ruleStatusFilter')?.value || '';
  const targetFilter = el('ruleTargetFilter')?.value || '';
  const clientFilter = el('ruleClientFilter')?.value || '';
  if (el('ruleTargetFilter')) {
    const usedTargets = new Set(rulePolicies.filter(r => r.mode !== 'comment').map(r => r.target).filter(Boolean));
    el('ruleTargetFilter').innerHTML = '<option value="">全部策略</option>' + options([...usedTargets, ...targets], targetFilter || undefined);
  }
  const types = new Set(), seen = new Set(), warnings = [], hasErrors = [];
  const matchedClients = new Set(), afterMatch = new Set();
  const providerRefs = new Map();
  if (tab === 'provider') {
    for (const r of rulePolicies) {
      if (r.type === 'RULE-SET' && r.value) providerRefs.set(r.value, (providerRefs.get(r.value) || 0) + 1);
    }
  }
  let warnCount = 0, clashIncompatCount = 0;
  matches = [];
  list.forEach((r, i) => {
    const type = r.fields?.behavior || r.type || '其他';
    types.add(type);
    const noteText = r.mode === 'form' ? (r.note || parseRuleCommentMeta(r.comment).note) : '';
    const text = tab === 'rule' ? (serializeRuleClient(r) + ' ' + noteText) : r.name + ' ' + type + ' ' + (r.fields ? JSON.stringify(r.fields) : r.url);
    let rowIssues = [];
    if (tab === 'rule' && r.mode !== 'comment') {
      rowIssues = computeRuleWarnings(r, seen, targets, providers, providerMap);
      const active = activeClientsFor(r, providerMap).filter(c => clientTarget === 'all' || c === clientTarget);
      const blocked = active.filter(c => matchedClients.has(c));
      if (blocked.length) {
        if (blocked.length === active.length) afterMatch.add(i);
        rowIssues.push({ level: 'warn', text: blocked.map(c => CLIENT_PROFILES[c].shortName).join('、') + ' 下位于 MATCH 之后，不会执行' });
      }
      if (r.type === 'MATCH') active.forEach(c => matchedClients.add(c));
      if (rowIssues.length) warnCount++;
      if (ruleCompatibilityIssues(r, providerMap, 'clash').length) clashIncompatCount++;
    } else if (tab === 'provider') {
      const fmt = String(r.fields?.format || '').toLowerCase();
      if (r.fields?.type === 'http' && !/^https?:\/\//i.test(r.fields?.url || '')) rowIssues.push({ level: 'error', text: '缺少有效的 HTTP(S) URL' });
      if (fmt === 'mrs' && (clientTarget === 'clash' || clientTarget === 'all')) rowIssues.push({ level: 'warn', text: 'Clash Classic 不支持 mrs 格式' });
    }
    warnings[i] = rowIssues.map(x => x.text).join(' · ');
    hasErrors[i] = rowIssues.some(x => x.level === 'error');
    const clients = Array.isArray(r.clients) && r.clients.length ? r.clients : ['mihomo', 'clash'];
    const isAllClients = clients.includes('mihomo') && clients.includes('clash');
    let pass = text.toLowerCase().includes(q);
    if (pass && category) {
      if (category === '异常') pass = rowIssues.length > 0;
      else if (category === '重复规则') pass = rowIssues.some(x => x.text === '重复规则');
      else pass = type === category;
    }
    if (pass && tab === 'rule' && statusFilter) {
      if (statusFilter === 'enabled') pass = r.mode !== 'comment' && r.enabled !== false;
      else if (statusFilter === 'disabled') pass = r.mode !== 'comment' && r.enabled === false;
    }
    if (pass && tab === 'rule' && targetFilter) pass = r.target === targetFilter;
    if (pass && tab === 'rule' && clientFilter) {
      if (clientFilter === 'all') pass = isAllClients;
      else if (clientFilter === 'mihomo-only') pass = clients.includes('mihomo') && !clients.includes('clash');
      else if (clientFilter === 'clash-only') pass = clients.includes('clash') && !clients.includes('mihomo');
      else if (clientFilter === 'clash-incompat') pass = ruleCompatibilityIssues(r, providerMap, 'clash').length > 0;
    }
    if (pass) matches.push(i);
  });
  // Keep selections across pages, but never act on rows hidden by an edit.
  if (picked.size) {
    const visible = new Set(matches.map(i => list[i]));
    for (const row of picked) {
      if (!visible.has(row)) { picked.delete(row); cancelBatchDelete(); }
    }
  }
  if (tab === 'rule' && sortMode !== 'order') {
    matches.sort((a, b) => {
      const ra = list[a], rb = list[b];
      if (sortMode === 'type') return String(ra.type || '').localeCompare(String(rb.type || '')) || a - b;
      if (sortMode === 'target') return String(ra.target || '').localeCompare(String(rb.target || '')) || a - b;
      if (sortMode === 'status') return ((rb.enabled !== false ? 1 : 0) - (ra.enabled !== false ? 1 : 0)) || a - b;
      return a - b;
    });
  }
  if (el('statRuleEnabled')) el('statRuleEnabled').innerHTML = '已启用 <b>' + enabledCount + '</b>';
  if (el('statRuleDisabled')) el('statRuleDisabled').innerHTML = '已禁用 <b>' + disabledCount + '</b>';
  if (el('statRuleWarn')) {
    el('statRuleWarn').innerHTML = '异常 <b>' + warnCount + '</b>';
    el('statRuleWarn').classList.toggle('has-warn', warnCount > 0);
  }
  if (el('overviewRulesState')) {
    el('overviewRulesState').textContent = enabledCount + ' 条启用 · ' + disabledCount + ' 条禁用';
  }
  const compatBanner = el('clientCompatBanner');
  if (compatBanner) {
    if (tab !== 'group' && (clientTarget === 'clash' || clientTarget === 'all') && clashIncompatCount > 0) {
      compatBanner.innerHTML = '<div><b>兼容提示：</b>当前有 <b>' + clashIncompatCount + '</b> 条规则在 <b>Clash Classic</b> 下不受支持（已标注原因）。Mihomo / Clash Verge 可正常使用。</div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn btn-secondary btn-sm" onclick="el(\'ruleClientFilter\').value=\'clash-incompat\';filterPolicies()">筛选不兼容项</button><button type="button" class="btn btn-secondary btn-sm" onclick="fixIncompatibleToMihomo()">设为仅 Mihomo</button></div>';
      compatBanner.hidden = false;
    } else {
      compatBanner.hidden = true;
    }
  }
  const isFiltered = !!(q || category || statusFilter || targetFilter || clientFilter);
  if (el('clearRuleFiltersBtn')) el('clearRuleFiltersBtn').hidden = !isFiltered && sortMode === 'order';
  const activeFilterCount = [category, statusFilter, targetFilter, clientFilter, sortMode !== 'order' ? sortMode : ''].filter(Boolean).length;
  if (el('ruleFilterBadge')) {
    el('ruleFilterBadge').textContent = activeFilterCount;
    el('ruleFilterBadge').hidden = !activeFilterCount;
  }
  const orderNotice = el('orderNoticeBar');
  if (orderNotice) {
    if (tab === 'rule' && sortMode !== 'order') {
      orderNotice.className = 'rule-notice-bar warn';
      orderNotice.innerHTML = '<span>当前处于分组/查看排序模式，拖拽和上下移动已暂停以避免误改执行顺序。</span><button type="button" class="btn btn-secondary btn-sm" onclick="el(\'ruleSortMode\').value=\'order\';changeSortMode(\'order\')">切回匹配顺序</button>';
      orderNotice.hidden = false;
    } else if (tab === 'rule' && isFiltered) {
      orderNotice.className = 'rule-notice-bar info';
      orderNotice.innerHTML = '<span>当前筛选显示 <b>' + matches.length + ' / ' + list.length + '</b> 条规则：拖拽或上下移动将在筛选命中的槽位之间调整顺序，未命中规则的相对位置保持不变；精确调整全局行号请点「移动」。</span>';
      orderNotice.hidden = false;
    } else {
      orderNotice.hidden = true;
    }
  }
  if (el('policyType')) {
    el('policyType').innerHTML = '<option value="">全部分类</option>' + options([...types, ...(tab === 'rule' ? ['异常', '重复规则'] : [])], category || undefined);
  }
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  page = Math.max(0, Math.min(page, pages - 1));
  const start = page * pageSize;
  if (el('policySummary')) el('policySummary').textContent = matches.length + ' 条 · ' + (page + 1) + ' / ' + pages + ' 页';
  if (el('policyPrev')) el('policyPrev').disabled = !page;
  if (el('policyNext')) el('policyNext').disabled = page + 1 === pages;
  const root = el('policyRows'), scroll = el('policyScroll');
  const top = scroll ? scroll.scrollTop : 0, left = scroll ? scroll.scrollLeft : 0;
  const emptyAction = !list.length && tab === 'rule' && !errors[tab]
    ? '<tr><td colspan="5" style="text-align:center;padding:32px 12px;">暂无分流规则 · <button type="button" class="btn btn-primary btn-sm" onclick="openRuleDrawer(-1)">＋ 新建第一条规则</button> <button type="button" class="btn btn-secondary btn-sm" onclick="togglePasteBox()">粘贴批量导入</button></td></tr>'
    : '<tr><td colspan="5" style="text-align:center;padding:28px 12px;">' + escapeText(errors[tab] || (isFiltered ? '没有符合筛选条件的规则' : '暂无记录，点击新增开始编辑')) + (isFiltered ? ' <button type="button" class="btn btn-secondary btn-sm" onclick="resetRuleFilters()">清空筛选</button>' : '') + '</td></tr>';
  if (root) {
    root.innerHTML = matches.slice(start, start + pageSize).map((i, j) => policyRow(list[i], i, start + j, warnings[i], catalog, {
      isFiltered,
      afterMatch: afterMatch.has(i),
      hasError: hasErrors[i],
      providerRefs
    })).join('') || emptyAction;
  }
  if (scroll) { scroll.scrollTop = top; scroll.scrollLeft = left; }
  selectionState();
  renderGroupManager(catalog);
}
function renderGroupManager(catalog) {
  const container = el('groupManagerRows');
  if (!container) return;
  if (el('groupManagerCount')) el('groupManagerCount').textContent = groupPolicies.length;
  if (!groupPolicies.length) {
    container.innerHTML = '<div class="empty-box"><div class="empty-icon">' + iconSVG('brand', 22) + '</div><h4>暂无代理组</h4><p>点击右上角「新增代理组」创建策略组</p></div>';
    return;
  }
  const cat = catalog || sourceCatalog();
  container.innerHTML = groupPolicies.map((g, idx) => {
    const open = expanded.has(g);
    const usedCount = cat.filter(s => s.ids.every(id => !g.excluded.includes(id))).length;
    return '<div class="group-row-item">' +
      '<div class="group-row-head">' +
        '<span class="pill pill-neutral tabular">#' + (idx + 1) + '</span>' +
        '<input type="text" maxlength="64" aria-label="代理组名称" value="' + escapeText(g.name) + '" onchange="renameGroupDirect(' + idx + ', this)" onkeydown="if(event.key===\'Enter\')this.blur()">' +
        '<select aria-label="代理组类型" onchange="changeGroupTypeDirect(' + idx + ', this.value)">' + options(['select', 'url-test', 'fallback', 'load-balance'], g.type) + '</select>' +
        '<span class="group-row-stats">引用 ' + g.linkedGroups.length + ' 组 · 来源 ' + usedCount + '/' + cat.length + '</span>' +
        '<div class="group-row-actions">' +
          '<button type="button" class="btn btn-secondary btn-icon" aria-label="上移" title="上移" onclick="moveGroupDirect(' + idx + ',' + (idx - 1) + ')" ' + (idx ? '' : 'disabled') + '>' + iconSVG('arrowUp', 14) + '</button>' +
          '<button type="button" class="btn btn-secondary btn-icon" aria-label="下移" title="下移" onclick="moveGroupDirect(' + idx + ',' + (idx + 1) + ')" ' + (idx + 1 < groupPolicies.length ? '' : 'disabled') + '>' + iconSVG('arrowDown', 14) + '</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" aria-expanded="' + open + '" onclick="toggleGroupExpandDirect(' + idx + ')">' + (open ? '收起详情' : '配置成员') + '</button>' +
          '<button type="button" class="btn btn-danger btn-sm" onclick="deleteGroupDirect(' + idx + ')">删除</button>' +
        '</div>' +
      '</div>' +
      (open ? groupDetail(g, idx, cat) : '') +
    '</div>';
  }).join('');
}
function insertGroupDirect() {
  const prevTab = tab;
  tab = 'group';
  insertPolicy();
  tab = prevTab;
  renderPolicies();
}
function renameGroupDirect(idx, input) {
  const prevTab = tab;
  tab = 'group';
  renamePolicy(idx, input);
  tab = prevTab;
  renderPolicies();
}
function changeGroupTypeDirect(idx, val) {
  checkpoint();
  groupPolicies[idx].type = val;
  commitPolicy('group');
  renderPolicies();
}
function moveGroupDirect(from, to) {
  if (to < 0 || to >= groupPolicies.length || from === to) return;
  checkpoint();
  const moved = groupPolicies.splice(from, 1)[0];
  groupPolicies.splice(to, 0, moved);
  commitPolicy('group');
  renderPolicies();
}
function toggleGroupExpandDirect(idx) {
  const g = groupPolicies[idx];
  if (!g) return;
  if (expanded.has(g)) expanded.delete(g); else expanded.add(g);
  renderGroupManager();
}
function deleteGroupDirect(idx) {
  const prevTab = tab;
  tab = 'group';
  deleteRows(idx);
  tab = prevTab;
  renderPolicies();
}

// Rule Editor Drawer Controllers
function populateRuleDrawerOptions() {
  const typeSel = el('rdType');
  if (!typeSel) return;
  const groups = {
    domain: '域名匹配',
    ruleset: '规则集与 Geo',
    ip: 'IP 与 ASN',
    process: '进程匹配',
    port: '端口与协议',
    fallback: '兜底规则'
  };
  let html = '';
  for (const [cat, title] of Object.entries(groups)) {
    const specs = RULE_TYPE_SPECS.filter(s => s.category === cat);
    if (!specs.length) continue;
    html += '<optgroup label="' + title + '">' + specs.map(s => '<option value="' + s.type + '">' + s.type + ' · ' + s.label + '</option>').join('') + '</optgroup>';
  }
  typeSel.innerHTML = html;
}
function openRuleDrawer(index = -1) {
  if (errors.rule) return toast(errors.rule, true);
  populateRuleDrawerOptions();
  ruleDrawerIndex = index;
  ruleDrawerDirty = false;
  if (el('ruleDrawerDirtyGuard')) el('ruleDrawerDirtyGuard').hidden = true;
  const isEdit = index >= 0 && rulePolicies[index] && rulePolicies[index].mode !== 'comment';
  const row = isEdit ? rulePolicies[index] : {
    type: 'DOMAIN-SUFFIX',
    value: '',
    target: groupPolicies[0]?.name || 'DIRECT',
    noResolve: false,
    enabled: true,
    note: '',
    clients: ['mihomo', 'clash']
  };
  if (el('ruleDrawerTitle')) el('ruleDrawerTitle').textContent = isEdit ? '编辑规则 #' + (index + 1) : '新建分流规则';
  if (el('rulePresetStrip')) el('rulePresetStrip').hidden = isEdit;
  if (el('rdPositionWrap')) el('rdPositionWrap').hidden = isEdit;
  if (el('rdSaveAndNextBtn')) el('rdSaveAndNextBtn').hidden = isEdit;
  el('rdType').value = row.type || 'DOMAIN-SUFFIX';
  if (!el('rdType').value) {
    el('rdType').innerHTML += '<option value="' + escapeText(row.type) + '">' + escapeText(row.type) + '</option>';
    el('rdType').value = row.type;
  }
  el('rdValue').value = row.value || '';
  el('rdTarget').value = row.target || (groupPolicies[0]?.name || 'DIRECT');
  el('rdNote').value = row.note !== undefined ? row.note : parseRuleCommentMeta(row.comment).note;
  el('rdEnabled').checked = row.enabled !== false;
  el('rdNoResolve').checked = !!row.noResolve;
  const clients = Array.isArray(row.clients) && row.clients.length ? row.clients : ['mihomo', 'clash'];
  el('rdClientMihomo').checked = clients.includes('mihomo');
  el('rdClientClash').checked = clients.includes('clash');
  if (el('rdPosition')) el('rdPosition').value = 'before-match';
  renderQuickTargetChips();
  onRuleDrawerTypeChange(false);
  ruleDrawerDirty = false;
  el('ruleEditorModal')?.classList?.add('open');
  setTimeout(() => (row.type === 'MATCH' ? el('rdTarget') : el('rdValue'))?.focus?.(), 60);
}
function renderQuickTargetChips() {
  const wrap = el('rdQuickTargets');
  if (!wrap) return;
  const list = ['DIRECT', 'REJECT', 'REJECT-DROP', ...groupPolicies.slice(0, 5).map(g => g.name)];
  wrap.innerHTML = [...new Set(list)].map(t => '<button type="button" class="preset-btn" onclick="el(\'rdTarget\').value=this.textContent;onRuleDrawerFieldChange()">' + escapeText(t) + '</button>').join('');
}
function applyRulePreset(type, value, target, noResolve = false) {
  el('rdType').value = type;
  el('rdValue').value = value;
  el('rdTarget').value = target === 'Proxy' && groupPolicies[0] ? groupPolicies[0].name : target;
  el('rdNoResolve').checked = !!noResolve;
  onRuleDrawerTypeChange(true);
  if (!value) el('rdValue')?.focus?.();
}
function openNewProvider() {
  closeChoices();
  el('newProviderForm').reset();
  const name = el('rdValue').value.trim();
  el('rpName').value = ruleProviderPolicies.some(row => row.name === name) ? '' : name;
  el('rpError').hidden = true;
  el('newProviderDialog').showModal();
  setTimeout(function () { el('rpName')?.focus?.(); }, 40);
}
function createRuleProvider() {
  const name = el('rpName').value.trim();
  const url = el('rpUrl').value.trim();
  const behavior = el('rpBehavior').value;
  const format = el('rpFormat').value;
  const fail = message => {
    el('rpError').textContent = message;
    el('rpError').hidden = false;
  };
  if (errors.provider) return fail(errors.provider);
  if (!name || /[,/\\:*?"<>|#]/.test(name) || name === '__proto__') return fail('请输入有效的规则集名称，不能包含逗号、# 或文件路径特殊字符');
  if (ruleProviderPolicies.some(row => row.name === name)) return fail('规则集名称已存在：' + name);
  if (!/^https?:\/\/[^\s/]+(?:\/\S*)?$/i.test(url)) return fail('请填写有效的 HTTP(S) 规则集地址');
  if (format === 'mrs' && behavior === 'classical') return fail('mrs 格式请选择 domain 或 ipcidr 行为');
  const path = './ruleset/' + name + '.' + (format === 'text' ? 'txt' : format);
  checkpoint();
  ruleProviderPolicies.push({ name, fields: { type: 'http', behavior, format, url, path, interval: 86400 } });
  commitPolicy('provider');
  el('rdValue').value = name;
  onRuleDrawerTypeChange();
  el('newProviderDialog').close();
}
function onRuleDrawerTypeChange(markModified = true) {
  const type = el('rdType').value;
  el('rdNewProvider').hidden = type !== 'RULE-SET';
  const spec = RULE_TYPE_SPECS.find(s => s.type === type) || { label: type, valueLabel: '匹配内容', placeholder: '', needsValue: type !== 'MATCH', supportsNoResolve: false, hint: '' };
  if (el('rdTypeHint')) el('rdTypeHint').textContent = spec.hint || '';
  if (el('rdValueWrap')) el('rdValueWrap').hidden = !spec.needsValue;
  if (el('rdValueLabel')) el('rdValueLabel').textContent = (spec.valueLabel || '匹配内容') + (spec.needsValue ? ' *' : '');
  if (el('rdValue')) el('rdValue').placeholder = spec.placeholder || '';
  if (type === 'RULE-SET') el('rdValue').dataset.choices = 'ruleProviderOptions';
  else delete el('rdValue').dataset.choices;
  if (!spec.needsValue) el('rdValue').value = '';
  if (el('rdNoResolveWrap')) el('rdNoResolveWrap').hidden = !spec.supportsNoResolve;
  if (!spec.supportsNoResolve) el('rdNoResolve').checked = false;
  const hintsWrap = el('rdValueHints');
  if (hintsWrap) {
    let hints = [];
    if (type === 'RULE-SET') {
      hintsWrap.textContent = ruleProviderPolicies.length ? '点击展开全部规则集，输入关键词筛选' : '暂无规则集，点击「新建规则集」添加';
    } else if (type === 'GEOIP') hints = ['CN', 'LAN', 'PRIVATE'];
    else if (type === 'GEOSITE') hints = ['cn', 'geolocation-!cn', 'category-ads-all'];
    else if (type === 'NETWORK') hints = ['tcp', 'udp'];
    if (type !== 'RULE-SET') hintsWrap.innerHTML = hints.map(h => '<button type="button" class="preset-btn" onclick="el(\'rdValue\').value=this.textContent;onRuleDrawerFieldChange()">' + escapeText(h) + '</button>').join('');
  }
  onRuleDrawerFieldChange(markModified);
}
function draftRuleFromDrawer() {
  const clients = [];
  if (el('rdClientMihomo').checked) clients.push('mihomo');
  if (el('rdClientClash').checked) clients.push('clash');
  const type = el('rdType').value.trim().toUpperCase();
  return {
    mode: 'form',
    type,
    value: type === 'MATCH' ? '' : el('rdValue').value.trim(),
    target: el('rdTarget').value.trim(),
    noResolve: type === 'MATCH' ? false : el('rdNoResolve').checked,
    enabled: el('rdEnabled').checked,
    note: el('rdNote').value.trim(),
    clients: clients.length ? clients : ['mihomo', 'clash']
  };
}
function onRuleDrawerFieldChange(markModified = true) {
  if (markModified) ruleDrawerDirty = true;
  const draft = draftRuleFromDrawer();
  const cmt = buildRuleComment(draft);
  const line = serializeRuleClient(draft);
  const quoted = quoteRuleLine(line);
  if (el('rdYamlPreview')) el('rdYamlPreview').textContent = (draft.enabled ? '  - ' : '  # [disabled] ') + quoted + cmt;
  const valIssues = [];
  if (/@clients=/i.test(draft.note)) valIssues.push({ level: 'error', message: '请通过客户端选项设置适用范围，备注不能包含 @clients=' });
  if (draft.type !== 'MATCH' && !draft.value) valIssues.push({ level: 'error', message: '请填写匹配内容' });
  if (!draft.target || draft.target.includes(',')) valIssues.push({ level: 'error', message: '请填写有效的目标策略（不能包含逗号）' });
  const targets = new Set([...builtins, ...groupPolicies.map(g => g.name), ...policyNodes()]);
  if (draft.target && !targets.has(draft.target)) valIssues.push({ level: 'error', message: '目标策略不存在：' + draft.target });
  const providers = new Set(ruleProviderPolicies.map(r => r.name));
  if (draft.type === 'RULE-SET' && draft.value && !providers.has(draft.value)) valIssues.push({ level: 'error', message: '引用的 Rule Provider 不存在：' + draft.value });
  valIssues.push(...validateRuleFormat(draft));
  if (!el('rdClientMihomo').checked && !el('rdClientClash').checked) valIssues.push({ level: 'error', message: '请至少选择一个适用客户端' });
  const key = ruleIdentity(draft);
  const dupAt = rulePolicies.findIndex((r, idx) => idx !== ruleDrawerIndex && r.mode !== 'comment' && ruleIdentity(r) === key);
  if (dupAt >= 0) valIssues.push({ level: 'warn', message: '第 ' + (dupAt + 1) + ' 行已存在完全相同的规则' });
  if (draft.type === 'MATCH') {
    const otherMatch = conflictingMatch(rulePolicies, draft, ruleDrawerIndex);
    if (otherMatch >= 0) valIssues.push({ level: 'error', message: '第 ' + (otherMatch + 1) + ' 行已有相同客户端的 MATCH 规则' });
  }
  const valBox = el('rdValidationBox');
  if (valBox) {
    if (valIssues.length) {
      const hasErr = valIssues.some(x => x.level === 'error');
      valBox.className = 'rule-notice-bar ' + (hasErr ? 'error' : 'warn');
      valBox.innerHTML = '<div>' + valIssues.map(x => '• ' + escapeText(x.message)).join('<br>') + '</div>';
      valBox.hidden = false;
    } else {
      valBox.hidden = true;
    }
  }
  const compatBox = el('rdCompatBox');
  if (compatBox) {
    const compatReasons = draft.clients.includes('clash') ? ruleCompatibilityIssues(draft, providerMapFromPolicies(), 'clash') : [];
    if (compatReasons.length) {
      compatBox.innerHTML = '<div><b>多客户端兼容提醒：</b>' + escapeText(compatReasons.join('；')) + '</div>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="el(\'rdClientClash\').checked=false;el(\'rdClientMihomo\').checked=true;onRuleDrawerFieldChange()">仅勾选兼容客户端 (Mihomo)</button>';
      compatBox.hidden = false;
    } else {
      compatBox.hidden = true;
    }
  }
  return valIssues;
}
function saveRuleDrawer(addAnother = false) {
  const issues = onRuleDrawerFieldChange(false);
  const firstError = issues.find(x => x.level === 'error');
  if (firstError) return toast(firstError.message, true);
  const draft = draftRuleFromDrawer();
  draft.comment = buildRuleComment(draft);
  checkpoint();
  if (ruleDrawerIndex >= 0 && rulePolicies[ruleDrawerIndex]) {
    const rowNumber = ruleDrawerIndex + 1;
    Object.assign(rulePolicies[ruleDrawerIndex], draft);
    commitPolicy();
    ruleDrawerDirty = false;
    closeModal();
    toast('已更新第 ' + rowNumber + ' 行规则');
    return;
  }
  const pos = el('rdPosition')?.value || 'before-match';
  let insertAt = insertionIndex();
  if (draft.type === 'MATCH' || pos === 'bottom') insertAt = rulePolicies.length;
  else if (pos === 'top') insertAt = 0;
  rulePolicies.splice(insertAt, 0, draft);
  commitPolicy();
  ruleDrawerDirty = false;
  if (addAnother) {
    el('ruleDrawerDirtyGuard').hidden = true;
    el('rdValue').value = '';
    el('rdNote').value = '';
    onRuleDrawerFieldChange(false);
    el('rdValue')?.focus?.();
    toast('已添加规则（第 ' + (insertAt + 1) + ' 行），可继续添加下一条');
  } else {
    closeModal();
    toast('已添加新规则（第 ' + (insertAt + 1) + ' 行）');
  }
}
function attemptCloseRuleDrawer() {
  if (ruleDrawerDirty && el('ruleDrawerDirtyGuard')) {
    el('ruleDrawerDirtyGuard').hidden = false;
    return;
  }
  forceCloseRuleDrawer();
}
function forceCloseRuleDrawer() {
  ruleDrawerDirty = false;
  if (el('ruleDrawerDirtyGuard')) el('ruleDrawerDirtyGuard').hidden = true;
  closeModal();
}
function openClientSupportModal() {
  el('clientSupportModal')?.classList?.add('open');
}

// Rule Match Tester (Top-to-Bottom Execution Check)
function toggleRuleTester() {
  const bar = el('ruleTesterBar');
  if (!bar) return;
  bar.hidden = !bar.hidden;
  if (!bar.hidden) el('ruleTestInput')?.focus?.();
  else clearRuleMatchTest();
}
function clearRuleMatchTest() {
  ruleTestMatchIndex = -1;
  if (el('ruleTesterResult')) el('ruleTesterResult').textContent = '';
  renderPolicies();
}
function ipv4ToNum(ip) {
  const parts = String(ip).trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}
function matchIPv4CIDR(ip, cidr) {
  const [net, bitsStr] = String(cidr).split('/');
  const ipNum = ipv4ToNum(ip), netNum = ipv4ToNum(net);
  const bits = Number(bitsStr);
  if (ipNum == null || netNum == null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}
function runRuleMatchTest() {
  const input = String(el('ruleTestInput')?.value || '').trim().toLowerCase();
  if (!input) return toast('请输入要测试的域名或 IPv4 地址', true);
  const isIPv4 = ipv4ToNum(input) !== null;
  const skippedExternal = [];
  const client = clientTarget === 'all' ? (el('previewClientSelect').value || 'mihomo') : clientTarget;
  const providers = providerMapFromPolicies();
  let hitIndex = -1;
  for (let i = 0; i < rulePolicies.length; i++) {
    const r = rulePolicies[i];
    if (r.mode === 'comment' || r.enabled === false) continue;
    if (!r.clients.includes(client) || ruleCompatibilityIssues(r, providers, client).length) continue;
    const v = String(r.value || '').trim().toLowerCase();
    if (r.type === 'MATCH') { hitIndex = i; break; }
    if (r.type === 'RULE-SET' || r.type === 'GEOSITE' || r.type === 'GEOIP' || r.type === 'IP-ASN') {
      skippedExternal.push('#' + (i + 1) + ' ' + r.type + '(' + r.value + ')');
      continue;
    }
    if (!isIPv4) {
      if (r.type === 'DOMAIN' && input === v) { hitIndex = i; break; }
      if (r.type === 'DOMAIN-SUFFIX' && (input === v || input.endsWith('.' + v))) { hitIndex = i; break; }
      if (r.type === 'DOMAIN-KEYWORD' && input.includes(v)) { hitIndex = i; break; }
      if (r.type === 'DOMAIN-REGEX') {
        try { if (domainPattern(r.value).test(input)) { hitIndex = i; break; } } catch (_) {}
      }
    } else if (r.type === 'IP-CIDR' && matchIPv4CIDR(input, v)) {
      hitIndex = i; break;
    }
  }
  ruleTestMatchIndex = hitIndex;
  const res = el('ruleTesterResult');
  if (hitIndex >= 0) {
    const hit = rulePolicies[hitIndex];
    if (res) res.innerHTML = '命中第 <b>#' + (hitIndex + 1) + '</b> 行：<code>' + escapeText(serializeRuleClient(hit)) + '</code> → 目标策略 <b>' + escapeText(hit.target) + '</b>' +
      (skippedExternal.length ? ' <span style="color:var(--warning-text)">（注意：此前经过了需要外部数据库的规则：' + escapeText(skippedExternal.slice(0, 4).join('、')) + (skippedExternal.length > 4 ? ' 等' : '') + '）</span>' : '');
    resetRuleFilters();
    page = Math.floor(hitIndex / pageSize);
    renderPolicies();
    el('policyRow' + hitIndex)?.scrollIntoView?.({ block: 'center' });
  } else {
    if (res) res.textContent = '未命中任何本地可评估的规则' + (skippedExternal.length ? '（跳过了外部规则集/Geo 规则：' + skippedExternal.slice(0, 5).join('、') + '）' : '');
    renderPolicies();
  }
}

let editingIndex = -1;
let previewTimer = 0;
let previewRequestId = 0, importRequestId = 0;
let workspaceSaveTimer = 0;
let workspaceSaveInProgress = false;
let workspaceRevision = 0;
let savedWorkspaceRevision = 0;
let activeFilter = 'all';
let selectedIndices = new Set();
let activeQRURL = '';
let activeQRSecret = '';
let groupPolicies = normalizeGroups(initialPreferences.groups);
let ruleProviderPolicies = [], rulePolicies = [];

// Initialize State
if (sourceEditor) sourceEditor.value = initialSources;
if (templateEditor) templateEditor.value = initialTemplate;
if (previewEditor) previewEditor.value = initialConfig;
renderPreviewConfig(initialConfig);
renderConfigError(initialConfigError);
if (ruleProvidersEditor) ruleProvidersEditor.value = initialPreferences.ruleProviders || extractYAMLSection(initialTemplate, 'rule-providers');
if (rulesEditor) rulesEditor.value = initialPreferences.rules || extractYAMLSection(initialTemplate, 'rules');
readEditor('provider'); readEditor('rule');

function highlightYAMLValue(value) {
  const pattern = /("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|https?:\/\/[^\s,\]}]+|\b(?:true|false|null|yes|no)\b|-?(?:\d+\.?\d*|\.\d+))/gi;
  let output = '';
  let last = 0;
  let match;
  while ((match = pattern.exec(value))) {
    output += escapeText(value.slice(last, match.index));
    const token = match[0];
    let cls = 'yaml-string';
    if (/^https?:\/\//i.test(token)) cls = 'yaml-url';
    else if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(token)) cls = 'yaml-number';
    else if (/^(true|false|null|yes|no)$/i.test(token)) cls = 'yaml-bool';
    output += '<span class="' + cls + '">' + escapeText(token) + '</span>';
    last = match.index + token.length;
  }
  return output + escapeText(value.slice(last));
}

function highlightYAMLLine(line) {
  let quote = '';
  let escaped = false;
  let commentAt = -1;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (escaped) { escaped = false; continue; }
    if (quote === '"' && char === '\\') { escaped = true; continue; }
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) { commentAt = index; break; }
  }
  const body = commentAt >= 0 ? line.slice(0, commentAt) : line;
  const comment = commentAt >= 0 ? line.slice(commentAt) : '';
  const keyMatch = body.match(/^(\s*)(-\s+)?([^:\s][^:]*)(:)(.*)$/);
  let output;
  if (keyMatch) {
    output = escapeText(keyMatch[1]);
    if (keyMatch[2]) output += '<span class="yaml-dash">' + escapeText(keyMatch[2]) + '</span>';
    output += '<span class="yaml-key">' + escapeText(keyMatch[3]) + '</span>:';
    output += highlightYAMLValue(keyMatch[5]);
  } else {
    output = highlightYAMLValue(body);
  }
  if (comment) output += '<span class="yaml-comment">' + escapeText(comment) + '</span>';
  return output || ' ';
}

function syncPreviewClientSeg(client) {
  const seg = el('previewClientSeg');
  if (!seg) return;
  const val = client === 'clash' ? 'clash' : 'mihomo';
  if (seg.style) seg.style.setProperty('--seg-index', val === 'clash' ? '1' : '0');
  document.querySelectorAll?.('[data-preview-client]').forEach(function (btn) {
    const active = btn.dataset?.previewClient === val;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });
}

function selectPreviewClient(client) {
  if (el('previewClientSelect')) el('previewClientSelect').value = client;
  syncPreviewClientSeg(client);
  refreshPreview();
}

function setPreviewLoading(loading) {
  if (el('previewSkeleton')) el('previewSkeleton').hidden = !loading;
  if (previewCode) previewCode.hidden = !!loading;
}

function renderPreviewConfig(value) {
  const text = String(value || '');
  if (!text && el('previewWarningsBanner')) el('previewWarningsBanner').hidden = true;
  if (previewEditor) previewEditor.value = text;
  if (previewCode) previewCode.innerHTML = text.split(NL).map(highlightYAMLLine).join(NL);
  if (el('previewLineCount')) el('previewLineCount').textContent = text ? (text.split(NL).length + ' 行') : '0 行';
}

function renderConfigError(message) {
  const banner = el('configErrorBanner');
  if (banner) {
    banner.hidden = !message;
    banner.textContent = message ? '配置生成失败：' + message : '';
  }
  if (el('previewStatus')) {
    el('previewStatus').textContent = message ? '生成失败: ' + message : '已按当前编辑策略实时生成';
  }
  if (message) renderPreviewConfig('');
}

if (el('useSubscriptions')) el('useSubscriptions').checked = initialPreferences.useSubscriptions;
if (el('useNodes')) el('useNodes').checked = initialPreferences.useNodes;
if (el('providerInterval')) el('providerInterval').value = initialPreferences.providerInterval;
if (el('healthCheck')) el('healthCheck').checked = initialPreferences.healthCheck;
if (el('healthURL')) el('healthURL').value = initialPreferences.healthCheckURL;
if (el('healthInterval')) el('healthInterval').value = initialPreferences.healthCheckInterval;

// Routing
const PAGE_HEADERS = {
  overview: ['仪表盘', '工作区统计与快捷入口'],
  tokens: ['Token 管理', '管理订阅链接、授权来源和启停状态'],
  sources: ['来源库', '管理远程订阅链接、协议节点与完整配置导入'],
  strategy: ['生成策略', '控制代理组、健康检查与基础 YAML 模板'],
  rules: ['规则管理', '可视化分流规则编排、排序与多客户端兼容校验'],
  output: ['实时配置', '查看最终生成的 Mihomo / Clash YAML 配置']
};

function go(pageName) { location.hash = pageName; }
function route() {
  const hash = (location.hash || '#overview').slice(1);
  const pageName = ['overview', 'tokens', 'sources', 'strategy', 'rules', 'output'].includes(hash) ? hash : 'overview';
  document.querySelectorAll('.view-page').forEach(function (p) { p.classList.toggle('active', p.dataset.page === pageName); });
  document.querySelectorAll('.nav-tab').forEach(function (t) { t.classList.toggle('active', t.dataset.page === pageName); });
  const meta = PAGE_HEADERS[pageName];
  if (meta) {
    if (el('pageHeaderTitle')) el('pageHeaderTitle').textContent = meta[0];
    if (el('pageHeaderSub')) el('pageHeaderSub').textContent = meta[1];
  }
  if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') window.scrollTo(0, 0);
  if (pageName === 'tokens') el('tokenReload').click();
  if (pageName === 'output') refreshPreview(true);
}
if (typeof addEventListener === 'function') addEventListener('hashchange', route);

// Copy
function copyText(value, btn) {
  const originalHTML = btn ? btn.innerHTML : '';
  const performCopy = function () {
    if (btn) {
      btn.innerHTML = iconSVG('check', 14) + ' <span>已复制</span>';
      setTimeout(function () { btn.innerHTML = originalHTML; }, 1800);
    }
    toast('已复制到剪贴板');
  };
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value).then(performCopy).catch(function () { fallbackCopy(value, performCopy); });
  } else {
    fallbackCopy(value, performCopy);
  }
}
function fallbackCopy(value, callback) {
  const area = document.createElement('textarea');
  area.value = value;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  document.execCommand('copy');
  area.remove();
  if (callback) callback();
  else toast('已复制到剪贴板');
}

// Client Links & Local QR
function importClashVerge(url) {
  const vergeURL = 'clash://install-config?url=' + encodeURIComponent(url) + '&name=' + encodeURIComponent(subName || 'Mihomo Hub');
  if (typeof window !== 'undefined' && window.location) window.location.href = vergeURL;
  toast('已尝试唤起 Clash Verge 导入配置', 'info');
}
function downloadYAML() {
  const text = previewEditor.value;
  if (!text.trim()) return toast('当前没有有效配置，请先修复配置错误', true);
  const blob = new Blob([text], { type: 'application/yaml;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (subName || 'clash-config') + '.yaml';
  a.click();
  URL.revokeObjectURL(a.href);
  toast('已启动配置文件下载');
}
function openQRModal(url, meta) {
  activeQRSecret = meta && meta.secret ? meta.secret : '';
  activeQRURL = url;
  if (el('qrContainer')) el('qrContainer').innerHTML = renderQRCodeSVG(url);
  if (el('qrUrlPreview')) el('qrUrlPreview').textContent = url;
  if (el('qrOneTimeWarn')) el('qrOneTimeWarn').hidden = !activeQRSecret;
  if (el('qrClientSeg')) {
    el('qrClientSeg').hidden = !activeQRSecret;
    syncQRClientSeg(url.includes('client=clash') ? 'clash' : 'mihomo');
  }
  if (el('qrTokenBadge')) {
    const name = meta && meta.tokenName ? String(meta.tokenName) : '';
    el('qrTokenBadge').textContent = name;
    el('qrTokenBadge').hidden = !name;
  }
  el('qrModal')?.classList?.add('open');
}

function syncQRClientSeg(client) {
  const seg = el('qrClientSeg');
  if (!seg) return;
  const val = client === 'clash' ? 'clash' : 'mihomo';
  if (seg.style) seg.style.setProperty('--seg-index', val === 'clash' ? '1' : '0');
  document.querySelectorAll?.('[data-qr-client]').forEach(function (btn) {
    const active = btn.dataset?.qrClient === val;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });
}

function switchQRClient(client) {
  if (!activeQRSecret) return;
  const val = client === 'clash' ? 'clash' : 'mihomo';
  const base = activeQRURL ? new URL(activeQRURL) : new URL('/sub', location.href);
  base.searchParams.set('token', activeQRSecret);
  base.searchParams.set('client', val);
  const url = base.toString();
  activeQRURL = url;
  syncQRClientSeg(val);
  if (el('qrContainer')) el('qrContainer').innerHTML = renderQRCodeSVG(url);
  if (el('qrUrlPreview')) el('qrUrlPreview').textContent = url;
}

// Parsing & Models
function lines() {
  return sourceEditor.value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
}
function nodeLike(value) {
  return /^(vless|vmess|trojan|ss|ssr|socks5?|hysteria2?|hy2|tuic|anytls|wg|wireguard):\/\//i.test(value) || value[0] === '{' || value[0] === '[';
}

function proxyNodesFromObjectClient(value) {
  const list = Array.isArray(value) ? value : Array.isArray(value?.proxies) ? value.proxies : [value];
  return list.filter(function (node) {
    return node && typeof node === 'object' && !Array.isArray(node) && node.type &&
      (node.server || node.type === 'direct' || node.type === 'tailscale');
  });
}

function parseProxyYAMLClient(value) {
  const inputLines = String(value || '').replace(/\r\n/g, '\n').split('\n');
  let header = -1;
  let headerIndent = 0;
  let inlineValue = '';
  for (let index = 0; index < inputLines.length; index++) {
    const match = inputLines[index].match(/^(\s*)proxies\s*:\s*(.*?)\s*$/);
    if (match) { header = index; headerIndent = match[1].replace(/\t/g, '  ').length; inlineValue = stripYAMLComment(match[2]).trim(); break; }
  }
  let start = header + 1;
  let end = inputLines.length;
  let found = header >= 0;
  if (found) {
    for (let index = start; index < inputLines.length; index++) {
      if (!stripYAMLComment(inputLines[index]).trim()) continue;
      const indent = (inputLines[index].replace(/\t/g, '  ').match(/^ */) || [''])[0].length;
      if (indent < headerIndent || (indent === headerIndent && !/^\s*-(?:\s|$)/.test(inputLines[index]))) { end = index; break; }
    }
  } else {
    const first = inputLines.findIndex(function (line) { return stripYAMLComment(line).trim(); });
    if (first < 0 || !/^\s*-(?:\s|$)/.test(inputLines[first])) return { found: false, nodes: [], consumed: new Set(), error: '' };
    start = first;
    found = true;
  }
  const consumed = new Set();
  for (let index = header >= 0 ? header : start; index < end; index++) consumed.add(index);
  try {
    let parsed;
    if (inlineValue) parsed = parseYAMLScalar(inlineValue);
    else {
      const entries = yamlEntries(inputLines, start, end);
      if (!entries.length) return { found: found, nodes: [], consumed: consumed, error: '' };
      const state = { index: 0 };
      parsed = parseYAMLBlock(entries, state, entries[0].indent);
      if (state.index !== entries.length) throw new Error('节点列表未能完整解析');
    }
    const nodes = proxyNodesFromObjectClient(parsed);
    if (!nodes.length && found) return { found: true, nodes: [], consumed: consumed, error: '检测到 proxies YAML，但没有解析出有效节点' };
    return { found: found, nodes: nodes, consumed: consumed, error: '' };
  } catch (error) {
    return { found: found, nodes: [], consumed: consumed, error: 'proxies YAML 解析失败：' + (error.message || '格式无效') };
  }
}

function analyzeSmartImport(value) {
  const text = String(value || '');
  const trimmed = text.trim();
  const result = { items: [], subscriptions: 0, nodes: 0, yamlNodes: 0, invalid: 0, error: '' };
  if (!trimmed) return result;
  if (trimmed[0] === '{' || trimmed[0] === '[') {
    try {
      const parsed = JSON.parse(trimmed);
      const nodes = proxyNodesFromObjectClient(parsed);
      if (nodes.length) {
        result.items.push(JSON.stringify(parsed));
        result.nodes = nodes.length;
        return result;
      }
    } catch (_) {}
  }
  const yaml = parseProxyYAMLClient(text);
  if (yaml.error) result.error = yaml.error;
  yaml.nodes.forEach(function (node) { result.items.push(JSON.stringify(node)); });
  result.nodes += yaml.nodes.length;
  result.yamlNodes = yaml.nodes.length;
  const inputLines = text.replace(/\r\n/g, '\n').split('\n');
  inputLines.forEach(function (raw, index) {
    if (yaml.consumed.has(index)) return;
    const item = raw.trim();
    if (!item || item[0] === '#') return;
    if (/^https?:\/\//i.test(item)) { result.items.push(item); result.subscriptions++; return; }
    if (/^(vless|vmess|trojan|ss|ssr|socks5?|hysteria2?|hy2|tuic|anytls|wg|wireguard):\/\//i.test(item)) { result.items.push(item); result.nodes++; return; }
    if (item[0] === '{' || item[0] === '[') {
      try {
        const parsed = JSON.parse(item);
        const nodes = proxyNodesFromObjectClient(parsed);
        if (nodes.length) { result.items.push(JSON.stringify(parsed)); result.nodes += nodes.length; return; }
      } catch (_) {}
    }
    if (yaml.found && (/^[A-Za-z_][\w.-]*\s*:/.test(item) || /^-\s/.test(item) || /^\s/.test(raw))) return;
    result.invalid++;
  });
  result.items = Array.from(new Set(result.items));
  return result;
}

function getName(value) {
  if (/^https?:\/\//i.test(value)) {
    const i = value.indexOf('#');
    if (i >= 0) {
      try { return decodeURIComponent(value.slice(i + 1)) || '未命名订阅'; } catch (e) { return value.slice(i + 1); }
    }
    try { return new URL(value).hostname; } catch (e) { return '未命名订阅'; }
  }
  if (value[0] === '{' || value[0] === '[') {
    try {
      const data = JSON.parse(value);
      const list = Array.isArray(data) ? data : (data.proxies || [data]);
      return (list[0] && list[0].name) || 'JSON 节点';
    } catch (e) { return 'JSON 节点'; }
  }
  const hash = value.indexOf('#');
  if (hash >= 0) {
    try { return decodeURIComponent(value.slice(hash + 1)) || '未命名节点'; } catch (e) {}
  }
  try {
    const u = new URL(value);
    return value.split('://')[0].toUpperCase() + ' · ' + u.hostname + ':' + (u.port || '443');
  } catch (e) { return '未命名节点'; }
}
function details(value) {
  if (/^https?:\/\//i.test(value)) return { type: 'SUB', tagClass: 'tag-sub', kind: '远程订阅', name: getName(value) };
  if (value[0] === '{' || value[0] === '[') return { type: 'JSON', tagClass: 'tag-json', kind: '节点配置', name: getName(value) };
  const rawType = (value.split('://')[0] || 'NODE').toUpperCase();
  const displayType = rawType === 'HYSTERIA2' ? 'HY2' : rawType === 'HYSTERIA' ? 'HY' : rawType === 'WIREGUARD' ? 'WG' : rawType.slice(0, 7);
  let tagClass = 'tag-sub';
  if (rawType === 'VLESS') tagClass = 'tag-vless';
  else if (rawType === 'VMESS') tagClass = 'tag-vmess';
  else if (rawType === 'TROJAN') tagClass = 'tag-trojan';
  else if (rawType.indexOf('SS') === 0) tagClass = 'tag-ss';
  else if (rawType.indexOf('HY') === 0) tagClass = 'tag-hy2';
  else if (rawType === 'TUIC') tagClass = 'tag-tuic';
  return { type: displayType, tagClass: tagClass, kind: '单节点', name: getName(value) };
}
function sourceIds(value) {
  if (/^https?:\/\//i.test(value)) return [subscriptionSource(value).sourceId];
  if (value[0] === '{' || value[0] === '[') {
    try {
      const data = JSON.parse(value);
      const list = Array.isArray(data) ? data : (data && Array.isArray(data.proxies) ? data.proxies : [data]);
      return list.map(function (_, index) { return 'node-' + hashCode(value + ':' + index); });
    } catch (e) { return ['node-' + hashCode(value)]; }
  }
  return ['node-' + hashCode(value)];
}
function sourceCatalog() {
  return lines().map(function (value, index) {
    const info = details(value);
    return {
      index: index,
      value: value,
      ids: sourceIds(value),
      name: info.name,
      type: info.type,
      tagClass: info.tagClass,
      kind: info.kind
    };
  });
}

// Protocol Filtering
function setProtocolFilter(filter, btn) {
  activeFilter = filter;
  document.querySelectorAll('.filter-pill').forEach(function (node) { node.classList.remove('active'); });
  if (btn) btn.classList.add('active');
  renderSources();
}

function matchesFilter(item, query) {
  if (query) {
    const text = (item.name + ' ' + item.type + ' ' + item.value).toLowerCase();
    if (text.indexOf(query) === -1) return false;
  }
  if (activeFilter === 'all') return true;
  if (activeFilter === 'sub') return item.type === 'SUB';
  if (activeFilter === 'vless') return item.type === 'VLESS';
  if (activeFilter === 'vmess') return item.type === 'VMESS';
  if (activeFilter === 'trojan') return item.type === 'TROJAN';
  if (activeFilter === 'ss') return item.type.indexOf('SS') === 0;
  if (activeFilter === 'hy') return item.type.indexOf('HY') === 0 || item.type === 'TUIC';
  if (activeFilter === 'json') return item.type === 'JSON';
  return true;
}

// Render Sources List
function renderSources() {
  const all = sourceCatalog();
  const query = (el('sourceSearch')?.value || '').trim().toLowerCase();
  if (el('sourceSearchClear')) el('sourceSearchClear').hidden = !query;
  const filtered = all.filter(function (item) { return matchesFilter(item, query); });
  const list = el('sourceList');

  let subs = 0, vless = 0, vmess = 0, trojan = 0, ss = 0, hy = 0, json = 0;
  all.forEach(function (item) {
    if (item.type === 'SUB') subs++;
    else if (item.type === 'VLESS') vless++;
    else if (item.type === 'VMESS') vmess++;
    else if (item.type === 'TROJAN') trojan++;
    else if (item.type.indexOf('SS') === 0) ss++;
    else if (item.type.indexOf('HY') === 0 || item.type === 'TUIC') hy++;
    else if (item.type === 'JSON') json++;
  });
  if (el('countAll')) el('countAll').textContent = all.length;
  if (el('countSub')) el('countSub').textContent = subs;
  if (el('countVless')) el('countVless').textContent = vless;
  if (el('countVmess')) el('countVmess').textContent = vmess;
  if (el('countTrojan')) el('countTrojan').textContent = trojan;
  if (el('countSS')) el('countSS').textContent = ss;
  if (el('countHy')) el('countHy').textContent = hy;
  if (el('countJson')) el('countJson').textContent = json;
  if (el('navSourceCount')) el('navSourceCount').textContent = all.length;
  if (el('mobileSourceCount')) el('mobileSourceCount').textContent = all.length;

  updateBatchBar(filtered);

  if (!list) {
    updateMetrics();
    return;
  }

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-box">' +
      '<div class="empty-icon">' + iconSVG('sources', 22) + '</div>' +
      '<h4>' + (all.length ? '没有符合筛选条件的来源' : '来源库暂无数据') + '</h4>' +
      '<p>' + (all.length ? '尝试清空搜索框或切换协议分类筛选' : '点击右上角“智能快速导入”直接粘贴你的订阅或节点') + '</p>' +
      (all.length ? '' : '<button type="button" class="btn btn-primary btn-sm" onclick="openSmartImportModal()">立即导入</button>') +
      '</div>';
    updateMetrics();
    return;
  }

  list.innerHTML = filtered.map(function (item) {
    const isSelected = selectedIndices.has(item.index);
    return '<div class="source-row">' +
      '<input type="checkbox" class="source-check" aria-label="选择来源 ' + escapeText(item.name) + '" ' + (isSelected ? 'checked' : '') + ' onchange="toggleSelectSource(' + item.index + ', this.checked)">' +
      '<div><span class="source-tag ' + item.tagClass + '">' + escapeText(item.type) + '</span></div>' +
      '<div class="source-title-col">' +
        '<b title="' + escapeText(item.name) + '">' + escapeText(item.name) + '</b>' +
        '<small>' + escapeText(item.kind) + '</small>' +
      '</div>' +
      '<div class="source-link-col mono" title="' + escapeText(item.value) + '">' + escapeText(item.value) + '</div>' +
      '<div class="source-actions">' +
        '<button type="button" class="btn btn-ghost btn-icon" title="复制链接" aria-label="复制链接" onclick="copySourceLink(' + item.index + ', this)">' + iconSVG('copy', 14) + '</button>' +
        '<button type="button" class="btn btn-ghost btn-icon" title="编辑" aria-label="编辑" onclick="openEditModal(' + item.index + ')">' + iconSVG('edit', 14) + '</button>' +
        '<button type="button" class="btn btn-danger btn-icon" title="删除" aria-label="删除" onclick="removeSource(' + item.index + ')">' + iconSVG('x', 14) + '</button>' +
      '</div>' +
    '</div>';
  }).join('');

  updateMetrics();
}

function copySourceLink(index, btn) {
  const all = lines();
  if (index >= 0 && index < all.length) copyText(all[index], btn);
}

// Batch Selection Operations
function toggleSelectSource(index, checked) {
  if (checked) selectedIndices.add(index);
  else selectedIndices.delete(index);
  updateBatchBar();
}
function toggleSelectAll(checked) {
  const query = (el('sourceSearch')?.value || '').trim().toLowerCase();
  const filtered = sourceCatalog().filter(function (item) { return matchesFilter(item, query); });
  filtered.forEach(function (item) {
    if (checked) selectedIndices.add(item.index);
    else selectedIndices.delete(item.index);
  });
  renderSources();
}
function clearBatchSelection() {
  selectedIndices.clear();
  renderSources();
}
function updateBatchBar(filtered) {
  const selectAll = el('selectAllCheckbox');
  if (selectAll) {
    if (!filtered) {
      const query = (el('sourceSearch')?.value || '').trim().toLowerCase();
      filtered = sourceCatalog().filter(item => matchesFilter(item, query));
    }
    const count = filtered.filter(item => selectedIndices.has(item.index)).length;
    selectAll.checked = count > 0 && count === filtered.length;
    selectAll.indeterminate = count > 0 && count < filtered.length;
    selectAll.disabled = !filtered.length;
  }
  const bar = el('batchBar');
  const countEl = el('batchSelectedCount');
  if (countEl) countEl.textContent = selectedIndices.size;
  if (bar && bar.classList) {
    if (selectedIndices.size > 0) bar.classList.add('show');
    else bar.classList.remove('show');
  }
}
async function batchDeleteSelected() {
  if (!selectedIndices.size) return;
  const original = sourceEditor.value;
  const selected = new Set(selectedIndices);
  const ok = await openConfirmModal({
    title: '批量删除来源',
    message: '确定要删除选中的 ' + selected.size + ' 项来源记录吗？更改将自动保存。',
    confirmText: '确认删除',
    cancelText: '取消',
    danger: true
  });
  if (!ok) return;
  if (original !== sourceEditor.value || selected.size !== selectedIndices.size || [...selected].some(i => !selectedIndices.has(i))) {
    return toast('来源或选择已变化，请重新确认删除', true);
  }
  const newLines = lines().filter((_, idx) => !selected.has(idx));
  selectedIndices.clear();
  sourceEditor.value = newLines.join(NL);
  renderSources();
  renderPolicies();
  markDirty();
  toast('已批量删除选中来源');
}

// Metrics Update
function updateMetrics() {
  const all = lines();
  let nodes = 0, subs = 0;
  all.forEach(function (x) { if (/^https?:\/\//i.test(x)) subs++; else nodes++; });
  const useSubs = !!el('useSubscriptions')?.checked;
  const useNodes = !!el('useNodes')?.checked;
  const healthOn = !!el('healthCheck')?.checked;

  if (el('metricSubs')) el('metricSubs').textContent = subs;
  if (el('metricNodes')) el('metricNodes').textContent = nodes;
  if (el('metricSubState')) el('metricSubState').textContent = useSubs ? '已启用拉取' : '已暂停输出';
  if (el('metricNodeState')) el('metricNodeState').textContent = useNodes ? '已写入 proxies' : '已暂停输出';
  if (el('metricGroups')) el('metricGroups').textContent = groupPolicies.length;

  const seconds = Number(el('providerInterval')?.value) || 3600;
  if (el('metricInterval')) el('metricInterval').textContent = seconds >= 3600 ? (Math.round(seconds / 3600 * 10) / 10) + 'h' : Math.round(seconds / 60) + 'm';

  if (el('overviewHealthState')) el('overviewHealthState').textContent = healthOn ? '已开启 (' + (Number(el('healthInterval')?.value) || 600) + 's)' : '已关闭';

  el('subscriptionCard')?.classList?.toggle('enabled', useSubs);
  el('nodeCard')?.classList?.toggle('enabled', useNodes);
}

// Generation Strategy
function strategyChanged(input) {
  const useSubs = el('useSubscriptions').checked;
  const useNodes = el('useNodes').checked;
  if (!useSubs && !useNodes) {
    input.checked = true;
    toast('订阅源和节点记录至少需要启用一项', true);
    return;
  }
  updateMetrics();
  markDirty();
  schedulePreview();
}

function preferences() {
  const policyEditors = syncPolicyEditorsFromState();
  return {
    useSubscriptions: el('useSubscriptions').checked,
    useNodes: el('useNodes').checked,
    providerInterval: Number(el('providerInterval').value),
    healthCheck: el('healthCheck').checked,
    healthCheckURL: el('healthURL').value.trim(),
    healthCheckInterval: Number(el('healthInterval').value),
    groups: groupPolicies.map(function (group) {
      return {
        id: group.id,
        name: String(group.name || '').trim(),
        type: group.type,
        includeDirect: group.includeDirect !== false,
        includeReject: group.includeReject === true,
        excluded: Array.isArray(group.excluded) ? group.excluded.slice() : [],
        linkedGroups: Array.isArray(group.linkedGroups) ? group.linkedGroups.slice() : [],
        proxyOrder: Array.isArray(group.proxyOrder) ? group.proxyOrder.slice() : [],
        providerOrder: Array.isArray(group.providerOrder) ? group.providerOrder.slice() : [],
        url: group.url || '',
        interval: Number(group.interval) || 0,
        tolerance: group.tolerance,
        strategy: group.strategy || '',
        lazy: group.lazy
      };
    }),
    ruleProviders: policyEditors.providers,
    rules: policyEditors.rules
  };
}

// Keep template policy blocks in sync without touching source definitions or static fields.
function currentGroupYAML() {
  const parsed = normalizeInput(parseInput(sourceEditor.value));
  return groupYAML(groupPolicies, parsed, proxyProviderNames(parsed), preferences()).trimEnd();
}
function syncTemplatePolicies() {
  if (errors.group) return;
  let groups;
  try { groups = currentGroupYAML(); } catch { return; }
  const { providers, rules } = syncPolicyEditorsFromState();
  const templateLines = templateEditor.value.split(NL);
  const output = [];
  let skip = false;
  for (const line of templateLines) {
    if (/^[A-Za-z_][\w.-]*\s*:/.test(line)) skip = /^(proxy-groups|rules|rule-providers)\s*:/.test(line);
    if (!skip) output.push(line);
  }
  const providerBlock = providers ? 'rule-providers:' + NL + indentYAMLSection(providers, 2) + NL : '';
  templateEditor.value = output.join(NL).trimEnd() + NL + 'proxy-groups:' + NL + groups + NL + providerBlock + 'rules:' + NL + indentYAMLSection(rules, 2) + NL;
}

let templateTimer;
function markDirty(fromTemplate = false) {
  clearTimeout(templateTimer);
  templateTimer = 0;
  if (!fromTemplate && !errors.rule && !errors.provider) {
    templateTimer = setTimeout(() => { templateTimer = 0; syncTemplatePolicies(); }, 150);
  }
  workspaceRevision++;
  previewRequestId++;
  if (previewEditor.value) renderPreviewConfig('');
  if (el('previewStatus')) el('previewStatus').textContent = '正在更新预览…';
  const pill = el('saveState');
  if (pill) {
    pill.className = 'save-pill dirty';
    const label = pill.querySelector('span:last-child');
    if (label) label.textContent = '未保存更改';
  }
  if (typeof renderTokenNotices === 'function') renderTokenNotices();
  updateMetrics();
  schedulePreview();
  queueWorkspaceSave();
}

function queueWorkspaceSave() {
  if (!canWrite) return;
  clearTimeout(workspaceSaveTimer);
  workspaceSaveTimer = setTimeout(function () {
    if (workspaceSaveInProgress) {
      queueWorkspaceSave();
      return;
    }
    saveWorkspace(true);
  }, 1200);
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(function () { refreshPreview(true); }, 450);
}

function workspaceRequestBody(prefs) {
  if (errors.group) throw new Error(errors.group);
  if (templateTimer && !errors.rule && !errors.provider) {
    clearTimeout(templateTimer);
    templateTimer = 0;
    syncTemplatePolicies();
  }
  return {
    type: 'workspace',
    content: sourceEditor.value,
    template: templateEditor.value,
    preferences: prefs || preferences()
  };
}

function filterGroupChips(gIdx, query) {
  groupSourceQueries.set(gIdx, String(query || '').trim().toLowerCase());
  const grid = el('groupChipsGrid' + gIdx);
  if (!grid || !grid.querySelectorAll) return;
  const q = groupSourceQueries.get(gIdx);
  grid.querySelectorAll('.source-chip').forEach(function (chip) {
    const label = (chip.textContent || '').toLowerCase();
    chip.hidden = !!(q && !label.includes(q));
  });
}

function groupDetail(group, gIdx, catalog) {
  const allowedCount = catalog.filter(function (src) {
    return src.ids.every(function (id) { return group.excluded.indexOf(id) === -1; });
  }).length;
  const q = groupSourceQueries.get(gIdx) || '';

  const chips = catalog.length ? catalog.map(function (src, sIdx) {
    const allowed = src.ids.every(function (id) { return group.excluded.indexOf(id) === -1; });
    const matchHide = q && !(src.name + ' ' + src.type).toLowerCase().includes(q) ? ' hidden' : '';
    return '<label class="source-chip ' + (allowed ? 'active' : '') + '"' + matchHide + '>' +
      '<input type="checkbox" ' + (allowed ? 'checked' : '') + ' onchange="toggleGroupSource(' + gIdx + ', ' + sIdx + ', this.checked)">' +
      '<span class="chip-tag">' + escapeText(src.type) + '</span>' +
      '<span title="' + escapeText(src.value) + '">' + escapeText(src.name) + '</span>' +
    '</label>';
  }).join('') : '<div style="color:var(--text-tertiary);font-size:12px;padding:8px 0;">来源库为空，请先在“来源库”中添加内容。</div>';

  return '<div class="group-card">' +
    (function () {
      const refs = groupPolicies.filter(function (other, otherIdx) { return otherIdx !== gIdx; });
      const selectedCount = refs.filter(function (other) { return group.linkedGroups.indexOf(other.id) >= 0 || group.linkedGroups.indexOf(other.name) >= 0; }).length;
      const refOptions = refs.length ? refs.map(function (other) {
        const selected = group.linkedGroups.indexOf(other.id) >= 0 || group.linkedGroups.indexOf(other.name) >= 0;
        return '<label class="group-ref-option ' + (selected ? 'active' : '') + '">' +
          '<input type="checkbox" ' + (selected ? 'checked' : '') + ' onchange="updateLinkedGroups(' + gIdx + ', &quot;' + escapeText(other.id) + '&quot;, this.checked)">' +
          '<span>' + escapeText(other.name) + '</span>' +
        '</label>';
      }).join('') : '<span class="group-ref-empty">暂无其他代理组可引用</span>';
      return '<div class="group-ref-panel">' +
        '<div class="group-ref-panel-head">' +
          '<span class="group-ref-title">引用其他代理组</span>' +
          '<span class="group-ref-count">' + (selectedCount ? '已引用 ' + selectedCount + ' 个' : '未引用') + '</span>' +
        '</div>' +
        '<div class="group-ref-list">' + refOptions + '</div>' +
      '</div>';
    })() +
    (group.type !== 'select' ? (
    '<div class="group-settings">' +
      '<div class="group-settings-row">' +
        '<label class="group-setting-item">' +
          '<span class="group-setting-label">测速 URL</span>' +
          '<input class="group-setting-input group-setting-url" type="text" value="' + escapeText(group.url || '') + '" placeholder="留空使用全局设置" oninput="updateGroupField(' + gIdx + ', \'url\', this.value)">' +
        '</label>' +
        '<label class="group-setting-item">' +
          '<span class="group-setting-label">测速间隔(秒)</span>' +
          '<input class="group-setting-input group-setting-num" type="number" min="60" max="86400" value="' + (group.interval || '') + '" placeholder="全局" oninput="updateGroupField(' + gIdx + ', \'interval\', this.value)">' +
        '</label>' +
        (group.type === 'url-test' ?
        '<label class="group-setting-item">' +
          '<span class="group-setting-label">容差(ms)</span>' +
          '<input class="group-setting-input group-setting-num" type="number" min="0" max="2000" value="' + (group.tolerance == null ? '' : group.tolerance) + '" placeholder="80" oninput="updateGroupField(' + gIdx + ', \'tolerance\', this.value)">' +
        '</label>' : '') +
        (group.type === 'load-balance' ?
        '<label class="group-setting-item">' +
          '<span class="group-setting-label">均衡策略</span>' +
          '<select class="group-setting-input group-setting-select" onchange="updateGroupField(' + gIdx + ', \'strategy\', this.value)">' +
            '<option value="" ' + (!group.strategy ? 'selected' : '') + '>默认 consistent-hashing</option>' +
            '<option value="consistent-hashing" ' + (group.strategy === 'consistent-hashing' ? 'selected' : '') + '>consistent-hashing</option>' +
            '<option value="round-robin" ' + (group.strategy === 'round-robin' ? 'selected' : '') + '>round-robin</option>' +
            '<option value="sticky-sessions" ' + (group.strategy === 'sticky-sessions' ? 'selected' : '') + '>sticky-sessions</option>' +
          '</select>' +
        '</label>' : '') +
        '<label class="group-setting-item group-setting-toggle">' +
          '<span class="ios-switch ios-switch-sm">' +
            '<input type="checkbox" ' + (group.lazy !== false ? 'checked' : '') + ' onchange="updateGroupField(' + gIdx + ', \'lazy\', this.checked)">' +
            '<span class="ios-switch-track"></span>' +
          '</span>' +
          '<span class="group-setting-label">Lazy</span>' +
        '</label>' +
      '</div>' +
    '</div>') : '') +
    '<div class="group-matrix-head">' +
      '<div class="matrix-title">' +
        '<span>允许分配的来源</span>' +
        '<span class="pill pill-accent">' + allowedCount + ' / ' + catalog.length + '</span>' +
      '</div>' +
      '<div class="matrix-actions">' +
        (catalog.length > 6 ? '<input type="search" class="input" style="height:28px;width:140px;font-size:12px;" placeholder="筛选来源…" value="' + escapeText(q) + '" oninput="filterGroupChips(' + gIdx + ', this.value)">' : '') +
        '<label class="direct-checkbox">' +
          '<input type="checkbox" ' + (group.includeDirect ? 'checked' : '') + ' onchange="toggleDirect(' + gIdx + ', this.checked)">' +
          'DIRECT 直连' +
        '</label>' +
        '<label class="reject-checkbox">' +
          '<input type="checkbox" ' + (group.includeReject ? 'checked' : '') + ' onchange="toggleReject(' + gIdx + ', this.checked)">' +
          'REJECT 拒绝' +
        '</label>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \'all\')">全选</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \'sub\')">仅订阅</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \'node\')">仅节点</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \'invert\')">反选</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="setGroupSourcesFilter(' + gIdx + ', \'none\')">清空</button>' +
      '</div>' +
    '</div>' +
    '<div class="source-chips-grid" id="groupChipsGrid' + gIdx + '">' + chips + '</div>' +
    '</div>';
}

function toggleDirect(idx, checked) { checkpoint(); groupPolicies[idx].includeDirect = checked; markDirty(); }
function toggleReject(idx, checked) { checkpoint(); groupPolicies[idx].includeReject = checked; markDirty(); }
function updateLinkedGroups(idx, refId, checked) {
  checkpoint();
  const group = groupPolicies[idx];
  if (!group || !refId) return;
  const previous = group.linkedGroups.slice();
  const refs = new Set(group.linkedGroups);
  if (checked) refs.add(refId);
  else refs.delete(refId);
  group.linkedGroups = Array.from(refs);
  const graph = new Map(groupPolicies.map(g => [g.id, g.linkedGroups]));
  const seen = new Set();
  function loops(id) {
    if (id === group.id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (graph.get(id) || []).some(loops);
  }
  if (checked && loops(refId)) { group.linkedGroups = previous; renderPolicies(); }
  const accepted = group.linkedGroups.indexOf(refId) >= 0;
  if (checked && !accepted) toast('检测到循环引用，已自动忽略这条引用', true);
  if (previous.join(',') !== group.linkedGroups.join(',')) renderPolicies();
  markDirty();
}
function updateGroupField(idx, field, val) {
  checkpoint();
  const group = groupPolicies[idx];
  if (!group) return;
  if (field === 'url') group.url = val;
  else if (field === 'interval') group.interval = val ? Number(val) : 0;
  else if (field === 'tolerance') group.tolerance = val === '' ? null : Number(val);
  else if (field === 'strategy') group.strategy = val;
  else if (field === 'lazy') group.lazy = !!val;
  markDirty();
}
function toggleGroupSource(gIdx, sIdx, checked) {
  checkpoint();
  const source = sourceCatalog()[sIdx];
  const group = groupPolicies[gIdx];
  if (!source || !group) return;
  const ids = new Set(group.excluded);
  source.ids.forEach(function (id) { if (checked) ids.delete(id); else ids.add(id); });
  group.excluded = Array.from(ids);
  renderPolicies();
  markDirty();
}
function setGroupSourcesFilter(idx, filterType) {
  checkpoint();
  const group = groupPolicies[idx];
  if (!group) return;
  const catalog = sourceCatalog();
  const excluded = new Set(group.excluded);

  catalog.forEach(function (source) {
    let shouldInclude = false;
    if (filterType === 'all') shouldInclude = true;
    else if (filterType === 'none') shouldInclude = false;
    else if (filterType === 'sub') shouldInclude = source.type === 'SUB';
    else if (filterType === 'node') shouldInclude = source.type !== 'SUB';
    else if (filterType === 'invert') shouldInclude = source.ids.some(function (id) { return excluded.has(id); });

    source.ids.forEach(function (id) {
      if (shouldInclude) excluded.delete(id);
      else excluded.add(id);
    });
  });

  group.excluded = Array.from(excluded);
  renderPolicies();
  markDirty();
}

// Modal Controllers
function closeModal() {
  clearSecret();
  document.querySelectorAll('.modal-overlay').forEach(function (node) { node.classList.remove('open'); });
  editingIndex = -1;
  ruleDrawerDirty = false;
  ruleDrawerIndex = -1;
  jumpTargetIndex = -1;
  if (confirmResolver) resolveConfirmModal(false);
}
function openSmartImportModal() {
  editingIndex = -1;
  const input = el('smartImportInput');
  input.value = '';
  updateImportStats();
  el('smartImportModal')?.classList?.add('open');
  setTimeout(function () { input.focus(); }, 80);
}
function updateImportStats() {
  const val = el('smartImportInput').value;
  const analysis = analyzeSmartImport(val);
  const banner = el('importStatsText');
  if (!banner) return;
  if (!val.trim()) {
    banner.textContent = '等待输入内容…';
  } else if (analysis.error && !analysis.items.length) {
    banner.textContent = analysis.error;
  } else {
    banner.textContent = '检测到: ' + analysis.subscriptions + ' 个订阅源，' + analysis.nodes + ' 个节点' +
      (analysis.yamlNodes ? '（其中 ' + analysis.yamlNodes + ' 个来自 proxies YAML）' : '') +
      (analysis.invalid ? '，忽略 ' + analysis.invalid + ' 行未识别内容' : '');
  }
}
async function importConfigFile(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    await importFullConfig(await file.text());
  } catch (error) {
    toast(error.message || '配置导入失败', true);
  } finally {
    input.value = '';
  }
}

async function importFullConfig(content) {
  if (!canWrite) throw new Error('当前为只读访客，无权导入');
  const importId = ++importRequestId;
  const revisionAtStart = workspaceRevision;
  const response = await adminRequest('/api/import-config', {
    method: 'POST',
    body: JSON.stringify({ type: 'import-config', content: content })
  });
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(data.message || '配置导入失败');
  if (importId !== importRequestId || workspaceRevision !== revisionAtStart) throw new Error('工作区已发生修改，请重新导入配置');
  clearTimeout(workspaceSaveTimer);
  sourceEditor.value = data.content;
  templateEditor.value = data.template;
  const prefs = data.preferences;
  groupPolicies = normalizeGroups(prefs.groups);
  ruleProvidersEditor.value = prefs.ruleProviders || '';
  rulesEditor.value = prefs.rules || '';
  readEditor('provider'); readEditor('rule');
  delete errors.group;
  historyStack.length = 0; expanded.clear();
  el('useSubscriptions').checked = prefs.useSubscriptions;
  el('useNodes').checked = prefs.useNodes;
  el('providerInterval').value = prefs.providerInterval;
  el('healthCheck').checked = prefs.healthCheck;
  el('healthURL').value = prefs.healthCheckURL;
  el('healthInterval').value = prefs.healthCheckInterval;
  selectedIndices.clear();
  closeModal();
  renderSources();
  changeTab(tab);
  markDirty();
  if (el('previewClientSelect').value === 'clash') {
    clearTimeout(previewTimer);
    await refreshPreview(true);
  } else {
    renderPreviewConfig(data.config);
    renderConfigError('');
  }
  toast('已导入完整配置：' + groupPolicies.length + ' 个代理组');
}

async function submitSmartImport() {
  const text = el('smartImportInput').value;
  if (!text.trim()) return toast('请输入至少一条内容', true);
  if (/^proxy-groups\s*:/m.test(text)) {
    try { await importFullConfig(text); } catch (error) { toast(error.message || '配置导入失败', true); }
    return;
  }
  const analysis = analyzeSmartImport(text);
  if (analysis.error && !analysis.items.length) return toast(analysis.error, true);
  if (!analysis.items.length) return toast('未识别到有效的订阅、节点链接或 proxies YAML', true);

  const current = lines();
  current.push.apply(current, analysis.items);
  sourceEditor.value = current.join(NL);

  closeModal();
  renderSources();
  renderPolicies();
  markDirty();
  toast('成功导入 ' + analysis.subscriptions + ' 个订阅源和 ' + analysis.nodes + ' 个节点');
}

function openSingleSubModal() {
  el('singleSubURL').value = '';
  el('singleSubName').value = '';
  el('singleSubModal')?.classList?.add('open');
  setTimeout(function () { el('singleSubURL')?.focus?.(); }, 80);
}
function submitSingleSub() {
  const url = el('singleSubURL').value.trim();
  const subLabel = el('singleSubName').value.trim();
  if (!/^https?:\/\//i.test(url)) return toast('请输入有效的 HTTP(S) 订阅地址', true);

  const finalStr = url + (subLabel ? '#' + encodeURIComponent(subLabel) : '');
  const current = lines();
  current.push(finalStr);
  sourceEditor.value = current.join(NL);

  closeModal();
  renderSources();
  renderPolicies();
  markDirty();
  toast('已添加远程订阅');
}

function openEditModal(index) {
  const all = lines();
  if (index < 0 || index >= all.length) return;
  editingIndex = index;
  el('editModalInput').value = all[index];
  el('editModal')?.classList?.add('open');
  setTimeout(function () { el('editModalInput')?.focus?.(); }, 80);
}
function submitEdit() {
  if (editingIndex < 0) return;
  const val = el('editModalInput').value.trim();
  if (!val) return toast('内容不能为空', true);

  const all = lines();
  if (/^https?:\/\//i.test(all[editingIndex]) && /^https?:\/\//i.test(val)) {
    const before = subscriptionSource(all[editingIndex]).sourceId;
    const after = subscriptionSource(val).sourceId;
    const replace = id => id === before ? after : id;
    for (const group of groupPolicies) {
      group.excluded = group.excluded.map(replace);
      group.providerOrder = (group.providerOrder || []).map(replace);
    }
  }
  all[editingIndex] = val;
  sourceEditor.value = all.join(NL);

  closeModal();
  renderSources();
  renderPolicies();
  markDirty();
  toast('已更新来源');
}

function openRawModal() {
  el('rawModalText').value = sourceEditor.value;
  el('rawModal')?.classList?.add('open');
  setTimeout(function () { el('rawModalText')?.focus?.(); }, 80);
}
function applyRawEditor() {
  selectedIndices.clear();
  sourceEditor.value = el('rawModalText').value;
  closeModal();
  renderSources();
  renderPolicies();
  markDirty();
  toast('已从原始文本应用来源');
}

function removeSource(index) {
  const all = lines();
  if (index < 0 || index >= all.length) return;
  all.splice(index, 1);
  selectedIndices = new Set([...selectedIndices].filter(i => i !== index).map(i => i > index ? i - 1 : i));
  sourceEditor.value = all.join(NL);
  renderSources();
  renderPolicies();
  markDirty();
  toast('已删除该来源');
}

async function resetTemplate() {
  const ok = await openConfirmModal({
    title: '重置 YAML 模板',
    message: '确定要将基础 YAML 模板恢复为推荐默认配置吗？当前自定义全局参数与未同步规则将被覆盖。',
    confirmText: '恢复默认',
    cancelText: '取消',
    danger: true
  });
  if (!ok) return;
  templateEditor.value = defaultTemplate + NL + NL + 'rules:' + NL + '  - GEOIP,LAN,DIRECT' + NL + '  - GEOIP,CN,DIRECT' + NL + '  - MATCH,' + groupPolicies[0].name + NL;
  ruleProvidersEditor.value = '';
  rulesEditor.value = extractYAMLSection(templateEditor.value, 'rules');
  readEditor('provider'); readEditor('rule');
  delete errors.group;
  historyStack.length = 0; expanded.clear(); changeTab(tab);
  markDirty();
  toast('已重置模板为推荐默认值');
}

// Server Communication
async function refreshPreview(silent) {
  const requestId = ++previewRequestId;
  const status = el('previewStatus');
  const client = el('previewClientSelect')?.value || 'mihomo';
  syncPreviewClientSeg(client);
  renderPreviewConfig('');
  setPreviewLoading(true);
  if (status) status.textContent = '服务端实时生成中…';
  try {
    const res = await adminRequest('/api/preview', {
      method: 'POST',
      body: JSON.stringify({ ...workspaceRequestBody(), type: 'preview', client })
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || '生成失败');
    if (requestId !== previewRequestId) return;
    setPreviewLoading(false);
    renderPreviewConfig(data.config);
    renderConfigError('');
    if (el('previewHeaderLabel')) {
      el('previewHeaderLabel').textContent = '动态装配结果 (' + (client === 'clash' ? 'Clash Classic / Premium 兼容模式' : 'Mihomo / Clash Verge Configuration') + ')';
    }
    const warnBanner = el('previewWarningsBanner');
    if (warnBanner) {
      if (Array.isArray(data.warnings) && data.warnings.length) {
        warnBanner.innerHTML = '<div><b>客户端兼容提醒 (' + escapeText(client === 'clash' ? 'Clash Classic' : 'Mihomo') + ')：</b><br>' + data.warnings.map(w => '• ' + escapeText(w.message)).join('<br>') + '</div>';
        warnBanner.hidden = false;
      } else {
        warnBanner.hidden = true;
      }
    }
    if (status) status.textContent = '已按当前编辑策略实时生成';
    if (!silent) toast('已重新生成配置预览');
  } catch (err) {
    if (requestId !== previewRequestId) return;
    setPreviewLoading(false);
    renderConfigError(err.message);
    if (!silent) toast(err.message, true);
  }
}

async function saveWorkspace(silent) {
  if (!canWrite) return toast('当前为只读访客，无权保存', true);
  if (!silent) el('policies')?.querySelector?.('input[aria-label=名称]:focus')?.blur?.();
  if (workspaceSaveInProgress) {
    await workspaceSaveInProgress;
    if (workspaceRevision === savedWorkspaceRevision) return;
    return saveWorkspace(silent);
  }
  clearTimeout(workspaceSaveTimer);
  const prefs = preferences();
  const revisionAtStart = workspaceRevision;
  if (!prefs.useSubscriptions && !prefs.useNodes) return toast('订阅源和节点至少需要启用一项', true);

  const btn = el('saveButton');
  let release;
  workspaceSaveInProgress = new Promise(resolve => { release = resolve; });
  if (!silent && btn) {
    btn.disabled = true;
    btn.classList?.add('is-loading');
    btn.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>保存中…</span>';
  }

  try {
    const res = await adminRequest('/api/workspace', {
      method: 'PUT',
      body: JSON.stringify(workspaceRequestBody(prefs))
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || '保存失败');

    const pill = el('saveState');
    serverRevision = data.rev;
    savedWorkspaceRevision = revisionAtStart;
    if (pill) {
      pill.className = workspaceRevision === revisionAtStart ? 'save-pill' : 'save-pill dirty';
      const label = pill.querySelector('span:last-child');
      if (label) label.textContent = workspaceRevision === revisionAtStart ? '已同步' : '未保存更改';
    }

    if (workspaceRevision !== savedWorkspaceRevision) queueWorkspaceSave();
    else {
      if (typeof renderTokenNotices === 'function') renderTokenNotices();
      if (typeof loadTokens === 'function' && location.hash === '#tokens') loadTokens(true).catch(function () {});
      if (!silent) toast('工作区已成功保存');
    }
  } catch (err) {
    if (revisionAtStart !== workspaceRevision) return;
    const pill = el('saveState');
    if (pill) {
      pill.className = 'save-pill error';
      const label = pill.querySelector('span:last-child');
      if (label) label.textContent = '保存失败';
    }
    toast(silent ? '自动保存失败：' + err.message : err.message, true);
  } finally {
    workspaceSaveInProgress = false;
    release();
    if (!silent && btn) {
      btn.disabled = false;
      btn.classList?.remove('is-loading');
      btn.innerHTML = iconSVG('save', 14) + '<span>保存工作区</span><kbd class="kbd-hint">⌘S</kbd>';
    }
  }
}

function flushWorkspaceSave() {
  if (!canWrite || workspaceSaveInProgress || workspaceRevision === savedWorkspaceRevision) return;
  clearTimeout(workspaceSaveTimer);
  if (Object.keys(errors).length) return;
  const body = JSON.stringify(workspaceRequestBody());
  if (new TextEncoder().encode(body).length > 60 * 1024) return;
  try {
    adminRequest('/api/workspace', {
      method: 'PUT',
      body: body,
      keepalive: true
    }).catch(function () {});
  } catch (_) {}
}

// Global Listeners & Hotkeys
function escapeText(val) {
  return String(val || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

document.addEventListener('keydown', function (e) {
  if (el('newProviderDialog')?.open) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      el('newProviderForm').requestSubmit();
    }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveWorkspace();
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    const activeModal = document.querySelector?.('.modal-overlay.open');
    if (activeModal) {
      if (activeModal.id === 'smartImportModal') submitSmartImport();
      else if (activeModal.id === 'singleSubModal') submitSingleSub();
      else if (activeModal.id === 'editModal') submitEdit();
      else if (activeModal.id === 'rawModal') applyRawEditor();
      else if (activeModal.id === 'ruleEditorModal') saveRuleDrawer(false);
      else if (activeModal.id === 'jumpRowModal') submitJumpRow();
      else if (activeModal.id === 'confirmModal') resolveConfirmModal(true);
    }
  } else if (e.key === 'Escape') {
    const activeModal = document.querySelector?.('.modal-overlay.open');
    if (activeModal && activeModal.id === 'ruleEditorModal') attemptCloseRuleDrawer();
    else if (activeModal && activeModal.id === 'confirmModal') resolveConfirmModal(false);
    else if (activeModal) closeModal();
    else toggleSidebarDrawer(false);
  } else if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
    if (location.hash === '#rules') {
      e.preventDefault();
      el('policyQuery')?.focus?.();
    }
  }
});

if (typeof addEventListener === 'function') {
  addEventListener('beforeunload', e => {
    if (canWrite && workspaceRevision !== savedWorkspaceRevision) { e.preventDefault(); e.returnValue = ''; }
  });
  addEventListener('pagehide', flushWorkspaceSave);
}

let previousGroups;
if (templateEditor && typeof templateEditor.addEventListener === 'function') {
  templateEditor.addEventListener('focus', () => {
    if (templateTimer) {
      clearTimeout(templateTimer); templateTimer = 0;
      syncTemplatePolicies();
    }
    previousGroups = extractYAMLSection(templateEditor.value, 'proxy-groups');
  });
  templateEditor.addEventListener('input', function () {
    const rawGroups = extractYAMLSection(templateEditor.value, 'proxy-groups');
    if (rawGroups !== previousGroups) {
      try {
        const groups = groupsFromConfig(templateEditor.value, sourceEditor.value);
        if (!groups.length) throw new Error('至少保留一个代理组');
        groupPolicies = normalizeGroups(groups);
        previousGroups = rawGroups;
      } catch (err) {
        errors.group = err.message;
        renderConfigError(err.message); markDirty(true); return;
      }
    }
    delete errors.group;
    rulesEditor.value = extractYAMLSection(templateEditor.value, 'rules') || '[]';
    ruleProvidersEditor.value = extractYAMLSection(templateEditor.value, 'rule-providers') || '{}';
    readEditor('provider'); readEditor('rule');
    picked.clear(); expanded.clear(); renderPolicies(); markDirty(true);
  });
}

for (const [kind, editor] of [['provider', ruleProvidersEditor], ['rule', rulesEditor]]) {
  if (!editor || typeof editor.addEventListener !== 'function') continue;
  editor.addEventListener('beforeinput', () => {
    if (!editor.dataset.started) { checkpoint(); editor.dataset.started = '1'; }
  });
  editor.addEventListener('blur', () => { delete editor.dataset.started; });
  editor.addEventListener('input', () => {
    readEditor(kind); picked.clear(); expanded.clear(); commitPolicy('raw');
  });
}

['providerInterval', 'healthURL', 'healthInterval'].forEach(function (id) {
  el(id)?.addEventListener?.('change', updateMetrics);
});

// Boot
hydrateIcons();
initThemeEngine();
initTooltips();
if (!errors.rule && !errors.provider) syncTemplatePolicies();
renderSources();
renderPolicies();
updateMetrics();
route();

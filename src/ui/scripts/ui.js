// Shared UI utilities, Toast, Confirm Modal, ChoiceMenu, Tooltips, and Modal Lifecycle
function toast(message, isErrorOrTone) {
  const node = el('toast');
  if (!node) return;
  const tone = isErrorOrTone === true ? 'error' : (typeof isErrorOrTone === 'string' ? isErrorOrTone : 'success');
  node.textContent = message;
  if (node.dataset) node.dataset.tone = tone;
  node.className = 'toast-notice show' + (tone === 'error' ? ' error' : '');
  clearTimeout(node.timer);
  node.timer = setTimeout(function () {
    node.className = 'toast-notice';
  }, 2600);
}

let confirmResolver = null;
function openConfirmModal(options) {
  const modal = el('confirmModal');
  if (!modal || !modal.classList) {
    return Promise.resolve(true);
  }
  const titleEl = el('confirmModalTitle');
  const msgEl = el('confirmModalMessage');
  const okBtn = el('confirmModalOk');
  const cancelBtn = el('confirmModalCancel');
  if (titleEl) titleEl.textContent = options.title || '确认操作';
  if (msgEl) msgEl.textContent = options.message || '';
  if (okBtn) {
    okBtn.textContent = options.confirmText || '确认';
    okBtn.className = 'btn ' + (options.danger ? 'btn-danger-solid' : 'btn-primary');
  }
  if (cancelBtn) cancelBtn.textContent = options.cancelText || '取消';
  modal.classList.add('open');
  setTimeout(function () { (options.danger ? cancelBtn : okBtn)?.focus?.(); }, 50);
  return new Promise(function (resolve) {
    confirmResolver = resolve;
  });
}

function resolveConfirmModal(accepted) {
  const modal = el('confirmModal');
  if (modal && modal.classList) modal.classList.remove('open');
  if (confirmResolver) {
    const fn = confirmResolver;
    confirmResolver = null;
    fn(!!accepted);
  }
}

// Shared Combobox Autocomplete Popover (#choiceMenu)
const choiceMenu = el('choiceMenu');
let choiceInput = null;

function closeChoices() {
  if (!choiceInput) return;
  choiceInput.setAttribute('aria-expanded', 'false');
  choiceInput.removeAttribute('aria-activedescendant');
  if (choiceMenu) choiceMenu.hidden = true;
  choiceInput = null;
}

function highlightChoice(option) {
  if (!choiceMenu) return;
  choiceMenu.querySelector?.('[aria-selected=true]')?.setAttribute('aria-selected', 'false');
  if (!option) return;
  option.setAttribute('aria-selected', 'true');
  if (choiceInput) choiceInput.setAttribute('aria-activedescendant', option.id);
  option.scrollIntoView?.({ block: 'nearest' });
}

function showChoices(input, filter = '') {
  closeChoices();
  if (!choiceMenu) return;
  choiceInput = input;
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-controls', 'choiceMenu');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'true');
  const datalist = el(input.dataset.choices);
  const source = datalist && datalist.options ? datalist.options : [];
  const keyword = filter.trim().toLowerCase();
  const values = Array.from(source, o => o.value).filter(v => v && v.toLowerCase().includes(keyword));
  choiceMenu.innerHTML = values.map((v, i) => '<div role="option" id="choice-' + i + '">' + escapeText(v) + '</div>').join('') ||
    '<div>' + (source.length ? '没有匹配项' : '暂无可选项') + '</div>';
  const rect = input.getBoundingClientRect();
  const vw = typeof innerWidth !== 'undefined' ? innerWidth : 1024;
  const vh = typeof innerHeight !== 'undefined' ? innerHeight : 768;
  const width = Math.min(vw - 16, Math.max(rect.width, 220));
  const below = vh - rect.bottom;
  const up = below < 240 && rect.top > below;
  Object.assign(choiceMenu.style, {
    width: width + 'px',
    left: Math.max(8, Math.min(rect.left, vw - width - 8)) + 'px',
    top: up ? 'auto' : (rect.bottom + 4) + 'px',
    bottom: up ? (vh - rect.top + 4) + 'px' : 'auto',
    maxHeight: Math.max(120, Math.min(300, (up ? rect.top : below) - 12)) + 'px'
  });
  choiceMenu.hidden = false;
  choiceMenu.scrollTop = 0;
  const index = values.indexOf(input.value);
  if (index >= 0 || (keyword && values.length)) {
    highlightChoice(choiceMenu.children[Math.max(0, index)]);
  }
}

function chooseOption(option) {
  const input = choiceInput;
  closeChoices();
  if (!input) return;
  input.value = option.textContent;
  if (typeof Event === 'function') {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

if (choiceMenu && typeof choiceMenu.addEventListener === 'function') {
  choiceMenu.addEventListener('mousedown', e => e.preventDefault());
  choiceMenu.addEventListener('click', e => {
    if (choiceInput && e.target.matches?.('[role=option]')) chooseOption(e.target);
  });
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('click', e => {
    if (e.target.matches?.('input[data-choices]')) {
      if (choiceInput === e.target) closeChoices();
      else showChoices(e.target);
    } else if (choiceInput && !choiceMenu?.contains?.(e.target)) {
      closeChoices();
    }
  });
  document.addEventListener('input', e => {
    if (e.isTrusted && e.target.matches?.('input[data-choices]')) showChoices(e.target, e.target.value);
  });
  document.addEventListener('focusout', e => {
    if (e.target === choiceInput) closeChoices();
    if (e.target.matches?.('input[data-choices]')) {
      for (const attr of ['role', 'aria-expanded', 'aria-controls', 'aria-autocomplete']) e.target.removeAttribute(attr);
    }
  });
  document.addEventListener('scroll', e => {
    if (e.target !== choiceMenu) closeChoices();
  }, true);
  if (typeof addEventListener === 'function') addEventListener('resize', closeChoices);
  document.addEventListener('keydown', e => {
    if (e.isComposing || e.ctrlKey || e.metaKey || !e.target.matches?.('input[data-choices]')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!choiceInput) showChoices(e.target);
      const current = choiceMenu?.querySelector?.('[aria-selected=true]');
      const next = e.key === 'ArrowDown'
        ? current?.nextElementSibling || choiceMenu?.firstElementChild
        : current?.previousElementSibling || choiceMenu?.lastElementChild;
      if (next?.matches?.('[role=option]')) highlightChoice(next);
    } else if (choiceInput && e.key === 'Escape') {
      closeChoices();
    } else if (choiceInput && e.key === 'Enter') {
      const current = choiceMenu?.querySelector?.('[aria-selected=true]');
      if (current) chooseOption(current);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
}

// Accessible Tooltip Manager (Hover-capable pointers & Keyboard focus)
function initTooltips() {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !document.body) return;
  let tipEl = el('appleTooltip');
  if (!tipEl) {
    tipEl = document.createElement('div');
    tipEl.id = 'appleTooltip';
    tipEl.className = 'apple-tooltip';
    tipEl.setAttribute('role', 'tooltip');
    document.body.appendChild(tipEl);
  }
  let tipTarget = null;
  const canHover = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(hover: hover)').matches
    : true;
  if (!canHover) return;

  const hide = () => {
    tipTarget = null;
    tipEl.classList.remove('show');
  };
  const show = target => {
    const text = target?.getAttribute?.('data-tooltip');
    if (!text) return hide();
    tipTarget = target;
    tipEl.textContent = text;
    tipEl.classList.add('show');
    const rect = target.getBoundingClientRect();
    const tw = tipEl.offsetWidth || 120;
    const th = tipEl.offsetHeight || 28;
    const vw = typeof innerWidth !== 'undefined' ? innerWidth : 1024;
    const vh = typeof innerHeight !== 'undefined' ? innerHeight : 768;
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - tw / 2, vw - tw - 8));
    const top = rect.bottom + th + 10 <= vh ? rect.bottom + 8 : Math.max(8, rect.top - th - 8);
    tipEl.style.left = left + 'px';
    tipEl.style.top = top + 'px';
  };

  document.addEventListener('pointerenter', e => {
    const t = e.target?.closest?.('[data-tooltip]');
    if (t) show(t);
  }, true);
  document.addEventListener('pointerleave', e => {
    if (tipTarget && (!e.relatedTarget || !tipTarget.contains(e.relatedTarget))) hide();
  }, true);
  document.addEventListener('focusin', e => {
    const t = e.target?.closest?.('[data-tooltip]');
    if (t && t.matches?.(':focus-visible')) show(t);
  });
  document.addEventListener('focusout', hide);
  document.addEventListener('scroll', hide, true);
}

// Mobile Sidebar Drawer Controls
function toggleSidebarDrawer(forceOpen) {
  const sidebar = el('appSidebar');
  const backdrop = el('sidebarBackdrop');
  if (!sidebar || !backdrop) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : !sidebar.classList.contains('is-open');
  sidebar.classList.toggle('is-open', open);
  backdrop.classList.toggle('is-open', open);
}

// Hydrate declarative [data-icon] placeholders on boot
function hydrateIcons() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  document.querySelectorAll('[data-icon]').forEach(function (node) {
    const name = node.getAttribute('data-icon');
    const size = Number(node.getAttribute('data-icon-size')) || 16;
    node.innerHTML = iconSVG(name, size);
  });
}

const THEME_STORAGE_KEY = 'cf_sub_theme_mode';
const THEME_MODES = ['light', 'dark', 'system'];
let memoryThemeMode = 'system';
let themeMediaQuery = null;

function readStoredThemeMode() {
  try {
    if (typeof localStorage !== 'undefined') {
      const val = localStorage.getItem(THEME_STORAGE_KEY);
      if (THEME_MODES.includes(val)) {
        memoryThemeMode = val;
        return val;
      }
    }
  } catch (_) {}
  return memoryThemeMode;
}

function writeStoredThemeMode(mode) {
  memoryThemeMode = mode;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    }
  } catch (_) {}
}

function detectSystemDark() {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      if (!themeMediaQuery) themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      return !!themeMediaQuery.matches;
    }
    if (typeof matchMedia === 'function') {
      if (!themeMediaQuery) themeMediaQuery = matchMedia('(prefers-color-scheme: dark)');
      return !!themeMediaQuery.matches;
    }
  } catch (_) {}
  return false;
}

function resolveTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode;
  return detectSystemDark() ? 'dark' : 'light';
}

function getThemeMode() {
  return readStoredThemeMode();
}

function getResolvedTheme() {
  return resolveTheme(getThemeMode());
}

function syncThemeControls(mode, resolved) {
  const buttons = document.querySelectorAll ? document.querySelectorAll('[data-theme-option]') : [];
  buttons.forEach(function (btn) {
    const isActive = btn.dataset && btn.dataset.themeOption === mode;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
  });

  const segments = document.querySelectorAll ? document.querySelectorAll('[data-theme-segmented]') : [];
  segments.forEach(function (seg) {
    const idx = THEME_MODES.indexOf(mode);
    seg.style && seg.style.setProperty('--seg-index', String(idx >= 0 ? idx : 2));
    seg.dataset && (seg.dataset.activeIndex = String(idx >= 0 ? idx : 2));
  });

  const statusText = el('themeStatusLabel');
  if (statusText) {
    const modeLabel = mode === 'light' ? '浅色外观' : mode === 'dark' ? '深色外观' : ('跟随系统 · 当前' + (resolved === 'dark' ? '深色' : '浅色'));
    statusText.textContent = modeLabel;
  }

  const mobileBtn = el('mobileThemeBtn');
  if (mobileBtn) {
    const iconName = mode === 'light' ? 'sun' : mode === 'dark' ? 'moon' : 'monitor';
    const label = mode === 'light' ? '外观：浅色模式' : mode === 'dark' ? '外观：深色模式' : ('外观：跟随系统（当前' + (resolved === 'dark' ? '深色' : '浅色') + '）');
    mobileBtn.setAttribute('aria-label', label);
    mobileBtn.setAttribute('data-tooltip', label);
    if (typeof iconSVG === 'function') mobileBtn.innerHTML = iconSVG(iconName, 18);
  }
}

function toggleMobileThemeMenu(forceOrEvent) {
  const menu = el('mobileThemeMenu');
  const btn = el('mobileThemeBtn');
  if (!menu) return;
  if (forceOrEvent && typeof forceOrEvent === 'object' && forceOrEvent.stopPropagation) {
    forceOrEvent.stopPropagation();
  }
  const open = typeof forceOrEvent === 'boolean' ? forceOrEvent : menu.hidden;
  menu.hidden = !open;
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('click', function (e) {
    const menu = el('mobileThemeMenu');
    const btn = el('mobileThemeBtn');
    if (menu && !menu.hidden && !menu.contains?.(e.target) && !btn?.contains?.(e.target)) {
      toggleMobileThemeMenu(false);
    }
  });
}

function applyTheme(mode, persist = false) {
  const validMode = THEME_MODES.includes(mode) ? mode : 'system';
  if (persist) writeStoredThemeMode(validMode);
  const resolved = resolveTheme(validMode);
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  if (docEl) {
    docEl.setAttribute('data-theme-mode', validMode);
    docEl.setAttribute('data-theme', resolved);
    if (docEl.style) docEl.style.colorScheme = resolved;
  }
  try {
    if (document.querySelector) {
      const metaScheme = document.querySelector('meta[name="color-scheme"]');
      if (metaScheme) metaScheme.setAttribute('content', resolved);
      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) metaTheme.setAttribute('content', resolved === 'dark' ? '#000000' : '#F5F5F7');
    }
  } catch (_) {}
  syncThemeControls(validMode, resolved);
  return resolved;
}

function setThemeMode(mode) {
  return applyTheme(mode, true);
}

function cycleThemeMode() {
  const current = getThemeMode();
  const next = THEME_MODES[(THEME_MODES.indexOf(current) + 1) % THEME_MODES.length];
  const resolved = setThemeMode(next);
  const label = next === 'light' ? '已切换为日间浅色模式' : next === 'dark' ? '已切换为夜间深色模式' : ('已开启跟随系统（当前' + (resolved === 'dark' ? '深色' : '浅色') + '）');
  if (typeof toast === 'function') toast(label);
}

function initThemeEngine() {
  const mode = readStoredThemeMode();
  applyTheme(mode, false);
  try {
    if (!themeMediaQuery && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    }
    if (themeMediaQuery) {
      const onSystemChange = function () {
        if (getThemeMode() === 'system') {
          applyTheme('system', false);
        }
      };
      if (typeof themeMediaQuery.addEventListener === 'function') {
        themeMediaQuery.addEventListener('change', onSystemChange);
      } else if (typeof themeMediaQuery.addListener === 'function') {
        themeMediaQuery.addListener(onSystemChange);
      }
    }
  } catch (_) {}
}

(function () {
  if (typeof document === 'undefined' || !document.documentElement) return;
  var STORAGE_KEY = 'cf_sub_theme_mode';
  var docEl = document.documentElement;
  var mode = 'system';
  try {
    var saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (saved === 'light' || saved === 'dark' || saved === 'system') mode = saved;
  } catch (_) {}

  var prefersDark = false;
  try {
    prefersDark = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  } catch (_) {}

  var resolved = mode === 'system' ? (prefersDark ? 'dark' : 'light') : mode;
  docEl.setAttribute('data-theme-mode', mode);
  docEl.setAttribute('data-theme', resolved);
  if (docEl.style) docEl.style.colorScheme = resolved;

  try {
    var metaScheme = document.querySelector && document.querySelector('meta[name="color-scheme"]');
    if (metaScheme) metaScheme.setAttribute('content', resolved);
    var metaTheme = document.querySelector && document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', resolved === 'dark' ? '#000000' : '#F5F5F7');
  } catch (_) {}

  try {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          docEl.classList && docEl.classList.add('theme-transitions');
        });
      });
    }
  } catch (_) {}
})();

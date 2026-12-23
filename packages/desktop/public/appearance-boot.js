/* Puts the last used colors, density and title on the page before its first
   paint. A file of its own, loaded ahead of the bundle: the desktop shell's
   content security policy allows no inline script. Written by
   src/lib/appearance.ts, which takes over once it has loaded. */
(function () {
  try {
    var root = document.documentElement;
    var saved = JSON.parse(localStorage.getItem('syndatis.appearance') || 'null');
    if (saved && typeof saved.title === 'string') document.title = saved.title;
    if (saved && saved.tokens) {
      Object.keys(saved.tokens).forEach(function (name) {
        if (name.indexOf('--') === 0) root.style.setProperty(name, String(saved.tokens[name]));
      });
      if (saved.mode === 'dark' || saved.mode === 'light') {
        root.dataset.paletteMode = saved.mode;
        root.style.colorScheme = saved.mode;
      }
    }
  } catch (_) {
    // No storage, or nothing usable in it: the default look.
  }
})();

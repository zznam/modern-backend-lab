/**
 * Applies the chosen theme, and changes it from the "Theme" menu.
 *
 * Load this in <head> without `defer`: it runs before the page is first drawn, so the wrong theme
 * never shows. The choice is a Study Studio setting, so it is part of Studio backups.
 */
(() => {
  const KEY = 'backend-lab-studio-v1';
  const THEMES = ['system', 'light', 'dark'];
  const root = document.documentElement;

  /** The Studio's saved workspace, `{}` before its first save, or null when it cannot be read. */
  function workspace() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : null;
    } catch { return null; }
  }
  function saved() {
    const theme = workspace()?.settings?.theme;
    return THEMES.includes(theme) ? theme : 'system';
  }
  function show(theme) {
    root.dataset.theme = theme;
    for (const menu of document.querySelectorAll('.theme-choice select')) if (menu instanceof HTMLSelectElement) menu.value = theme;
  }

  show(saved());
  document.addEventListener('DOMContentLoaded', () => show(root.dataset.theme));
  document.addEventListener('change', event => {
    if (!(event.target instanceof HTMLSelectElement) || !event.target.matches('.theme-choice select')) return;
    const theme = event.target.value;
    show(theme);
    // Never replace a workspace that cannot be read: it may hold someone's notes. The choice then lasts until the page closes.
    const current = workspace();
    if (!current) return;
    try { localStorage.setItem(KEY, JSON.stringify({ ...current, settings: { ...current.settings, theme } })); } catch { /* Full or blocked. */ }
  });
  // Another tab changed the choice, or removed all saved data.
  window.addEventListener('storage', event => { if (event.key === KEY || event.key === null) show(saved()); });
})();

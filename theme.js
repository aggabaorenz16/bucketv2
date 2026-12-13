'use strict';

// Loaded in <head> so the right colours are set before the page first paints.
// Follows the device setting until someone picks a theme with the toggle.
(() => {
  const KEY = 'bucket-list-theme';
  const system = matchMedia('(prefers-color-scheme: dark)');

  function current() {
    const saved = localStorage.getItem(KEY);
    if (saved === 'dark' || saved === 'light') return saved;
    return system.matches ? 'dark' : 'light';
  }

  function apply() {
    const theme = current();
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#0e1a17' : '#d5e3df';
    document.querySelectorAll('.theme-toggle').forEach((button) => {
      button.setAttribute('aria-label', theme === 'dark' ? 'Use light mode' : 'Use dark mode');
    });
  }

  apply();
  system.addEventListener('change', apply);
  window.addEventListener('storage', apply);
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.querySelectorAll('.theme-toggle').forEach((button) => {
      button.onclick = () => {
        localStorage.setItem(KEY, current() === 'dark' ? 'light' : 'dark');
        apply();
      };
    });
  });
})();

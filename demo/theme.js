/* global window, document, localStorage, sessionStorage, addEventListener */
// Switches between light and dark, and keeps the place on the page.
// Until someone chooses, the page does what the computer does.
const KEY = 'shop-theme';
const system = window.matchMedia('(prefers-color-scheme: dark)');
const root = document.documentElement;
const ICONS = {
  light:
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6 19 19M5 19l1.4-1.4M17.6 6.4 19 5',
  dark: 'M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z',
};

// Runs before the page is drawn, so that it never flashes in the other colors.
root.dataset.theme = localStorage.getItem(KEY) ?? '';

// Every form loads the page again, which would start at the top.
const PLACE = 'shop-place';
addEventListener('submit', ({ target }) => {
  if (target.method === 'post') {
    sessionStorage.setItem(PLACE, String(window.scrollY));
  }
});

addEventListener('DOMContentLoaded', () => {
  window.scrollTo(0, Number(sessionStorage.getItem(PLACE) ?? window.scrollY));
  sessionStorage.removeItem(PLACE);

  const button = document.querySelector('#theme');
  const other = () =>
    (root.dataset.theme || (system.matches ? 'dark' : 'light')) === 'dark' ? 'light' : 'dark';
  const show = () => {
    const name = other() === 'dark' ? 'Dark mode' : 'Light mode';
    button.title = name;
    button.setAttribute('aria-label', name);
    button.querySelector('path').setAttribute('d', ICONS[other()]);
  };
  button.addEventListener('click', () => {
    root.dataset.theme = other();
    localStorage.setItem(KEY, root.dataset.theme);
    show();
  });
  system.addEventListener('change', show);
  show();
  button.hidden = false;
});

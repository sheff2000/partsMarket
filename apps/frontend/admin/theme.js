'use strict';

const adminTheme = (() => {
  const key = 'partsmarket.admin.theme';
  const html = document.documentElement;
  const scheme = document.querySelector('meta[name="color-scheme"]');

  function read() {
    try { return localStorage.getItem(key) === 'dark' ? 'dark' : 'light'; }
    catch { return 'light'; }
  }

  function apply(theme, persist = false) {
    html.dataset.theme = theme;
    scheme.content = theme;
    if (persist) {
      try { localStorage.setItem(key, theme); } catch { /* The current page still changes theme. */ }
    }
    document.querySelectorAll('.theme-toggle').forEach(updateButton);
  }

  function updateButton(button) {
    const dark = html.dataset.theme === 'dark';
    button.setAttribute('aria-pressed', String(dark));
    button.title = dark ? 'Включить светлую тему' : 'Включить тёмную тему';
  }

  function button() {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'theme-toggle';
    control.setAttribute('aria-label', 'Тёмная тема');
    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('width', '20');
    icon.setAttribute('height', '20');
    icon.setAttribute('aria-hidden', 'true');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '1.7');
    icon.setAttribute('stroke-linecap', 'round');
    icon.setAttribute('stroke-linejoin', 'round');
    const moon = document.createElementNS(ns, 'path');
    moon.setAttribute('class', 'theme-moon');
    moon.setAttribute('d', 'M20.5 15.5A9 9 0 0 1 8.5 3.5a9 9 0 1 0 12 12Z');
    const sun = document.createElementNS(ns, 'g');
    sun.setAttribute('class', 'theme-sun');
    const circle = document.createElementNS(ns, 'circle');
    circle.setAttribute('cx', '12');
    circle.setAttribute('cy', '12');
    circle.setAttribute('r', '4');
    const rays = document.createElementNS(ns, 'path');
    rays.setAttribute('d', 'M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4');
    sun.append(circle, rays);
    icon.append(moon, sun);
    control.append(icon);
    updateButton(control);
    control.addEventListener('click', () => apply(html.dataset.theme === 'dark' ? 'light' : 'dark', true));
    return control;
  }

  apply(read());
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(read());
  });
  return { button };
})();

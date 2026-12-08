// Small shared UI helpers: toasts, status line, context menu.
export const $ = (sel, root = document) => root.querySelector(sel);

export function toast(msg, kind = 'info', ms = 4500, actions = []) {
  const box = $('#toasts');
  // Same message already showing? Refresh it instead of stacking duplicates.
  for (const t of box.children) {
    if (t.dataset.msg === msg) { clearTimeout(Number(t.dataset.timer)); t.dataset.timer = setTimeout(() => t.remove(), ms); return; }
  }
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.dataset.msg = msg;
  const text = document.createElement('span');
  text.textContent = msg;
  el.appendChild(text);
  for (const a of actions) {
    const b = document.createElement('button');
    b.textContent = a.label;
    b.onclick = () => { el.remove(); a.run(); };
    el.appendChild(b);
  }
  const x = document.createElement('button');
  x.className = 'toast-x';
  x.textContent = '✕';
  x.title = 'Dismiss';
  x.onclick = () => el.remove();
  el.appendChild(x);
  box.appendChild(el);
  while (box.children.length > 4) box.firstElementChild.remove();
  el.dataset.timer = setTimeout(() => el.remove(), ms);
  if (kind === 'error') window.mpac.log(msg);
}

export function status(msg) { $('#statusText').textContent = msg; }

/**
 * Shows a context menu at (x, y).
 * items: { label, run, disabled, swatch } | 'sep' | { header: 'text' }
 */
export function contextMenu(x, y, items) {
  const menu = $('#ctxMenu');
  menu.textContent = '';
  for (const it of items) {
    if (it === 'sep') { const d = document.createElement('div'); d.className = 'sep'; menu.appendChild(d); continue; }
    if (it.header) { const d = document.createElement('div'); d.className = 'label'; d.textContent = it.header; menu.appendChild(d); continue; }
    const d = document.createElement('div');
    d.className = `item${it.disabled ? ' disabled' : ''}`;
    if (it.swatch) {
      const sw = document.createElement('span');
      sw.className = 'sw';
      sw.style.background = it.swatch;
      if (it.swatch === 'none') { sw.style.background = 'transparent'; sw.style.border = '1px solid #666'; }
      d.appendChild(sw);
    }
    d.appendChild(document.createTextNode(it.label));
    d.onclick = () => { hide(); it.run(); };
    menu.appendChild(d);
  }
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 6)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 6)}px`;
  const hide = () => {
    menu.hidden = true;
    window.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('keydown', esc, true);
  };
  const outside = (e) => { if (!menu.contains(e.target)) hide(); };
  const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); hide(); } };
  setTimeout(() => {
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', esc, true);
  });
}

/** Level meter helper: fills a .vu element (two .vu-ch rows) from [L, R] peaks with decay + hold. */
export class Vu {
  constructor(el) {
    this.chs = [...el.querySelectorAll('.vu-ch')].map((c) => ({ fill: c.querySelector('.vu-fill'), peak: c.querySelector('.vu-peak'), level: 0, hold: 0, holdAt: 0 }));
  }
  update(levels) {
    const now = performance.now();
    const pct = (v) => (v <= 0.00001 ? 0 : Math.max(0, Math.min(100, ((20 * Math.log10(v) + 48) / 48) * 100)));
    this.chs.forEach((ch, i) => {
      const v = levels[i] || 0;
      ch.level = v > ch.level ? v : Math.max(v, ch.level * 0.92);
      if (v >= ch.hold || now - ch.holdAt > 1200) { ch.hold = v; ch.holdAt = now; }
      ch.fill.style.width = `${pct(ch.level)}%`;
      ch.peak.style.left = `${pct(ch.hold)}%`;
      ch.peak.style.background = ch.hold >= 0.99 ? '#ff3b3b' : '#fff';
    });
  }
}

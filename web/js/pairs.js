// Choosing what a coin is quoted in.
//
// pump.fun will price a bonding curve in something other than SOL — Bitcoin,
// Zcash, an xStock equity, about a hundred and seventy assets in all — and the
// list lives on chain and changes every couple of hours. So this fetches it
// rather than shipping a copy, and a pair that pump.fun added this morning is
// selectable here this morning.
//
// SOL stays the default, because it is what almost everybody wants and because
// it is the only path that can carry a first buy today.

const ENDPOINT = '/api/pump/quotes';

export const WSOL = 'So11111111111111111111111111111111111111112';

/** The default. Used before the list arrives, and if it never does. */
export const SOL = {
  mint: WSOL, symbol: 'SOL', name: 'Solana', decimals: 9,
  tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', source: 'native',
};

let loaded = null;

/** Every quote asset the program will accept. SOL first. */
export async function quoteAssets() {
  loaded ??= (async () => {
    try {
      const res = await fetch(ENDPOINT);
      const body = await res.json().catch(() => ({}));
      const rows = body.assets ?? [];
      return rows.length ? rows : [SOL];
    } catch {
      return [SOL];                      // the SOL launch still works
    }
  })();
  return loaded;
}

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const isSol = (a) => !a || a.mint === WSOL;

/** Solana's own mark. Wrapped SOL carries no metadata, so it is drawn here. */
const SOL_MARK = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
  + '<rect width="32" height="32" rx="16" fill="#12121a"/>'
  + '<g fill="#14f195"><path d="M8 20.4a.7.7 0 0 1 .5-.2h15a.35.35 0 0 1 .25.6l-2.8 2.8a.7.7 0 0 1-.5.2H5.5a.35.35 0 0 1-.25-.6z"/>'
  + '<path d="M8 8.2a.7.7 0 0 1 .5-.2h15a.35.35 0 0 1 .25.6l-2.8 2.8a.7.7 0 0 1-.5.2H5.5a.35.35 0 0 1-.25-.6z" fill="#9945ff"/>'
  + '<path d="M20.95 14.26a.7.7 0 0 0-.5-.2h-15a.35.35 0 0 0-.25.6l2.8 2.8a.7.7 0 0 0 .5.2h14.95a.35.35 0 0 0 .25-.6z" fill="#14f195"/></g></svg>');

/** A deterministic tone, so a token without a logo still looks placed. */
function tone(mint) {
  let h = 0;
  for (const c of mint) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 46% 30%)`;
}

/**
 * The token's logo, or its initials.
 *
 * Roughly a sixth of these mints publish no artwork at all, so the monogram is
 * an ordinary outcome rather than a failure, and it is drawn first so a row is
 * never empty and never jumps as pictures arrive.
 */
function logo(asset, { watcher = null } = {}) {
  const wrap = el('span', 'pair-logo');
  wrap.style.setProperty('--tone', tone(asset.mint));

  const mono = el('i', 'pair-mono',
    (asset.symbol ?? '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?');

  const img = el('img');
  img.alt = '';
  img.decoding = 'async';
  img.addEventListener('load', () => wrap.classList.add('is-loaded'), { once: true });

  const src = isSol(asset) ? SOL_MARK : `/api/token-image?mint=${encodeURIComponent(asset.mint)}`;

  // Loaded when the row comes into view, by an observer rather than by
  // loading="lazy". Native lazy loading declines to start at all for images
  // inside this panel, and a hundred and sixty-nine eager requests for a list
  // somebody is about to filter down to one is not a reasonable trade either.
  if (watcher) {
    img.dataset.src = src;
    watcher.observe(img);
  } else {
    img.src = src;
  }

  wrap.append(mono, img);
  return wrap;
}

/** Starts an image loading once its row is on screen. */
function makeWatcher(root) {
  if (typeof IntersectionObserver !== 'function') return null;
  return new IntersectionObserver((entries, self) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const img = entry.target;
      self.unobserve(img);
      if (img.dataset.src) { img.src = img.dataset.src; delete img.dataset.src; }
    }
  }, { root, rootMargin: '200px' });
}

/**
 * Mount the pair picker into `host`.
 *
 * Returns { value(), onChange(fn) }. The button shows the current pair; the
 * panel is a filtered list, because a hundred and seventy rows is not
 * something anybody scrolls.
 */
export function mountPairPicker(host, { onChange } = {}) {
  if (!host) return null;

  let assets = [SOL];
  let current = SOL;
  let open = false;

  const wrap = el('div', 'pair-picker');
  const button = el('button', 'pair-current');
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'listbox');

  const panel = el('div', 'pair-panel');
  panel.hidden = true;

  const search = el('input', 'pair-search');
  search.type = 'search';
  search.placeholder = 'Search a pair';
  search.autocomplete = 'off';
  search.spellcheck = false;

  const list = el('div', 'pair-list');
  list.setAttribute('role', 'listbox');
  const watcher = makeWatcher(list);

  panel.append(search, list);
  wrap.append(button, panel);
  host.append(wrap);

  const paintButton = () => {
    button.replaceChildren();
    button.append(el('em', '', 'Paired with'));
    button.append(logo(current));       // one image; always loaded
    button.append(el('b', '', current.symbol ?? current.mint.slice(0, 8)));
    if (!isSol(current)) button.append(el('span', 'pair-name', current.name ?? ''));
    button.append(el('i', 'pair-caret', open ? '✕' : '▾'));
  };

  const choose = (asset) => {
    current = asset;
    show(false);
    paintButton();
    onChange?.(asset);
  };

  const paintList = () => {
    const q = search.value.trim().toLowerCase();
    const rows = !q ? assets : assets.filter((a) =>
      (a.symbol ?? '').toLowerCase().includes(q)
      || (a.name ?? '').toLowerCase().includes(q)
      || a.mint.toLowerCase().startsWith(q));

    list.replaceChildren();
    if (!rows.length) {
      list.append(el('p', 'pair-empty', 'Nothing matches that.'));
      return;
    }

    for (const a of rows.slice(0, 200)) {
      const row = el('button', 'pair-row' + (a.mint === current.mint ? ' is-on' : ''));
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(a.mint === current.mint));
      row.append(logo(a, { watcher }));
      row.append(el('b', '', a.symbol ?? a.mint.slice(0, 10)));
      row.append(el('span', 'pair-rowname', a.name ?? ''));
      if (isSol(a)) row.append(el('i', 'pair-tag', 'default'));
      row.addEventListener('click', () => choose(a));
      list.append(row);
    }
  };

  const show = (next) => {
    open = next;
    panel.hidden = !next;
    button.setAttribute('aria-expanded', String(next));
    paintButton();
    if (next) {
      paintList();
      search.focus({ preventScroll: true });
    }
  };

  button.addEventListener('click', () => show(!open));
  search.addEventListener('input', paintList);
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape') show(false); });
  document.addEventListener('click', (e) => { if (open && !wrap.contains(e.target)) show(false); });

  paintButton();
  quoteAssets().then((rows) => {
    assets = rows;
    const sol = rows.find((r) => r.mint === WSOL);
    if (sol) current = sol;
    paintButton();
    if (open) paintList();
  });

  return {
    value: () => current,
    isSol: () => isSol(current),
    reset: () => choose(assets.find((r) => r.mint === WSOL) ?? SOL),
  };
}

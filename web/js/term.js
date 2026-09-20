// WAX — console.
//
// A real REPL, not a decorative one: commands are registered by other modules
// and every one of them reads the same live state the panels read.

export function createTerm(dom) {
  const cmds = new Map();
  const history = [];
  let hpos = -1;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const el = (html, cls) => {
    const d = document.createElement('div');
    d.className = 't-line' + (cls ? ' ' + cls : '');
    d.innerHTML = html;
    dom.out.appendChild(d);
    dom.out.scrollTop = dom.out.scrollHeight;
    return d;
  };

  const term = {
    print: (text = '', cls = '') => el(esc(text), cls),
    html: (html, cls = '') => el(html, cls),
    head: (text) => el(esc(text), 't-head'),
    rule: () => el('<span class="t-dim">' + '─'.repeat(60) + '</span>'),
    clear: () => { dom.out.innerHTML = ''; },
    esc,

    register(name, spec) { cmds.set(name, spec); },
    list: () => [...cmds.entries()],
    has: (n) => cmds.has(n),

    open() { dom.drawer.dataset.open = 'true'; dom.tab.setAttribute('aria-expanded', 'true'); dom.input.focus(); },
    close() { dom.drawer.dataset.open = 'false'; dom.tab.setAttribute('aria-expanded', 'false'); },
    toggle() { dom.drawer.dataset.open === 'true' ? term.close() : term.open(); },
    get isOpen() { return dom.drawer.dataset.open === 'true'; },

    async run(line, { echo = true } = {}) {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (echo) el(esc(trimmed), 't-cmd');
      const [name, ...args] = trimmed.split(/\s+/);
      const spec = cmds.get(name.toLowerCase());
      if (!spec) {
        term.html(`<span class="t-err">${esc(name)}: not a command.</span> <span class="t-dim">try <b>help</b></span>`);
        return;
      }
      try {
        await spec.run(args, term);
      } catch (e) {
        term.print(`${name}: ${e.message}`, 't-err');
      }
    },
  };

  // ── input handling ──────────────────────────────────────────────

  const complete = (prefix) => [...cmds.keys()].filter((k) => k.startsWith(prefix)).sort();

  const ghost = () => {
    const v = dom.input.value;
    if (!v || v.includes(' ')) { dom.ghost.textContent = ''; return; }
    const m = complete(v)[0];
    dom.ghost.textContent = m && m !== v ? m.slice(v.length) : '';
    // park the ghost right after the typed text
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;font:400 13px/1 var(--mono)';
    probe.textContent = v;
    document.body.appendChild(probe);
    dom.ghost.style.left = `calc(${dom.input.offsetLeft}px + ${probe.offsetWidth}px)`;
    probe.remove();
  };

  dom.input.addEventListener('input', ghost);

  dom.input.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const v = dom.input.value;
      const options = complete(v);
      if (options.length === 1) { dom.input.value = options[0] + ' '; ghost(); }
      else if (options.length > 1) {
        term.html('<span class="t-dim">' + options.join('  ') + '</span>');
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (hpos < history.length - 1) hpos++;
      dom.input.value = history[hpos] ?? '';
      ghost();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      hpos = Math.max(-1, hpos - 1);
      dom.input.value = hpos === -1 ? '' : history[hpos];
      ghost();
    } else if (e.key === 'l' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault(); term.clear();
    } else if (e.key === 'Escape') {
      term.close();
    }
  });

  dom.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const line = dom.input.value;
    if (!line.trim()) return;
    history.unshift(line.trim());
    hpos = -1;
    dom.input.value = '';
    dom.ghost.textContent = '';
    await term.run(line);
  });

  dom.tab.addEventListener('click', () => term.toggle());

  addEventListener('keydown', (e) => {
    const typing = /^(input|textarea)$/i.test(document.activeElement?.tagName ?? '');
    if (e.key === '`' && !typing) { e.preventDefault(); term.toggle(); }
    if (e.key === 'Escape' && term.isOpen) term.close();
  });

  return term;
}

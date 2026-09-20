// WAX — background field and cold start.
//
// The lattice is records moving: packets walk a grid and fade. It is cheap,
// it pauses when the tab is hidden, and it turns itself off entirely when the
// visitor has asked for less motion.

const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

export function lattice(canvas) {
  if (REDUCED) { canvas.style.display = 'none'; return; }
  const ctx = canvas.getContext('2d', { alpha: true });
  const GRID = 46;
  let w = 0, h = 0, cols = 0, rows = 0, dpr = 1, raf = 0;
  let packets = [];
  let accent = '244,183,40';

  const readAccent = () => {
    const c = getComputedStyle(document.documentElement).getPropertyValue('--gold').trim();
    const m = c.match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (m) accent = `${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)}`;
  };

  const resize = () => {
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cols = Math.ceil(w / GRID) + 1; rows = Math.ceil(h / GRID) + 1;
  };

  const spawn = () => {
    const horizontal = Math.random() < 0.5;
    packets.push({
      x: horizontal ? -1 : Math.floor(Math.random() * cols),
      y: horizontal ? Math.floor(Math.random() * rows) : -1,
      dx: horizontal ? 1 : 0, dy: horizontal ? 0 : 1,
      t: 0, speed: 0.012 + Math.random() * 0.02, trail: [],
      hue: Math.random() < 0.18 ? '153,69,255' : accent,
    });
  };

  const frame = () => {
    ctx.clearRect(0, 0, w, h);

    // lattice dots
    ctx.fillStyle = `rgba(${accent},0.055)`;
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) ctx.fillRect(i * GRID, j * GRID, 1, 1);
    }

    for (const p of packets) {
      p.t += p.speed;
      const px = (p.x + p.dx * p.t) * GRID;
      const py = (p.y + p.dy * p.t) * GRID;
      p.trail.unshift([px, py]);
      if (p.trail.length > 26) p.trail.pop();

      for (let i = p.trail.length - 1; i >= 0; i--) {
        const [tx, ty] = p.trail[i];
        const a = (1 - i / p.trail.length) * 0.5;
        ctx.fillStyle = `rgba(${p.hue},${a * 0.5})`;
        ctx.fillRect(tx - 0.5, ty - 0.5, 2, 2);
      }
      ctx.fillStyle = `rgba(${p.hue},0.85)`;
      ctx.beginPath(); ctx.arc(px, py, 1.6, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = `rgba(${p.hue},0.12)`;
      ctx.beginPath(); ctx.arc(px, py, 6, 0, Math.PI * 2); ctx.fill();
    }
    packets = packets.filter((p) => (p.dx ? p.x + p.t < cols + 2 : p.y + p.t < rows + 2));
    if (packets.length < 7 && Math.random() < 0.02) spawn();
    raf = requestAnimationFrame(frame);
  };

  const start = () => { if (!raf) { readAccent(); raf = requestAnimationFrame(frame); } };
  const stop = () => { cancelAnimationFrame(raf); raf = 0; };

  addEventListener('resize', resize, { passive: true });
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
  new MutationObserver(readAccent).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  resize();
  for (let i = 0; i < 3; i++) spawn();
  start();
}

// ── cold start ────────────────────────────────────────────────────

export function boot(el, logEl) {
  if (el.hidden) return { async line() {}, async gap() {}, finish() {}, get done() { return true; } };
  let done = false;
  const finish = (event) => {
    event?.preventDefault?.();
    if (done) return; done = true;
    scrollTo({ top: 0, left: 0, behavior: 'instant' });
    el.classList.add('out');
    setTimeout(() => { el.hidden = true; }, 520);
    removeEventListener('keydown', finish);
    removeEventListener('pointerdown', finish);
  };
  addEventListener('keydown', finish);
  addEventListener('pointerdown', finish);

  const wait = (ms) => new Promise((r) => setTimeout(r, REDUCED ? 0 : ms));

  return {
    async line(text, { pad = 28, result = '', cls = 'b', speed = 6 } = {}) {
      if (done) return;
      const row = document.createElement('span');
      logEl.appendChild(row);
      const label = text.padEnd(pad, ' ').replace(/ /g, ' ');
      if (REDUCED) row.innerHTML = `<u>${label}</u>`;
      else {
        for (let i = 0; i < label.length; i++) {
          row.innerHTML = `<u>${label.slice(0, i + 1)}</u>`;
          if (i % 2 === 0) await wait(speed);
        }
      }
      if (result) {
        await wait(40);
        row.innerHTML += ` <${cls}>${result}</${cls}>`;
      }
      logEl.appendChild(document.createTextNode('\n'));
    },
    async gap(ms = 120) { await wait(ms); },
    finish,
    get done() { return done; },
  };
}

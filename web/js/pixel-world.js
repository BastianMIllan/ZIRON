const TAU = Math.PI * 2;
const fract = (n) => n - Math.floor(n);
const noise = (n) => fract(Math.sin(n * 127.1 + 311.7) * 43758.5453);

// All effects share a 20 fps clock. The image stays at its native pixel-art scale.
export function createPixelWorld({ hero, image, paused: initiallyPaused, scene = false, horizon = .697, desktopHorizon = horizon }) {
  const landscape = document.createElement('canvas');
  landscape.className = 'hero-world';
  landscape.setAttribute('aria-hidden', 'true');
  hero.prepend(landscape);
  const atmosphere = document.createElement('canvas');
  atmosphere.id = 'pixel-atmosphere';
  atmosphere.setAttribute('aria-hidden', 'true');
  document.body.prepend(atmosphere);
  const ctx = landscape.getContext('2d');
  const ambient = atmosphere.getContext('2d');
  if (!ctx || !ambient) return { setPaused() {} };
  const source = document.createElement('canvas');
  const sourceCtx = source.getContext('2d');
  const tiles = [...document.querySelectorAll('.band')].map((section, index) => {
    const canvas = document.createElement('canvas');
    canvas.className = 'band-art';
    canvas.width = 112;
    canvas.height = 70;
    canvas.setAttribute('aria-hidden', 'true');
    section.prepend(canvas);
    return { section, canvas, ctx: canvas.getContext('2d'), index, visible: false };
  });
  let paused = initiallyPaused;
  let heroVisible = true;
  let raf = 0, last = 0, elapsed = 0;
  let waterline = 0;
  let scroll = window.scrollY;
  let px = 0, py = 0;
  let accent = '#ff742b';
  let previousActivity = null;
  const palette = ['#ff5717', '#ff852b', '#ffc05b', '#d9dab6'];

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.target === hero) heroVisible = entry.isIntersecting;
      else {
        const tile = tiles.find((item) => item.section === entry.target);
        if (tile) tile.visible = entry.isIntersecting;
      }
    }
    render();
  }, { rootMargin: '60px' });
  observer.observe(hero);
  tiles.forEach((tile) => observer.observe(tile.section));

  function cacheLandscape() {
    if (!image.complete || !image.naturalWidth) return;
    source.width = landscape.width;
    source.height = landscape.height;
    const mobileScene = scene && matchMedia('(max-width: 600px)').matches;
    const scale = mobileScene ? source.height / image.naturalHeight
      : Math.max(source.width / image.naturalWidth, source.height / image.naturalHeight);
    const width = image.naturalWidth * scale, height = image.naturalHeight * scale;
    const mobile = hero.clientWidth <= 600;
    const x = mobileScene ? source.width - width : (source.width - width) * (mobile ? .7 : .5);
    const y = mobileScene ? 0 : (source.height - height) * (scene ? .5 : mobile ? .5 : .58);
    sourceCtx.imageSmoothingEnabled = false;
    sourceCtx.fillStyle = '#080909';
    sourceCtx.fillRect(0, 0, source.width, source.height);
    sourceCtx.drawImage(image, Math.round(x), Math.round(y), Math.ceil(width), Math.ceil(height));
    waterline = Math.round(y + height * (scene && !mobileScene ? desktopHorizon : horizon));
    landscape.classList.add('loaded');
    render();
  }

  function resize() {
    landscape.width = Math.ceil(hero.clientWidth / 3);
    landscape.height = Math.ceil(hero.clientHeight / 3);
    atmosphere.width = Math.ceil(innerWidth / 4);
    atmosphere.height = Math.ceil(innerHeight / 4);
    ctx.imageSmoothingEnabled = false;
    ambient.imageSmoothingEnabled = false;
    cacheLandscape();
  }

  function drawLandscape(t) {
    if (!source.width) return;
    const w = landscape.width, h = landscape.height;
    ctx.clearRect(0, 0, w, h);
    const horizon = Math.max(0, Math.min(h, waterline));
    // The sky moves by whole pixels; the mountain silhouette stays anchored.
    for (let y = 0; y < horizon; y += 3) {
      const cloud = y > horizon * .23 && y < horizon * .78;
      const drift = cloud ? Math.round(Math.sin(t * .13 + y * .023) * 1.4) : 0;
      ctx.drawImage(source, 0, y, w, Math.min(3, horizon - y), drift, y, w, Math.min(3, horizon - y));
    }
    // Independent scanline offsets give the lake a real moving reflection.
    for (let y = horizon; y < h; y += 2) {
      const depth = (y - horizon) / Math.max(1, h - horizon);
      const offset = Math.round((Math.sin(y * .42 - t * 2) + Math.sin(y * .17 + t * .85)) * (1 + depth * 3));
      ctx.drawImage(source, 0, y, w, Math.min(2, h - y), offset, y, w, Math.min(2, h - y));
    }
    for (let i = 0; i < 52; i++) {
      const phase = fract(noise(i + 12) + t * (.016 + noise(i + 40) * .027));
      const x = Math.round(noise(i + 110) * w + Math.sin(t * .5 + i) * 3 + px * 2);
      const y = Math.round(horizon - phase * horizon * .92 + py);
      const alpha = Math.sin(phase * Math.PI) * (.25 + noise(i + 89) * .55);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = palette[i % palette.length];
      ctx.fillRect(x, y, i % 8 === 0 ? 2 : 1, i % 8 === 0 ? 2 : 1);
    }
    ctx.globalAlpha = 1;
  }

  function drawAtmosphere(t) {
    const w = atmosphere.width, h = atmosphere.height;
    ambient.clearRect(0, 0, w, h);
    // A low horizon continues below the hero without competing with the ledger.
    if (image.complete && image.naturalWidth) {
      ambient.globalAlpha = .14;
      const artHeight = w / (image.naturalWidth / image.naturalHeight);
      ambient.drawImage(image, 0, h - artHeight + h * .23, w, artHeight);
    }
    const grid = 14;
    const shift = Math.floor(scroll * .035) % grid;
    ambient.fillStyle = accent;
    ambient.globalAlpha = .12;
    for (let x = 6; x < w; x += grid) {
      for (let y = -shift; y < h; y += grid) ambient.fillRect(x, y, .5, .5);
    }
    for (let i = 0; i < 34; i++) {
      const phase = fract(noise(i * 7 + 1) + t * (.012 + noise(i) * .012));
      const x = Math.round(noise(i + 242) * w + Math.sin(i + t * .15) * 3);
      const y = Math.round(h * (1 - phase));
      ambient.globalAlpha = Math.sin(phase * Math.PI) * .4;
      ambient.fillStyle = palette[i % 4];
      ambient.fillRect(x, y, 1, i % 4 === 0 ? 2 : 1);
    }
    for (let i = 0; i < 5; i++) {
      const x = Math.round(noise(i + 33) * (w / grid)) * grid + 6;
      const y = Math.round(fract(t * .045 + i * .19) * (h + 30)) - 15;
      ambient.globalAlpha = .3;
      ambient.fillStyle = i % 2 ? '#b4ddba' : accent;
      ambient.fillRect(x, y, 1, 4);
      ambient.globalAlpha = .07;
      ambient.fillRect(x, y - 16, 1, 16);
    }
    ambient.globalAlpha = 1;
  }

  function drawTile(tile, t) {
    const c = tile.ctx;
    if (!c) return;
    c.clearRect(0, 0, 112, 70);
    const mode = tile.index % 3;
    if (mode === 0) {
      // A field of rising stepped columns echoes the burn-to-seal pipeline.
      for (let x = 0; x < 28; x++) {
        const height = Math.round(4 + (Math.sin(x * .43 - t * .8) + 1) * 7 + (Math.sin(x * .21 + t * .5) + 1) * 5);
        for (let y = 0; y < height; y++) {
          c.fillStyle = y === height - 1 ? '#ffc75f' : y > height - 4 ? accent : '#59230f';
          c.globalAlpha = .25 + y / height * .6;
          c.fillRect(x * 4, 64 - y * 2, 2, 1);
        }
      }
    } else if (mode === 1) {
      for (let ring = 0; ring < 9; ring++) {
        const phase = fract(t * .09 + ring / 9);
        const r = Math.round(phase * 33);
        c.globalAlpha = Math.sin(phase * Math.PI) * .7;
        c.strokeStyle = ring % 3 === 0 ? '#ffd36f' : accent;
        c.lineWidth = 1;
        c.beginPath();
        for (let p = 0; p <= 8; p++) {
          const a = p / 8 * TAU + Math.PI / 8;
          const x = Math.round(56 + Math.cos(a) * r) + .5;
          const y = Math.round(35 + Math.sin(a) * r) + .5;
          if (!p) c.moveTo(x, y); else c.lineTo(x, y);
        }
        c.stroke();
      }
    } else {
      for (let i = 0; i < 140; i++) {
        const wave = Math.sin(Math.floor(i / 14) * .55 + i % 14 * .25 - t * .8);
        c.globalAlpha = .12 + Math.max(0, wave) * .75;
        c.fillStyle = i % 11 === 0 ? '#b4ddba' : accent;
        c.fillRect(13 + i % 14 * 6, 7 + Math.floor(i / 14) * 6, 3, 3);
      }
    }
    c.globalAlpha = 1;
  }

  function render() {
    if (heroVisible) drawLandscape(elapsed);
    drawAtmosphere(elapsed);
    for (const tile of tiles) if (tile.visible) drawTile(tile, elapsed);
  }

  function tick(now) {
    raf = requestAnimationFrame(tick);
    if (now - last < 50) return;
    if (last) elapsed += Math.min((now - last) / 1000, .1);
    last = now;
    render();
  }

  function sync() {
    cancelAnimationFrame(raf);
    raf = 0;
    last = 0;
    document.documentElement.dataset.motion = paused || document.hidden ? 'paused' : 'running';
    if (!paused && !document.hidden) raf = requestAnimationFrame(tick);
    render();
  }

  hero.addEventListener('pointermove', (event) => {
    if (paused || event.pointerType === 'touch') return;
    const box = hero.getBoundingClientRect();
    px = (event.clientX - box.left) / box.width - .5;
    py = (event.clientY - box.top) / box.height - .5;
  }, { passive: true });
  hero.addEventListener('pointerleave', () => { px = 0; py = 0; });
  addEventListener('scroll', () => {
    scroll = window.scrollY;
    const progress = scroll / Math.max(1, document.documentElement.scrollHeight - innerHeight);
    document.documentElement.style.setProperty('--page-progress', progress);
  }, { passive: true });
  addEventListener('resize', resize, { passive: true });
  new ResizeObserver(resize).observe(hero);
  image.addEventListener('load', cacheLandscape);
  document.addEventListener('visibilitychange', sync);
  addEventListener('pagehide', () => cancelAnimationFrame(raf));
  addEventListener('pageshow', sync);
  new MutationObserver(() => {
    accent = getComputedStyle(document.documentElement).getPropertyValue('--gold').trim();
    if (paused) render();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  document.addEventListener('ziron:activity', ({ detail }) => {
    if (previousActivity && !paused) {
      for (const [key, selector] of [['burns', '.panel-sol'], ['accepted', '.panel-zec'], ['rejected', '.panel-state']]) {
        if (detail[key] !== previousActivity[key]) {
          const panel = document.querySelector(selector);
          if (!panel) continue;
          panel.classList.remove('activity-pulse');
          requestAnimationFrame(() => panel.classList.add('activity-pulse'));
        }
      }
    }
    previousActivity = detail;
  });
  document.addEventListener('animationend', (event) => {
    if (event.animationName === 'activity-pulse') event.target.classList.remove('activity-pulse');
  });
  resize();
  sync();
  return { setPaused(value) { paused = value; sync(); } };
}

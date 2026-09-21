// Assemble the cut from the capture.
//
// The capture wrote down when each beat happened, where on screen it happened,
// and where the pointer was throughout. This turns that into the composition:
// which stretches of footage to keep, what the camera does over each, where
// the cursor is, and what surrounds it all.
//
// Generated rather than hand-written so re-shooting stays cheap. Change a
// dwell in capture.mjs, run it again, run this, and the edit still lines up,
// because every cut point is a named beat rather than a timestamp.
//
// The numbers here are not taste. They were measured off thirteen reference
// launch films — Linear, Framer, Raycast, Figma, Superhuman, Rive, Vercel,
// Apple among them — and the load-bearing ones are noted where used:
//
//   · a cut every 3 to 5 seconds, not one long push
//   · inside a held shot the camera barely moves, under 1% scale per second
//   · a punch-in is fast and then STOPS: ~420ms, then hold, then cut
//   · the screen is never the whole frame; it is a plate inside a lit stage
//   · the cursor is enormous by real-world standards, and it causes things
//
//   node build-composition.mjs

import { readFile, writeFile } from 'node:fs/promises';

// ── the frame ───────────────────────────────────────────────────────

const FRAME_W = 1920;
const FRAME_H = 1080;
const FPS = 60;
const SRC = 'assets/take.mp4';

// The plate: the captured screen, inside the frame with room around it. 176px
// of margin each side and 99px top and bottom clears the 90% title-safe box
// (96 / 54) comfortably.
const PLATE_W = 1568;
const PLATE_H = 882;
const PLATE_X = (FRAME_W - PLATE_W) / 2;
const PLATE_Y = (FRAME_H - PLATE_H) / 2;
const CHROME_H = 30;

const { marks, pointer = [], viewport } = JSON.parse(await readFile('footage/marks.json', 'utf8'));

// Everything the capture recorded is in capture pixels, and the plate is a
// different size. One factor converts the lot. Getting this wrong is what made
// the first cut frame the wrong regions.
const CAP_W = viewport?.w ?? 1600;
const K = PLATE_W / CAP_W;

const at = (name) => {
  const m = marks.find((x) => x.name === name || x.name.startsWith(name));
  if (!m) throw new Error(`no beat called ${name}`);
  return m.at;
};
const boxOf = (name) => {
  const m = marks.find((x) => x.name === name || x.name.startsWith(name));
  return m?.box ?? null;
};

const r3 = (v) => Number(v.toFixed(3));

// ── the camera ──────────────────────────────────────────────────────

/**
 * A transform that frames a captured box.
 *
 * Scale 1 shows the whole plate. The reference films punch to about 1.4 or 1.5
 * and stop; they do not creep past 2, because captured UI goes soft. The
 * translation is clamped to the plate's own edges, since a camera move that
 * reveals what is behind the screen has gone wrong.
 */
function frame(box, { zoom = 1.45, focusW = null, max = 1.9 } = {}) {
  if (!box) return { s: 1, x: 0, y: 0 };

  const useW = focusW && focusW < box.w ? focusW : box.w;
  const w = useW * K;
  const h = box.h * K;
  const cx = (box.x + useW / 2) * K;
  const cy = (box.y + box.h / 2) * K;

  const fit = Math.min(PLATE_W / (w + 120), (PLATE_H - CHROME_H) / (h + 120));
  const s = Math.min(max, Math.max(1, Math.min(zoom, Math.max(fit, 1))));

  const limX = ((s - 1) * PLATE_W) / 2;
  const limY = ((s - 1) * PLATE_H) / 2;
  const clamp = (v, lim) => Math.max(-lim, Math.min(lim, v));

  return {
    s: Number(s.toFixed(4)),
    x: r3(clamp(-(cx - PLATE_W / 2) * s, limX)),
    y: r3(clamp(-(cy - (PLATE_H - CHROME_H) / 2) * s, limY)),
  };
}

const WIDE = { s: 1, x: 0, y: 0 };

/** A held pose: the same framing, drifting by a fraction of a percent. */
const drift = (pose, by) => ({ s: Number((pose.s * by).toFixed(4)), x: pose.x, y: pose.y });

// ── the cut ─────────────────────────────────────────────────────────

const SHOTS = [
  // One long establishing shot at the front. Every reference film does this
  // and then accelerates. Tilted, because a flat capture reads as a screenshot.
  { key: 'open', from: at('open') - 1.6, to: at('launch-form') - 0.2, look: 'hold', pose: WIDE, tilt: true,
    note: 'the pad, and a wallet connecting' },

  { key: 'form-a', from: at('launch-form') - 0.2, to: at('image') + 3.6, look: 'punch',
    pose: frame(boxOf('launch-form'), { zoom: 1.28 }), note: 'the launch form' },
  { key: 'form-b', from: at('image') + 3.6, to: at('image') + 8.4, look: 'punch',
    pose: frame(boxOf('filled'), { zoom: 1.66 }), note: 'a name and a ticker' },
  { key: 'form-c', from: at('image') + 8.4, to: at('filled') + 0.8, look: 'hold',
    pose: frame(boxOf('filled'), { zoom: 1.5 }), note: 'the description' },
  { key: 'form-d', from: at('filled') + 0.8, to: at('pairs-open') - 0.3, look: 'punch',
    pose: frame(boxOf('filled'), { zoom: 1.34 }), note: 'the form, filled' },

  { key: 'pairs-a', from: at('pairs-open') - 0.3, to: at('pairs-searched') + 0.7, look: 'punch',
    pose: frame(boxOf('pairs-open'), { zoom: 1.42 }), note: '169 assets to price it in' },
  { key: 'pairs-b', from: at('pairs-searched') + 0.7, to: at('submit') - 0.3, look: 'punch',
    pose: frame(boxOf('pair-chosen'), { zoom: 1.7, focusW: 640 }), note: 'paired with ZEC' },

  { key: 'submit', from: at('submit') - 0.3, to: at('status: Waiting'), look: 'punch',
    pose: frame(boxOf('submit'), { zoom: 1.66, focusW: 580 }), note: 'the wallet signs it' },
  { key: 'live', from: at('status: Waiting'), to: at('launched') + 1.5, look: 'punch',
    pose: frame(boxOf('launched'), { zoom: 1.76, focusW: 540 }), note: 'live on Solana, paired with ZEC' },

  { key: 'record-a', from: at('launched') + 0.3, to: at('result-card') - 2.5, look: 'hold',
    pose: { s: 1.08, x: 0, y: -40 }, note: 'the launch card' },
  { key: 'record-b', from: at('result-card') - 2.5, to: at('leaving') - 0.1, look: 'punch',
    pose: frame(boxOf('result-card'), { zoom: 1.66 }), note: 'the mint, and the Zcash record' },

  { key: 'coin', from: at('coin-page') - 1.2, to: at('balance') + 1.5, look: 'punch',
    pose: frame(boxOf('coin-page'), { zoom: 1.34, focusW: 780 }), note: 'the coin has a page' },
  { key: 'figures', from: at('balance') + 1.5, to: at('burn-panel') + 1.7, look: 'hold',
    pose: WIDE, note: 'issued, claimed, not yet claimed' },

  { key: 'burn-a', from: at('burn-panel') + 1.7, to: at('burn-filled') - 4.4, look: 'punch',
    pose: frame(boxOf('burn-panel'), { zoom: 1.18 }), note: 'the Zcash address that may claim it' },
  { key: 'burn-b', from: at('burn-filled') - 4.4, to: at('burn-submit') + 0.9, look: 'hold',
    pose: frame(boxOf('burn-filled'), { zoom: 1.26 }), note: 'the amount' },
  { key: 'burned', from: at('burn-submit') + 0.9, to: at('burned') + 1.6, look: 'punch',
    pose: frame(boxOf('burned'), { zoom: 1.56, focusW: 720 }), note: 'burned' },
  { key: 'burned-b', from: at('burned') + 1.6, to: at('claim-record') - 0.4, look: 'hold',
    pose: frame(boxOf('burned'), { zoom: 1.3 }), note: 'nobody can take this claim from you' },

  { key: 'claim-a', from: at('claim-record') - 0.4, to: at('publish') + 1.0, look: 'punch',
    pose: frame(boxOf('claim-record'), { zoom: 1.38 }), note: 'the claim record' },
  { key: 'claim-b', from: at('publish') + 1.0, to: at('claimed') + 0.6, look: 'hold',
    pose: frame(boxOf('claimed'), { zoom: 1.28 }), note: 'published to Zcash' },

  // The long tail hold, tilted again, matching the open.
  { key: 'close', from: at('claimed') + 0.6, to: at('end') + 0.4, look: 'hold', pose: WIDE, tilt: true,
    note: 'the claim, on Zcash' },
];

// Cards, keyed to the shot they precede. Short: the footage is the argument.
const CARDS = {
  '@open': { kicker: 'ZIRON', line: 'Launch on Solana.\nSettle on Zcash.', hold: 3.8 },
  'form-a': { kicker: 'one', line: 'Create the coin', hold: 2.2 },
  'pairs-a': { kicker: 'two', line: 'Priced in ZEC', hold: 2.2 },
  coin: { kicker: 'three', line: 'The record is on Zcash', hold: 2.3 },
  'burn-a': { kicker: 'four', line: 'Burn it, claim it back', hold: 2.3 },
  '@end': { kicker: '', line: 'Public issuance.\nPrivate ownership.', hold: 4.4 },
};

// ── the pointer track ───────────────────────────────────────────────

const moves = [];
for (let i = 0; i < pointer.length; i++) {
  if (pointer[i].type !== 'move-start') continue;
  const end = pointer[i + 1];
  if (end?.type === 'move-end') moves.push({ t0: pointer[i].t, t1: end.t, from: pointer[i], to: end });
}
const clicks = pointer.filter((e) => e.type === 'down');

/** Where the pointer is at a source time, in plate pixels. */
function pointerAt(t) {
  let last = pointer[0] ?? { x: CAP_W / 2, y: 560 };
  for (const m of moves) {
    if (t >= m.t1) { last = m.to; continue; }
    if (t > m.t0) {
      const p = (t - m.t0) / Math.max(0.001, m.t1 - m.t0);
      return { x: (m.from.x + (m.to.x - m.from.x) * p) * K, y: (m.from.y + (m.to.y - m.from.y) * p) * K };
    }
    break;
  }
  return { x: last.x * K, y: last.y * K };
}

// ── assemble ────────────────────────────────────────────────────────

const el = [];
const tw = [];
let t = 0;

function card(spec, id) {
  const start = r3(t);
  el.push(`      <div class="clip card" id="${id}" data-start="${start}" data-duration="${spec.hold}" data-track-index="2">
        <div class="card-in">
${spec.kicker ? `          <em class="kicker">${spec.kicker}</em>\n` : ''}          <h2>${spec.line.split('\n').map((l) => `<span>${l}</span>`).join('\n            ')}</h2>
        </div>
      </div>`);
  if (spec.kicker) {
    tw.push(`  tl.fromTo("#${id} .kicker", { autoAlpha: 0, y: 14 }, { autoAlpha: 1, y: 0, duration: 0.46, ease: "power2.out", immediateRender: false }, ${r3(start + 0.16)});`);
  }
  tw.push(`  tl.fromTo("#${id} h2 span", { autoAlpha: 0, y: 30 }, { autoAlpha: 1, y: 0, duration: 0.58, stagger: 0.09, ease: "power3.out", immediateRender: false }, ${r3(start + 0.3)});`);
  tw.push(`  tl.to("#${id} .card-in", { autoAlpha: 0, y: -16, duration: 0.4, ease: "power2.in" }, ${r3(start + spec.hold - 0.44)});`);
  t = r3(t + spec.hold);
}

card(CARDS['@open'], 'card-open');

for (const shot of SHOTS) {
  if (CARDS[shot.key]) card(CARDS[shot.key], `card-${shot.key.replace('@', '')}`);

  const dur = r3(shot.to - shot.from);
  const start = r3(t);
  const id = shot.key;

  el.push(`      <!-- ${shot.note} -->
      <div class="clip shot" data-start="${start}" data-duration="${dur}" data-track-index="0">
        <div class="cam" id="cam-${id}">
          <div class="plate${shot.tilt ? ' tilted' : ''}">
            <div class="chrome"><i></i><i></i><i></i></div>
            <video
              class="screen"
              id="v-${id}"
              src="${SRC}"
              data-start="${start}"
              data-duration="${dur}"
              data-media-start="${r3(shot.from)}"
              muted
              playsinline
            ></video>
            <div class="ptr" id="ptr-${id}">
              <svg viewBox="0 0 24 34"><path d="M2 1.6 L2 28.4 L8.9 22.1 L13.2 32.4 L17.6 30.6 L13.4 20.6 L22 20.1 Z"/></svg>
              <span class="ring"></span>
            </div>
          </div>
        </div>
      </div>`);

  // ── camera ──
  //
  // A punch snaps to its framing in 420ms and then sits still. A hold is
  // already there and drifts under one per cent a second. Both are explicit
  // fromTo tweens: a bare to() records its start value lazily on first render,
  // which is wrong the moment the renderer seeks rather than plays.
  const p = shot.pose;
  if (shot.look === 'punch') {
    const from = { s: Number((p.s * 0.93).toFixed(4)), x: r3(p.x * 0.86), y: r3(p.y * 0.86) };
    tw.push(`  tl.fromTo("#cam-${id}", { scale: ${from.s}, x: ${from.x}, y: ${from.y} }, { scale: ${p.s}, x: ${p.x}, y: ${p.y}, duration: 0.42, ease: "power3.out", immediateRender: false }, ${start});`);
    const rest = r3(dur - 0.42);
    if (rest > 0.4) {
      const h = drift(p, 1.004);
      tw.push(`  tl.fromTo("#cam-${id}", { scale: ${p.s}, x: ${p.x}, y: ${p.y} }, { scale: ${h.s}, x: ${h.x}, y: ${h.y}, duration: ${rest}, ease: "none", immediateRender: false }, ${r3(start + 0.42)});`);
    }
  } else {
    const h = drift(p, 1.008);
    tw.push(`  tl.fromTo("#cam-${id}", { scale: ${p.s}, x: ${p.x}, y: ${p.y} }, { scale: ${h.s}, x: ${h.x}, y: ${h.y}, duration: ${dur}, ease: "none", immediateRender: false }, ${start});`);
  }

  // ── pointer ──
  //
  // Placed where it really was, then moved along the legs falling inside this
  // shot. The travel is re-eased here rather than replaying the capture's equal
  // steps, which are a straight line at constant speed and read as a machine.
  const p0 = pointerAt(shot.from);
  tw.push(`  tl.set("#ptr-${id}", { x: ${r3(p0.x)}, y: ${r3(p0.y)}, autoAlpha: ${shot.tilt ? 0 : 1} }, ${start});`);

  for (const m of moves) {
    if (m.t1 <= shot.from || m.t0 >= shot.to) continue;
    const a = { x: m.from.x * K, y: m.from.y * K };
    const b = { x: m.to.x * K, y: m.to.y * K };
    const travel = Math.hypot(b.x - a.x, b.y - a.y);
    // 300ms for a short hop, 520ms for a long traverse.
    const d = r3(Math.min(0.52, Math.max(0.3, 0.3 + travel / 2600)));
    const when = r3(start + Math.max(0, m.t0 - shot.from));
    if (when + d > r3(start + dur)) continue;
    tw.push(`  tl.fromTo("#ptr-${id}", { x: ${r3(a.x)}, y: ${r3(a.y)} }, { x: ${r3(b.x)}, y: ${r3(b.y)}, duration: ${d}, ease: "power2.inOut", immediateRender: false }, ${when});`);
  }

  for (const c of clicks) {
    if (c.t < shot.from || c.t > shot.to) continue;
    const when = r3(start + (c.t - shot.from));
    tw.push(`  tl.fromTo("#ptr-${id} svg", { scale: 1 }, { scale: 0.88, duration: 0.07, ease: "power2.out", immediateRender: false }, ${when});`);
    tw.push(`  tl.to("#ptr-${id} svg", { scale: 1, duration: 0.07, ease: "power2.in" }, ${r3(when + 0.07)});`);
    tw.push(`  tl.fromTo("#ptr-${id} .ring", { scale: 0, autoAlpha: 0.45 }, { scale: 1, autoAlpha: 0, duration: 0.32, ease: "power2.out", immediateRender: false }, ${when});`);
  }

  t = r3(t + dur);
}

card(CARDS['@end'], 'card-end');

const TOTAL = r3(t);

// The stage drifts a fraction of the camera, which is what makes the plate
// feel like it is in front of something rather than pasted onto it.
tw.push(`  tl.fromTo(".bloom", { xPercent: -1.1, yPercent: -0.5 }, { xPercent: 1.1, yPercent: 0.5, duration: ${TOTAL}, ease: "none", immediateRender: false }, 0);`);

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${FRAME_W}, height=${FRAME_H}" />
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"><\/script>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: ${FRAME_W}px; height: ${FRAME_H}px; overflow: hidden; background: #030406; }

      #root { width: 100%; height: 100%; position: relative; }
      .clip { position: absolute; inset: 0; overflow: hidden; }

      /* ── the stage ──────────────────────────────────────────────
         Not a wallpaper. The surround is the product's own light
         spilling off the plate: warmer and brighter beside the screen,
         falling to near black at the frame edge, so the screen stays
         the brightest thing in shot. */
      .stage { position: absolute; inset: 0; background: #030406; }
      .bloom {
        position: absolute; inset: -6%;
        background:
          radial-gradient(58% 48% at 50% 46%, rgba(255,116,43,.17) 0%, rgba(255,116,43,.05) 42%, rgba(255,116,43,0) 72%),
          radial-gradient(90% 72% at 50% 56%, rgba(74,42,124,.11) 0%, rgba(8,8,14,0) 70%);
        will-change: transform;
      }
      .grid {
        position: absolute; inset: 0;
        background-image:
          linear-gradient(rgba(255,255,255,.03) 1px, transparent 1px),
          linear-gradient(90deg, rgba(255,255,255,.03) 1px, transparent 1px);
        background-size: 96px 96px;
        /* Transparent where the plate covers it, strongest in the margin
           band where it is actually seen. */
        -webkit-mask-image: radial-gradient(60% 56% at 50% 50%, transparent 56%, #000 92%);
        mask-image: radial-gradient(60% 56% at 50% 50%, transparent 56%, #000 92%);
      }

      /* ── the plate ────────────────────────────────────────────── */
      .cam { position: absolute; inset: 0; will-change: transform; transform-origin: 50% 50%; }
      .plate {
        position: absolute;
        left: ${PLATE_X}px; top: ${PLATE_Y}px;
        width: ${PLATE_W}px; height: ${PLATE_H}px;
        border-radius: 14px; overflow: hidden;
        background: #07080a;
        box-shadow:
          0 2px 0 rgba(255,255,255,.055) inset,
          0 0 0 1px rgba(255,255,255,.07),
          0 42px 120px rgba(0,0,0,.72),
          0 8px 28px rgba(0,0,0,.5);
      }
      /* Matched to Linear's measured 9.4 degrees off vertical. rotateZ
         carries most of it; rotateY alone leans the wrong way once the
         perspective divide is applied. */
      .plate.tilted {
        transform: perspective(1600px) rotateY(-14deg) rotateX(3deg) rotateZ(-8deg) scale(.88);
        transform-origin: 50% 50%;
      }
      .chrome {
        position: absolute; top: 0; left: 0; right: 0; height: ${CHROME_H}px;
        background: linear-gradient(#141519, #101115);
        border-bottom: 1px solid rgba(255,255,255,.05);
        display: flex; align-items: center; gap: 7px; padding-left: 14px;
        z-index: 3;
      }
      .chrome i { width: 9px; height: 9px; border-radius: 50%; background: #2c2e34; }
      .screen {
        position: absolute; top: ${CHROME_H}px; left: 0;
        width: ${PLATE_W}px; height: ${PLATE_H - CHROME_H}px;
        object-fit: cover; object-position: top center; display: block;
      }

      /* ── the pointer ────────────────────────────────────────────
         Deliberately oversized. Measured on reference films at 9 to 20
         per cent of frame height; a real-size cursor is invisible at
         this scale and a click reads as nothing happening. */
      .ptr { position: absolute; top: ${CHROME_H}px; left: 0; width: 0; height: 0; z-index: 4; }
      .ptr svg { position: absolute; width: 58px; height: 82px; overflow: visible; }
      .ptr svg path {
        fill: #f5f3f0;
        stroke: #07080a; stroke-width: 1.6; stroke-linejoin: round;
        filter: drop-shadow(0 6px 14px rgba(0,0,0,.55));
      }
      .ptr .ring {
        position: absolute; left: -54px; top: -54px; width: 108px; height: 108px;
        border-radius: 50%; border: 3px solid #ff742b; opacity: 0;
      }

      .vignette {
        position: absolute; inset: 0; pointer-events: none; z-index: 90;
        background: radial-gradient(ellipse at 50% 50%, rgba(0,0,0,0) 48%, rgba(0,0,0,.62) 100%);
      }

      /* ── cards ──────────────────────────────────────────────── */
      .card { background: #030406; display: grid; place-items: center; z-index: 50; }
      .card-in { text-align: center; padding: 0 120px; }
      .kicker {
        display: block; margin-bottom: 26px;
        font: 500 21px/1 ui-monospace, "Cascadia Code", Consolas, monospace;
        letter-spacing: .36em; text-transform: uppercase; color: #ff742b;
      }
      .card h2 {
        font: 650 82px/1.16 "Segoe UI", Inter, system-ui, sans-serif;
        letter-spacing: -.026em; color: #f2f3f5;
      }
      .card h2 span { display: block; }
    </style>
  </head>
  <body>
    <div
      id="root"
      data-composition-id="main"
      data-start="0"
      data-duration="${TOTAL}"
      data-width="${FRAME_W}"
      data-height="${FRAME_H}"
      data-fps="${FPS}"
    >
      <div class="stage">
        <div class="bloom"></div>
        <div class="grid"></div>
      </div>

${el.join('\n')}

      <div class="vignette"></div>
    </div>
    <script>
      const tl = gsap.timeline({ paused: true });

${tw.join('\n')}

      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = tl;
      tl.seek(0);
    <\/script>
  </body>
</html>
`;

await writeFile('index.html', html);

const cuts = SHOTS.length + Object.keys(CARDS).length;
console.log(`  ${SHOTS.length} shots, ${Object.keys(CARDS).length} cards, ${clicks.length} clicks, ${moves.length} pointer moves`);
for (const s of SHOTS) {
  console.log(`    ${s.key.padEnd(10)} ${(s.to - s.from).toFixed(1).padStart(5)}s  ${s.look.padEnd(5)}  ${s.note}`);
}
console.log(`\n  ${TOTAL}s at ${FPS}fps, ${FRAME_W}x${FRAME_H}`);
console.log(`  ${(cuts / (TOTAL / 60)).toFixed(1)} cuts per minute (references run 9 to 23)`);

// Assemble the cut from the capture.
//
// The capture wrote down when each beat happened and where on screen it
// happened. This turns that into the composition: which stretches of footage
// to keep, what the camera does over each of them, and the cards between.
//
// It is generated rather than hand-written so that re-shooting is cheap. Change
// a dwell in capture.mjs, run it again, run this, and the edit still lines up,
// because every cut point is a named beat rather than a number somebody typed.
//
//   node build-composition.mjs

import { readFile, writeFile } from 'node:fs/promises';

const FRAME = 1080;
const FPS = 60;
const SRC = 'assets/take.mp4';

const { marks } = JSON.parse(await readFile('footage/marks.json', 'utf8'));
const at = (name) => {
  const m = marks.find((x) => x.name === name || x.name.startsWith(name));
  if (!m) throw new Error(`no beat called ${name}`);
  return m.at;
};
const boxOf = (name) => {
  const m = marks.find((x) => x.name === name || x.name.startsWith(name));
  return m?.box ?? null;
};

// ── the camera ──────────────────────────────────────────────────────

/**
 * A transform that frames `box` inside the square.
 *
 * The source is the same size as the frame, so scale 1 is the whole page and
 * anything above it is a punch-in. The translation is clamped to the scaled
 * image's own edges, because a camera move that reveals the background is a
 * camera move that has gone wrong.
 */
function frame(box, { zoom = null, pad = 90, max = 2.3, focusW = null, focusH = null } = {}) {
  if (!box) return { s: 1, x: 0, y: 0 };

  // Frame the part that carries the meaning, not the element's whole box.
  //
  // The coin page is a desktop layout in a square, so its panels run almost
  // the full width and fitting one whole means not zooming at all. The text
  // inside them starts at the left, so a narrower window anchored there holds
  // the words and drops the empty right-hand side.
  if (focusW && focusW < box.w) box = { ...box, w: focusW };
  if (focusH && focusH < box.h) box = { ...box, h: focusH };

  // The zoom that still fits the whole box, with breathing room. A requested
  // zoom is an intent, not a licence to crop: the token page's panels run
  // nearly the full width, and asking for 1.5 on a 994px box pushes its own
  // text off the frame. Intent is honoured up to the point it would cut.
  const fit = Math.min(FRAME / (box.w + pad * 2), FRAME / (box.h + pad * 2));
  const s = Math.min(max, Math.max(1, Math.min(zoom ?? fit, Math.max(fit, 1))));
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;

  const limit = ((s - 1) * FRAME) / 2;
  const clamp = (v) => Math.max(-limit, Math.min(limit, v));

  return {
    s: Number(s.toFixed(4)),
    x: Number(clamp(-(cx - FRAME / 2) * s).toFixed(1)),
    y: Number(clamp(-(cy - FRAME / 2) * s).toFixed(1)),
  };
}

const wide = { s: 1, x: 0, y: 0 };

// ── the cut ─────────────────────────────────────────────────────────
//
// `from`/`to` are source seconds. `a`/`b` are the camera at the start and end
// of the shot; one pose means the camera holds.

const SHOTS = [
  {
    key: 'open',
    from: at('open') - 0.5, to: at('launch-form'),
    a: { s: 1.06, x: 0, y: 0 }, b: wide,
    note: 'the pad, and a wallet connecting',
  },
  {
    key: 'form',
    from: at('launch-form'), to: at('pairs-open') - 0.1,
    a: frame(boxOf('launch-form'), { zoom: 1.32 }),
    b: frame(boxOf('filled'), { zoom: 1.75 }),
    note: 'naming the coin',
  },
  {
    key: 'pairs',
    from: at('pairs-open') - 0.1, to: at('submit') - 0.2,
    a: frame(boxOf('pairs-open'), { zoom: 1.5 }),
    b: frame(boxOf('pair-chosen'), { zoom: 1.9 }),
    note: '169 assets, and ZEC among them',
  },
  {
    key: 'submit',
    from: at('submit') - 0.2, to: at('launched') + 1.2,
    a: frame(boxOf('submit'), { zoom: 1.7, focusW: 520, pad: 40 }),
    b: frame(boxOf('launched'), { zoom: 2.0, focusW: 460, pad: 40 }),
    note: 'approve, broadcast, live',
  },
  {
    key: 'record',
    from: at('launched') + 1.2, to: at('coin-page') - 0.4,
    a: { s: 1.12, x: 0, y: -60 },
    b: frame(boxOf('result-card'), { zoom: 1.85 }),
    note: 'the mint, and the Zcash record beside it',
  },
  {
    key: 'coin',
    from: at('coin-page') - 0.4, to: at('burn-panel'),
    a: frame(boxOf('coin-page'), { zoom: 1.35, focusW: 640, pad: 40 }),
    b: { s: 1.04, x: 0, y: 0 },
    note: 'the coin has a page',
  },
  {
    key: 'burn',
    from: at('burn-panel'), to: at('burned') - 1.2,
    a: frame(boxOf('burn-panel'), { zoom: 1.15, pad: 26 }),
    b: frame(boxOf('burn-submit'), { zoom: 1.75, focusW: 560, pad: 40 }),
    note: 'naming the Zcash address that may claim it',
  },
  {
    key: 'burned',
    from: at('burned') - 1.2, to: at('claim-record') + 0.6,
    a: frame(boxOf('burned'), { zoom: 2.0, focusW: 430, pad: 34 }),
    b: frame(boxOf('claim-record'), { zoom: 1.45, focusW: 700, pad: 34 }),
    note: 'burned, and the claim record it produced',
  },
  {
    key: 'claim',
    from: at('claim-record') + 0.6, to: at('end') + 0.4,
    a: frame(boxOf('publish-ready'), { zoom: 1.7, focusW: 520, pad: 36 }),
    b: frame(boxOf('claimed'), { zoom: 1.5, focusW: 620, pad: 36 }),
    note: 'published to Zcash',
  },
];

// Cards, keyed to the shot they precede. Short: the footage is the argument.
const CARDS = {
  '@open': { kicker: 'ZIRON', line: 'Launch on Solana.\nSettle on Zcash.', hold: 3.6 },
  form: { kicker: 'one', line: 'Create the coin', hold: 2.3 },
  submit: { kicker: 'two', line: 'Priced in ZEC', hold: 2.3 },
  coin: { kicker: 'three', line: 'The record is on Zcash', hold: 2.4 },
  claim: { kicker: 'four', line: 'Claim it, shielded', hold: 2.4 },
  '@end': { kicker: '', line: 'Public issuance.\nPrivate ownership.', hold: 4.6 },
};

// ── assemble ────────────────────────────────────────────────────────

const el = [];
const tweens = [];
let t = 0;
const round = (v) => Number(v.toFixed(3));

function card(spec, id) {
  const start = round(t);
  el.push(`      <div class="clip card" id="${id}" data-start="${start}" data-duration="${spec.hold}" data-track-index="1">
        <div class="card-in">
          ${spec.kicker ? `<em class="kicker">${spec.kicker}</em>` : ''}
          <h2>${spec.line.split('\n').map((l) => `<span>${l}</span>`).join('\n          ')}</h2>
        </div>
      </div>`);
  // Lines rise in, the whole card leaves. Nothing loops, nothing waits on time.
  // Only when there is one: a tween with no target is a warning at best and a
  // silently missing animation at worst.
  if (spec.kicker) {
    tweens.push(`  tl.fromTo("#${id} .kicker", { autoAlpha: 0, y: 16 }, { autoAlpha: 1, y: 0, duration: 0.5, ease: "power2.out" }, ${start + 0.15});`);
  }
  tweens.push(`  tl.fromTo("#${id} h2 span", { autoAlpha: 0, y: 34 }, { autoAlpha: 1, y: 0, duration: 0.62, stagger: 0.1, ease: "power3.out" }, ${start + 0.3});`);
  tweens.push(`  tl.to("#${id} .card-in", { autoAlpha: 0, y: -18, duration: 0.42, ease: "power2.in" }, ${round(start + spec.hold - 0.45)});`);
  t = round(t + spec.hold);
}

if (CARDS['@open']) card(CARDS['@open'], 'card-open');

for (const shot of SHOTS) {
  if (CARDS[shot.key]) card(CARDS[shot.key], `card-${shot.key}`);

  const dur = round(shot.to - shot.from);
  const start = round(t);
  const id = `shot-${shot.key}`;

  // The video is the timed element, because the framework owns media playback
  // and resolves the source frame from the media element's own data-start. The
  // camera is an untimed wrapper around it: transforming the timed element
  // itself would fight the runtime for the same properties.
  el.push(`      <!-- ${shot.note} -->
      <div class="cam" id="${id}">
        <video
          class="clip"
          id="v-${shot.key}"
          src="${SRC}"
          data-start="${start}"
          data-duration="${dur}"
          data-media-start="${round(shot.from)}"
          data-track-index="0"
          muted
          playsinline
        ></video>
      </div>`);

  const a = shot.a;
  const b = shot.b ?? shot.a;
  const same = a.s === b.s && a.x === b.x && a.y === b.y;

  tweens.push(same
    ? `  tl.set("#${id}", { scale: ${a.s}, x: ${a.x}, y: ${a.y} }, ${start});`
    : `  tl.fromTo("#${id}", { scale: ${a.s}, x: ${a.x}, y: ${a.y} }, { scale: ${b.s}, x: ${b.x}, y: ${b.y}, duration: ${dur}, ease: "sine.inOut" }, ${start});`);

  t = round(t + dur);
}

if (CARDS['@end']) card(CARDS['@end'], 'card-end');

const TOTAL = round(t);

const html = `<!doctype html>
<html lang="en" data-resolution="square">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=1080, height=1080" />
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"><\/script>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: 1080px; height: 1080px; overflow: hidden; background: #07080a; }

      #root { width: 100%; height: 100%; position: relative; }

      .clip { position: absolute; inset: 0; overflow: hidden; }

      /* The camera. Transformed; never the clip itself, which the framework
         owns for visibility. */
      .cam {
        position: absolute; inset: 0;
        will-change: transform;
        transform-origin: 50% 50%;
      }
      .cam > video { position: absolute; inset: 0; width: 1080px; height: 1080px; object-fit: cover; display: block; }

      /* Keeps the eye centred once the camera is in close. */
      .vignette {
        position: absolute; inset: 0; pointer-events: none;
        background: radial-gradient(ellipse at 50% 50%, rgba(0,0,0,0) 52%, rgba(0,0,0,.55) 100%);
      }

      .card { background: #07080a; display: grid; place-items: center; }
      .card-in { text-align: center; padding: 0 96px; }
      .kicker {
        display: block; margin-bottom: 26px;
        font: 500 22px/1 ui-monospace, "Cascadia Code", Consolas, monospace;
        letter-spacing: .34em; text-transform: uppercase; color: #ff742b;
      }
      .card h2 {
        font: 650 76px/1.18 "Segoe UI", Inter, system-ui, sans-serif;
        letter-spacing: -.025em; color: #f2f3f5;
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
      data-width="1080"
      data-height="1080"
      data-fps="${FPS}"
    >
${el.join('\n')}
    </div>
    <script>
      const tl = gsap.timeline({ paused: true });

${tweens.join('\n')}

      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = tl;
      tl.seek(0);
    <\/script>
  </body>
</html>
`;

await writeFile('index.html', html);

console.log(`  ${SHOTS.length} shots, ${Object.keys(CARDS).length} cards`);
for (const s of SHOTS) console.log(`    ${s.key.padEnd(8)} ${(s.to - s.from).toFixed(1)}s  ${s.note}`);
console.log(`\n  ${TOTAL}s at ${FPS}fps -> index.html`);

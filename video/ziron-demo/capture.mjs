// Perform the launch, burn and claim, and record it.
//
// This drives the pad's demo mode through the whole arc at a pace meant to be
// watched rather than a pace meant to be fast. Every beat is a named step with
// its own dwell, so a shot that reads badly can be retimed here without
// touching the app and without re-shooting the rest.
//
// The recording is the raw material. Nothing here crops, zooms or cuts; that
// is the composition's job, and keeping the two separate means the expensive
// half (this) does not have to be repeated when the cheap half changes.
//
//   node capture.mjs [--headed] [--out shots]
//
// Requires the pad running locally with ZIRON_DEV=1 on :4199.

import { chromium } from 'playwright';
import { mkdir, rm, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

const PAD = process.env.PAD ?? 'http://127.0.0.1:4199';
const OUT = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : 'footage';
const HEADED = process.argv.includes('--headed');

// 1:1, because that is where this is going. The pad is a wide layout, so the
// square is a window onto it rather than the whole thing, and the composition
// moves that window around.
const W = 1080;
const H = 1080;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The coin's artwork, drawn in the page.
 *
 * A placeholder pixel scaled up to fill the preview is a red block, and a red
 * block is the first thing anyone watching looks at. Drawing a real 512px mark
 * costs nothing, keeps the capture self-contained with no asset to ship
 * alongside it, and is deterministic because nothing here is random.
 */
const MARK = `
  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  const g = c.getContext('2d');
  g.fillStyle = '#0b0608'; g.fillRect(0, 0, 512, 512);

  const glow = g.createRadialGradient(256, 250, 20, 256, 250, 300);
  glow.addColorStop(0, '#ffd08a');
  glow.addColorStop(0.35, '#ff742b');
  glow.addColorStop(1, '#3a0d05');
  g.fillStyle = glow; g.fillRect(0, 0, 512, 512);

  // A blocky Z, drawn as cells so it reads as the pad's pixel mark rather
  // than as a font that happens to be installed on the capture machine.
  const cell = 46, ox = 118, oy = 122;
  const rows = [
    [1,1,1,1,1,1],
    [0,0,0,0,1,0],
    [0,0,0,1,0,0],
    [0,0,1,0,0,0],
    [0,1,0,0,0,0],
    [1,1,1,1,1,1],
  ];
  rows.forEach((row, y) => row.forEach((on, x) => {
    if (!on) return;
    g.fillStyle = (x + y) % 3 === 0 ? '#2a0f06' : '#140705';
    g.fillRect(ox + x * cell, oy + y * cell, cell - 3, cell - 3);
  }));
  return new Promise((res) => c.toBlob((b) => res(b), 'image/png'));
`;

/** Beats, in milliseconds. The only numbers in this file worth tuning. */
const HOLD = {
  settle: 2200,          // after a page paints, before anything moves
  read: 2600,            // long enough to read a heading, twice
  beforeType: 700,
  afterType: 1100,
  keystroke: 62,         // typing that looks like typing
  betweenFields: 700,
  beforeSubmit: 1400,
  launchWatch: 16_000,
  burnWatch: 9_000,
  claimWatch: 7_000,
  final: 3400,
};

const marks = [];
const t0 = () => Date.now();
let started = 0;

/**
 * Record when each beat began, and where on screen it happened.
 *
 * The box is what lets the composition punch in on the right thing. Measuring
 * it here, from the live page, beats guessing coordinates from a screenshot and
 * survives any layout change without the edit having to be redone.
 */
async function mark(page, name, selector = null) {
  const at = (Date.now() - started) / 1000;
  let box = null;
  if (selector && page) {
    box = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return {
        x: Math.round(r.x), y: Math.round(r.y),
        w: Math.round(r.width), h: Math.round(r.height),
      };
    }, selector).catch(() => null);
  }
  marks.push({ name, at: Number(at.toFixed(3)), ...(box ? { box } : {}) });
  console.log(`  ${at.toFixed(2).padStart(7)}s  ${name}${box ? `  [${box.x},${box.y} ${box.w}x${box.h}]` : ''}`);
}

/** Type into a field the way a person does. */
async function type(page, selector, text) {
  await page.click(selector);
  await sleep(HOLD.beforeType);
  await page.type(selector, text, { delay: HOLD.keystroke });
  await sleep(HOLD.afterType);
}

/** Click the first element whose text matches. */
async function clickText(page, pattern, { within = 'body' } = {}) {
  const handle = await page.evaluateHandle(({ pattern, within }) => {
    const re = new RegExp(pattern, 'i');
    const root = document.querySelector(within) ?? document.body;
    return [...root.querySelectorAll('button, a')].find((el) => re.test(el.textContent ?? ''));
  }, { pattern, within });
  const el = handle.asElement();
  if (!el) throw new Error(`nothing to click matching /${pattern}/`);
  await el.click();
}

/**
 * Connect, unless the pad has already done it.
 *
 * The pad remembers the last wallet and reconnects it silently on the next
 * page, which is correct and means the coin page opens with no connect button
 * on it at all.
 */
async function connectWallet(page) {
  const needed = await page.evaluate(() =>
    [...document.querySelectorAll('button, a')].some((el) => /connect/i.test(el.textContent ?? '')));
  if (!needed) return false;

  await clickText(page, 'connect');
  await sleep(700);
  await clickText(page, 'Demo Wallet');
  await sleep(1500);
  return true;
}

async function run() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  const browser = await chromium.launch({ headless: !HEADED });
  const context = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: 2,               // retina capture, so a punch-in stays sharp
    recordVideo: { dir: OUT, size: { width: W, height: H } },
    colorScheme: 'dark',
    reducedMotion: 'no-preference',
  });
  const page = await context.newPage();

  started = t0();

  // ── the pad, before anything ──────────────────────────────────────
  await page.goto(`${PAD}/?demo=reset`, { waitUntil: 'networkidle' });
  await sleep(HOLD.settle);
  await mark(page, 'open');

  await connectWallet(page);
  await mark(page, 'connected', 'header .wallet-pill, header button');

  // ── launch ────────────────────────────────────────────────────────
  await page.evaluate(() => { location.hash = '#launch'; });
  await sleep(HOLD.read);
  await mark(page, 'launch-form', '#pump-form');

  // The image, put in the way the form expects rather than through a file
  // dialog, which a headless run has no way to answer.
  await page.evaluate(async (src) => {
    const blob = await new Function(src)();
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'ironwood.png', { type: 'image/png' }));
    const input = document.getElementById('pump-image');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, MARK);
  await sleep(HOLD.betweenFields);
  await mark(page, 'image', '.launch-drop');

  await type(page, '#pump-name', 'Ironwood');
  await sleep(HOLD.betweenFields);
  await type(page, '#pump-symbol', 'IRON');
  await sleep(HOLD.betweenFields);
  await type(page, '#pump-description', 'Burned on Solana. Claimed on Zcash.');
  await mark(page, 'filled', '.launch-art-fields');

  // The pair picker, open and searched, because it is the part of this that
  // nobody else has.
  await sleep(HOLD.read);
  await page.click('.pair-current');
  await sleep(1100);
  await mark(page, 'pairs-open', '.pair-panel');
  await page.type('.pair-search', 'zec', { delay: 90 });
  await sleep(1400);
  await mark(page, 'pairs-searched', '.pair-list');
  await page.click('.pair-row');
  await sleep(1500);
  await mark(page, 'pair-chosen', '.pair-current');

  await sleep(HOLD.beforeSubmit);
  await page.evaluate(() => {
    document.getElementById('pump-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await mark(page, 'submit', '#pump-status');

  // Let the whole scripted launch play out. Each status line is its own beat,
  // recorded as it appears so the composition can cut on them.
  const statuses = new Set();
  const until = Date.now() + HOLD.launchWatch;
  while (Date.now() < until) {
    const text = await page.evaluate(() => document.getElementById('pump-status')?.textContent?.trim() ?? '');
    if (text && !statuses.has(text)) {
      statuses.add(text);
      await mark(page, `status: ${text.slice(0, 44)}`, '#pump-status');
    }
    const done = await page.evaluate(() => !document.getElementById('pump-result')?.hidden);
    if (done && statuses.size > 3) break;
    await sleep(160);
  }
  await sleep(HOLD.read);
  await mark(page, 'launched', '#pump-status');

  // The result card, which carries the mint and the Zcash record.
  await page.evaluate(() => document.getElementById('pump-result')?.scrollIntoView({ block: 'center' }));
  await sleep(HOLD.read * 2);
  await mark(page, 'result-card', '.launch-out');

  const assetId = await page.evaluate(() => {
    const a = [...document.querySelectorAll('a')].find((x) => /token\.html/.test(x.href));
    return a ? new URL(a.href).searchParams.get('id') : null;
  });
  if (!assetId) throw new Error('the launch produced no coin page to open');
  console.log(`\n  asset_id ${assetId}\n`);

  // ── the coin's own page ───────────────────────────────────────────
  //
  // Marked before the navigation, not after. A shot that ends on the arrival
  // mark has already crossed the page change and shows the wrong screen for
  // its last second and a half.
  await mark(page, 'leaving');
  await page.goto(`${PAD}/token.html?id=${assetId}&demo=1`, { waitUntil: 'networkidle' });
  await sleep(HOLD.settle);
  await mark(page, 'coin-page', '.tk-head, h1');

  if (await connectWallet(page)) await mark(page, 'reconnected');
  await sleep(HOLD.read);
  await mark(page, 'balance', '.burn-balance');

  await page.evaluate(() => document.querySelector('.burn-panel')?.scrollIntoView({ block: 'center' }));
  await sleep(HOLD.read);
  await mark(page, 'burn-panel', '.burn-panel');

  // ── burn ──────────────────────────────────────────────────────────
  await type(page, '#burn-zaddr', 't1P2GcxGhzeM5tPk3r3JsGh1tEVArD4C2fB');
  await sleep(HOLD.betweenFields);
  await type(page, '#burn-amount', '250000');
  await mark(page, 'burn-filled', '.burn-form');

  await sleep(HOLD.beforeSubmit);
  await page.evaluate(() => {
    document.querySelector('.burn-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await mark(page, 'burn-submit', '.burn-status');

  await page.waitForFunction(
    () => /Burned/i.test(document.querySelector('.burn-panel h2')?.textContent ?? ''),
    { timeout: HOLD.burnWatch + 6000 },
  );
  await sleep(HOLD.read);
  await mark(page, 'burned', '.burn-panel h2');

  await page.evaluate(() => document.querySelector('.burn-panel')?.scrollIntoView({ block: 'center' }));
  await sleep(HOLD.read * 1.5);
  await mark(page, 'claim-record', '.burn-cmd');

  // ── claim ─────────────────────────────────────────────────────────
  await page.waitForFunction(() => {
    const b = [...document.querySelectorAll('.burn-panel button')].find((x) => /Publish/i.test(x.textContent));
    return b && !b.disabled;
  }, { timeout: 20_000 });
  await sleep(900);
  await mark(page, 'publish-ready', '.burn-actions');

  await clickText(page, 'Publish', { within: '.burn-panel' });
  await mark(page, 'publish', '.burn-actions');

  await page.waitForFunction(
    () => [...document.querySelectorAll('.burn-panel a')].some((a) => /blockchair/.test(a.href)),
    { timeout: HOLD.claimWatch + 8000 },
  );
  await sleep(HOLD.read);
  await mark(page, 'claimed', '.burn-status');

  await page.evaluate(() => document.querySelector('.burn-panel')?.scrollIntoView({ block: 'center' }));
  await sleep(HOLD.final);
  await mark(page, 'end', '.burn-panel');

  await context.close();
  await browser.close();

  // Playwright names the file after the page's guid; give it a stable name so
  // the composition can reference it without being edited after every take.
  const files = (await readdir(OUT)).filter((f) => f.endsWith('.webm'));
  if (files.length === 1) {
    await rename(join(OUT, files[0]), join(OUT, 'take.webm'));
  }

  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(OUT, 'marks.json'), JSON.stringify({ assetId, duration: marks.at(-1).at, marks }, null, 2));

  console.log(`\n  ${marks.length} beats over ${marks.at(-1).at.toFixed(1)}s -> ${OUT}/take.webm`);
}

run().catch((e) => {
  console.error('\ncapture failed: ' + e.message);
  process.exit(1);
});

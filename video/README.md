# The demo video

A 1:1 cut of the whole arc: launching a coin, registering it on Zcash, burning
it on Solana, claiming it back. Roughly 88 seconds, 1080×1080, 60fps.

Nothing in it touches a chain. The pad runs in demo mode, which replaces the
wallet and the network and leaves every other line of the launch, burn and
claim path exactly as it ships.

## Running it

Three steps, in order. The pad has to be up first.

```bash
# 1. the pad, in dev mode so nothing is cached between takes
cd ../..
ZIRON_DATA=.ziron ZIRON_DEV=1 INDEX_INTERVAL_MIN=0 PORT=4199 node node/server.mjs
```

```bash
# 2. perform the flow and record it  (~75s)
cd video/ziron-demo
node capture.mjs
ffmpeg -y -i footage/take.webm -c:v libx264 -preset slow -crf 16 -pix_fmt yuv420p assets/take.mp4
```

```bash
# 3. build the cut and render it  (~10 min)
node build-composition.mjs
npm run check
npm run render
```

The MP4 lands in `renders/`.

Add `--headed` to `capture.mjs` to watch it perform.

## What each piece does

**`capture.mjs`** drives the pad through the arc and records it. Every beat is
a named step with its own dwell, and it writes `footage/marks.json`: when each
beat happened, and the on-screen box of the thing that beat is about.

**`build-composition.mjs`** turns those marks into `index.html` — which
stretches of footage to keep, what the camera does over each, and the cards
between. It is generated rather than hand-written so re-shooting stays cheap.

The split is the point. Capture is the expensive half; the cut is the cheap
one. Change a dwell, re-capture, rebuild, and the edit still lines up, because
every cut point is a named beat rather than a timestamp somebody typed. A
layout change moves the camera instead of breaking it, because punch-ins are
derived from measured boxes rather than coordinates read off a screenshot.

## Changing it

**Pacing** — the `HOLD` table at the top of `capture.mjs`. Re-capture after.

**The cut** — `SHOTS` in `build-composition.mjs`. Each entry names its source
range by beat and its camera at the start and end of the shot. No re-capture
needed.

**Cards** — `CARDS` in the same file, keyed to the shot they precede.

**Framing** — `frame(box, opts)`. `zoom` is an intent, clamped so a punch-in
never crops what it is framing. `focusW` narrows the window to the part that
carries the meaning, which is what the coin page needs: its panels run nearly
the full width, so fitting one whole means not zooming at all.

## Not in git

Footage, the transcode and the renders. All three come back by running the
scripts, and none of them belongs in a history.

## Still to come

No voice and no captions yet — this is the picture. Both layer on afterwards
without recapturing.

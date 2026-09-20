# WAX Artwork

Generated with the built-in image generation tool, using the user's supplied pixel sunset/stamp image as visual inspiration.

- `ember-horizon.png`: original landscape asset. Animated at runtime by `web/js/pixel-world.js`; the PNG remains the static fallback.
- `wax-seal.png`: original seal-face artwork. Applied to the perforated Three.js stamp; also used as its WebGL fallback.

## Prompts

### Ember Horizon

Use case: stylized-concept. Asset type: wide full-bleed background artwork for WAX, a cryptographic sealed-asset terminal. Generate an original 3:2 landscape bitmap, ideally 1536x1024. This is artwork, NOT a website mockup. Reference image is visual style inspiration only: pure near-black sky, fierce saturated tangerine and golden-yellow pixel sunset, angular black mountains, geometric pixel reflections. Make a beautifully composed deliberate 1990s demoscene pixel art landscape. Render at the equivalent of a 384x256 pixel grid with clean nearest-neighbor square pixels and fine pixel dithering, no blurry effects. Scene: a low black volcanic mountain horizon across the lower third, bands of molten orange and brilliant yellow clouds above it, horizontal rectangular reflections on a black glass lake below. At x=72%, a setting geometric orange sun surrounded by a few huge concentric stepped square-octagonal ripples, like an encrypted signal rising from the horizon. Keep the upper half and LEFT 45% mostly very dark black with sparse small pixel stars, leaving quiet space for white typography that will be added in HTML. Colors almost exclusively black #080909, hot vermilion #ff4b06, orange #ff8a18, warm yellow #ffd750. Crisp painstaking pixel art, rich layering and depth, elegant and restrained. No text, no lettering, no numbers, no logos, no postage stamps, no coins, no interface frames, no panels, no smooth gradients, no bokeh.

### WAX Seal

Use case: stylized-concept. Asset type: square illustrated print texture for the front of a 3D collectible WAX postage stamp on a cryptographic app. Generate 1024x1024 square, completely straight-on flat print artwork edge-to-edge, no perspective or mockup or outer frame, no perforations (will be added by 3D geometry). Design: sophisticated 8-bit cryptographic postage artwork on near-black background. Across top, bold perfectly legible pixel typography "WAX" in ivory on the left and a small "01" in orange on the right, fine orange horizontal divider. Main center art is a gorgeous dimensional glowing orange cubic monolith with an octagonal concentric stepped-square tunnel carved into its front, floating above a tiny pixel horizon. The cube should look mysterious and volumetric, built of crisp orange, yellow and deep red square pixels; its front tunnel has nested orange and pale golden rings around a black square opening. Sharp isometric cube sides. Pixel sunset and black mountains at bottom quarter. Small ivory text "SINGLE USE SEAL" along bottom and "ZCASH" below in pixel font. Include small white geometric registration corners and tiny mint green square signal accents. Limited palette black #080909, orange #ff641a, gold #ffd750, ivory #f1f0e9, tiny touches mint #b6dcc5. Exquisite authored pixel art, clean contours, controlled pixel dithering, high contrast, retro-futurist demoscene collector's object, premium composition. No photorealism, no blur, no shadows outside the artwork, no additional words, no UI controls, no surrounding whitespace.

## Frontend Build

Run `npm ci`, then `npm run build:visuals` after changing `web/js/visuals.js` or `web/js/pixel-world.js`. The checked-in `visuals.bundle.js` keeps the app runnable with `npm run dev` without a build step or a JavaScript CDN.

The motion control pauses the background, stamp, section illustrations, and decorative CSS animations. Reduced-motion preferences start the artwork paused. Hidden tabs stop the render loops; offscreen hero and section artwork are not redrawn. Canvas and WebGL failures preserve static artwork and functional protocol controls.
# ASH Update

`ash-note.png` is an imagegen edit of `wax-seal.png`, generated with the built-in
image tool. The original is retained. The prompt preserves all pixel artwork,
composition and colors, replacing only WAX with ASH and SINGLE USE SEAL with
SHIELDED NOTE. Both the Three.js texture and static fallback use this new asset.


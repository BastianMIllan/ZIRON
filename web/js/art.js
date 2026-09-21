// Deterministic mark for an asset.
//
// A launchpad needs a face per token, and asking every launcher to upload
// artwork before they can register would be a gate — the one thing ASH does not
// have. So the mark is derived from the asset_id: the same identifier a buyer
// checks, rendered. Two assets on the same mint therefore look different, which
// is the case where looking different matters most.
//
// Pixel grid, mirrored, in the site's ember palette, to match the rest of the
// interface rather than looking like a generic identicon.

const PALETTES = [
  ['#ff742b', '#ffb066', '#7a2d0e'],
  ['#ffc75f', '#ff9f1c', '#6b3b00'],
  ['#b8a3dc', '#e0d4f5', '#3d2a5c'],
  ['#b4ddba', '#e3f5e6', '#1f4a2c'],
  ['#79e2ff', '#c4f1ff', '#14435c'],
  ['#ed8784', '#ffc9c7', '#5c1f1d'],
  ['#c792ea', '#ecd6ff', '#3f2154'],
  ['#ffd166', '#fff0c2', '#5c4300'],
];

const bytesOf = (assetId) => {
  const hex = String(assetId ?? '').replace(/[^0-9a-f]/gi, '');
  const out = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
  while (out.length < 16) out.push(out.length * 37 + 11);
  return out;
};

/**
 * An inline SVG data URI for this asset. Deterministic: the same asset_id
 * always produces the same mark, on any machine, with no network call.
 */
export function tokenArt(assetId, size = 320) {
  const b = bytesOf(assetId);
  const [fg, hi, bg] = PALETTES[b[0] % PALETTES.length];
  const grid = 7;
  const cell = size / (grid + 2);

  let rects = `<rect width="${size}" height="${size}" fill="${bg}"/>`;
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < Math.ceil(grid / 2); x++) {
      const bit = b[(y * 4 + x) % b.length] >> ((x + y) % 5) & 1;
      if (!bit) continue;
      const tone = (b[(y + x) % b.length] & 3) === 0 ? hi : fg;
      for (const px of [x, grid - 1 - x]) {
        rects += `<rect x="${(px + 1) * cell}" y="${(y + 1) * cell}" width="${cell}" height="${cell}" fill="${tone}"/>`;
      }
    }
  }
  // a horizon line, because every mark on this site has one
  rects += `<rect x="0" y="${size - cell * 0.6}" width="${size}" height="${cell * 0.6}" fill="${fg}" opacity="0.5"/>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" shape-rendering="crispEdges">${rects}</svg>`;
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/** The accent colour of an asset's mark, for borders and highlights. */
export function tokenAccent(assetId) {
  return PALETTES[bytesOf(assetId)[0] % PALETTES.length][0];
}

/**
 * Show the coin's real artwork, falling back to the generated mark.
 *
 * The generated mark goes in first so a card is never blank and never jumps:
 * it is correct-looking from the first frame, and the photograph replaces it
 * if and when the server has one. A coin whose launcher uploaded nothing, or
 * whose image host is down, simply keeps the mark.
 *
 * The image comes from our own origin. The server does the fetching, so the
 * page needs no img-src entry for any of the gateways involved.
 */
export function paintTokenArt(img, asset, size = 320) {
  img.src = tokenArt(asset.assetId, size);
  if (!asset.mintB58) return img;

  const real = new Image();
  real.decoding = 'async';
  real.addEventListener('load', () => { img.src = real.src; }, { once: true });
  real.addEventListener('error', () => { /* the mark stays */ }, { once: true });
  real.src = `/api/token-image?mint=${encodeURIComponent(asset.mintB58)}`;
  return img;
}

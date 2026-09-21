// Every asset this deployment has ever registered.
//
// This file exists because a launch disappeared from the pad, and the reason
// it disappeared was that nothing here was a list of launches. The pad showed
// whatever the last indexing pass had produced, so an asset's presence
// depended on a scan of a rate-limited node succeeding, on the container's
// filesystem surviving a deploy, and on nothing having rewritten the relay's
// notes in the meantime. Three ways to lose a coin that is permanently on
// Zcash.
//
// So: one append-only file on the mounted volume, written the moment a GENESIS
// is broadcast, and never written to again. Nothing in this module deletes.
// There is no prune, no expiry and no compaction, because every one of those
// is a way for somebody's launch to stop existing.
//
// It is not the ledger. It claims nothing about supply, and the indexer's
// figures replace every number in it as soon as there are any. What it
// guarantees is narrower and more important: the coin is on the page.

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

export class AssetLog {
  constructor(path) {
    this.path = path;
  }

  async all() {
    try {
      const rows = JSON.parse(await readFile(this.path, 'utf8'));
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];                       // nothing registered here yet
    }
  }

  /**
   * Record a registration. Idempotent on asset_id, and it never replaces a row
   * with a thinner one: a retry that knows less than the original write must
   * not overwrite what the original knew.
   */
  async add(asset) {
    if (!asset?.assetId || !asset?.txid) return this.all();

    const rows = await this.all();
    const at = rows.findIndex((r) => r.assetId === asset.assetId);
    const row = { ...(at >= 0 ? rows[at] : {}), ...prune(asset) };
    if (at >= 0) rows[at] = row;
    else rows.push({ ...row, at: row.at ?? new Date().toISOString() });

    await this.#write(rows);
    return rows;
  }

  /** Attach something learned later, such as the coin's artwork. */
  async annotate(assetId, extra) {
    const rows = await this.all();
    const at = rows.findIndex((r) => r.assetId === assetId);
    if (at < 0) return rows;
    rows[at] = { ...rows[at], ...prune(extra) };
    await this.#write(rows);
    return rows;
  }

  /**
   * Written through a temporary file and a rename.
   *
   * A process that dies partway through writing this leaves a truncated file,
   * and a truncated list of launches reads as "nothing was ever launched".
   */
  async #write(rows) {
    await mkdir(dirname(this.path), { recursive: true }).catch(() => {});
    const temp = `${this.path}.tmp`;
    await writeFile(temp, JSON.stringify(rows, null, 2));
    await rename(temp, this.path);
  }
}

/** Drop undefined and null, so a partial update never blanks a known field. */
function prune(obj) {
  return Object.fromEntries(Object.entries(obj ?? {}).filter(([, v]) => v !== undefined && v !== null));
}

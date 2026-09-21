// Assets that are registered but not yet counted.
//
// A GENESIS record is on Zcash the moment it is broadcast, and its asset_id is
// the tagged hash of that transaction, so everything about the asset is known
// immediately. What is not yet true is that the indexer has counted it: the
// registry deliberately ignores anything under ten confirmations, because a
// record that could still be reorganised away is not a record.
//
// That is about twelve minutes of a page that would otherwise say nothing. So
// the pad remembers what it just published and shows it, labelled as
// confirming, and drops the local copy once the registry carries the real one.

const KEY = 'ziron.pending-assets';

const read = () => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { return []; }
};
const write = (rows) => {
  try { localStorage.setItem(KEY, JSON.stringify(rows)); } catch { /* private mode */ }
};

/** Remember an asset we just registered. */
export function rememberAsset(asset) {
  if (!asset?.assetId) return;
  const rows = read().filter((a) => a.assetId !== asset.assetId);
  rows.push({ ...asset, at: new Date().toISOString() });
  write(rows);
}

/** Everything registered from this browser that the registry has not caught up with. */
export function pendingAssets(registry = null) {
  const known = new Set((registry?.assets ?? []).map((a) => a.assetId));
  const rows = read();
  const open = rows.filter((a) => !known.has(a.assetId));
  if (open.length !== rows.length) write(open);      // the registry has it now
  return open;
}

export function pendingAsset(assetId, registry = null) {
  return pendingAssets(registry).find((a) => a.assetId === assetId) ?? null;
}

export function forgetAsset(assetId) {
  write(read().filter((a) => a.assetId !== assetId));
}

/**
 * Ask how far along a Zcash transaction is.
 * Returns { mined, confirmations, required } or null if it cannot be read.
 */
export async function confirmations(txid) {
  try {
    const res = await fetch(`/api/zcash/tx?txid=${encodeURIComponent(txid)}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Render a live "confirming" strip into `host` and keep it current.
 * Returns a stop function.
 */
export function watchConfirmations(host, txid, { onCounted } = {}) {
  let stopped = false;

  const paint = (state) => {
    host.replaceChildren();
    const bar = document.createElement('div');
    bar.className = 'confirming';

    const label = document.createElement('b');
    const n = state?.confirmations ?? 0;
    const need = state?.required ?? 10;

    if (!state) {
      label.textContent = 'Waiting for Zcash';
      bar.append(label, Object.assign(document.createElement('span'), {
        textContent: ' — the node could not be reached just now. This does not affect your registration.',
      }));
    } else if (!state.mined) {
      label.textContent = 'In the mempool';
      bar.append(label, Object.assign(document.createElement('span'), {
        textContent: ' — waiting for the first block. Usually about a minute.',
      }));
    } else if (n < need) {
      label.textContent = `${n} of ${need} confirmations`;
      bar.append(label, Object.assign(document.createElement('span'), {
        textContent: ' — the ledger counts a record at ten, so it cannot be undone by a reorganisation. About '
          + Math.max(1, Math.ceil((need - n) * 1.25)) + ' minutes left.',
      }));
      const track = document.createElement('div');
      track.className = 'confirming-track';
      const fill = document.createElement('i');
      fill.style.width = `${Math.round((n / need) * 100)}%`;
      track.append(fill);
      bar.append(track);
    } else {
      label.textContent = 'Confirmed';
      bar.append(label, Object.assign(document.createElement('span'), {
        textContent: ' — the indexer will list it on its next pass.',
      }));
      onCounted?.();
    }

    host.append(bar);
  };

  const tick = async () => {
    if (stopped) return;
    const state = await confirmations(txid);
    if (stopped) return;
    paint(state);
    const done = state?.mined && (state.confirmations ?? 0) >= (state.required ?? 10);
    if (!done) setTimeout(tick, 20_000);
  };

  paint(null);
  tick();
  return () => { stopped = true; };
}

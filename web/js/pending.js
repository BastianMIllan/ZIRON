// "You have an unclaimed burn."
//
// A burn is irreversible and a claim is the only way to reach what it bought.
// If someone burns and closes the tab, the burn_ref and the commitment are the
// two things they cannot reconstruct — so every page carries a banner until
// the registry shows the claim landed.
//
// This reads the same localStorage the burn panel writes. Storage can be
// blocked or cleared, so it is never the only copy: the panel itself prints
// everything on screen and tells the reader to keep it.

import { pendingBurns, forgetBurn } from './burn.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

/**
 * Show a banner for every burn this browser recorded that the registry does
 * not yet show as claimed.
 *
 * `registry` may be null — on a page that has not loaded one, an unclaimed
 * burn is still worth surfacing, because not knowing is not the same as
 * knowing it was claimed.
 */
export function mountPending(registry = null) {
  const mine = pendingBurns();
  if (!mine.length) return;

  // A burn is done with when a claim in the registry cites it.
  const claimed = new Set((registry?.claims ?? []).map((c) => c.burnRef));
  const open = mine.filter((b) => {
    if (!claimed.has(b.burnRef)) return true;
    forgetBurn(b.signature);
    return false;
  });
  if (!open.length) return;

  const bar = el('div', 'pending-bar');
  bar.setAttribute('role', 'status');

  const text = el('div', 'pending-text');
  text.append(el('b', '', open.length === 1
    ? 'You have an unclaimed burn.'
    : `You have ${open.length} unclaimed burns.`));
  text.append(el('span', '', ' The tokens are destroyed; the note is not yours until you publish the claim.'));
  bar.append(text);

  const last = open[open.length - 1];
  const go = el('a', 'btn btn-primary pending-go', 'Finish it');
  go.href = `token.html?id=${encodeURIComponent(last.assetId)}`;
  bar.append(go);

  // No dismiss control. Something irreversible is half-finished, and a banner
  // the user can wave away is how it stays that way.
  document.body.prepend(bar);
  document.body.classList.add('has-pending');
}

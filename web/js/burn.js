// Burning, from the asset page.
//
// This is the step the whole protocol is about, and it is irreversible: the
// tokens are gone the moment it confirms. So every state here is explicit,
// nothing is a toast that scrolls away, and the panel refuses to let anyone
// burn until they have something to claim it with.
//
// R16 shapes this screen. A claim is only accepted when it spends the note the
// burn memo named, so that note has to be chosen *before* the burn. That is
// why this asks for a nullifier instead of offering a single button — hiding
// the requirement would produce burns nobody can ever claim.

import { state as walletState, signAndSend, walletSends } from './wallet.js';
import { tokenAccountsFor, latestBlockhash, simulate, send as sendTx, confirm } from './rpc.js';
import { compileV0, burnChecked, memo as memoIx, computeUnitLimit, computeUnitPrice, toBase64, SPL_TOKEN } from './tx.js';
import { burnRef as computeBurnRef } from '../../ash/src/hash.js';
import { hex, b58, units } from '../../ash/src/util.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const NF_RE = /^[0-9a-f]{64}$/i;
/** Accept either a bare nullifier or the whole memo the CLI prints. */
function readNullifier(input) {
  const t = String(input ?? '').trim();
  if (!t) return null;
  if (NF_RE.test(t)) return t.toLowerCase();
  const parts = t.split('|');
  const last = parts[parts.length - 1]?.trim();
  return NF_RE.test(last ?? '') ? last.toLowerCase() : null;
}

/** Burns this browser knows about and has not seen claimed. */
const PENDING = 'ziron.pending';
export function pendingBurns() {
  try { return JSON.parse(localStorage.getItem(PENDING) ?? '[]'); } catch { return []; }
}
function rememberBurn(entry) {
  try {
    localStorage.setItem(PENDING, JSON.stringify([...pendingBurns(), entry]));
  } catch {
    // Blocked storage must not swallow the only copy the user has; the card
    // on screen still carries everything, which is why it does not auto-dismiss.
  }
}
export function forgetBurn(signature) {
  try {
    localStorage.setItem(PENDING, JSON.stringify(pendingBurns().filter((b) => b.signature !== signature)));
  } catch { /* nothing to do */ }
}

/**
 * Mount the burn panel for one asset.
 * `asset` is a registry entry: { assetId, mint, mintB58, symbol, mintDecimals }.
 */
export function mountBurn(host, asset) {
  if (!host) return;
  const panel = el('section', 'burn-panel');
  host.append(panel);

  let holdings = [];
  let busy = false;

  const paint = (view) => { panel.replaceChildren(view); };

  const note = (text, cls = 'privacy-note') => el('p', cls, text);

  // ── states ──────────────────────────────────────────────────────

  function noWallet() {
    const box = el('div');
    box.append(el('h2', '', 'Burn it'));
    box.append(note('Connect a Solana wallet to burn '
      + (asset.symbol ? `$${asset.symbol}` : 'this token') + ' and claim it on Zcash.'));
    return box;
  }

  function loading() {
    const box = el('div');
    box.append(el('h2', '', 'Burn it'));
    box.append(note('Looking for your balance…'));
    return box;
  }

  function noBalance() {
    const box = el('div');
    box.append(el('h2', '', 'Burn it'));
    box.append(note(`This wallet holds no ${asset.symbol ? '$' + asset.symbol : 'balance of this mint'}.`));
    const a = el('a', 'btn btn-ghost', 'Get some on pump.fun');
    a.href = 'https://pump.fun/coin/' + asset.mintB58;
    a.target = '_blank'; a.rel = 'noopener noreferrer';
    box.append(a);
    return box;
  }

  function failed(message) {
    const box = el('div');
    box.append(el('h2', '', 'Burn it'));
    box.append(el('p', 'burn-error', message));
    const retry = el('button', 'btn btn-ghost', 'Try again');
    retry.type = 'button';
    retry.addEventListener('click', refresh);
    box.append(retry);
    return box;
  }

  /** The one that matters: burned, not yet claimed. */
  function unclaimed(entry) {
    const box = el('div', 'burn-done');
    box.append(el('h2', '', 'Burned. Now claim it.'));
    box.append(el('p', '', `${units(BigInt(entry.amount), entry.decimals)} ${asset.symbol ? '$' + asset.symbol : ''} destroyed on Solana. `
      + 'Nobody can take this claim from you — the burn named your note, and only you can spend it. '
      + 'But nobody will finish it for you either.'));

    const dl = el('dl', 'burn-out');
    const row = (k, v, href) => {
      dl.append(el('dt', '', k));
      const dd = el('dd');
      if (href) {
        const a = el('a', '', v);
        a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
        dd.append(a);
      } else {
        dd.append(el('code', '', v));
      }
      dl.append(dd);
    };
    row('signature', entry.signature.slice(0, 24) + '…', 'https://solscan.io/tx/' + entry.signature);
    row('burn_ref', entry.burnRef);
    row('nullifier', entry.nullifier.slice(0, 32) + '…');
    box.append(dl);

    box.append(el('p', '', 'Finish it with the record this produces:'));
    const cmd = el('pre', 'burn-cmd',
      `node ash/bin/claim.mjs finish \\\n  --nullifier ${entry.nullifier.slice(0, 16)} \\\n  --burn-ref ${entry.burnRef}`);
    box.append(cmd);

    const copy = el('button', 'btn btn-ghost', 'Copy command');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cmd.textContent.replace(/\\\n\s*/g, ' '));
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy command'; }, 1200);
      } catch { /* the text is selectable anyway */ }
    });
    box.append(copy);

    box.append(note('Publishing that record needs a Zcash transaction carrying it alongside your '
      + 'shielded output. No browser wallet can sign one, so this is the step you run yourself. '
      + 'Keep this page or the command — it is how you reach your note.'));
    return box;
  }

  /** Ready to burn: an amount, and the nullifier R16 requires. */
  function ready() {
    const account = holdings[0];
    const decimals = account.decimals;
    const box = el('div');
    box.append(el('h2', '', 'Burn it'));

    const bal = el('p', 'burn-balance');
    bal.append(el('span', '', 'You hold '));
    bal.append(el('b', '', units(account.amount, decimals)));
    if (asset.symbol) bal.append(el('span', '', ' $' + asset.symbol));
    box.append(bal);

    // ── step 1: name the note this claim will spend ───────────────
    const step1 = el('div', 'burn-step');
    step1.append(el('h3', '', '1. Prepare your claim'));
    step1.append(el('p', '',
      'A burn can only be claimed by spending the note it names, which is what stops anyone else taking it. '
      + 'Run this first — it gives you the nullifier to paste below.'));
    step1.append(el('pre', 'burn-cmd',
      `node ash/bin/claim.mjs prepare \\\n  --asset ${asset.assetId} \\\n  --spending-key <your key> \\\n  --note-rho <hex> --note-rseed <hex> --note-value <zatoshi> \\\n  --amount <asset units>`));
    box.append(step1);

    // ── step 2: amount and nullifier ──────────────────────────────
    const form = el('form', 'burn-form');

    const nfLabel = el('label', '', 'Nullifier from that command');
    const nfInput = el('input');
    nfInput.id = 'burn-nullifier';
    nfInput.placeholder = 'paste the memo, or the 64-hex nullifier';
    nfInput.spellcheck = false;
    nfInput.autocomplete = 'off';
    nfLabel.append(nfInput);
    form.append(nfLabel);

    const amtLabel = el('label', 'burn-amount', 'Amount to burn');
    const amtWrap = el('div', 'burn-amount-row');
    const amtInput = el('input');
    amtInput.id = 'burn-amount';
    amtInput.inputMode = 'decimal';
    amtInput.placeholder = '0.0';
    amtInput.autocomplete = 'off';
    const max = el('button', 'btn btn-ghost burn-max', 'Max');
    max.type = 'button';
    max.addEventListener('click', () => {
      amtInput.value = units(account.amount, decimals).replace(/,/g, '');
    });
    amtWrap.append(amtInput, max);
    amtLabel.append(amtWrap);
    form.append(amtLabel);

    const submit = el('button', 'btn btn-primary', 'Burn — this cannot be undone');
    submit.type = 'submit';
    form.append(submit);

    const status = el('p', 'burn-status', 'Your wallet shows you the exact amount before you approve.');
    form.append(status);

    const say = (cls, text) => { status.className = 'burn-status ' + cls; status.textContent = text; };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;

      const nullifier = readNullifier(nfInput.value);
      if (!nullifier) { say('err', 'That is not a nullifier. It is 64 hex characters, or the whole memo the command printed.'); return; }

      const raw = String(amtInput.value ?? '').trim().replace(/,/g, '');
      if (!/^\d+(\.\d+)?$/.test(raw)) { say('err', 'Enter an amount.'); return; }
      const [whole, frac = ''] = raw.split('.');
      if (frac.length > decimals) { say('err', `This mint has ${decimals} decimals; that amount is finer than it can represent.`); return; }
      const base = BigInt(whole + frac.padEnd(decimals, '0'));
      if (base <= 0n) { say('err', 'Burn something more than nothing.'); return; }
      if (base > account.amount) { say('err', `You hold ${units(account.amount, decimals)}, which is less than that.`); return; }

      busy = true;
      submit.disabled = true;
      try {
        say('', 'Building the transaction…');
        const owner = walletState.account.address;
        const { blockhash } = await latestBlockhash();

        const memoText = `ASH1|${asset.assetId}|${nullifier}`;
        const { tx } = compileV0({
          feePayer: owner,
          recentBlockhash: blockhash,
          instructions: [
            computeUnitLimit(60_000),
            computeUnitPrice(1_000),
            burnChecked({
              tokenAccount: account.pubkey, mint: asset.mintB58, owner,
              amount: base, decimals, programId: account.programId ?? SPL_TOKEN,
            }),
            memoIx(memoText, owner),
          ],
        });

        // Ask the cluster what this does before asking a human to sign it.
        say('', 'Checking it against the chain…');
        const sim = await simulate(toBase64(tx));
        if (sim.err) {
          // An unsigned simulation fails signature verification by design;
          // anything else is a real problem worth stopping for.
          const e2 = JSON.stringify(sim.err);
          if (!/Signature/i.test(e2)) {
            say('err', 'The chain rejected this before it was signed: ' + e2);
            return;
          }
        }

        say('', 'Approve it in your wallet.');
        const result = await signAndSend(tx);

        let signature;
        if (walletSends() && result instanceof Uint8Array && result.length === 64) {
          signature = b58(result);
        } else {
          say('', 'Broadcasting…');
          signature = await sendTx(toBase64(result));
        }

        say('', 'Waiting for the network to finalise it…');
        await confirm(signature, { commitment: 'finalized' });

        const ref = hex(await computeBurnRef(signature));
        const entry = {
          assetId: asset.assetId, signature, burnRef: ref, nullifier,
          amount: String(base), decimals, at: new Date().toISOString(),
        };
        rememberBurn(entry);
        paint(unclaimed(entry));
      } catch (err) {
        const m = /reject|denied|cancel/i.test(err.message)
          ? 'You declined it in your wallet. Nothing was burned.'
          : err.message;
        say('err', m);
      } finally {
        busy = false;
        submit.disabled = false;
      }
    });

    box.append(form);
    box.append(note('Burning destroys the tokens on Solana permanently. What you get back is a '
      + 'shielded note on Zcash that only you can see — and only if you publish the claim.'));
    return box;
  }

  // ── wiring ──────────────────────────────────────────────────────

  async function refresh() {
    // A burn already made and not yet claimed outranks everything else.
    const mine = pendingBurns().filter((b) => b.assetId === asset.assetId);
    if (mine.length) { paint(unclaimed(mine[mine.length - 1])); return; }

    if (!walletState.account) { paint(noWallet()); return; }
    paint(loading());
    try {
      holdings = await tokenAccountsFor(walletState.account.address, asset.mintB58);
      holdings = holdings.filter((h) => h.amount > 0n);
      paint(holdings.length ? ready() : noBalance());
    } catch (e) {
      paint(failed('Could not read your balance: ' + e.message));
    }
  }

  refresh();
  return { refresh };
}

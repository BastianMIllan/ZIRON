// Burning, from the asset page.
//
// This is the step the whole protocol is about, and it is irreversible: the
// tokens are gone the moment it confirms. So every state here is explicit,
// nothing is a toast that scrolls away, and the panel refuses to let anyone
// burn until they have something to claim it with.
//
// R16 shapes this screen. A burn names what may claim it, before it is signed,
// so this asks where the credit should go and puts that in the memo. Nobody
// else can then take it — the record has to credit exactly that address.
//
// v1 credits a transparent Zcash address. That is public, and the page says
// so: a transparent claim needs no proof, no note witness and no tree anchor,
// which is the only reason it can exist today. The shielded path is v2.

import { state as walletState, signAndSend, walletSends } from './wallet.js';
import { tokenAccountsFor, latestBlockhash, simulate, send as sendTx, confirm } from './rpc.js';
import { compileV0, burnChecked, memo as memoIx, computeUnitLimit, computeUnitPrice, toBase64, SPL_TOKEN } from './tx.js';
import { burnRef as computeBurnRef } from '../../ash/src/hash.js';
import { hex, unhex, b58, units } from '../../ash/src/util.js';
import { taddrToHash160 } from '../../ash/src/taddr.js';
import { encode, OP } from '../../ash/src/envelope.js';

/** Where a human goes to see a transaction for themselves. */
export const solanaTx = (sig) => `https://solscan.io/tx/${sig}`;
export const zcashTx = (txid) => `https://blockchair.com/zcash/transaction/${txid}`;

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

/**
 * Is this the relay telling us to come back shortly?
 *
 * Several things the relay says are not failures at all: its funding is in the
 * mempool, it is mid-publish for somebody else, the node is rate limiting.
 * Every one of them means "this will work in a minute", and painting them the
 * same red as a refused claim tells people their burn went wrong when nothing
 * has gone wrong. A wait is a wait.
 */
export const isWaiting = (message) => /\b(waiting|mempool|not mined|try again|in a (moment|minute)|rate limit|too many requests|429|busy|still publishing|publishing (something|another))\b/i.test(String(message ?? ''));

/** A mainnet t1 address, shape only — the checksum is verified separately. */
const TADDR_RE = /^t1[1-9A-HJ-NP-Za-km-z]{33}$/;

/** A link to the claim on Zcash, which is the proof it happened. */
function zcashLink(txid) {
  const a = document.createElement('a');
  a.className = 'btn btn-primary';
  a.href = zcashTx(txid);
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = 'View the claim on Zcash';
  return a;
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
/** Update a burn we already remembered, in place. */
function keepBurn(entry) {
  try {
    localStorage.setItem(PENDING, JSON.stringify(
      pendingBurns().map((b) => (b.signature === entry.signature ? entry : b)),
    ));
  } catch { /* the card on screen still carries everything */ }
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
      + 'Nobody can take this claim from you — the burn named your address, and a claim crediting anyone else is refused. '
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
    row('burn on Solana', entry.signature.slice(0, 24) + '…', solanaTx(entry.signature));
    row('burn_ref', entry.burnRef);
    row('credited to', entry.address);
    box.append(dl);

    box.append(el('p', '', 'The claim record that credits you, ready to publish on Zcash:'));
    const cmd = el('pre', 'burn-cmd', entry.record ?? '(building…)');
    box.append(cmd);

    const actions = el('div', 'burn-actions');

    const publish = el('button', 'btn btn-primary', 'Publish my claim');
    publish.type = 'button';
    const pstatus = el('p', 'burn-status');

    publish.addEventListener('click', async () => {
      publish.disabled = true;
      pstatus.className = 'burn-status';
      pstatus.textContent = 'Publishing to Zcash…';
      try {
        const res = await fetch('/api/claim', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            assetId: entry.assetId,
            burnRef: entry.burnRef,
            address: entry.address,
            signature: entry.signature,
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error ?? `the relay answered ${res.status}`);

        entry.claimTxid = out.txid;
        keepBurn(entry);

        pstatus.className = 'burn-status ok';
        pstatus.textContent = out.already ? 'Already on Zcash.' : 'Published.';
        actions.replaceChildren(zcashLink(out.txid));
      } catch (e) {
        publish.disabled = false;
        const waiting = isWaiting(e.message);
        pstatus.className = 'burn-status ' + (waiting ? 'wait' : 'err');
        pstatus.textContent = waiting
          ? e.message + '. Your burn is safe — try again in a minute.'
          : e.message;
      }
    });

    // A burn the cluster has not settled yet cannot be claimed: the relay
    // re-reads the burn from Solana and would refuse a signature it cannot
    // see. So the button waits visibly instead of failing with something the
    // reader would have to interpret.
    if (entry.claimTxid) {
      /* already published; nothing to wait for */
    } else if (entry.confirmed === false) {
      publish.disabled = true;
      pstatus.className = 'burn-status wait';
      pstatus.textContent = 'Waiting for Solana to finalise the burn…';
      confirm(entry.signature, { commitment: 'finalized', timeoutMs: 180_000 })
        .then(() => {
          entry.confirmed = true;
          keepBurn(entry);
          publish.disabled = false;
          pstatus.className = 'burn-status ok';
          pstatus.textContent = 'Finalised on Solana. Publish your claim when you are ready.';
        })
        .catch((e) => {
          if (/failed on chain/i.test(e.message)) {
            // Nothing was burned. Leaving the card up would block this panel
            // for good behind a claim that can never be honoured.
            forgetBurn(entry.signature);
            refresh();
            return;
          }
          // We could not read the confirmation. The burn is still on Solana,
          // and publishing verifies it there anyway, so do not stand in the way.
          publish.disabled = false;
          pstatus.className = 'burn-status wait';
          pstatus.textContent = 'Could not read the confirmation from here. '
            + 'The burn is on Solana — publishing checks it again.';
        });
    }

    const copy = el('button', 'btn btn-ghost', 'Copy record');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cmd.textContent);
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy record'; }, 1200);
      } catch { /* the text is selectable anyway */ }
    });

    if (entry.claimTxid) actions.append(zcashLink(entry.claimTxid));
    else actions.append(publish, copy);
    box.append(actions, pstatus);

    box.append(note('This record goes in one OP_RETURN on Zcash. It names your address, so whoever '
      + 'publishes it cannot redirect the credit — they can only publish it or not. '
      + 'Keep this page until it lands; it is how you reach your claim.'));
    return box;
  }

  /** Ready to burn: an amount, and the address R16 will bind the burn to. */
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

    const form = el('form', 'burn-form');

    const addrLabel = el('label', '', 'Your Zcash address');
    const addrInput = el('input');
    addrInput.id = 'burn-zaddr';
    addrInput.placeholder = 't1…';
    addrInput.spellcheck = false;
    addrInput.autocomplete = 'off';
    addrLabel.append(addrInput);
    form.append(addrLabel);

    const addrNote = el('p', 'burn-hint',
      'This goes in the burn memo, so only this address can claim it. Check it twice — '
      + 'a credit sent to a typo belongs to nobody.');
    form.append(addrNote);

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

      const address = String(addrInput.value ?? '').trim();
      if (!TADDR_RE.test(address)) { say('err', 'That is not a Zcash t1 address.'); return; }
      try {
        await taddrToHash160(address);
      } catch (e) {
        say('err', e.message);
        return;
      }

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

        const memoText = `ASH1|${asset.assetId}|${address}`;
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

        // Write the claim down now, before waiting for anything.
        //
        // burn_ref is the hash of the signature, so the claim is fully
        // determined the moment the signature exists — and the tokens are gone
        // the moment the transaction lands, whether or not we manage to watch
        // it land. Confirming first meant a slow cluster or one dropped poll
        // destroyed somebody's tokens and threw away the only record of what
        // they were owed. Remember, show, then confirm.
        const ref = hex(await computeBurnRef(signature));
        // The claim record that credits this address. Built here so the card
        // can show it even if the relay is unreachable.
        const record = hex(encode({
          op: OP.CLAIM_T,
          assetId: unhex(asset.assetId),
          burnRef: unhex(ref),
          recipient: await taddrToHash160(address),
        }));

        const entry = {
          assetId: asset.assetId, signature, burnRef: ref, address, record,
          amount: String(base), decimals, at: new Date().toISOString(),
          confirmed: false,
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

// The connect control in the HUD, and the wallet picker behind it.
//
// Mounted by both the explorer and the asset page. It owns no protocol logic:
// it connects a wallet, shows which one, and lets go of it. Everything that
// spends or burns lives elsewhere and asks this module who is connected.

import { solanaWallets, onWalletsChanged, onChange, connect, disconnect, restore, state } from './wallet.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

/** 7a3f…9Kq2 — enough to recognise, short enough for a header. */
export const shortAddress = (a) => (a && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? '');

const INSTALL = [
  ['Phantom', 'https://phantom.app/download'],
  ['Solflare', 'https://solflare.com/download'],
  ['Backpack', 'https://backpack.app/downloads'],
];

let modal = null;

function closePicker() {
  modal?.remove();
  modal = null;
  document.removeEventListener('keydown', onKey);
}

function onKey(e) {
  if (e.key === 'Escape') closePicker();
}

function openPicker() {
  closePicker();
  modal = el('div', 'modal wallet-modal');

  const card = el('div', 'modal-card wallet-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', 'Choose a wallet');

  const head = el('div', 'modal-head');
  head.append(el('h2', '', 'Connect a wallet'));
  const x = el('button', 'icon-button', '×');
  x.setAttribute('aria-label', 'Close');
  x.addEventListener('click', closePicker);
  head.append(x);
  card.append(head);

  const list = el('div', 'wallet-list');
  card.append(list);

  const note = el('p', 'privacy-note');
  note.textContent = 'Connecting shows this page your public address. It never gives the page '
    + 'your keys, and every transaction is signed in your wallet, where you can read it first.';
  card.append(note);

  const paint = () => {
    const wallets = solanaWallets();
    list.replaceChildren();

    if (!wallets.length) {
      // Never a dead button: say what is missing and where to get it.
      list.append(el('p', 'wallet-none', 'No Solana wallet is installed in this browser.'));
      const links = el('div', 'wallet-install');
      for (const [name, href] of INSTALL) {
        const a = el('a', 'btn btn-ghost', name);
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        links.append(a);
      }
      list.append(links);
      return;
    }

    for (const w of wallets) {
      const row = el('button', 'wallet-row');
      row.type = 'button';
      if (w.icon) {
        const img = el('img', 'wallet-icon');
        img.src = w.icon;              // a data: URI from the extension
        img.alt = '';
        img.width = 28; img.height = 28;
        row.append(img);
      }
      row.append(el('span', 'wallet-name', w.name));
      row.addEventListener('click', async () => {
        row.disabled = true;
        row.classList.add('is-busy');
        try {
          await connect(w);
          closePicker();
        } catch (e) {
          row.disabled = false;
          row.classList.remove('is-busy');
          const msg = /reject|denied|cancel/i.test(e.message)
            ? 'You declined the connection.'
            : e.message;
          let err = list.querySelector('.wallet-error');
          if (!err) { err = el('p', 'wallet-error'); list.append(err); }
          err.textContent = msg;
        }
      });
      list.append(row);
    }
  };

  paint();
  // A wallet that registers late must appear without a reload.
  const off = onWalletsChanged(paint);
  modal.addEventListener('click', (e) => { if (e.target === modal) closePicker(); });
  modal.addEventListener('remove', off);

  card.append();
  modal.append(card);
  document.body.append(modal);
  document.addEventListener('keydown', onKey);
  list.querySelector('button, a')?.focus();
}

/**
 * Put the control in the HUD. Returns nothing; read `state` from wallet.js, or
 * subscribe with onChange, to find out who is connected.
 */
export function mountConnect(container) {
  const host = typeof container === 'string' ? document.getElementById(container) : container;
  if (!host) return;

  const btn = el('button', 'btn btn-connect');
  btn.type = 'button';
  host.append(btn);

  const paint = () => {
    const addr = state.account?.address;
    if (addr) {
      btn.textContent = shortAddress(addr);
      btn.title = `${state.wallet?.name ?? 'Wallet'} — ${addr}\nClick to disconnect`;
      btn.classList.add('is-connected');
    } else {
      btn.textContent = 'Connect wallet';
      btn.title = 'Connect a Solana wallet';
      btn.classList.remove('is-connected');
    }
  };

  btn.addEventListener('click', () => {
    if (state.account) disconnect();
    else openPicker();
  });

  onChange(paint);
  paint();

  // Offer the previous session back without throwing a popup at anyone.
  restore().catch(() => {});
}

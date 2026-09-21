import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createDemo, publicSupply, refreshModel, claimNext, simulateBurn, verifyHolder, claimProof, runScenario, ATTACKS, sampleRecord } from '../web/js/model.js';
import { SimChain } from '../ash/src/sim.js';
import { compileV0, burnChecked, burnCheckedData, memo, computeUnitLimit, compactU16, SPL_TOKEN } from '../web/js/tx.js';
import { hex } from '../ash/src/util.js';
import { decode } from '../ash/src/envelope.js';
import { buildGenesis } from '../web/js/model-lite.js';
import { protocolText, fieldCopy } from '../web/js/brand.js';
import { destinations, protocolSections, activeDestination } from '../web/js/mobile-nav.js';

test('mobile navigation covers the real pages, section anchors and launch sheet', async () => {
  assert.deepEqual(destinations.map(d => d.id), ['explore', 'ledger', 'launch', 'learn', 'lab']);
  const pages = new Map();
  for (const page of ['index.html', 'protocol.html', 'token.html', '404.html']) {
    const html = await readFile(new URL('../web/' + page, import.meta.url), 'utf8');
    pages.set(page, html);
    assert.match(html, /css\/mobile.css/);
    assert.match(html, /js\/mobile.bundle.js/);
    assert.match(html, /data-page="[a-z-]+"/);
    assert.match(html, /viewport-fit=cover/);
  }
  for (const item of destinations) {
    const route = new URL(item.href, 'http://localhost/');
    const html = pages.get(route.pathname === '/' ? 'index.html' : route.pathname.slice(1));
    assert.ok(html, item.id + ' has a valid page');
    if (route.hash && route.hash !== '#launch') assert.ok(html.includes('id="' + route.hash.slice(1) + '"'));
  }
  assert.match(pages.get('index.html'), /id="create-modal"/);
  for (const [id] of protocolSections) assert.ok(pages.get('protocol.html').includes('id="' + id + '"'), id);
});

test('mobile active state follows the page and protocol section without false matches', () => {
  assert.equal(activeDestination('explore'), 'explore');
  assert.equal(activeDestination('explore', 'launch'), 'launch');
  assert.equal(activeDestination('asset'), 'explore');
  assert.equal(activeDestination('not-found'), null);
  assert.equal(activeDestination('protocol', 'ledger'), 'ledger');
  assert.equal(activeDestination('protocol', 'holder'), 'ledger');
  assert.equal(activeDestination('protocol', 'forgery'), 'lab');
  for (const id of ['top', 'what', 'different', 'mechanism', 'anatomy', 'rules', 'spec']) {
    assert.equal(activeDestination('protocol', id), 'learn');
  }
});

test('all public pages use $ZIRON branding and the shared favicon', async () => {
  for (const page of ['index.html', 'protocol.html', 'token.html']) {
    const html = await readFile(new URL('../web/' + page, import.meta.url), 'utf8');
    assert.match(html, /<title>\$ZIRON/);
    assert.match(html, /assets\/ziron-mark.svg/);
    assert.doesNotMatch(html, /\bASH\b|\bWAX\b|ash-note.png|wax-seal.png|ash console/);
  }
  const home = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(home, /ziron-gateway.png/);
  assert.match(home, /<source media="\(min-width: 601px\)" srcset="assets\/ziron-panorama.png">/);
  // The pause control was removed from the header on purpose; reduced motion
  // is handled by the media query in visuals.js, not by a button.
  assert.doesNotMatch(home, /id="motion-toggle"/);
  // Nothing in the header may apologise for an empty index.
  assert.doesNotMatch(home, /NO DEPLOYMENT|not indexed/);
  assert.match(home, /js\/explore.bundle.js/);
  const visuals = await readFile(new URL('../web/js/visuals.js', import.meta.url), 'utf8');
  assert.match(visuals, /assets\/ziron-note.png/);
});

test('frontend branding preserves wire tags and arbitrary registered tickers', () => {
  const mint = '01'.repeat(32);
  for (const symbol of ['ZIRON', 'DOGE']) {
    const spec = buildGenesis({ mint, symbol, decimals: 6, rateNum: 1, rateDen: 1 });
    const record = decode(spec.record);
    assert.equal(record.ok, true);
    assert.equal(record.symbol, symbol);
    assert.equal(new TextDecoder().decode(spec.record.subarray(0, 4)), 'ASH1');
    assert.equal(spec.record.length, 49 + symbol.length);
  }
  assert.equal(protocolText('ASH carrier'), '$ZIRON carrier');
  assert.equal(protocolText('expected ASH1'), 'expected 0x41534831');
  assert.match(fieldCopy.plan_hash, /beneficiary/);
});

test('browser fixture uses ASH public records, not transparent-seal state', async () => {
  const m = await createDemo();
  const s = publicSupply(m);
  assert.equal(s.issued, 10677000000n);
  assert.equal(s.totalBurned, 11747000000n);
  assert.equal(s.unclaimed, 1070000000n);
  assert.equal(s.claims, 6);
  assert.equal(s.holds, true);
  assert.equal(m.state.history.length, 13);
  assert.equal(m.state.seals, undefined);
  assert.equal(m.state.supply, undefined);
  assert.equal(m.state.history.at(-1).checkpoint.agree, true);
  const whole = m.chain.txs.find(t => t.label === 'pass');
  assert.equal(whole.opReturn, null);
  assert.equal(m.state.history.some(h => h.txid === whole.txid), false);
  const split = m.state.history.find(h => h.name === 'PASS');
  assert.equal(split.claim, undefined);
  assert.equal(split.env.amount, undefined);
});

test('replay and inclusion proof agree with the shared modules', async () => {
  const m = await createDemo();
  const root = m.root.root;
  await refreshModel(m);
  assert.equal(m.root.root, root);
  assert.equal((await claimProof(m)).ok, true);
  assert.equal((await createDemo()).root.root, root);
  await assert.rejects(claimProof(m, 'not-a-claim'), /No matching claim/);
});

test('demo holder amount is the selected split amount, not its root issuance', async () => {
  const m = await createDemo();
  const a = await verifyHolder(m, 0);
  const b = await verifyHolder(m, 1);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.heldAmount, 200000000n);
  assert.equal(b.heldAmount, 4000000000n);
  assert.equal(a.root.burn.amount, 4200000000n);
  assert.equal(a.hops.length, 3);
  assert.equal(a.memoBytes, 233);
});

test('burn and claim controls recompute totals and checkpoint without duplication', async () => {
  const m = await createDemo();
  const root = m.root.root;
  await simulateBurn(m);
  assert.equal(m.root.root, root);
  assert.equal(publicSupply(m).issued, 10677000000n);
  await claimNext(m);
  assert.notEqual(m.root.root, root);
  assert.equal(publicSupply(m).issued, 10997000000n);
  assert.equal(publicSupply(m).holds, true);
  await claimNext(m);
  await claimNext(m);
  await assert.rejects(claimNext(m), /No unclaimed burn/);
  assert.equal(publicSupply(m).unclaimed, 0n);
});

test('public arithmetic respects non-1:1 genesis rates and per-burn rounding', async () => {
  const chain = new SimChain();
  await chain.genesis({ rateNum: 2, rateDen: 3 });
  await chain.claim(await chain.burn(5n), chain.wallet('a'));
  await chain.claim(await chain.burn(5n), chain.wallet('b'));
  await chain.burn(2n);
  const m = await refreshModel({ chain });
  const s = publicSupply(m);
  assert.equal(s.issued, 6n);
  assert.equal(s.eligible, 7n);
  assert.equal(s.unclaimed, 2n);
  assert.equal(s.holds, true);
});

test('anatomy and terminal samples encode the four current opcodes', async () => {
  const m = await createDemo();
  // GENESIS carries a 0-8 byte ticker, so its length is a range, not a number.
  // The fixed-width records are exact.
  for (const [name, bytes] of Object.entries({ CLAIM: 62, PASS: 38, CHECKPOINT: 46 })) {
    const sample = sampleRecord(m, name);
    assert.equal(sample.length, bytes);
    assert.equal(decode(sample).name, name);
    assert.equal(new TextDecoder().decode(sample.slice(0, 4)), 'ASH1');
  }
  const genesis = sampleRecord(m, 'GENESIS');
  assert.ok(genesis.length >= 49 && genesis.length <= 57, `GENESIS is ${genesis.length} bytes, expected 49-57`);
  assert.equal(decode(genesis).name, 'GENESIS');
  assert.equal(new TextDecoder().decode(genesis.slice(0, 4)), 'ASH1');
  assert.throws(() => sampleRecord(m, 'SEAL'), /Expected/);
});

for (const attack of ATTACKS) {
  test('attack ' + attack.id + ' produces actual public and private verdicts', async () => {
    const r = await runScenario(attack.id);
    assert.equal(r.privateVerdict.ok, false);
    assert.equal(r.privateVerdict.rule, attack.rule);
    if (attack.id === 'inflate') {
      assert.equal(r.publicVerdict.ok, true);
      assert.equal(r.publicVerdict.claim.entitled, 10000000n);
      assert.equal(r.issuedAfter - r.issuedBefore, 10000000n);
    } else {
      assert.equal(r.issuedAfter, r.issuedBefore);
      if (attack.id === 'split') assert.equal(r.publicVerdict, null);
      else if (attack.id === 'equivocate') {
        assert.equal(r.firstVerdict.ok, true);
        assert.equal(r.publicVerdict.ok, true);
      } else {
        assert.equal(r.publicVerdict.ok, false);
        assert.equal(r.publicVerdict.rule, attack.rule);
      }
    }
  });
}

test('each page loads its own bundle and every id its modules touch exists', async () => {
  // The pad and the protocol page are separate entry points with separate
  // bundles. A module may only reach for an id on a page that loads it.
  const PAGES = {
    'index.html': { bundle: 'explore.bundle.js', modules: ['explore.js'] },
    'token.html': { bundle: 'token.bundle.js', modules: ['token.js'] },
    'protocol.html': { bundle: 'app.bundle.js', modules: ['app.js', 'ui.js', 'commands.js', 'model.js'] },
  };

  for (const [page, { bundle, modules }] of Object.entries(PAGES)) {
    const html = await readFile(new URL('../web/' + page, import.meta.url), 'utf8');
    assert.doesNotMatch(html, /WAX|37.byte|live supply|SNUFF|PARAM|wax-seal/, page + ' still mentions the old protocol');
    assert.ok(html.includes('js/' + bundle), page + ' does not load ' + bundle);

    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(ids.length, new Set(ids).size, page + ' has duplicate ids');

    for (const file of modules) {
      const source = await readFile(new URL('../web/js/' + file, import.meta.url), 'utf8');
      assert.doesNotMatch(source, /from ['"]\.\.\/core\//, file + ' imports the retired web/core implementation');
      for (const match of source.matchAll(/\\$\('([^']+)'\)/g)) {
        assert.ok(ids.includes(match[1]), file + ' reaches for #' + match[1] + ', which ' + page + ' does not have');
      }
    }
  }
});

// ── Solana transaction encoding ────────────────────────────────────────
//
// We hand-roll these bytes instead of taking a 300KB dependency for four
// symbols, so they are pinned against vectors produced by @solana/web3.js
// itself. The message below was generated by compiling the identical
// instruction list through VersionedTransaction and was byte-for-byte equal;
// mainnet simulateTransaction then parsed it and reached the token program.
// If this test fails, our encoder drifted -- not the vector.

const OWNER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const TOKEN_ACCOUNT = '4cN3xxxZ2hQkJm3xLRCJTBYqCRCcjW8ZPtRJj1n6M4Dp';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BLOCKHASH = 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi';

const GOLDEN_MESSAGE = '80010003067e8c088760bfde1dddcf32c17f209b8242ee52aaf131facd88d0ea2c6d0b06f235a231117afc364ed14769bec6c381ecb3973a262df32119876faf5de9eb59e3c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d610306466fe5211732ffecadba72c39be7bc8ce5bbc5f7126b2c439b3a4000000006ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9054a535a992921064d24e87160da387c7c35b5ddbc92bb81e41fa8404105448de332daf92fabece8b63ff7a44005e5fdfd9afa158756b61c5a95f904b3b8d0810303000502c0d4010004030102000a0f15cd5b070000000006050100155a4952317c6131623263336434653566363037313800';

test('compact-u16 matches Solana short-vec encoding', () => {
  assert.deepEqual(compactU16(0), [0]);
  assert.deepEqual(compactU16(127), [127]);
  assert.deepEqual(compactU16(128), [0x80, 0x01]);
  assert.deepEqual(compactU16(16383), [0xff, 0x7f]);
});

test('burnChecked carries discriminator 15, a LE u64 and the decimals', () => {
  assert.equal(hex(burnCheckedData(123456789n, 6)), '0f15cd5b070000000006');
  assert.equal(burnCheckedData(0n, 0).length, 10);
  // burn (8) would silently accept a wrong scale; burnChecked must not be it.
  assert.equal(burnCheckedData(1n, 9)[0], 15);
});

test('a compiled v0 transaction is byte-identical to the pinned web3.js vector', () => {
  const { message, tx, numSigners, keys } = compileV0({
    feePayer: OWNER,
    recentBlockhash: BLOCKHASH,
    instructions: [
      computeUnitLimit(120000),
      burnChecked({ tokenAccount: TOKEN_ACCOUNT, mint: MINT, owner: OWNER, amount: 123456789n, decimals: 6, programId: SPL_TOKEN }),
      memo('ZIR1|a1b2c3d4e5f60718', OWNER),
    ],
  });

  assert.equal(message.length, 280);
  assert.equal(hex(message), GOLDEN_MESSAGE);
  assert.equal(message[0], 0x80, 'version byte must mark this a v0 message');

  // One signer, so one 64-byte slot the wallet fills, plus the length prefix.
  assert.equal(numSigners, 1);
  assert.equal(tx.length, 1 + 64 + message.length);
  assert.equal(tx.length, 345);
  assert.ok(tx.slice(1, 65).every((b) => b === 0), 'signature slots must be left empty for the wallet');

  // The fee payer must be index 0 or the transaction authorises the wrong account.
  assert.equal(keys[0], OWNER);
});

test('account keys keep first-appearance order, never a sort', () => {
  // 'A...' sorts before the fee payer; a sorted implementation would move it
  // to the front and silently authorise the wrong account.
  const late = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const { keys } = compileV0({
    feePayer: OWNER,
    recentBlockhash: BLOCKHASH,
    instructions: [memo('x', OWNER), { programId: SPL_TOKEN, keys: [{ pubkey: late, isSigner: false, isWritable: true }], data: new Uint8Array([0]) }],
  });
  assert.equal(keys[0], OWNER);
  assert.ok(keys.indexOf(late) > 0, 'a writable non-signer must follow the signers');
});

test('a v0 message ends with an address-table-lookup count', () => {
  const { message } = compileV0({
    feePayer: OWNER,
    recentBlockhash: BLOCKHASH,
    instructions: [memo('hi', OWNER)],
  });
  // Without the trailing 0 the node rejects the message as truncated.
  assert.equal(message[message.length - 1], 0);
});

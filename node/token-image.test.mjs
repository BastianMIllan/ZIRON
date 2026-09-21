// Where the artwork fetcher is allowed to point.
//
// This replaced a list of permitted hosts, which could not survive 169 quote
// assets hosting their logos wherever they like. The rule is now about what a
// URL may reach, so these tests are the security boundary.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateAddress, reachable, cidOf } from './token-image.js';

test('private, loopback and link-local addresses are refused', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '172.31.255.255',
    '192.168.1.1', '169.254.169.254', '0.0.0.0', '224.0.0.1', '255.255.255.255']) {
    assert.equal(isPrivateAddress(ip), true, `${ip} should be refused`);
  }
});

test('ordinary public addresses are allowed', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '104.18.32.7', '172.15.0.1', '172.32.0.1', '192.167.1.1']) {
    assert.equal(isPrivateAddress(ip), false, `${ip} should be allowed`);
  }
});

test('the v6 loopback and private ranges are refused', () => {
  for (const ip of ['::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'FE80::ABCD']) {
    assert.equal(isPrivateAddress(ip), true, `${ip} should be refused`);
  }
  assert.equal(isPrivateAddress('2606:4700::1111'), false);
});

test('an IPv4 address mapped into v6 is judged by where it really points', () => {
  // ::ffff:169.254.169.254 is the cloud metadata endpoint wearing a hat.
  assert.equal(isPrivateAddress('::ffff:169.254.169.254'), true);
  assert.equal(isPrivateAddress('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateAddress('::ffff:8.8.8.8'), false);
});

const dns = (map) => async (host) => {
  if (!(host in map)) throw new Error('NXDOMAIN');
  return map[host].map((address) => ({ address }));
};

test('a hostname resolving to a private address is refused', async () => {
  const resolve = dns({ 'evil.example': ['169.254.169.254'], 'ok.example': ['93.184.216.34'] });
  assert.equal(await reachable('https://evil.example/logo.png', resolve), false);
  assert.equal(await reachable('https://ok.example/logo.png', resolve), true);
});

test('a hostname resolving to both is refused, not partly allowed', async () => {
  // A name that answers with one public and one private address is a way to
  // get a fetch onto the private one; there is no safe half of that.
  const resolve = dns({ 'mixed.example': ['93.184.216.34', '10.0.0.5'] });
  assert.equal(await reachable('https://mixed.example/logo.png', resolve), false);
});

test('a literal private IP in the URL is refused without a lookup', async () => {
  const never = async () => { throw new Error('should not resolve'); };
  assert.equal(await reachable('http://127.0.0.1:8080/x.png', never), false);
  assert.equal(await reachable('http://[::1]/x.png', never), false);
  assert.equal(await reachable('http://169.254.169.254/latest/meta-data/', never), false);
});

test('non-http schemes are refused', async () => {
  const resolve = dns({ 'ok.example': ['93.184.216.34'] });
  for (const url of ['file:///etc/passwd', 'ftp://ok.example/x.png', 'data:image/png;base64,AAAA', 'gopher://ok.example/']) {
    assert.equal(await reachable(url, resolve), false, `${url} should be refused`);
  }
});

test('a name that does not resolve is refused rather than attempted', async () => {
  assert.equal(await reachable('https://nowhere.invalid/x.png', dns({})), false);
});

test('rubbish is refused rather than thrown on', async () => {
  assert.equal(await reachable('not a url', dns({})), false);
  assert.equal(await reachable('', dns({})), false);
});

// ── IPFS rewriting ──────────────────────────────────────────────────

test('a CID is recognised in every URL shape it comes in', () => {
  const cid = 'bafkreifytw5pvjgb6we64w5w2xovkdfs5ehdw2ztwqnogswb2ulm5dfeuq';
  assert.deepEqual(cidOf(`ipfs://${cid}`), { cid, path: '' });
  assert.deepEqual(cidOf(`https://ipfs.io/ipfs/${cid}`), { cid, path: '' });
  assert.deepEqual(cidOf(`https://any.gateway/ipfs/${cid}/img.png`), { cid, path: '/img.png' });
  assert.deepEqual(cidOf(`https://${cid}.ipfs.dweb.link/`), { cid, path: '/' });
});

test('a URL that merely looks like one is not treated as IPFS', () => {
  assert.equal(cidOf('https://arweave.net/QSYqnmB7NYlB7n1R6rz935Y07dlRK0tIuKe2mof5Sho'), null);
  assert.equal(cidOf('https://wxmr.io/xmr.png'), null);
  assert.equal(cidOf('https://example.com/not-ipfs/abc'), null);
});

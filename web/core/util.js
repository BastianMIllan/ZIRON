// WAX — byte plumbing. No dependencies, runs in browsers and in node >= 18.

export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const unhex = (s) => {
  const clean = s.replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(clean.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
};
export const cat = (...parts) => {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
export const ascii = (s) => new TextEncoder().encode(s);
export const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// little-endian unsigned integers of arbitrary width (<= 6 bytes stays exact)
export const leBytes = (value, width) => {
  const out = new Uint8Array(width);
  let v = BigInt(value);
  for (let i = 0; i < width; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
};
export const leNum = (b, off = 0, width = b.length) => {
  let v = 0n;
  for (let i = width - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i]);
  return v;
};

// Bitcoin CompactSize. The transparent rail is Bitcoin-derived script, so we
// keep its integer encoding rather than inventing a fourth varint format.
export const csWrite = (n) => {
  const v = BigInt(n);
  if (v < 0xfdn) return new Uint8Array([Number(v)]);
  if (v <= 0xffffn) return cat(new Uint8Array([0xfd]), leBytes(v, 2));
  if (v <= 0xffffffffn) return cat(new Uint8Array([0xfe]), leBytes(v, 4));
  return cat(new Uint8Array([0xff]), leBytes(v, 8));
};
export const csRead = (b, off) => {
  const t = b[off];
  if (t === undefined) throw new RangeError('truncated compactsize');
  if (t < 0xfd) return { value: BigInt(t), size: 1 };
  const width = t === 0xfd ? 2 : t === 0xfe ? 4 : 8;
  if (off + 1 + width > b.length) throw new RangeError('truncated compactsize');
  return { value: leNum(b, off + 1, width), size: 1 + width };
};

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export const b58 = (bytes) => {
  let n = 0n;
  for (const byte of bytes) n = n * 256n + BigInt(byte);
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const byte of bytes) { if (byte === 0) out = '1' + out; else break; }
  return out || '1';
};

// Human formatting for base-unit amounts.
export const units = (amount, decimals = 6) => {
  const v = BigInt(amount);
  const d = 10n ** BigInt(decimals);
  const whole = (v / d).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (v % d).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
};
export const short = (s, head = 6, tail = 6) =>
  s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`;

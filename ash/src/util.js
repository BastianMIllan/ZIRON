// ASH — byte plumbing. No dependencies; runs in node >= 18 and in a browser.

export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const unhex = (s) => {
  const c = String(s).replace(/[^0-9a-fA-F]/g, '');
  if (c.length & 1) throw new Error('odd-length hex');
  const out = new Uint8Array(c.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(c.substr(i * 2, 2), 16);
  return out;
};
export const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
export const ascii = (s) => new TextEncoder().encode(s);
export const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export const le = (value, width) => {
  const out = new Uint8Array(width);
  let v = BigInt(value);
  if (v < 0n) throw new Error('negative');
  for (let i = 0; i < width; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  if (v !== 0n) throw new Error(`does not fit in ${width} bytes`);
  return out;
};
export const unle = (b, off = 0, width = b.length - off) => {
  let v = 0n;
  for (let i = width - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i]);
  return v;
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
export const unb58 = (s) => {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error(`not base58: ${ch}`);
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const ch of s) { if (ch === '1') bytes.unshift(0); else break; }
  return new Uint8Array(bytes);
};

// asset base units -> display
export const units = (amount, decimals = 6) => {
  const v = BigInt(amount);
  const d = 10n ** BigInt(decimals);
  const whole = (v / d).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (v % d).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
};
export const short = (s, head = 8, tail = 6) =>
  String(s).length <= head + tail + 1 ? String(s) : `${String(s).slice(0, head)}…${String(s).slice(-tail)}`;

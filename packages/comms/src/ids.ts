// ULIDs: 48-bit ms timestamp + 80 random bits, Crockford base32. Monotonic within
// a millisecond within one process only; use database sequences for durable feeds.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastTime = -1;
let lastRandom = 0n;

function encode(value: bigint, length: number) {
  let out = "";
  for (let i = 0; i < length; i++) { out = ALPHABET[Number(value & 31n)] + out; value >>= 5n; }
  return out;
}

export function ulid(now = Date.now()) {
  if (now <= lastTime) { lastRandom = (lastRandom + 1n) & ((1n << 80n) - 1n); now = lastTime; }
  else {
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    lastRandom = bytes.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
    lastTime = now;
  }
  return encode(BigInt(now), 10) + encode(lastRandom, 16);
}

export const isUlid = (value: string) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value);

/** Timestamp fallback for a legacy feed cursor whose row has expired. */
export function ulidTime(id: string) {
  return [...id.slice(0, 10)].reduce((time, char) => time * 32 + ALPHABET.indexOf(char), 0);
}

// Shared by the browser card and the plugin backend: WebCrypto only, no Node imports.
// The password is encrypted in the browser with a one-use RSA-OAEP key the plugin made for this
// card; the private key never leaves plugin memory. The OAEP label binds a ciphertext to one card,
// one request and one nonce, so it cannot be replayed against anything else.

export const PASSWORD_MAX_BYTES = 256;
export const KEY_BITS = 3072;
export const CT_MAX_CHARS = 600; // 3072-bit RSA → 384 bytes → 512 base64 characters
const OAEP = { name: "RSA-OAEP", hash: "SHA-256" } as const;

type Subtle = SubtleCrypto;
const defaultSubtle = (): Subtle => globalThis.crypto.subtle;

export function oaepLabel(cardId: string, requestId: string, nonce: string) {
  return new TextEncoder().encode(`${cardId}|${requestId}|${nonce}`);
}

/** 1–256 bytes and no NUL, CR or LF: sudo reads one line per try, so a newline could smuggle a second guess. */
export function passwordBytesValid(bytes: Uint8Array) {
  if (bytes.byteLength < 1 || bytes.byteLength > PASSWORD_MAX_BYTES) return false;
  for (const b of bytes) if (b === 0x00 || b === 0x0a || b === 0x0d) return false;
  return true;
}

export function toBase64(bytes: Uint8Array) {
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}

export function fromBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  try {
    const raw = atob(text), out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function randomToken(bytes = 16) {
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(bytes));
  return toBase64(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function generateCardKey(modulusLength = KEY_BITS, subtle = defaultSubtle()) {
  const pair = await subtle.generateKey(
    { ...OAEP, modulusLength, publicExponent: new Uint8Array([1, 0, 1]) },
    false,
    ["encrypt", "decrypt"],
  ) as CryptoKeyPair;
  const spki = toBase64(new Uint8Array(await subtle.exportKey("spki", pair.publicKey)));
  return { privateKey: pair.privateKey, spki };
}

/** Browser side. The caller zeroes `password` afterwards. */
export async function encryptForCard(spki: string, label: Uint8Array, password: Uint8Array, subtle = defaultSubtle()) {
  const der = fromBase64(spki);
  if (!der) throw Error("bad_key");
  const key = await subtle.importKey("spki", der as BufferSource, OAEP, false, ["encrypt"]);
  return toBase64(new Uint8Array(await subtle.encrypt({ name: "RSA-OAEP", label: label as BufferSource }, key, password as BufferSource)));
}

/** Plugin side. Null for anything that is not a ciphertext made for exactly this key and label. */
export async function decryptFromCard(privateKey: CryptoKey, label: Uint8Array, ct: string, subtle = defaultSubtle()) {
  const raw = ct.length <= CT_MAX_CHARS ? fromBase64(ct) : null;
  if (!raw) return null;
  try {
    return new Uint8Array(await subtle.decrypt({ name: "RSA-OAEP", label: label as BufferSource }, privateKey, raw as BufferSource));
  } catch {
    return null;
  }
}

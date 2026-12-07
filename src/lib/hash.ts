/**
 * Computes a deterministic SHA-256 hex digest of binary media/animation bytes
 * for content-addressed deduplication across keyboard flash & local library.
 * Falls back to dual-64-bit FNV-1a if Web Crypto SubtleCrypto is unavailable.
 */
export async function computeBytesHash(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    // Pass an exact ArrayBuffer slice so offset views hash only their own bytes
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
    const view = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < view.length; i++) {
      hex += view[i].toString(16).padStart(2, "0");
    }
    return hex;
  }

  // Deterministic 128-bit fallback (two independent 64-bit FNV-1a lanes)
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i++) {
    const b = BigInt(bytes[i]);
    h1 = ((h1 ^ b) * prime) & mask;
    h2 = ((h2 ^ (b ^ BigInt((i * 31) & 0xff))) * prime) & mask;
  }
  return `fnv-${h1.toString(16).padStart(16, "0")}${h2.toString(16).padStart(16, "0")}`;
}

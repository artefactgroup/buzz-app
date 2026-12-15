type NativeBase64 = { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> };

/** The bytes `text` encodes, decoded exactly as `atob` reads it, which
 * `Uint8Array.from(atob(text), (char) => char.charCodeAt(0))` is several times
 * to dozens of times slower at (a callback per byte). It uses the engine's
 * `Uint8Array.fromBase64` where there is one and an indexed loop elsewhere.
 * Text `fromBase64` rejects is read again by `atob`, so invalid input throws
 * the same `InvalidCharacterError` as before rather than a `SyntaxError`. */
export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  try {
    const bytes = (Uint8Array as NativeBase64).fromBase64?.(text);
    if (bytes) return bytes;
  } catch {
    // `atob` below reports the failure.
  }
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

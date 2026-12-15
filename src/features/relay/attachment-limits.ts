/** Old Buzz relay defaults. The relay may enforce a lower deployment policy. */
export const MIB = 1024 * 1024;
export const UPLOAD_MAX_BYTES = 500 * MIB;
export const UPLOAD_TIMEOUT_MS = 600_000;
/** How an uploaded image will be shown, sent as the upload's `usage` tag
 * (block/buzz docs/nips/NIP-B7-labels.md) so the relay can build the variant
 * that use reads before its first request. The desktop host keeps a copy in
 * `upload_tags`. */
export const UPLOAD_USAGES = ["emoji", "attachment", "avatar"] as const;
export type UploadUsage = (typeof UPLOAD_USAGES)[number];
/** The relay refuses images with more pixels (block/buzz check_image_pixels). */
export const IMAGE_MAX_PIXELS = 25_000_000;
/** The largest size with the same aspect ratio that the relay accepts. */
export function fitPixels(width: number, height: number) {
  if (width * height <= IMAGE_MAX_PIXELS) return { width, height };
  const scale = Math.sqrt(IMAGE_MAX_PIXELS / (width * height));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}
/** Pixel size from a JPEG's frame header, read before the first scan.
 * Undefined when the header is malformed or the size is zero. */
export function jpegDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const u16 = (i: number) => ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
  for (let i = 2; i + 4 <= bytes.length; ) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1] ?? 0;
    if (marker === 0xff) {
      i++; // Fill byte.
      continue;
    }
    // Standalone markers have no length; none belongs before the frame header.
    if (marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd9))
      return undefined;
    const length = u16(i + 2);
    if (length < 2 || i + 2 + length > bytes.length) return undefined;
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      if (length < 8) return undefined;
      const height = u16(i + 5);
      const width = u16(i + 7);
      return width && height ? { width, height } : undefined;
    }
    if (marker === 0xda) return undefined;
    i += 2 + length;
  }
  return undefined;
}
export function mediaByteLimit(type: string): number {
  if (type === "image/gif") return 10 * MIB;
  if (type.startsWith("image/")) return 50 * MIB;
  if (type.startsWith("video/")) return UPLOAD_MAX_BYTES;
  return 100 * MIB;
}
/** MIME hints never grant acceptance: the relay still sniffs and validates content. */
export function imageType(bytes: Uint8Array): string | undefined {
  const text = (a: number, b: number) =>
    String.fromCharCode(...bytes.subarray(a, b));
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (text(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (/^GIF8[79]a$/.test(text(0, 6))) return "image/gif";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "image/webp";
  return undefined;
}
// Relay content rejections carry only error text (block/buzz
// crates/buzz-media/src/error.rs); name the rule instead of a generic failure.
const RELAY_REJECTIONS = [
  // The relay sniffs the bytes and refuses the type it finds.
  [/(unknown|disallowed) content type|unsupported container/i, "type"],
  [/metadata/i, "metadata"],
  [/resolution too high/i, "resolution"],
  [/image dimensions too large/i, "dimensions"],
  [/video too long/i, "duration"],
  [/unsupported media codec/i, "codec"],
] as const;
/** The relay answers both an oversized file and an image over the pixel limit
 * with 413; only its error text tells them apart. */
export function oversizeRejection(text: string) {
  return relayRejection(text) === "dimensions" ? "dimensions" : "size";
}
export function relayRejection(text: string) {
  return (
    RELAY_REJECTIONS.find(([pattern]) => pattern.test(text))?.[1] ?? "rejected"
  );
}

export const VIDEO_PREPARATION_MS = 600_000;

/** Container bytes choose a fixed demuxer, never a caller-supplied ffmpeg argument. */
export function videoDemuxer(bytes: Uint8Array): string | undefined {
  const text = (start: number, end: number) =>
    String.fromCharCode(...bytes.subarray(start, end));
  if (text(0, 4) === "RIFF" && text(8, 12) === "AVI ") return "avi";
  if (text(0, 4) === "\x1a\x45\xdf\xa3") return "matroska";
  if (text(0, 3) === "FLV") return "flv";
  if (text(0, 10) === "\x30\x26\xb2\x75\x8e\x66\xcf\x11\xa6\xd9") return "asf";
  if (text(0, 3) === "\x00\x00\x01" && bytes[3] !== undefined) {
    const code = bytes[3];
    if (code >= 0xba && code <= 0xbf) return "mpeg";
    if (code === 0xb0 || code === 0xb1 || code === 0xb5 || code === 0xb6)
      return "m4v";
    if (code >= 0xb2 && code <= 0xb9) return "mpegvideo";
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset + 12 <= bytes.length; ) {
    const kind = text(offset + 4, offset + 8);
    if (kind === "ftyp") {
      // HEIF/AVIF stills are not videos, despite sharing an ISO-BMFF container.
      const end = Math.min(bytes.length, offset + view.getUint32(offset));
      for (
        let brand = offset + 8;
        brand + 4 <= end;
        brand += brand === offset + 8 ? 8 : 4
      )
        if (
          /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif|avis)$/.test(
            text(brand, brand + 4),
          )
        )
          return undefined;
      // Old Buzz's byte sniffer recognizes these video brands, not arbitrary BMFF.
      // In particular M4A/M4B audio and unknown brands must not become videos.
      const brand = text(offset + 8, offset + 12);
      return /^(qt {2}|M4V.|avc1|dash|iso[2-6m]|mmp4|mp4[12v]|mp71|MSNV|NDAS|NDS[CHMPS]|NSDC|NDX[CHMPS]|F4[VP] )$/.test(
        brand,
      )
        ? "mov"
        : undefined;
    }
    if (["moov", "mdat"].includes(kind)) return "mov";
    if (!["wide", "free", "skip"].includes(kind)) break;
    const size = view.getUint32(offset);
    if (size < 8) break;
    offset += size;
  }
  return undefined;
}

/** Match old Buzz's HEIF brands, plus the filename fallback for unfamiliar brands. */
export function isHeic(bytes: Uint8Array, name = ""): boolean {
  if (/\.hei[cf]$/i.test(name)) return true;
  const text = (a: number, b: number) =>
    String.fromCharCode(...bytes.subarray(a, b));
  if (text(4, 8) !== "ftyp") return false;
  for (let offset = 8; offset + 4 <= Math.min(bytes.length, 32); offset += 4)
    if (
      /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(
        text(offset, offset + 4),
      )
    )
      return true;
  return false;
}

export function isVoiceNote(name: string): boolean {
  return /^voice-note-.*\.wav$/i.test(name);
}

const AUDIO_FILE =
  /\.(wav|wave|flac|ogg|oga|opus|aif|aiff|aifc|mp3|aac|amr|m4a)$/i;

/** Audio the hosts convert to a relay-accepted MP4: recorded voice notes, and
 * audio files whose extension and container bytes agree. The demuxer still
 * comes from the bytes alone. */
export function audioUploadDemuxer(
  name: string,
  header: Uint8Array,
): string | undefined {
  if (!isVoiceNote(name) && !AUDIO_FILE.test(name)) return undefined;
  // An .m4a named as audio is converted as audio whatever its brands say:
  // generic isom/mp42 exports, and Buzz's own converted files (which carry a
  // blank video track) when downloaded and attached again. Conversion keeps
  // only the audio stream.
  if (
    /\.m4[ab]$/i.test(name) &&
    String.fromCharCode(...header.subarray(4, 8)) === "ftyp"
  )
    return "mov";
  return audioDemuxer(header);
}

/** A converted upload's name. Voice notes keep the `.mp4` name older clients
 * recognize; other audio becomes `.m4a`, which marks the MP4 as audio. */
export function preparedAudioName(name: string): string {
  const base = name.replace(/\.[^.]+$/, "") || "Attachment";
  return `${base}.${isVoiceNote(name) ? "mp4" : "m4a"}`;
}

/** Whether a relay video/mp4 holds audio converted by Buzz, by its name. */
export function isConvertedAudio(
  mime: string | undefined,
  name: string | undefined,
): boolean {
  const type = mime?.toLowerCase();
  const file = name?.toLowerCase() ?? "";
  return (
    (type === "video/mp4" || type?.startsWith("video/mp4;") === true) &&
    (file.endsWith(".m4a") ||
      (file.startsWith("voice-note-") && file.endsWith(".mp4")))
  );
}
/** Fixed audio demuxers for converted audio uploads; callers gate on the name first. */
export function audioDemuxer(bytes: Uint8Array): string | undefined {
  const text = (a: number, b: number) =>
    String.fromCharCode(...bytes.subarray(a, b));
  // RF64 and BW64 are the WAV layouts recorders use past 4 GiB or for broadcast.
  if (["RIFF", "RF64", "BW64"].includes(text(0, 4)) && text(8, 12) === "WAVE")
    return "wav";
  if (text(0, 4) === "fLaC") return "flac";
  if (text(0, 4) === "OggS") return "ogg";
  if (text(0, 4) === "FORM" && ["AIFF", "AIFC"].includes(text(8, 12)))
    return "aiff";
  if (
    text(0, 3) === "ID3" ||
    (bytes[0] === 0xff &&
      ((bytes[1] ?? 0) & 0xe0) === 0xe0 &&
      ((bytes[1] ?? 0) & 6) !== 0)
  )
    return "mp3";
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0) return "aac";
  // Audio MP4s often carry a generic major brand (isom, mp42) and name the
  // audio brand only among the compatible brands that follow.
  if (text(4, 8) === "ftyp") {
    const end = Math.min(
      bytes.length,
      new DataView(bytes.buffer, bytes.byteOffset).getUint32(0),
    );
    for (let offset = 8; offset + 4 <= end; offset += offset === 8 ? 8 : 4)
      if (/^(M4A |M4B |F4A |F4B )$/.test(text(offset, offset + 4)))
        return "mov";
  }
  if (text(0, 5) === "#!AMR") return "amr";
  return undefined;
}

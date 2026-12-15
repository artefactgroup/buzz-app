import {
  audioUploadDemuxer,
  isHeic,
  isVoiceNote,
  preparedAudioName,
  videoDemuxer,
  VIDEO_PREPARATION_MS,
} from "./video-preparation.ts";
import { IMETA_DIM, safeAttachmentName } from "./message-content.ts";

import {
  mediaByteLimit,
  oversizeRejection,
  relayRejection,
  UPLOAD_MAX_BYTES,
  UPLOAD_TIMEOUT_MS,
  type UploadUsage,
} from "./attachment-limits.ts";
export { UPLOAD_MAX_BYTES, UPLOAD_TIMEOUT_MS, type UploadUsage };
export type UploadedAttachment = Readonly<{
  name: string;
  url: string;
  type: string;
  size: number;
  sha256: string;
  dim?: string;
  voice?: Readonly<{ duration: number; waveform: readonly number[] }>;
}>;
/** A descriptor read back from device storage. */
export function isUploadedAttachment(a: unknown): a is UploadedAttachment {
  const v = a as UploadedAttachment | null;
  return (
    !!v &&
    typeof v.name === "string" &&
    typeof v.url === "string" &&
    typeof v.type === "string" &&
    typeof v.sha256 === "string" &&
    Number.isFinite(v.size) &&
    (v.voice === undefined ||
      (!!v.voice &&
        Number.isFinite(v.voice.duration) &&
        Array.isArray(v.voice.waveform) &&
        v.voice.waveform.every(Number.isFinite)))
  );
}
/** Bytes of the transferred file handed to the connection so far. */
export type UploadProgress = (sent: number, total: number) => void;
export type AttachmentUpload = (
  file: File,
  signal: AbortSignal,
  progress?: UploadProgress,
  usage?: UploadUsage,
) => Promise<UploadedAttachment>;
export const UPLOAD_FAILURES = {
  unavailable: "Uploads are unavailable on this connection.",
  size: "File exceeds the supported limit: images 50 MiB, GIFs 10 MiB, documents 100 MiB, videos 500 MiB. The relay may enforce a lower limit.",
  image: "Image conversion failed. This HEIC/HEIF photo could not be prepared.",
  ffmpeg:
    "Media conversion requires ffmpeg on this computer (version 8 or newer for HEIC images). Install or update it, then restart the app.",
  io: "Media preparation could not access upload storage. Retry, or restart Buzz if it keeps failing.",
  video:
    "Video preparation failed. This recording could not be converted to MP4.",
  capacity: "Uploads are busy. Retry this file shortly.",
  metadata:
    "This file needs metadata cleanup before it can be uploaded. Choose an exported copy without metadata, or remove it for now.",
  resolution:
    "This video is larger than 4K (3840×2160). Export it at a smaller size, then retry.",
  dimensions:
    "Images can be at most 25 megapixels. Export this one at a smaller size, then retry.",
  duration:
    "Videos can be at most 10 minutes long. Trim this recording, then retry.",
  codec:
    "This file’s codec isn’t supported. Use H.264 video and AAC audio, then retry.",
  type: "This file type isn’t supported.",
  rejected:
    "The server could not accept this file. Its format or metadata may not be supported.",
  denied: "You don’t have permission to upload here.",
  failed: "Upload did not finish. Retry or remove this file.",
  invalid: "The server returned an invalid upload result. Retry this file.",
  cancelled: "Upload cancelled. Retry to upload this file.",
} as const;
export type UploadCode = keyof typeof UPLOAD_FAILURES;
export class UploadError extends Error {
  constructor(readonly code: UploadCode) {
    super(UPLOAD_FAILURES[code]);
  }
}
export function validateUploadResult(
  value: unknown,
  origin: string,
  size: number,
  name: string,
): UploadedAttachment {
  const v = value as Partial<UploadedAttachment> | null;
  if (
    !v ||
    typeof v.url !== "string" ||
    typeof v.type !== "string" ||
    !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(v.type) ||
    v.size !== size ||
    typeof v.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(v.sha256) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > mediaByteLimit(v.type)
  )
    throw new UploadError("invalid");
  let url: URL;
  try {
    url = new URL(v.url, origin);
  } catch {
    throw new UploadError("invalid");
  }
  if (
    url.origin !== new URL(origin).origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !new RegExp(`^/media/${v.sha256}(?:\\.[a-z0-9]{1,8})?$`).test(url.pathname)
  )
    throw new UploadError("invalid");
  return Object.freeze({
    name,
    url: url.href,
    type: v.type.toLowerCase(),
    size,
    sha256: v.sha256,
    // Optional layout metadata: a malformed value is dropped, not fatal.
    ...(typeof v.dim === "string" && IMETA_DIM.test(v.dim)
      ? { dim: v.dim }
      : {}),
  });
}
/** A file's name as relay filename metadata takes it: a basename capped at
 * 255 UTF-8 bytes. */
export function attachmentName(file: string) {
  const encoder = new TextEncoder();
  const clean = Array.from(file, (char) =>
    !safeAttachmentName(char) || char === "/" || char === "\\" ? " " : char,
  ).join("");
  // A capped name keeps its extension, which says how receivers read the
  // file: a converted `.m4a` plays as audio rather than as a blank video.
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(clean)?.[0] ?? "";
  let name = "";
  let bytes = encoder.encode(extension).length;
  for (const char of clean.slice(0, clean.length - extension.length)) {
    bytes += encoder.encode(char).length;
    if (bytes > 255) break;
    name += char;
  }
  return `${name}${extension}`.trim() || "File";
}
/** An uploaded file's Markdown link: inline media embeds, others link. */
export function attachmentMarkdown(
  name: string,
  result: Pick<UploadedAttachment, "url" | "type">,
) {
  const label = Array.from(name, (char) =>
    char.charCodeAt(0) < 32 ? " " : char,
  )
    .join("")
    .replace(/[\\`*_{}[\]()!<>&]/g, "\\$&");
  const image = /^(image\/(png|jpeg|gif|webp)|video\/mp4)$/.test(result.type);
  return `${image ? "!" : ""}[${label}](<${result.url}>)`;
}
/** Local preparation returns bytes; the existing upload still hashes/signs those exact bytes. */
async function prepareMedia(
  file: File,
  endpoint: string,
  signal: AbortSignal,
): Promise<File> {
  const header = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  signal.throwIfAborted();
  const voice =
    isVoiceNote(file.name) || !!audioUploadDemuxer(file.name, header);
  const heic = !voice && isHeic(header, file.name);
  if (!heic && !voice && !videoDemuxer(header)) {
    if (file.type.startsWith("video/")) throw new UploadError("video");
    return file;
  }
  const bounded = AbortSignal.any([
    signal,
    AbortSignal.timeout(VIDEO_PREPARATION_MS),
  ]);
  const response = await fetch(`${endpoint}/prepare-media`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Attachment-Name": encodeURIComponent(file.name),
    },
    body: file,
    signal: bounded,
  });
  const type = heic ? "image/jpeg" : "video/mp4";
  if (!response.ok || response.headers.get("content-type") !== type) {
    await response.body?.cancel();
    throw new UploadError(
      response.status === 503
        ? "ffmpeg"
        : response.status === 413
          ? "size"
          : response.status === 429
            ? "capacity"
            : heic
              ? "image"
              : "video",
    );
  }
  const length = Number(response.headers.get("content-length"));
  if (
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > mediaByteLimit(type)
  ) {
    await response.body?.cancel();
    throw new UploadError("size");
  }
  // The host bounds and streams output. Blob consumption avoids JS chunk arrays
  // and lets the browser manage the prepared file's backing storage.
  const blob = await response.blob();
  bounded.throwIfAborted();
  if (blob.size !== length) throw new UploadError("invalid");
  const name = file.name.replace(/\.[^.]+$/, "") || "Attachment";
  return new File(
    [blob],
    voice ? preparedAudioName(file.name) : `${name}.${heic ? "jpg" : "mp4"}`,
    {
      type,
      lastModified: file.lastModified,
    },
  );
}

export function brokerUpload(
  endpoint: string,
  origin: string,
  send: typeof fetch = fetch,
): AttachmentUpload {
  return hostUpload(
    (file, signal, _progress, usage) =>
      send(`${endpoint}/upload`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          ...(usage ? { "X-Buzz-Upload-Usage": usage } : {}),
        },
        body: file,
        signal,
      }),
    origin,
    (file, signal) => prepareMedia(file, endpoint, signal),
  );
}

/** Shared upload policy for any host that signs and sends the exact bytes it
 * is given: limits, timeout, error mapping and descriptor validation. */
export function hostUpload(
  send: (
    file: File,
    signal: AbortSignal,
    progress?: UploadProgress,
    usage?: UploadUsage,
  ) => Promise<Response>,
  origin: string,
  prepare?: (file: File, signal: AbortSignal) => Promise<File>,
): AttachmentUpload {
  return async (file, signal, progress, usage) => {
    signal.throwIfAborted();
    if (!file.size || file.size > UPLOAD_MAX_BYTES)
      throw new UploadError("size");
    if (prepare) file = await prepare(file, signal);
    signal.throwIfAborted();
    const bounded = AbortSignal.any([
      signal,
      AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    ]);
    const response = await send(file, bounded, progress, usage);
    bounded.throwIfAborted();
    const body = await readUploadResponse(response);
    bounded.throwIfAborted();
    return validateUploadResult(body, origin, file.size, file.name);
  };
}

/** One relay-status and bounded-body policy for raw and host-prepared uploads. */
export async function readUploadResponse(response: Response): Promise<unknown> {
  if ([401, 403, 429].includes(response.status)) {
    try {
      await response.body?.cancel();
    } catch {
      /* Keep the known failure. */
    }
    throw new UploadError(response.status === 429 ? "capacity" : "denied");
  }
  if (response.status === 413) {
    let text = "";
    try {
      text = await boundedText(response);
    } catch (error) {
      // A missing or oversized body is still a size refusal; aborts propagate.
      if (!(error instanceof UploadError)) throw error;
    }
    let code: unknown;
    try {
      code = (JSON.parse(text) as { code?: unknown } | null)?.code;
    } catch {
      /* The relay's body is `{ error }`. */
    }
    throw new UploadError(
      code === "dimensions" ? code : oversizeRejection(text),
    );
  }
  const text = await boundedText(response);
  if (!response.ok) {
    let code: unknown;
    try {
      code = (JSON.parse(text) as { code?: unknown } | null)?.code;
    } catch {
      /* A relay error body is `{ error }` or plain text. */
    }
    throw new UploadError(
      typeof code === "string" && Object.hasOwn(UPLOAD_FAILURES, code)
        ? (code as UploadCode)
        : // The relay's own content rejections (the broker maps these the same way).
          [400, 415, 422].includes(response.status)
          ? relayRejection(text)
          : "failed",
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new UploadError("invalid");
  }
  return body;
}

async function boundedText(response: Response): Promise<string> {
  let text = "";
  const reader = response.body?.getReader();
  if (!reader) throw new UploadError("invalid");
  try {
    const decoder = new TextDecoder();
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) throw new UploadError("invalid");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* Do not replace a parsing failure. */
    }
  }
  return text;
}

/** Only completed uploads enter the existing message/outbox contract. */
export function attachmentMessage(
  content: string,
  attachments: readonly UploadedAttachment[],
  origin?: string,
) {
  const tags: string[][] = [];
  const links = attachments.map((item) => {
    if (!origin || typeof item.name !== "string")
      throw new UploadError("invalid");
    const result = validateUploadResult(item, origin, item.size, item.name);
    const name = attachmentName(item.name);
    if (item.voice) validateVoiceMetadata(item.voice);
    tags.push([
      "imeta",
      `url ${result.url}`,
      `m ${result.type}`,
      `size ${result.size}`,
      `x ${result.sha256}`,
      `filename ${name}`,
      ...(result.dim ? [`dim ${result.dim}`] : []),
      // The relay rejects waveform imeta fields. Recorded duration is also
      // not authoritative after conversion; playback reads the media duration.
    ]);
    return attachmentMarkdown(name, result);
  });
  return {
    content: [content.trim(), ...links].filter(Boolean).join("\n\n"),
    tags,
  };
}

/** The uploads `attachmentMessage` wrote into a message's imeta tags, so a
 * message can be composed again with the same files. Tags it did not write
 * are left out. */
export function imetaAttachments(
  tags: readonly (readonly string[])[],
): UploadedAttachment[] {
  return tags.flatMap(([name, ...fields]) => {
    if (name !== "imeta") return [];
    const field = (key: string) =>
      fields
        .find((entry) => entry.startsWith(`${key} `))
        ?.slice(key.length + 1);
    const dim = field("dim");
    const filename = field("filename");
    const attachment = {
      // A name that renders unsafely is not one attachmentMessage wrote.
      name: filename && safeAttachmentName(filename),
      url: field("url"),
      type: field("m"),
      size: Number(field("size")),
      sha256: field("x"),
      ...(dim ? { dim } : {}),
    };
    return isUploadedAttachment(attachment) ? [attachment] : [];
  });
}

function validateVoiceMetadata(
  voice: NonNullable<UploadedAttachment["voice"]>,
) {
  if (
    !Number.isFinite(voice.duration) ||
    voice.duration <= 0 ||
    voice.duration > 300.1 ||
    !Array.isArray(voice.waveform) ||
    !voice.waveform.length ||
    voice.waveform.length > 100 ||
    voice.waveform.some((n) => !Number.isInteger(n) || n < 0 || n > 100)
  )
    throw new UploadError("invalid");
}

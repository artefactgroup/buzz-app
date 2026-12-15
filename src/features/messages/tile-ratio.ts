import type { Attachment } from "../relay/contracts";

/** A photo's or video's masonry tile shape: the sender's dimensions, or its
 * kind's usual shape without them, held to a range where neither a panorama
 * nor a tall phone capture crowds its neighbours out. Tiles crop to it, and
 * never change shape when the media loads. */
export function tileRatio(attachment: Attachment) {
  const { width, height } = attachment.dimensions ?? {};
  const ratio =
    width && height && Number.isFinite(width / height)
      ? width / height
      : attachment.kind === "video"
        ? 16 / 9
        : 4 / 3;
  return Math.min(2, Math.max(0.6, ratio));
}

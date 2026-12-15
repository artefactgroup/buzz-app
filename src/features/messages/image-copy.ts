import { noteClipboardWrite } from "../../shared/clipboard";

export function supportsImageCopy(): boolean {
  return (
    typeof ClipboardItem !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  );
}

function encodeImageAsPng(image: HTMLImageElement): Promise<Blob> {
  if (!image.complete || image.naturalWidth === 0 || image.naturalHeight === 0)
    return Promise.reject(new Error("Image is not loaded"));

  return new Promise<Blob>((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) {
      reject(new Error("Could not encode image"));
      return;
    }
    context.drawImage(image, 0, 0, image.naturalWidth, image.naturalHeight);
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Could not encode image"));
    }, "image/png");
  });
}

/** `image`, or the full `source` when `image` shows a smaller copy of it or
 * is still loading `source`. */
async function fullImage(
  image: HTMLImageElement,
  source: string | undefined,
): Promise<HTMLImageElement> {
  if (!source) return image;
  // A pending src isn't complete even where `decode()` resolves for the file
  // still drawn (Gecko), so only a loaded element is reused.
  if (new URL(source, document.baseURI).href === image.src && image.complete)
    return image;
  const full = new Image();
  full.referrerPolicy = "no-referrer";
  full.crossOrigin = "anonymous";
  full.src = source;
  await full.decode();
  return full;
}

export function copyImageToClipboard(
  image: HTMLImageElement,
  source?: string,
): Promise<void> {
  const png = fullImage(image, source).then(encodeImageAsPng);
  const item = new ClipboardItem({ "image/png": png });
  // WebKit requires clipboard.write to happen inside the user gesture; awaiting
  // canvas encoding first breaks that gesture even though Chromium/jsdom pass.
  noteClipboardWrite();
  const write = navigator.clipboard.write([item]);
  return Promise.all([write, png]).then(() => undefined);
}

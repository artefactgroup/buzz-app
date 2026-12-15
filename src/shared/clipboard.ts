import { invoke, isTauri } from "@tauri-apps/api/core";

let clipboardWrites = 0;

/** Marks that a copy is starting and returns its place in line. Every write
 * here, every `copy` or `cut` event and the window losing focus (the user may
 * copy in another app) counts, so a copy that finishes late can check
 * `isLatestClipboardWrite` and drop itself instead of replacing what the user
 * copied since. A write made through a path outside this file calls it too. */
export function noteClipboardWrite(): number {
  return ++clipboardWrites;
}

/** True while no other copy has started since `token` was handed out. */
export function isLatestClipboardWrite(token: number): boolean {
  return token === clipboardWrites;
}

// Capture, so a handler that stops the event or sets the data itself still counts.
if (typeof window !== "undefined") {
  for (const type of ["copy", "cut"])
    window.addEventListener(type, noteClipboardWrite, true);
  // Not capture: that would count focus moving between the page's own fields.
  window.addEventListener("blur", noteClipboardWrite);
}

/** Copies plain text. The macOS app has the host write it: WebKit rejects a
 * `navigator.clipboard` write without transient user activation, and every
 * host script evaluation (how Tauri delivers events and channel messages)
 * clears that activation, so a click racing host traffic would fail to copy. */
export function writeClipboardText(
  text: string,
  request?: number,
): Promise<void> {
  // A copy that took its place in line before it had the text keeps that place.
  if (request === undefined) noteClipboardWrite();
  return writePlainText(text);
}

function writePlainText(text: string): Promise<void> {
  return hostWritesText()
    ? invoke("clipboard_write_text", { text })
    : navigator.clipboard.writeText(text);
}

function hostWritesText(): boolean {
  return isTauri() && /Mac/.test(navigator.platform);
}

function canWriteItems(): boolean {
  return (
    typeof ClipboardItem !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  );
}

/** Copies text that is still being read, such as a file's contents. A browser
 * write starts now, inside the click, with the text to follow: WebKit refuses
 * a write that starts after an await. A rejected `text` writes nothing. */
export function writeClipboardPendingText(
  text: Promise<string>,
  request?: number,
): Promise<void> {
  if (request === undefined) noteClipboardWrite();
  if (hostWritesText() || !canWriteItems()) return text.then(writePlainText);
  const blob = text.then(
    (resolved) => new Blob([resolved], { type: "text/plain" }),
  );
  let write: Promise<void>;
  try {
    write = navigator.clipboard.write([
      new ClipboardItem({ "text/plain": blob }),
    ]);
  } catch {
    // An engine that refuses a pending entry writes the text once it is read.
    blob.catch(() => undefined);
    return text.then(writePlainText);
  }
  return Promise.all([write, blob]).then(() => undefined);
}

/** Keep semantic HTML and its plain-text alternative together.
 * The desktop host retains clipboard ownership and avoids WebKit activation
 * loss. Browser writes start synchronously inside the menu's user gesture. */
export function writeClipboardRichText(
  text: string,
  html: string,
  options?: { fallbackToPlainText?: boolean },
): Promise<void> {
  noteClipboardWrite();
  if (isTauri()) return invoke("clipboard_write_text", { text, html });
  if (
    typeof ClipboardItem === "undefined" ||
    typeof navigator.clipboard?.write !== "function" ||
    ClipboardItem.supports?.("text/html") === false
  )
    return options?.fallbackToPlainText
      ? writeClipboardText(text)
      : Promise.reject(new Error("Rich clipboard copies are not supported."));
  return navigator.clipboard.write([
    new ClipboardItem({
      "text/plain": new Blob([text], { type: "text/plain" }),
      "text/html": new Blob([html], { type: "text/html" }),
    }),
  ]);
}

/** How long a copied secret stays on the clipboard before Buzz clears it. */
export const SECRET_CLIPBOARD_SECONDS = 60;

/** Copies a secret such as a private key. In the app, the host writes it and
 * clears the clipboard after `SECRET_CLIPBOARD_SECONDS` if it still holds it;
 * a browser build can't read the clipboard back, so it only copies. */
export function writeClipboardSecret(text: string): Promise<void> {
  noteClipboardWrite();
  return isTauri()
    ? invoke("clipboard_write_text", {
        text,
        clearAfterSecs: SECRET_CLIPBOARD_SECONDS,
      })
    : navigator.clipboard.writeText(text);
}

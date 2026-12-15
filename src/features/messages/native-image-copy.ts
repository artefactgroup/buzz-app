import { invoke } from "@tauri-apps/api/core";
import { noteClipboardWrite } from "../../shared/clipboard";

/** The host validates the source again and owns authenticated bytes and clipboard. */
export async function copyNativeImage(source: string): Promise<void> {
  noteClipboardWrite();
  await invoke("media_copy_image", { source });
}

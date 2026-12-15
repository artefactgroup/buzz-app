import { invoke } from "@tauri-apps/api/core";
import type { SecretSlot } from "./secrets";

/** What native tells its own credential form. It never holds a saved value. */
export type EntryContext = Readonly<{
  token: string;
  /** The plugin's id; `plugin` is its display name. */
  id: string;
  plugin: string;
  slot: SecretSlot;
  replace: boolean;
}>;

/** Only the isolated credential form bundle imports this: it is the one place
 * a value is handed to native. */
export const credentialEntry = {
  context: () => invoke<EntryContext>("plugin_host_secret_entry_context"),
  /** The value goes as raw bytes, never JSON, beside its form's token. */
  submit: (token: string, value: Uint8Array) =>
    invoke<void>("plugin_host_secret_submit", value, {
      headers: { "x-buzz-entry-token": token },
    }),
  /** Without a token, closes a form whose context never loaded. */
  cancel: (token?: string) =>
    invoke<void>("plugin_host_secret_cancel", token ? { token } : {}),
};
export type CredentialEntry = typeof credentialEntry;

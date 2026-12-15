import type { Context } from "@deepseek-ai/cordis";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { PluginManifest } from "../../plugins/api";

export type SecretSlot = NonNullable<
  NonNullable<PluginManifest["host"]>["secrets"]
>[number];
/** Whether a credential is saved for a slot. A failure to find out rejects. */
export type SecretStatus = "saved" | "missing" | "unreadable";

/** The slot's authority as native compares it: label, order and header case aside. */
export function slotPolicy(slot: SecretSlot) {
  return {
    origins: [...slot.origins].sort(),
    header: slot.header.toLowerCase(),
    scheme: slot.scheme,
    methods: [...(slot.methods ?? [])].sort(),
    pathPrefixes: [...(slot.pathPrefixes ?? [])].sort(),
    requestHeaders: [...(slot.requestHeaders ?? [])].sort(),
  };
}

/** The calling plugin, if it is running and declares credential `slot`. */
export function declaredCredential(ctx: Context, slot: string) {
  const owner = ctx.pluginOwner;
  if (!owner || !isTauri())
    throw new Error("Saved credentials require an installed desktop plugin");
  if (ctx.fiber.uid === null) throw new Error("This plugin isn’t running");
  if (!owner.secretSlots?.includes(slot))
    throw new Error("This plugin doesn’t declare that credential");
  return owner;
}

type Slot = Readonly<{ id: string; revision: string; slot: string }>;
/** How a form opened from Settings ended; null when one was already open
 * and was only focused, since its own opener keeps that answer. */
export type EntryOutcome = "saved" | "cancelled" | null;
/** Native asks the main view to read status again, for one slot or for every
 * slot of an identity. It never says what changed. */
export type StatusInvalidated =
  | (Slot & Readonly<{ scope: "slot"; viewer: string }>)
  | Readonly<{ scope: "viewer"; viewer: string }>;

/** The main window's saved-credential actions. Values never pass through
 * here: native opens its own isolated form to take one. */
export const savedCredentials = {
  /** With `viewer`, native refuses unless that is still the identity. */
  status: ({ viewer, ...target }: Slot & { viewer?: string }) =>
    invoke<SecretStatus>(
      "plugin_host_secret_status",
      viewer === undefined ? target : { ...target, viewer },
    ),
  /** Opens the native credential form and settles once it ends, or focuses
   * the one already open. */
  open: (target: Slot) =>
    invoke<EntryOutcome>("plugin_host_secret_open_entry", target),
  /** Opens a new native credential form and settles once it is saved or
   * cancelled; a form already open refuses. */
  requestEntry: (target: Slot) =>
    invoke<"saved" | "cancelled">("plugin_host_secret_request_entry", target),
  clear: (target: Slot) => invoke<void>("plugin_host_secret_clear", target),
  /** Deletes `viewer`'s saved plugin credentials; native refuses unless that
   * is still the identity. */
  reset: (viewer: string) =>
    invoke<void>("plugin_host_secret_reset", { viewer }),
  /** Resolves once native's invalidations reach `on`; the result stops them.
   * Its declared type keeps Tauri out of the plugin author package. */
  observeStatus: (
    on: (notice: StatusInvalidated) => void,
  ): Promise<() => void> =>
    listen<StatusInvalidated>("plugin-credential-status-invalidated", (event) =>
      on(event.payload),
    ),
};
/** What Settings uses: its forms answer through `open`, never a plugin's
 * `requestEntry`. */
export type SavedCredentials = Omit<typeof savedCredentials, "requestEntry">;

type EntryTarget = Slot & Readonly<{ viewer: string }>;
type EntryScope = Readonly<{ viewer: string; id: string; revision: string }>;
/** How each form Settings opened last failed, kept above Settings so a form
 * that ends after its view closed still shows when the view comes back. It
 * holds no values or tokens. */
export type EntryOutcomes = Readonly<{
  /** Opens or focuses `target`'s form. Only the form's own opener settles
   * it: a focus-only answer leaves an earlier failure as it was. Settles,
   * never rejecting, once the form's answer is kept. */
  open(
    credentials: Pick<SavedCredentials, "open">,
    target: EntryTarget,
  ): Promise<void>;
  failure(target: EntryTarget): string | undefined;
  dismiss(target: EntryTarget): void;
  /** Forgets other identities' failures and other revisions of `scope.id`. */
  retain(scope: EntryScope): void;
  /** Changes whenever a failure is kept or forgotten. */
  version(): number;
  subscribe(on: () => void): () => void;
}>;

export function entryOutcomes(): EntryOutcomes {
  const failures = new Map<string, EntryTarget & { error: string }>();
  const listeners = new Set<() => void>();
  let version = 0;
  const key = ({ viewer, id, revision, slot }: EntryTarget) =>
    JSON.stringify([viewer, id, revision, slot]);
  const changed = () => {
    version += 1;
    for (const on of listeners) on();
  };
  const forget = (target: EntryTarget) => {
    if (failures.delete(key(target))) changed();
  };
  return {
    open(credentials, { viewer, ...slot }) {
      const target = { viewer, ...slot };
      return credentials.open(slot).then(
        (outcome) => {
          if (outcome !== null) forget(target);
        },
        (reason) => {
          const error =
            typeof reason === "string"
              ? reason
              : "Saved plugin credentials are unavailable";
          failures.set(key(target), { ...target, error });
          changed();
        },
      );
    },
    failure: (target) => failures.get(key(target))?.error,
    dismiss: forget,
    retain({ viewer, id, revision }) {
      let dropped = false;
      for (const [name, kept] of failures)
        if (
          kept.viewer !== viewer ||
          (kept.id === id && kept.revision !== revision)
        )
          dropped = failures.delete(name) || dropped;
      if (dropped) changed();
    },
    version: () => version,
    subscribe(on) {
      listeners.add(on);
      return () => {
        listeners.delete(on);
      };
    },
  };
}

/** The one record Settings uses for as long as the app runs. */
export const settingsEntries: EntryOutcomes = entryOutcomes();

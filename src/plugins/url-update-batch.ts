import type { PluginInstallOrigin, UrlPluginInstallSource } from "./installer";
import type { PluginManager } from "./manager";
import type {
  ConfigurationState,
  ImportPreview,
  PluginInfo,
  ReviewedUrlUpdate,
} from "./types";

export const MAX_URL_UPDATES = 32;
export type UrlPluginUpdateOffer = UrlPluginInstallSource &
  Readonly<{ installedSha256: string }>;
export type PluginUpdateBatchOutcome =
  | "completed"
  | "cancelled"
  | "unavailable";
type Plugins = Pick<
  PluginManager,
  "snapshot" | "imports" | "installImport" | "readCurrentConfiguration"
>;
type Candidate = ImportPreview["candidates"][number];
type ReadyRow = {
  offer: UrlPluginUpdateOffer;
  installed: PluginInfo;
  baseline: ReviewedUrlUpdate;
  candidate: Candidate;
};
type BlockedRow = { offer: UrlPluginUpdateOffer; name: string; reason: string };
type Result = { row: ReadyRow } & (
  | { status: "updated" }
  | { status: "not-updated" | "unconfirmed"; reason: string }
);
type View = {
  origin: PluginInstallOrigin;
  focus: HTMLElement | null;
} & (
  | { stage: "checking"; position: number; count: number }
  | { stage: "review"; rows: readonly (ReadyRow | BlockedRow)[] }
  | { stage: "updating"; position: number; count: number; name: string }
  | { stage: "done"; results: readonly Result[] }
);

const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const installedById = (
  configuration: ConfigurationState | undefined,
  id: string,
) => {
  if (configuration?.status !== "ready") return;
  const matches = configuration.catalog.plugins.filter(
    (plugin) => plugin.manifest.id === id,
  );
  return matches.length === 1 ? matches[0] : undefined;
};

// Native holds a single prepared preview. Keep only the reviewed metadata;
// restage the same bytes after confirmation and always release the owned token.
async function withPreview<T>(
  imports: NonNullable<Plugins["imports"]>,
  offer: UrlPluginUpdateOffer,
  baseline: ReviewedUrlUpdate,
  use: (candidate: Candidate, token: string) => T | Promise<T>,
) {
  const preview = await imports.url(offer.url, offer.sha256, baseline);
  if (!preview) throw new Error("Couldn’t read this plugin update.");
  try {
    // A reviewed native preview has already checked the ID, path, digest
    // and publisher. Check the source and that there is one row to render.
    const [candidate] = preview.candidates;
    if (
      !candidate ||
      preview.candidates.length !== 1 ||
      preview.source !== new URL(offer.url).href
    )
      throw new Error("The download isn't the plugin update you selected.");
    return await use(candidate, preview.token);
  } finally {
    await imports.discard(preview.token).catch(() => {});
  }
}

async function reviewRow(
  plugins: Plugins,
  imports: NonNullable<Plugins["imports"]>,
  offer: UrlPluginUpdateOffer,
  origin: PluginInstallOrigin,
): Promise<ReadyRow | BlockedRow> {
  if (offer.id === origin.id)
    return {
      offer,
      name: origin.name,
      reason: "A plugin can't request its own update in a batch.",
    };
  const installed = installedById(plugins.snapshot().configuration, offer.id);
  const saved = installed?.updateSource;
  const name = installed?.manifest.name ?? offer.id;
  if (
    installed?.source !== "external" ||
    installed.error ||
    !saved ||
    !("url" in saved) ||
    saved.sha256 !== offer.installedSha256 ||
    installed.revision !== offer.installedSha256
  )
    return {
      offer,
      name,
      reason:
        "The installed plugin changed or isn't a pinned package. Check for updates again.",
    };
  if (saved.sha256 === offer.sha256)
    return { offer, name, reason: "This package is already installed." };
  const baseline = {
    id: offer.id,
    installed: { ...saved },
    sha256: offer.sha256,
  };
  try {
    const candidate = await withPreview(
      imports,
      offer,
      baseline,
      (candidate) => candidate,
    );
    // Also validate the stored URL before the UI presents the old origin.
    new URL(saved.url);
    return { offer, installed, baseline, candidate };
  } catch (error) {
    return { offer, name, reason: reasonOf(error) };
  }
}

async function applyRow(
  plugins: Plugins,
  imports: NonNullable<Plugins["imports"]>,
  row: ReadyRow,
  isCurrent: () => boolean,
): Promise<Result> {
  let attempted = false;
  const checkReview = () => {
    if (!isCurrent() || plugins.snapshot().busy)
      throw new Error(
        "The review ended or another plugin operation started. Check for updates again.",
      );
  };
  try {
    checkReview();
    return await withPreview<Result>(
      imports,
      row.offer,
      row.baseline,
      async (candidate, token) => {
        checkReview();
        attempted = true;
        if (!(await plugins.installImport(token, candidate.path))) {
          const reason =
            plugins.snapshot().error ??
            "Check Manage plugins for the installed version.";
          // A false result can also mean Buzz lost the native result. Only a
          // fresh read of the exact old package can separate refusal from doubt.
          const installed = installedById(
            await plugins.readCurrentConfiguration(),
            row.offer.id,
          );
          const source = installed?.updateSource;
          const old = row.baseline.installed;
          const unchanged =
            installed?.source === "external" &&
            !installed.error &&
            !installed.hasSignature &&
            installed.publisher == null &&
            installed.revision === old.sha256 &&
            source &&
            "url" in source &&
            source.url === old.url &&
            source.sha256 === old.sha256;
          return {
            row,
            status: unchanged ? "not-updated" : "unconfirmed",
            reason,
          };
        }
        const installed = installedById(
          plugins.snapshot().configuration,
          row.offer.id,
        );
        const source = installed?.updateSource;
        if (
          installed?.revision !== row.offer.sha256 ||
          !source ||
          !("url" in source) ||
          source.sha256 !== row.offer.sha256 ||
          source.url !== new URL(row.offer.url).href
        )
          throw new Error("Check Manage plugins for the installed version.");
        return { row, status: "updated" };
      },
    );
  } catch (error) {
    return {
      row,
      status: attempted ? "unconfirmed" : "not-updated",
      reason: reasonOf(error),
    };
  }
}

/** A host-owned request/review, not an installer or approval handle for plugins. */
export function createUrlUpdateBatchRequests(
  hold: () => (() => void) | undefined,
  reviewRevision: () => number,
) {
  let view: View | undefined;
  let close: (() => void) | undefined;
  let onDetach: (() => void) | undefined;
  let confirm: ((ids: readonly string[]) => void) | undefined;
  const listeners = new Set<() => void>();
  const show = (next: View | undefined) => {
    view = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        if (next) throw error;
        // A broken observer must not prevent the rest from seeing the close.
        console.error("Plugin update review close listener failed", error);
      }
    }
  };
  return {
    snapshot: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        // A host teardown cancels review; a confirmed write still settles.
        queueMicrotask(() => {
          if (!listeners.size) onDetach?.();
        });
      };
    },
    close: () => close?.(),
    confirm: (ids: readonly string[]) => confirm?.(ids),
    request(
      plugins: Plugins,
      offers: readonly UrlPluginUpdateOffer[],
      origin: PluginInstallOrigin,
      lifetime: (end: () => void) => () => void,
    ): Promise<PluginUpdateBatchOutcome> {
      const imports = plugins.imports;
      if (!imports || !listeners.size || plugins.snapshot().busy)
        return Promise.resolve("unavailable");
      const release = hold();
      if (!release) return Promise.resolve("unavailable");
      const revision = reviewRevision();
      const isCurrent = () => revision === reviewRevision();
      const focused = document.activeElement;
      const chrome = {
        origin,
        focus: focused instanceof HTMLElement ? focused : null,
      };
      return new Promise((resolve) => {
        let stop: (() => void) | undefined;
        let preparing = true;
        let cancelled = false;
        let confirmed = false;
        let detached = false;
        let finished = false;
        const finish = (outcome: PluginUpdateBatchOutcome) => {
          if (finished) return;
          finished = true;
          close = undefined;
          onDetach = undefined;
          confirm = undefined;
          for (const cleanup of [() => show(undefined), stop, release]) {
            try {
              cleanup?.();
            } catch (error) {
              console.error("Plugin update review cleanup failed", error);
            }
          }
          resolve(outcome);
        };
        const fail = (error: unknown) => {
          console.error("Plugin update review failed", error);
          // Confirmation can have issued writes even if the review UI failed.
          finish(
            confirmed ? "completed" : cancelled ? "cancelled" : "unavailable",
          );
        };
        const cancel = () => {
          if (cancelled || confirmed || finished) return;
          cancelled = true;
          // Hide the dialog now, but don't admit another review while an
          // in-flight native preview still owns the slot.
          if (preparing) show(undefined);
          else finish("cancelled");
        };
        close = cancel;
        onDetach = () => {
          detached = true;
          close?.();
        };
        try {
          stop = lifetime(cancel);
        } catch {
          finish("unavailable");
          return;
        }
        if (cancelled) {
          finish("cancelled");
          return;
        }
        void (async () => {
          const rows: (ReadyRow | BlockedRow)[] = [];
          for (const [index, offer] of offers.entries()) {
            if (cancelled || !isCurrent()) break;
            show({
              ...chrome,
              stage: "checking",
              position: index + 1,
              count: offers.length,
            });
            if (cancelled || !isCurrent()) break;
            rows.push(await reviewRow(plugins, imports, offer, origin));
          }
          preparing = false;
          if (cancelled || !isCurrent()) {
            finish(cancelled ? "cancelled" : "unavailable");
            return;
          }
          show({ ...chrome, stage: "review", rows });
          if (finished) return;
          confirm = (ids) => {
            if (cancelled || confirmed || plugins.snapshot().busy) return;
            if (!isCurrent()) {
              finish("unavailable");
              return;
            }
            const chosen = new Set(ids);
            const targets = rows.filter(
              (row): row is ReadyRow =>
                "candidate" in row && chosen.has(row.offer.id),
            );
            if (!targets.length || chosen.size !== targets.length) return;
            confirmed = true;
            void (async () => {
              const results: Result[] = [];
              for (const [index, row] of targets.entries()) {
                show({
                  ...chrome,
                  stage: "updating",
                  position: index + 1,
                  count: targets.length,
                  name: row.installed.manifest.name,
                });
                results.push(
                  detached
                    ? {
                        row,
                        status: "not-updated",
                        reason: "The Buzz review was closed.",
                      }
                    : await applyRow(
                        plugins,
                        imports,
                        row,
                        () => !detached && isCurrent(),
                      ),
                );
              }
              close = () => finish("completed");
              if (listeners.size) show({ ...chrome, stage: "done", results });
              else finish("completed");
            })().catch(fail);
          };
        })().catch(fail);
      });
    },
  };
}

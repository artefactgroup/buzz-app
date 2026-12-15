import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PluginInstallRequests } from "../plugins/installer";
import type { PluginManager } from "../plugins/manager";
import { Accordion } from "../shared/design-system/ui/Accordion";
import { Button } from "../shared/design-system/ui/Button";
import { Checkbox } from "../shared/design-system/ui/Checkbox";
import { Dialog } from "../shared/design-system/ui/Dialog";
import {
  PluginAccessReview,
  pluginAccessIncreases,
} from "./PluginAccessReview";

type Batch = PluginInstallRequests["urlUpdates"];
type Review = Extract<
  NonNullable<ReturnType<Batch["snapshot"]>>,
  { stage: "review" }
>;
type ReadyRow = Extract<Review["rows"][number], { candidate: unknown }>;

function Access({ row }: { row: ReadyRow }) {
  const [unchanged, showUnchanged] = useState(false);
  return (
    <>
      <p className="mt-0 mb-4 text-body-sm break-all">
        Download: <code>{row.offer.url}</code>. Buzz verified the package hash,
        but the package has no publisher signature.
      </p>
      <PluginAccessReview
        manifest={row.candidate.manifest}
        previousManifest={row.installed.manifest}
        onShowUnchanged={() => showUnchanged(!unchanged)}
      />
      {unchanged && (
        <PluginAccessReview
          manifest={row.candidate.manifest}
          previousManifest={row.installed.manifest}
          unchangedOnly
        />
      )}
    </>
  );
}

export function PluginUpdateBatchReview({
  batch,
  state,
  onUpdated,
}: {
  batch: Batch;
  state: ReturnType<PluginManager["snapshot"]>;
  onUpdated(ids: string[]): void;
}) {
  const current = useSyncExternalStore(batch.subscribe, batch.snapshot);
  const [view, setView] = useState(current);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const finish = useRef<HTMLButtonElement>(null);
  const progress = useRef<HTMLParagraphElement>(null);
  const stage = current?.stage;
  useLayoutEffect(() => {
    if (stage === "updating") progress.current?.focus();
    if (stage === "done") finish.current?.focus();
  }, [stage]);
  if (current && current !== view) {
    if (current.origin !== view?.origin) setSelected([]);
    setView(current);
  }
  if (!view) return null;
  const rows = view.stage === "review" ? view.rows : [];
  const choices = rows.map((row) => {
    if (!("candidate" in row)) return { row, routine: false };
    const newAccess = pluginAccessIncreases(
      row.candidate.manifest,
      row.installed.manifest,
    );
    const originChanged =
      new URL(row.baseline.installed.url).origin !==
      new URL(row.offer.url).origin;
    return {
      row,
      routine: !newAccess && !originChanged,
      newAccess,
      originChanged,
    };
  });
  const routine = choices
    .filter((choice) => choice.routine)
    .map(({ row }) => row.offer.id);
  const selectedRoutine = routine.filter((id) => selected.includes(id)).length;
  const updating = view.stage === "updating";
  const close = () => {
    if (view.stage === "done")
      onUpdated(
        view.results
          .filter((item) => item.status === "updated")
          .map(({ row }) => row.offer.id),
      );
    batch.close();
  };
  return (
    <Dialog
      open={!!current}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onOpenChangeComplete={(open) => {
        if (!open && !batch.snapshot()) setView(undefined);
      }}
      title={
        view.stage === "done"
          ? "Plugin update results"
          : "Select plugin updates"
      }
      description={
        view.stage === "done"
          ? "Unchecked updates were not applied."
          : `Requested by ${view.origin.name}. Choose which updates to apply together. On/off settings are kept.${
              view.stage === "review"
                ? " Save unfinished forms and stop active plugin workers before you update. Updating an enabled plugin reloads it immediately."
                : ""
            }`
      }
      preventClose={updating}
      size="wide"
      initialFocus={finish}
      finalFocus={() => (view.focus?.isConnected ? view.focus : null)}
      actions={
        <>
          {!updating && (
            <Button ref={finish} onClick={close}>
              {view.stage === "done" ? "Done" : "Cancel"}
            </Button>
          )}
          {view.stage === "review" &&
            rows.some((row) => "candidate" in row) && (
              <Button
                variant="prominent"
                disabled={!selected.length || state.busy}
                onClick={() => batch.confirm(selected)}
              >
                Update {selected.length}{" "}
                {selected.length === 1 ? "plugin" : "plugins"}
              </Button>
            )}
        </>
      }
    >
      {view.stage === "checking" && (
        <p className="m-0 text-body" role="status">
          Checking package {view.position} of {view.count}…
        </p>
      )}
      {view.stage === "updating" && (
        <p
          ref={progress}
          tabIndex={-1}
          className="m-0 text-body break-words"
          role="status"
        >
          Updating {view.name} ({view.position} of {view.count})…
        </p>
      )}
      {view.stage === "review" && (
        <>
          <p className="mt-0 mb-4 text-body-sm text-muted">
            These packages are unsigned. Only update plugins you trust.
          </p>
          {routine.length > 0 && (
            <Checkbox
              label="Select all"
              description="Only updates with no new declared access and no change of download origin."
              checked={selectedRoutine === routine.length}
              indeterminate={
                selectedRoutine > 0 && selectedRoutine !== routine.length
              }
              onCheckedChange={(checked) =>
                setSelected((previous) => {
                  const next = previous.filter((id) => !routine.includes(id));
                  return checked ? [...next, ...routine] : next;
                })
              }
            />
          )}
          <ul className="m-0 mt-4 flex list-none flex-col gap-4 p-0">
            {choices.map(({ row, newAccess, originChanged }) => {
              const id = row.offer.id;
              if (!("candidate" in row))
                return (
                  <li key={id}>
                    <Checkbox
                      label={row.name}
                      description={row.reason}
                      disabled
                    />
                  </li>
                );
              return (
                <li key={id} className="min-w-0 break-words">
                  <Checkbox
                    label={row.installed.manifest.name}
                    description={
                      <>
                        {row.installed.revision.slice(0, 12)} →{" "}
                        {row.candidate.revision.slice(0, 12)}
                        {newAccess && " · New or changed declared access"}
                        {originChanged &&
                          ` · Download origin: ${new URL(row.baseline.installed.url).host} → ${new URL(row.offer.url).host}`}
                      </>
                    }
                    checked={selected.includes(id)}
                    onCheckedChange={(checked) =>
                      setSelected((previous) =>
                        checked
                          ? [...previous, id]
                          : previous.filter((item) => item !== id),
                      )
                    }
                  />
                  <div className="mt-2 pl-8">
                    {newAccess ? (
                      <Access row={row} />
                    ) : (
                      <Accordion
                        items={[
                          {
                            value: id,
                            title: "Download and access details",
                            triggerLabel: `Download and access details for ${row.installed.manifest.name}`,
                            content: <Access row={row} />,
                          },
                        ]}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {view.stage === "done" && (
        <ul
          className="m-0 flex list-none flex-col gap-4 p-0"
          aria-live="polite"
        >
          {view.results.map((item) => {
            const { row } = item;
            const activation = state.activation[row.offer.id];
            const currentActivation =
              activation?.revision === row.offer.sha256
                ? activation
                : undefined;
            const status =
              item.status === "updated"
                ? currentActivation?.status === "failed"
                  ? `Updated, but couldn't start. ${currentActivation.error ?? "See Manage plugins."}`
                  : currentActivation?.status === "starting"
                    ? "Updated. Starting…"
                    : "Updated."
                : `${item.status === "unconfirmed" ? "Update not confirmed" : "Not updated"}. ${item.reason}`;
            return (
              <li key={row.offer.id} className="break-words">
                <p className="m-0 text-label">{row.installed.manifest.name}</p>
                <p className="m-0 text-body-sm text-muted">{status}</p>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}

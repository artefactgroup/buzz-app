import { useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { type ActionFailure, unconfirmed } from "./user-actions";
import styles from "./Webhooks.module.css";

/** Resolves to a failure, or to nothing once the action is applied. `false`
 * means the click was refused before anything was sent. */
export type RunAction = () => Promise<ActionFailure | undefined> | false;

type Progress = Readonly<{
  state: "idle" | "pending" | "done";
  error?: ActionFailure | undefined;
  revision?: string | undefined;
}>;

// One card can be mounted in several places at once (the timeline, a thread),
// and remounts as it scrolls; they share one action's progress so none of
// them can send it again while it is pending or once it is applied. An
// applied action belongs to the card's revision: an incident that is
// triggered again offers its action again. A failure stays until the next
// try, so an edit that lands while a request is out can't hide its outcome.
const idle: Progress = { state: "idle" };
const progress = new Map<string, Progress>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(id: string, value: Progress) {
  progress.set(id, value);
  for (const listener of listeners) listener();
}

function read(id: string, revision: string): Progress {
  const entry = progress.get(id);
  return entry &&
    (entry.state === "pending" || entry.error || entry.revision === revision)
    ? entry
    : idle;
}

async function activate(id: string, revision: string, run: RunAction) {
  if (read(id, revision).state !== "idle") return;
  const request = run();
  if (!request) return;
  set(id, { state: "pending" });
  // A request that fails midway may already have been applied.
  const error = await request.catch(() => unconfirmed);
  set(id, { state: error ? "idle" : "done", error, revision });
}

export function ActionButton({
  id,
  revision,
  label,
  name,
  preview = false,
  run,
}: {
  id: string;
  revision: string;
  label: string;
  /** The accessible name, where the label alone doesn't say what it acts on. */
  name?: string | undefined;
  preview?: boolean;
  run?: RunAction | undefined;
}) {
  const { state, error } = useSyncExternalStore(subscribe, () =>
    read(id, revision),
  );
  const status = preview
    ? undefined
    : !run
      ? "Needs Buzz desktop."
      : state === "pending"
        ? "Applying action…"
        : state === "done"
          ? "Action applied."
          : error?.message;
  return (
    <div className={styles.actionItem}>
      <Button
        variant="outline"
        shape="control"
        size="sm"
        aria-label={name}
        loading={state === "pending"}
        disabled={preview || !run || state === "done"}
        onClick={() => run && void activate(id, revision, run)}
      >
        {label}
      </Button>
      <span
        role="status"
        className={styles.actionStatus}
        data-error={error ? "" : undefined}
      >
        {error?.connectionUrl ? (
          <a
            href={error.connectionUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {status}
          </a>
        ) : (
          status
        )}
      </span>
    </div>
  );
}

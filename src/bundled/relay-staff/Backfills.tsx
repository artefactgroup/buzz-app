import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { WarningCircleIcon } from "../../shared/design-system/icons";
import type {
  BackfillAction,
  BackfillControlDto,
  BackfillDto,
  BackfillState,
  StaffOutcome,
  StaffRequest,
} from "../../features/relay-staff/contract";
import { describe, useRead, useSession, useWrite } from "./session";
import { absoluteTime, Loaded, time } from "./ui";

type Control = Extract<StaffRequest, { route: "controlBackfill" }>;

/**
 * The actions the relay applies from each state (docs/data-backfills.md).
 * Validate also needs a started row: one with no bound has nothing to check.
 * A `validating` row offers no Validate: the worker's validation holds the
 * lock, so the relay would answer that another validation is running.
 */
const ACTIONS: Record<BackfillState, BackfillAction[]> = {
  pending: ["start"],
  running: ["pause", "validate"],
  validating: ["pause"],
  paused: ["resume", "validate"],
  blocked: ["retry", "validate"],
  failed: ["retry", "validate"],
  completed: ["validate"],
};
const LABELS: Record<BackfillAction, string> = {
  start: "Start",
  pause: "Pause",
  resume: "Resume",
  retry: "Retry",
  validate: "Validate",
};
const TONES: Record<
  BackfillState,
  "neutral" | "success" | "warning" | "danger"
> = {
  pending: "neutral",
  running: "neutral",
  validating: "neutral",
  paused: "warning",
  blocked: "warning",
  failed: "danger",
  completed: "success",
};
const OUTCOMES: Record<BackfillControlDto["outcome"], string> = {
  applied: "done",
  unchanged: "already in that state",
  failed: "the start failed",
  success: "validation passed",
  failure: "validation failed",
  current_state: "no validation result",
};
/** Start and Validate run the definition, which another build may lack. */
const NEEDS_BUILD = new Set<BackfillAction>(["start", "validate"]);
const NOT_IN_BUILD = "This relay's build does not include this backfill";

/**
 * Deployment-wide data backfills: state and progress as PostgreSQL holds
 * them, with the lifecycle actions. Every action carries a fresh request
 * ID; an unconfirmed one is resent with the same ID, which replays the
 * relay's recorded outcome.
 */
export function Backfills() {
  const { context, canMutate } = useSession();
  const [list, reload] = useRead({ route: "listBackfills" }, [context]);
  const write = useWrite<Control>("backfills", () => reload());
  const [starting, setStarting] = useState<string | null>(null);
  const locked = write.busy || write.frozen !== null;
  // A refresh that shows the held validation's verdict ends it.
  const { frozen, busy, release } = write;
  const held = frozen?.action === "validate" && !busy ? frozen : null;
  const verdict =
    held !== null &&
    list.state === "ok" &&
    list.value.backfills.some(
      ({ diagnosticValidation: check }) =>
        check?.requestId === held.requestId &&
        check.outcome !== "current_state",
    );
  useEffect(() => {
    if (verdict && held) release(held.requestId);
  }, [verdict, held, release]);
  const run = (id: string, action: BackfillAction) =>
    write.run({
      route: "controlBackfill",
      id,
      action,
      requestId: crypto.randomUUID(),
    });
  return (
    <div className="flex flex-col gap-4">
      {/* One stable place above the list, so a reload never remounts it and
          focus stays on Send again. */}
      <LastControl write={write} />
      <Loaded
        read={list}
        onRetry={reload}
        unsupportedText="This relay doesn't support backfills yet."
      >
        {({ backfills }) => (
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-2">
              <p className="flex-1 text-body-sm text-secondary">
                Progress counts only committed work. A backfill has no known
                total.
              </p>
              <Button size="sm" variant="ghost" onClick={reload}>
                Refresh
              </Button>
            </div>
            {backfills.length === 0 ? (
              <p className="text-body-sm text-secondary">
                No backfills are registered.
              </p>
            ) : (
              <ul className="flex flex-col gap-4">
                {backfills.map((backfill) => (
                  <Backfill key={backfill.id} backfill={backfill}>
                    {canMutate &&
                      actions(backfill).map((action) => {
                        const missing =
                          NEEDS_BUILD.has(action) && !backfill.inBuild;
                        const loading =
                          write.busy &&
                          write.frozen?.id === backfill.id &&
                          write.frozen.action === action;
                        return (
                          <Button
                            key={action}
                            size="sm"
                            variant={
                              action === "start" ? "prominent" : "subtle"
                            }
                            aria-label={`${LABELS[action]} ${backfill.id}`}
                            title={missing ? NOT_IN_BUILD : undefined}
                            // The loading button keeps focus; a missing one
                            // stays focusable so its tooltip can open.
                            disabled={(locked && !loading) || missing}
                            focusableWhenDisabled={missing || undefined}
                            loading={loading}
                            onClick={() =>
                              action === "start"
                                ? setStarting(backfill.id)
                                : run(backfill.id, action)
                            }
                          >
                            {LABELS[action]}
                          </Button>
                        );
                      })}
                  </Backfill>
                ))}
              </ul>
            )}
            {starting && (
              <AlertDialog
                title={`Start ${starting}?`}
                description="The relay captures the rows to change now and starts writing them. You can pause it later, but not undo it."
                onClose={() => setStarting(null)}
                actions={
                  <>
                    <Button onClick={() => setStarting(null)}>Cancel</Button>
                    <Button
                      variant="primary"
                      onClick={() => {
                        const id = starting;
                        setStarting(null);
                        run(id, "start");
                      }}
                    >
                      Start
                    </Button>
                  </>
                }
              />
            )}
          </div>
        )}
      </Loaded>
    </div>
  );
}

const actions = (backfill: BackfillDto) =>
  ACTIONS[backfill.state].filter(
    (action) => action !== "validate" || backfill.startedAt !== null,
  );

/**
 * The last action's result, for the backfill it names. One the relay did not
 * confirm, or a validation still running, stays held: Send again repeats its
 * request ID, Discard gives it up. While Send again is in flight the last
 * result stays shown, so focus and context stay where they were.
 */
function LastControl({
  write,
}: {
  write: ReturnType<typeof useWrite<Control>>;
}) {
  const { held, busy, frozen } = write;
  const last = useRef<{ outcome: StaffOutcome<unknown>; sent: Control }>(null);
  // Remember the last settled answer once it is on screen, so a resend can
  // keep showing it while it is in flight.
  useEffect(() => {
    if (!busy && held?.outcome && held.sent)
      last.current = { outcome: held.outcome, sent: held.sent };
  }, [busy, held]);
  const resending = busy && last.current?.sent.requestId === frozen?.requestId;
  const shown = busy ? (resending ? last.current : null) : held;
  const outcome = shown?.outcome;
  const sent = shown?.sent;
  if (!outcome || !sent) return null;
  const what = `${LABELS[sent.action]} ${sent.id}`;
  const recovery = frozen && (
    <>
      <Button size="sm" loading={busy} onClick={() => write.run()}>
        Send again
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={write.discard}>
        Discard
      </Button>
    </>
  );
  if (outcome.ok) {
    const {
      outcome: result,
      detail,
      replayed,
    } = outcome.value as BackfillControlDto;
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-body-sm" role="status">
          {what}: {OUTCOMES[result]}
          {detail ? ` (${detail})` : ""}
          {replayed ? ". This repeats an earlier answer." : "."}
        </p>
        {recovery}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p
        className="flex items-center gap-1.5 text-body-sm text-danger"
        role="alert"
      >
        <WarningCircleIcon /> {what}: {describe(outcome.failure)}
      </p>
      {recovery}
    </div>
  );
}

/** A source position as the definition records it. */
const position = (value: unknown) =>
  value === null || value === undefined ? "—" : JSON.stringify(value);

/** A labelled value in a backfill's summary strip. */
function Fact({
  label,
  children,
  mono,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-caption text-secondary">{label}</span>
      <span className={`text-body-sm ${mono ? "break-all font-mono" : ""}`}>
        {children}
      </span>
    </div>
  );
}

/**
 * One backfill as a settings group: its header row with the actions, a
 * summary strip, then only the rows its state needs.
 */
function Backfill({
  backfill: b,
  children,
}: {
  backfill: BackfillDto;
  children: ReactNode;
}) {
  const check = b.diagnosticValidation;
  const retry =
    b.attempts > 0 || b.retryAt
      ? [
          b.attempts > 0 ? `Attempt ${b.attempts}.` : null,
          b.retryAt ? `Next retry ${absoluteTime(b.retryAt)}.` : null,
        ]
          .filter(Boolean)
          .join(" ")
      : null;
  return (
    <li>
      <SettingsGroup>
        <PreferenceRow
          title={
            <span className="flex flex-wrap items-center gap-2">
              <span className="font-mono">{b.id}</span>
              <Badge tone={TONES[b.state]}>{b.state}</Badge>
              {!b.inBuild && <Badge tone="warning">not in this build</Badge>}
              {b.gatesReadiness && <Badge>gates readiness</Badge>}
            </span>
          }
          subtitle={b.description || undefined}
          trailing={<span className="flex items-center gap-1">{children}</span>}
        />
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-4 py-3">
          <Fact label="Items">{b.items.toLocaleString()}</Fact>
          <Fact label="Batches">{b.batches.toLocaleString()}</Fact>
          <Fact label="Started">
            {b.startedAt ? time(b.startedAt) : "Not started"}
          </Fact>
          {b.completedAt && (
            <Fact label="Completed">{time(b.completedAt)}</Fact>
          )}
          {b.validation && (
            <Fact label="Validation">
              {b.validation.outcome === "success" ? "Passed" : "Failed"}
              {b.validation.at && ` ${time(b.validation.at)}`}
            </Fact>
          )}
          <Fact label="Worker" mono={b.claim !== null}>
            {b.claim?.owner ?? "—"}
          </Fact>
        </div>
        {b.lastError && (
          <PreferenceRow
            tone="danger"
            title="Last error"
            subtitle={b.lastError}
          />
        )}
        {retry && <PreferenceRow title="Retry" subtitle={retry} />}
        {b.validation?.detail && (
          <PreferenceRow
            title="Validation detail"
            subtitle={b.validation.detail}
          />
        )}
        {check && (
          <PreferenceRow
            title="Last check"
            subtitle={`${OUTCOMES[check.outcome]} ${time(check.at)}${check.detail ? `: ${check.detail}` : ""}`}
          />
        )}
        {b.startedAt && (
          <PreferenceRow
            title="Details"
            subtitle={
              <span className="font-mono">
                Bound <span>{position(b.upperBound)}</span> · Checkpoint{" "}
                <span>{position(b.checkpoint)}</span>
              </span>
            }
          />
        )}
      </SettingsGroup>
    </li>
  );
}

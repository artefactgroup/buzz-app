import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type EntryOutcomes,
  type SavedCredentials,
  type SecretSlot,
  type SecretStatus,
  settingsEntries,
} from "../features/host/secrets";
import { CredentialEntryButton } from "../features/host/CredentialEntryButton";
import { AlertDialog } from "../shared/design-system/ui/AlertDialog";
import { Button } from "../shared/design-system/ui/Button";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import styles from "./Settings.module.css";

const STATE: Record<SecretStatus, string> = {
  saved: "Saved",
  missing: "Not set",
  unreadable: "Can’t be read",
};
/** A slot's last status read and, separately, its last action's failure, so
 * a later read never hides an uncertain outcome. */
type Row = Readonly<{
  state?: SecretStatus;
  error?: string;
  action?: string | undefined;
}>;
/** One shown identity and plugin revision's status reads; `current` ends
 * with it. Slots are read one at a time, and a slot is taken off `dirty` as
 * its read starts, so a change during that read asks for one more. */
type Pass = {
  current: boolean;
  running: boolean;
  dirty: Set<string>;
  /** The latest attempt to listen; an older one that settles stops itself. */
  listening: number;
  stop?: () => void;
};

function failure(reason: unknown) {
  return typeof reason === "string"
    ? reason
    : "Saved plugin credentials are unavailable";
}

/** A plugin's declared credentials: whether each is saved, and Set, Replace,
 * Clear or Reset. Values are entered only in native's own form. Mount it
 * keyed by viewer, plugin and revision, so nothing carries across them. */
export function PluginCredentials({
  id,
  revision,
  slots,
  viewer,
  credentials,
  entries = settingsEntries,
  reveal,
  onRevealed,
}: {
  id: string;
  revision: string;
  slots: readonly SecretSlot[];
  /** The native identity whose credentials show; none until it is ready. */
  viewer: string | undefined;
  credentials: SavedCredentials;
  /** How forms this view opened ended, kept while it is closed. */
  entries?: EntryOutcomes;
  /** A slot a link asked to show, once. */
  reveal?: string | undefined;
  onRevealed(): void;
}) {
  const [rows, setRows] = useState<Readonly<Record<string, Row>>>({});
  const [working, setWorking] = useState<string>();
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetError, setResetError] = useState<string>();
  const [unobserved, setUnobserved] = useState<string>();
  const pass = useRef<Pass>(undefined);
  const slotIds = slots.map((slot) => slot.id).join("\n");
  useSyncExternalStore(entries.subscribe, entries.version);

  // One slot at a time, so Settings never crowds out native's few workers.
  const read = useCallback(
    (run: Pass, changed: Iterable<string>) => {
      for (const slot of changed) run.dirty.add(slot);
      if (!run.current || run.running || !viewer) return;
      run.running = true;
      void (async () => {
        for (const slot of run.dirty) {
          run.dirty.delete(slot);
          let read: Row;
          try {
            read = {
              state: await credentials.status({ id, revision, slot, viewer }),
            };
          } catch (reason) {
            read = { error: failure(reason) };
          }
          if (!run.current) return;
          setRows((rows) => ({
            ...rows,
            [slot]: { ...read, action: rows[slot]?.action },
          }));
        }
        run.running = false;
      })();
    },
    [credentials, id, revision, viewer],
  );

  // Listen first, then read: a change before the read shows in it, and one
  // during or after it is noticed.
  const observe = useCallback(
    (run: Pass) => {
      if (!viewer) return;
      const declared = slotIds.split("\n");
      const attempt = ++run.listening;
      const current = () => run.current && run.listening === attempt;
      credentials
        .observeStatus((notice) => {
          if (!current() || notice.viewer !== viewer) return;
          if (notice.scope === "viewer") read(run, declared);
          else if (
            notice.id === id &&
            notice.revision === revision &&
            declared.includes(notice.slot)
          )
            read(run, [notice.slot]);
        })
        .then(
          (unlisten) => {
            if (!current()) return unlisten();
            run.stop?.();
            run.stop = unlisten;
            setUnobserved(undefined);
          },
          (reason) => {
            if (current()) setUnobserved(failure(reason));
          },
        )
        .finally(() => {
          if (current()) read(run, declared);
        });
    },
    [credentials, id, revision, slotIds, viewer, read],
  );

  useEffect(() => {
    const run: Pass = {
      current: true,
      running: false,
      dirty: new Set(),
      listening: 0,
    };
    pass.current = run;
    setRows({});
    setWorking(undefined);
    setConfirmReset(false);
    setResetError(undefined);
    setUnobserved(undefined);
    if (viewer) entries.retain({ viewer, id, revision });
    observe(run);
    return () => {
      run.current = false;
      run.stop?.();
    };
  }, [observe, entries, viewer, id, revision]);

  /** Clear or Reset; `slot` is where a failure shows, without one it is
   * Reset's. Native says when either really ended, so status is read again
   * here only while that can't be heard. */
  const act = async (
    run: Pass | undefined,
    key: string,
    slot: string | undefined,
    action: () => Promise<unknown>,
  ) => {
    if (!run?.current) return false;
    setWorking(key);
    setResetError(undefined);
    if (slot !== undefined) {
      setRows((rows) => ({
        ...rows,
        [slot]: { ...rows[slot], action: undefined },
      }));
      if (viewer) entries.dismiss({ viewer, id, revision, slot });
    }
    try {
      await action();
      return true;
    } catch (reason) {
      if (!run.current) return false;
      const error = failure(reason);
      if (slot === undefined) setResetError(error);
      else
        setRows((rows) => ({
          ...rows,
          [slot]: { ...rows[slot], action: error },
        }));
      return false;
    } finally {
      if (run.current) {
        setWorking((now) => (now === key ? undefined : now));
        if (!run.stop)
          read(run, slot === undefined ? slotIds.split("\n") : [slot]);
      }
    }
  };

  const revealed = useRef<HTMLDivElement>(null);
  // The shown row stays focusable while it is mounted: dropping tabindex
  // from a focused element makes browsers move focus to the page body.
  const [focused, setFocused] = useState<string>();
  const revealedRow = reveal ? rows[reveal] : undefined;
  useEffect(() => {
    if (!reveal) return;
    // A slot the plugin no longer declares is ignored; a declared one is
    // shown once its row has loaded. The row itself takes focus, never one
    // of its actions, so a stray key press can't clear it.
    if (slots.some((slot) => slot.id === reveal)) {
      if (!revealedRow) return;
      setFocused(reveal);
      revealed.current?.scrollIntoView?.({ block: "nearest" });
      revealed.current?.focus({ preventScroll: true });
    }
    onRevealed();
  }, [reveal, revealedRow, slots, onRevealed]);

  const unreadable = slots.some(
    (slot) => rows[slot.id]?.state === "unreadable",
  );
  return (
    <section
      className={styles.pluginAsideSection}
      aria-labelledby="plugin-credentials-title"
    >
      <h3 id="plugin-credentials-title">Credentials</h3>
      <SettingsGroup>
        {slots.map((slot) => {
          const row = rows[slot.id];
          const target = { id, revision, slot: slot.id };
          const opened = viewer
            ? entries.failure({ viewer, ...target })
            : undefined;
          return (
            <div
              key={slot.id}
              ref={slot.id === reveal ? revealed : undefined}
              tabIndex={
                slot.id === reveal || slot.id === focused ? -1 : undefined
              }
            >
              <PreferenceRow
                title={slot.label}
                subtitle={[
                  row?.action ?? opened,
                  row?.error ??
                    (row?.state
                      ? STATE[row.state]
                      : viewer
                        ? "Checking…"
                        : "Set up your identity first"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                trailing={
                  row?.state && row.state !== "unreadable" ? (
                    <div className="flex gap-2">
                      {row.state === "saved" && (
                        <Button
                          size="sm"
                          disabled={!!working}
                          loading={working === `clear:${slot.id}`}
                          aria-label={`Clear ${slot.label}`}
                          onClick={() =>
                            void act(
                              pass.current,
                              `clear:${slot.id}`,
                              slot.id,
                              () => credentials.clear(target),
                            )
                          }
                        >
                          Clear
                        </Button>
                      )}
                      <CredentialEntryButton
                        size="sm"
                        disabled={!!working || !viewer}
                        aria-label={`${row.state === "saved" ? "Replace" : "Set"} ${slot.label}`}
                        // Settles at once, so it stays usable while its form
                        // is open: pressing it again only brings that form
                        // forward.
                        onActivate={async () => {
                          if (!viewer) return;
                          setRows((rows) => ({
                            ...rows,
                            [slot.id]: { ...rows[slot.id], action: undefined },
                          }));
                          const run = pass.current;
                          void entries
                            .open(credentials, { viewer, ...target })
                            .then(() => {
                              if (run?.current && !run.stop)
                                read(run, [slot.id]);
                            });
                        }}
                      >
                        {row.state === "saved" ? "Replace" : "Set"}
                      </CredentialEntryButton>
                    </div>
                  ) : row?.error && !row.state ? (
                    <Button
                      size="sm"
                      disabled={!!working}
                      onClick={() => {
                        const run = pass.current;
                        if (run) read(run, [slot.id]);
                      }}
                    >
                      Try again
                    </Button>
                  ) : null
                }
              />
            </div>
          );
        })}
      </SettingsGroup>
      {unobserved && (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="m-0 text-body-sm text-secondary">
            Changes from credential forms won’t show here: {unobserved}
          </p>
          <Button
            size="sm"
            onClick={() => {
              const run = pass.current;
              if (run) observe(run);
            }}
          >
            Try again
          </Button>
        </div>
      )}
      {viewer && (unreadable || resetError) && (
        <div className="flex flex-col items-start gap-2">
          {resetError && (
            <p role="alert" className="m-0 text-body-sm text-secondary">
              {resetError}
            </p>
          )}
          <Button
            size="sm"
            variant="destructive"
            disabled={!!working}
            onClick={() => setConfirmReset(true)}
          >
            Reset saved credentials
          </Button>
        </div>
      )}
      {viewer && confirmReset && (
        <AlertDialog
          title="Reset saved credentials?"
          description="Deletes this identity’s saved plugin credentials across its profiles in this plugin home. Other identities keep theirs."
          pending={working === "reset"}
          onClose={() => setConfirmReset(false)}
          actions={
            <>
              <Button
                disabled={working === "reset"}
                onClick={() => setConfirmReset(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={working === "reset"}
                onClick={() => {
                  const run = pass.current;
                  void act(run, "reset", undefined, () =>
                    credentials.reset(viewer),
                  ).then(() => {
                    if (run?.current) setConfirmReset(false);
                  });
                }}
              >
                Reset
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import {
  waitForSignInSnapshot,
  type FederatedIdentity,
} from "../federated-identity/service";
import { useSession } from "./LinkedKeyCheck";
import {
  identityActions,
  IdentityActionError,
  identitySignInError,
  LocalAgentRelinkError,
  type IdentityAccountState,
  type RelinkCandidate,
  type RepairEligibility,
} from "./identity-actions";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { Header } from "../../shared/design-system/ui/Header";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { publicKeyLabels } from "../../shared/identity/public-key";

/** Account actions never remove the private key from this device. Approvals are explicit and local only. */
export function IdentityLifecycle({
  federated,
  viewer,
}: {
  federated: FederatedIdentity;
  viewer: string;
}) {
  const session = useSession(federated);
  const scope = useMemo(
    () => ({
      federated,
      viewer,
      active: true,
      operation: null as AbortController | null,
    }),
    [federated, viewer],
  );
  useEffect(() => {
    scope.active = true;
    return () => {
      scope.active = false;
      scope.operation?.abort();
    };
  }, [scope]);
  const [account, setAccount] = useState<{
    scope: object;
    revision: string;
    state: IdentityAccountState;
    eligibility?: RepairEligibility | { state: "unknown" };
  }>();
  const [retiredScope, setRetiredScope] = useState<object>();
  const retired = retiredScope === scope;
  const [localFeedback, setLocalFeedback] = useState(false);
  const [checking, setChecking] = useState(false);
  const [agentsChecked, setAgentsChecked] = useState(false);
  const [agents, setAgents] = useState<readonly RelinkCandidate[]>([]);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [confirm, setConfirm] = useState<"unpair" | "retire">();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [needsFreshSignIn, setNeedsFreshSignIn] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const read = useRef(0);
  const available =
    session?.status === "signed-in" &&
    !session.deviceBound &&
    federated.apiAvailable;
  // A renewed session reads capabilities again. Earlier reads cannot overwrite a later mutation/read.
  useEffect(() => {
    void refresh;
    const revision = session?.revision;
    const id = ++read.current;
    if (!available || !revision) return;
    let active = true;
    setChecking(true);
    setAgentsChecked(false);
    setAgents([]);
    setSelected([]);
    const actions = identityActions(federated, viewer, {
      current: () =>
        active && scope.active && federated.snapshot().revision === revision,
    });
    void actions
      .state()
      .then(async (state) => {
        if (!active || id !== read.current) return;
        let eligibility: RepairEligibility | { state: "unknown" } | undefined;
        if (
          !retired &&
          !state.identity &&
          state.capabilities?.can_repair_identity === true
        ) {
          try {
            eligibility = await actions.repairEligibility();
          } catch {
            eligibility = { state: "unknown" };
          }
        }
        if (!active || id !== read.current) return;
        setAccount({
          scope,
          revision,
          state,
          ...(eligibility ? { eligibility } : {}),
        });
        if (
          !retired &&
          state.identity?.pubkey_hex === viewer &&
          state.latest_repair_id &&
          state.capabilities?.can_reconsent_local_agents === true
        ) {
          try {
            const local = await actions.candidates();
            if (active && id === read.current) {
              setAgents(local);
              setAgentsChecked(true);
            }
          } catch {
            if (active && id === read.current) {
              setLocalFeedback(true);
              setError(
                "Could not check local agents. Choose Check local agents to retry.",
              );
            }
          }
        }
      })
      .catch(() => {
        // A capabilities refusal hides the actions, not the rest of Identity settings.
        if (active && id === read.current) setAccount(undefined);
      })
      .finally(() => {
        if (active && id === read.current) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [
    available,
    federated,
    viewer,
    scope,
    session?.revision,
    refresh,
    retired,
  ]);
  const state =
    account?.scope === scope &&
    account.revision === session?.revision &&
    available
      ? account.state
      : undefined;
  const caps = state?.capabilities;
  const paired = state?.identity?.pubkey_hex === viewer;
  async function run(
    operation: "unpair" | "repair" | "retire" | "relink" | "authenticate",
  ) {
    if (pending.current) return;
    pending.current = true;
    read.current++;
    setBusy(true);
    setConfirm(undefined);
    setMessage(undefined);
    setError(undefined);
    setNeedsFreshSignIn(false);
    setLocalFeedback(operation === "relink");
    const controller = new AbortController();
    scope.operation = controller;
    const actions = identityActions(federated, viewer, {
      signal: controller.signal,
      current: () => scope.active,
    });
    try {
      if (operation === "authenticate") {
        const before = federated.snapshot();
        const renewed = await federated
          .signIn({ forceLogin: true })
          .catch((error: unknown) => {
            throw identitySignInError(error);
          });
        if (
          renewed.status !== "signed-in" ||
          renewed.revision === before.revision ||
          renewed.authority?.id !== before.authority?.id
        )
          throw new Error("Sign-in did not complete. Try again.");
        await waitForSignInSnapshot(
          federated,
          renewed,
          [before.revision],
          controller.signal,
        );
        if (!scope.active || controller.signal.aborted)
          throw new Error("Identity action canceled. Start again.");
      } else if (operation === "relink") {
        if (!state?.latest_repair_id)
          throw new Error("Check the account and choose agents again.");
        await actions.relink(state.latest_repair_id, selected);
      } else await actions[operation]();
      if (scope.active && operation === "retire") setRetiredScope(scope);
      if (scope.active)
        setMessage(
          operation === "unpair"
            ? "Identity unpaired. The key stays on this device. You can re-pair it after communities finish disconnecting."
            : operation === "repair"
              ? "Identity re-paired. Approve local agents below to reconnect them."
              : operation === "retire"
                ? "Identity permanently retired. This key can never be paired again."
                : operation === "authenticate"
                  ? "Signed in again. Review the current account and choose Unpair identity again."
                  : "Approved local agents have been relinked.",
        );
    } catch (reason) {
      if (scope.active) {
        setNeedsFreshSignIn(
          reason instanceof IdentityActionError &&
            reason.status === 401 &&
            reason.code === "fresh_authentication_required",
        );
        let message =
          reason instanceof Error
            ? reason.message
            : "Could not complete the identity action.";
        if (reason instanceof LocalAgentRelinkError) {
          const labels = publicKeyLabels(
            reason.failures.map((failure) => failure.pubkey),
          );
          const details = reason.failures.map(({ pubkey, message }) => {
            const name =
              agents.find((agent) => agent.pubkey === pubkey)?.name ||
              "Local agent";
            return `${name} · ${labels.get(pubkey)}: ${message}`;
          });
          message = `${message} ${details.join(" ")}`;
        }
        setError(message);
      }
    } finally {
      if (scope.operation === controller) scope.operation = null;
      pending.current = false;
      if (scope.active) {
        setBusy(false);
        setRefresh((value) => value + 1);
      }
    }
  }
  const signingIn =
    busy && (session?.status === "signing-in" || session?.renewing === true);
  const eligibility = state ? account?.eligibility : undefined;
  const canUnpair = !retired && paired && caps?.can_repair_identity === true;
  const canRetire =
    !retired && paired && caps?.can_permanently_retire_identity === true;
  const canRepair =
    !retired &&
    state &&
    !state.identity &&
    caps?.can_repair_identity === true &&
    (eligibility?.state === "eligible" || eligibility?.state === "waiting");
  const uncertainRepair =
    !retired &&
    state &&
    !state.identity &&
    caps?.can_repair_identity === true &&
    eligibility?.state === "unknown";
  const canRelink =
    !retired &&
    paired &&
    state?.latest_repair_id &&
    caps?.can_reconsent_local_agents === true;
  const hasFeedback = busy || (checking && !!state) || !!message || !!error;
  if (
    (!available && !signingIn) ||
    (!canUnpair &&
      !canRetire &&
      !canRepair &&
      !uncertainRepair &&
      !canRelink &&
      !hasFeedback)
  )
    return null;
  const labels = publicKeyLabels(agents.map((agent) => agent.pubkey));
  const server =
    session?.authority?.organization ||
    (session?.authority
      ? new URL(session.authority.identityOrigin).host
      : "this sign-in server");
  const accountLabel = session?.email
    ? `${session.email} on ${server}`
    : server;
  const feedback = (
    <>
      {(busy || (checking && !!state)) && (
        <PreferenceRow
          title={
            <span role="status">
              {signingIn
                ? "Finish sign-in in your browser"
                : busy
                  ? "Completing identity action…"
                  : "Checking account…"}
            </span>
          }
          subtitle={
            signingIn ? "Buzz will check it before continuing." : undefined
          }
          trailing={
            signingIn ? (
              <Button
                variant="subtle"
                onClick={() => {
                  scope.operation?.abort();
                  void federated.cancelSignIn().catch(() => {});
                }}
              >
                Cancel sign-in
              </Button>
            ) : undefined
          }
        />
      )}
      {message && (
        <PreferenceRow
          title="Identity action"
          feedback={<span role="status">{message}</span>}
        />
      )}
      {error && (
        <PreferenceRow
          title="Identity action couldn’t finish"
          feedback={<span role="alert">{error}</span>}
          trailing={
            needsFreshSignIn ? (
              <Button disabled={busy} onClick={() => void run("authenticate")}>
                Sign in again
              </Button>
            ) : undefined
          }
        />
      )}
    </>
  );
  return (
    <section aria-label="Account identity" className="grid gap-3">
      <Header
        level={3}
        title="Account identity"
        subtitle={<span className="break-words">{accountLabel}</span>}
      />
      {(canUnpair ||
        canRetire ||
        canRepair ||
        uncertainRepair ||
        (hasFeedback && !(localFeedback && canRelink))) && (
        <SettingsGroup>
          {canUnpair && (
            <PreferenceRow
              title="Unpair identity"
              subtitle="Disconnect from communities without deleting this device’s key. Re-pairing is possible after a waiting period. Local agents need your approval to reconnect; hosted agents are kept."
              accessibleTitle="Unpair identity"
              disabled={busy || checking}
              aria-haspopup="dialog"
              onClick={() => setConfirm("unpair")}
            />
          )}
          {canRepair && (
            <PreferenceRow
              title="Re-pair identity"
              subtitle={
                eligibility?.state === "waiting"
                  ? eligibility.message
                  : "Reconnect this device’s previously unpaired key with a fresh browser sign-in."
              }
              accessibleTitle="Re-pair identity"
              aria-description={
                eligibility?.state === "waiting"
                  ? eligibility.message
                  : undefined
              }
              disabled={busy || checking || eligibility?.state !== "eligible"}
              onClick={() => void run("repair")}
            />
          )}
          {(uncertainRepair ||
            (canRepair && eligibility?.state === "waiting")) && (
            <PreferenceRow
              title="Re-pair availability"
              subtitle={
                uncertainRepair
                  ? "Could not check whether this key can be re-paired. No action has been taken."
                  : "Check again when the waiting period has passed."
              }
              trailing={
                <Button
                  disabled={busy || checking}
                  focusableWhenDisabled
                  onClick={() => setRefresh((value) => value + 1)}
                >
                  Check account
                </Button>
              }
            />
          )}
          {canRetire && (
            <PreferenceRow
              title="Permanently retire identity"
              subtitle="Irreversible. This key can never be paired again, even by support."
              accessibleTitle="Permanently retire identity"
              tone="danger"
              disabled={busy || checking}
              aria-haspopup="dialog"
              onClick={() => setConfirm("retire")}
            />
          )}
          {!(localFeedback && canRelink) && feedback}
        </SettingsGroup>
      )}
      {canRelink && (
        <section aria-label="Local agents" className="grid gap-3">
          <Header
            level={3}
            title="Local agents"
            subtitle="Choose the agents you approve to reconnect. No agent is selected automatically."
          />
          <SettingsGroup>
            <PreferenceRow
              title="Local agents on this device"
              subtitle={
                checking
                  ? "Checking local agents…"
                  : !agentsChecked
                    ? "The local agent list is unavailable. Check again."
                    : agents.length === 0
                      ? "No local agents found for this account on this device."
                      : `${selected.length} selected`
              }
              trailing={
                <Button
                  disabled={busy || checking}
                  focusableWhenDisabled
                  onClick={() => {
                    setError(undefined);
                    setRefresh((value) => value + 1);
                  }}
                >
                  Check local agents
                </Button>
              }
            />
            {agents.length > 0 && (
              <div className="grid gap-2 py-3">
                {agents.map((agent) => (
                  <Checkbox
                    key={agent.pubkey}
                    variant="card"
                    label={agent.name || "Local agent"}
                    description={`${labels.get(agent.pubkey)}${agent.stopped ? " · Disconnected" : ""}`}
                    checked={selected.includes(agent.pubkey)}
                    disabled={busy || checking}
                    onCheckedChange={(checked) =>
                      setSelected((before) =>
                        checked
                          ? before.includes(agent.pubkey)
                            ? before
                            : [...before, agent.pubkey]
                          : before.filter((key) => key !== agent.pubkey),
                      )
                    }
                  />
                ))}
              </div>
            )}
            {agents.length > 0 && (
              <PreferenceRow
                title="Approve selected agents"
                subtitle="Only these local agents will be re-enrolled."
                trailing={
                  <Button
                    variant="prominent"
                    disabled={
                      busy ||
                      checking ||
                      selected.length === 0 ||
                      selected.length > 20
                    }
                    onClick={() => void run("relink")}
                  >
                    Relink local agents
                  </Button>
                }
              />
            )}
            {localFeedback && feedback}
          </SettingsGroup>
        </section>
      )}
      {confirm && (
        <AlertDialog
          title={
            confirm === "unpair"
              ? "Unpair this identity?"
              : "Permanently retire this identity?"
          }
          description={
            confirm === "unpair"
              ? `Unpair the identity for ${accountLabel}. You will lose community access until you re-pair. Local agents will be disconnected and need your explicit approval after re-pairing. Your key stays on this device. Hosted agents are kept.`
              : `This permanently retires the identity for ${accountLabel}. It will lose community access and can never be paired again. Local agents will be revoked. A fresh browser sign-in is required before retirement.`
          }
          onClose={() => setConfirm(undefined)}
          actions={
            <>
              <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
              <Button
                variant="destructive"
                onClick={() =>
                  void run(confirm === "unpair" ? "unpair" : "retire")
                }
              >
                {confirm === "unpair"
                  ? "Unpair identity"
                  : "Permanently retire"}
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}

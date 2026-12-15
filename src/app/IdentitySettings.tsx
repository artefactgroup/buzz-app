import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { motion } from "motion/react";
import { npubEncode } from "nostr-tools/nip19";
import type {
  IdentityManagement,
  BackupStatus,
} from "../features/identity/backup";
import { BACKUP_FAILURES } from "../features/identity/backup-failure";
import { BackupPrompt } from "../features/identity/BackupConsent";
import {
  backedUpLinkedKey,
  backupOfferedFor,
  federatedBuilderlabAccount,
} from "../features/identity/builderlab-account";
import type { Identity } from "../features/identity/service";
import { IdentityLifecycle } from "../features/identity/IdentityLifecycle";
import {
  signInServers,
  type FederatedIdentity,
  type SessionSnapshot,
  type SignInEnding,
} from "../features/federated-identity/service";
import type { Membership } from "../features/communities/service";
import {
  useSignInMemberships,
  serverName,
} from "../features/federated-identity/community-servers";
import { recoveryMessage } from "../features/federated-identity/CommunitySignIn";
import { SettingsSectionLink } from "../features/navigation/SettingsSectionLink";
import { PrivateKey } from "../features/identity/PrivateKey";
import { SignOutDialog } from "../features/identity/SignOut";
import { Header } from "../shared/design-system/ui/Header";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { Button } from "../shared/design-system/ui/Button";
import {
  PopoverRoot,
  PopoverPopup,
  PopoverTrigger,
} from "../shared/design-system/ui/Popover";
import type { RelaySession } from "../features/relay/session";
import { ToastNotice } from "../shared/design-system/ui/Toast";
import styles from "./IdentitySettings.module.css";
import { useLanding } from "./landing";
import { writeClipboardText } from "../shared/clipboard";
import { IdentityBadge } from "./IdentityBadge";
import { IdentityReflection } from "./IdentityReflection";
import { useIdentityTilt } from "./useIdentityTilt";
import { communityIcon } from "../features/communities/community-icon";
import { Avatar } from "../shared/design-system/ui/Avatar";
import { Tooltip } from "../shared/design-system/ui/Tooltip";
import { SplitButton } from "../shared/design-system/ui/SplitButton";
import { MenuItem } from "../shared/design-system/ui/Menu";
import { AlertDialog } from "../shared/design-system/ui/AlertDialog";
import { useProfileGeneration } from "../features/relay/react";
import { useAvatarPreview } from "../features/profiles/use-avatar-preview";
import { communityDestination } from "../features/communities/destination";
import { communityName } from "../features/communities/names";
import type { Profile } from "../features/relay/contracts";

const emptyProfiles = new Map<string, Profile>();
const emptyProfileSnapshot = () => emptyProfiles;
const emptySubscribe = () => () => {};
const emptySnapshot = () => undefined;

type BackedUp = { scope: object; attempt: number } & (
  | { key: string | null }
  | { failed: true }
);

/**
 * Whether the saved backup choice for `viewer` is "no", read while backup
 * waits on a Builderlab sign-in, so the page asks only a key whose owner
 * hasn't declined. `undefined` until the read answers, or when it fails.
 */
function useDeclinedBackup(
  identity: Identity | undefined,
  viewer: string | undefined,
  waitingForSignIn: boolean,
) {
  const [declined, setDeclined] = useState<{ viewer: string; no: boolean }>();
  useEffect(() => {
    // Each wait reads the choice again: an answer given while signed in, or a
    // failed read, must not leave an earlier wait's answer in place.
    setDeclined(undefined);
    if (!identity || !viewer || !waitingForSignIn) return;
    let current = true;
    identity.getBackupChoice().then(
      (choice) => {
        if (current && choice.pubkey === viewer)
          setDeclined({ viewer, no: choice.automatic === false });
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [identity, viewer, waitingForSignIn]);
  return declined && declined.viewer === viewer ? declined.no : undefined;
}

/**
 * Native's backup status, with a launch signed out of Builderlab read as a wait
 * for its sign-in. Native says `no_session` only when a session ends during a
 * pass; a launch with none stays `idle`, though no pass runs until a sign-in.
 */
function useBackupStatus(
  identity: Identity | undefined,
  builderlab: FederatedIdentity | undefined,
) {
  const native = useSyncExternalStore(
    identity?.backup.subscribe ?? emptySubscribe,
    identity?.backup.snapshot ?? emptySnapshot,
  );
  const session = useSyncExternalStore(
    builderlab?.subscribe ?? emptySubscribe,
    builderlab?.snapshot ?? emptySnapshot,
  );
  // Restoring or signing in is not signed out: a pass may be about to run.
  const signedOut =
    session?.status === "signed-out" ||
    session?.status === "reauthentication-required";
  return useMemo(
    (): BackupStatus | undefined =>
      signedOut &&
      native?.status === "idle" &&
      native.builderlab &&
      native.management
        ? { ...native, status: "waiting", reason: "no_session" }
        : native,
    [native, signedOut],
  );
}

/** Account lookup is independent of native backup health, but shares its recovery UI. */
function useBackedUpKey(
  viewer: string | undefined,
  identity: Identity | undefined,
  federated: FederatedIdentity | undefined,
  offered: boolean,
  backedUp: boolean,
) {
  const session = useSyncExternalStore(
    federated?.subscribe ?? emptySubscribe,
    federated?.snapshot ?? emptySnapshot,
  );
  const revision =
    offered && session?.status === "signed-in" && session.authority
      ? session.revision
      : undefined;
  const scope = useMemo(
    () => ({ viewer, identity, federated, revision }),
    [viewer, identity, federated, revision],
  );
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<BackedUp>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished backup reads the account again.
  useEffect(() => {
    if (!scope.revision || !scope.identity || !scope.federated || !scope.viewer)
      return;
    let current = true;
    const account = federatedBuilderlabAccount(
      { revision: scope.revision },
      scope.federated,
      scope.identity,
    );
    backedUpLinkedKey(account).then(
      (key) => {
        if (current) setRead({ scope, attempt, key });
      },
      () => {
        if (current) setRead({ scope, attempt, failed: true });
      },
    );
    return () => {
      current = false;
    };
  }, [scope, attempt, backedUp]);
  const shown = read?.scope === scope ? read : undefined;
  return {
    key: shown && "key" in shown ? shown.key : null,
    failed: !!shown && "failed" in shown,
    pending: !!revision && shown?.attempt !== attempt,
    refresh: useCallback(() => setAttempt((value) => value + 1), []),
  };
}

export function IdentitySettings({
  viewer,
  identity,
  federatedIdentity,
  servers = signInServers,
  builderlabIdentity,
  accountRows,
  openBuilderlab,
  profileSession,
  community,
  memberships = [],
  landing,
}: {
  viewer?: string | undefined;
  identity?: Identity | undefined;
  federatedIdentity?: FederatedIdentity | undefined;
  /** The build's sign-in servers; native's compiled list by default. */
  servers?: () => Promise<readonly SessionSnapshot[]>;
  /**
   * The same session as the Builderlab plugin's bundled installation, as
   * first run uses it: the host's own refuses authenticated requests.
   */
  builderlabIdentity?: FederatedIdentity | undefined;
  accountRows?: ReactNode;
  /** Opens Builderlab where its page holds the next backup step. */
  openBuilderlab?: (() => void) | undefined;
  profileSession?: RelaySession | undefined;
  community?: Membership | undefined;
  memberships?: readonly Membership[];
  /** The visit that opened Identity at Community sign-ins. */
  landing?: string | undefined;
}) {
  const land = useLanding(landing, "#community-sign-ins-title");
  const reauthenticator = federatedIdentity ?? builderlabIdentity;
  const [signingOut, setSigningOut] = useState(false);
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    if (identity) void backupOfferedFor(identity.backup).then(setOffered);
  }, [identity]);
  const keyScope = useRef(viewer);
  const [policyError, setPolicyError] = useState(false);
  const status = useBackupStatus(identity, builderlabIdentity);
  const candidate = status?.management;
  const management = candidate?.pubkey === viewer ? candidate : undefined;
  const checking = !!identity && !management;
  const managed = management?.policy === "organization-managed";
  const waitingForSignIn =
    status?.status === "waiting" && status.reason === "no_session";
  // Managed builds back up every key and ignore a saved choice.
  const saidNo = useDeclinedBackup(
    identity,
    viewer,
    waitingForSignIn && !managed,
  );
  const declined = managed ? false : saidNo;
  // A key that isn't backed up, whose owner hasn't said no, is asked to sign
  // in where this build's Builderlab sign-in opens from Settings.
  // The card's back shows the line only for an offered or managed backup.
  const signInToBackUp =
    (offered || managed) &&
    waitingForSignIn &&
    declined === false &&
    !!openBuilderlab;
  const accountBackup = useBackedUpKey(
    viewer,
    identity,
    builderlabIdentity,
    offered,
    status?.status === "complete",
  );
  // A receipt or finished pass confirms this key's backup unless the account
  // read succeeded and showed another key linked and backed up there.
  const backupConfirmed =
    !!management &&
    (management.initialBackupConfirmed || status?.status === "complete") &&
    (!accountBackup.key || accountBackup.key === viewer);
  const provider = useSyncExternalStore(
    federatedIdentity?.subscribe ?? emptySubscribe,
    federatedIdentity?.snapshot ?? emptySnapshot,
  );
  const backupLocation = provider?.authority
    ? serverName(provider.authority)
    : "Builderlab";
  // The receipt counts for any account: only a finished pass for this account,
  // or this account's read of this key, makes the backup this account's.
  const backupAccount = `${
    status?.status === "complete" || accountBackup.key === viewer ? "your" : "a"
  } ${backupLocation} account`;
  useEffect(() => {
    if (keyScope.current !== viewer) setSigningOut(false);
    keyScope.current = viewer;
    setPolicyError(false);
    let current = true;
    void identity?.backup
      .ready()
      .then((next) =>
        next.management?.pubkey === viewer ? next : identity.backup.refresh(),
      )
      .then(
        (next) => {
          if (current && next.management?.pubkey !== viewer)
            setPolicyError(true);
        },
        () => {
          if (current) setPolicyError(true);
        },
      );
    return () => {
      current = false;
    };
  }, [identity, viewer]);
  const selectedProfileSession =
    profileSession?.viewer === viewer &&
    (!community ||
      profileSession?.scope ===
        `${communityDestination(community.id).url}:${viewer}`)
      ? profileSession
      : undefined;
  const profiles = useSyncExternalStore(
    selectedProfileSession?.profiles.subscribe ?? emptySubscribe,
    selectedProfileSession?.profiles.snapshot ?? emptyProfileSnapshot,
  );
  const profileGeneration = useProfileGeneration(
    selectedProfileSession?.profiles,
  );
  useEffect(() => {
    void profileGeneration;
    if (viewer && selectedProfileSession)
      void selectedProfileSession.profiles
        .ensure([viewer], "background")
        .catch(() => {});
  }, [viewer, selectedProfileSession, profileGeneration]);
  const profile =
    viewer && selectedProfileSession ? profiles.get(viewer) : undefined;
  const picture = useAvatarPreview(
    profile?.picture ?? "",
    community?.id,
    "small",
    selectedProfileSession?.media,
  );
  // The badge's Copy button shows a copy that works. A refusal raises a
  // notice that stays, and prints the full ID to select.
  const [copyFailed, setCopyFailed] = useState(false);
  const copyAttempt = useRef(0);
  const npub = viewer ? npubEncode(viewer) : "";
  async function copyBuzzId() {
    const attempt = ++copyAttempt.current;
    setCopyFailed(false);
    try {
      await writeClipboardText(npub);
    } catch (error) {
      if (attempt === copyAttempt.current) setCopyFailed(true);
      throw error;
    }
  }
  return (
    <section
      className={styles.identityLayout}
      aria-labelledby="identity-settings-title"
    >
      <Header
        id="identity-settings-title"
        title="Identity"
        subtitle="Your identity is shared across communities."
      />
      {!viewer && (
        <p>Your identity is unavailable. Connect your identity to manage it.</p>
      )}
      {viewer && (
        <>
          <div className={styles.overview}>
            <IdentityBadge
              key={viewer}
              viewer={viewer}
              name={
                profile && !profile.nameIsFallback
                  ? profile.name
                  : "Your Buzz ID"
              }
              picture={picture}
              photoContext={community ? communityName(community) : undefined}
              backup={
                !status?.builderlab
                  ? undefined
                  : !management
                    ? "pending"
                    : status.status === "running"
                      ? "running"
                      : // A confirmed backup stays confirmed through a
                        // re-check or account read that did not finish.
                        backupConfirmed
                        ? "confirmed"
                        : status.status === "failed" || accountBackup.failed
                          ? "attention"
                          : managed
                            ? "attention"
                            : // Only a finished check says it isn't backed
                              // up; one still to run, an account read still
                              // under way, or an account that holds this
                              // key's backup says nothing. With no account
                              // signed in, a backup made from another device
                              // can't be ruled out.
                              accountBackup.pending ||
                                accountBackup.key === viewer
                              ? "pending"
                              : status.status === "waiting" &&
                                  status.reason === "no_session"
                                ? "unconfirmed"
                                : status.status === "waiting" ||
                                    status.status === "complete"
                                  ? "missing"
                                  : "pending"
              }
              backupAccount={backupAccount}
              backupAction={
                (offered &&
                  status?.status === "waiting" &&
                  status.reason === "no_consent") ||
                signInToBackUp
                  ? "Back up"
                  : "Save a copy"
              }
              onCopy={copyBuzzId}
            >
              {(active, badgeAction) => (
                <>
                  {identity && !signingOut ? (
                    <PrivateKey
                      key={active ? "active" : "hidden"}
                      identity={identity}
                      presentation="magnetic"
                    >
                      {({ input, warning, feedback }) => (
                        <>
                          <div
                            className={`dark interaction-panel ${styles.magneticKeyInput}`}
                          >
                            {input}
                          </div>
                          <div className={styles.keyNotice}>
                            <p className="text-label-sm">Your private key</p>
                            <p className="text-body-sm text-secondary">
                              This key is stored securely on this device.
                              {status?.builderlab && backupConfirmed && (
                                <> A backup is saved with {backupAccount}.</>
                              )}
                            </p>
                            <p className="text-body-sm text-secondary">
                              Save a copy from the private key menu to use this
                              ID on another device. Lose every copy and you lose
                              this ID.
                            </p>
                            <div className={styles.keyWarning}>{warning}</div>
                            {feedback}
                          </div>
                        </>
                      )}
                    </PrivateKey>
                  ) : (
                    <>
                      <div>
                        <p className="text-label-sm">On this device</p>
                        <p className="text-body-sm text-secondary">
                          Your private key is kept in this device’s secure
                          storage. It proves this Buzz ID is yours.
                        </p>
                      </div>
                      <div>
                        <p className="text-label-sm">On a new device</p>
                        <p className="text-body-sm text-secondary">
                          Use a saved copy of your private key to restore this
                          ID. Keep it somewhere safe. If you lose every copy,
                          you can’t recover this ID.
                        </p>
                      </div>
                    </>
                  )}
                  {identity && (
                    <div className={styles.removeKey}>
                      {!signingOut && (
                        <BackupRecovery
                          viewer={viewer}
                          management={management}
                          status={status}
                          statusError={checking && policyError}
                          identity={identity}
                          offered={offered}
                          confirmed={backupConfirmed}
                          openBuilderlab={openBuilderlab}
                          declined={waitingForSignIn ? declined : undefined}
                          accountError={accountBackup.failed}
                          accountPending={accountBackup.pending}
                          onStatusError={setPolicyError}
                          signIn={
                            reauthenticator &&
                            (() => reauthenticator.signIn({ forceLogin: true }))
                          }
                          finalFocus={() => badgeAction.current}
                          onRetry={() => {
                            badgeAction.current?.focus({ preventScroll: true });
                            accountBackup.refresh();
                          }}
                        />
                      )}
                      <Button
                        variant="destructive"
                        onClick={() => setSigningOut(true)}
                      >
                        Remove from device
                      </Button>
                    </div>
                  )}
                </>
              )}
            </IdentityBadge>
            {federatedIdentity && (
              <section
                ref={land}
                className={styles.accounts}
                aria-labelledby="community-sign-ins-title"
              >
                <Header
                  id="community-sign-ins-title"
                  level={3}
                  title="Community sign-ins"
                  subtitle="Accounts you use to verify who you are and access your communities."
                />
                <OrganizationSignIns
                  identity={federatedIdentity}
                  servers={servers}
                  accountRows={accountRows}
                  memberships={memberships}
                />
              </section>
            )}
          </div>
          {builderlabIdentity && (
            <IdentityLifecycle
              key={viewer}
              federated={builderlabIdentity}
              viewer={viewer}
            />
          )}
          {copyFailed && (
            <p className="text-body-sm">
              Full Buzz ID:{" "}
              <code className={`text-mono ${styles.identityValue}`}>
                {npub}
              </code>
            </p>
          )}
          {identity && (
            <>
              {accountBackup.key && accountBackup.key !== viewer && (
                <SettingsGroup>
                  <PreferenceRow
                    title="Backed-up key · Linked"
                    subtitle={
                      <code className={`text-mono ${styles.identityValue}`}>
                        {npubEncode(accountBackup.key)}
                      </code>
                    }
                  />
                </SettingsGroup>
              )}
              {signingOut && (
                <SignOutDialog
                  identity={identity}
                  viewer={viewer}
                  onClose={() => setSigningOut(false)}
                />
              )}
            </>
          )}
          {copyFailed && (
            <ToastNotice
              title="Identity wasn’t copied"
              description="Couldn’t copy buzz id. Select it and copy manually."
              tone="error"
              timeout={0}
              onDismiss={() => setCopyFailed(false)}
            />
          )}
        </>
      )}
    </section>
  );
}

/** Every server's session, live: one stable array until one changes. */
function useSessions(sessions: readonly FederatedIdentity[]) {
  const store = useMemo(() => {
    let cached: readonly SessionSnapshot[] = [];
    return {
      subscribe: (listener: () => void) => {
        const stops = sessions.map((session) => session.subscribe(listener));
        return () => {
          for (const stop of stops) stop();
        };
      },
      snapshot: () => {
        const next = sessions.map((session) => session.snapshot());
        if (
          next.length !== cached.length ||
          next.some((state, index) => state !== cached[index])
        )
          cached = next;
        return cached;
      },
    };
  }, [sessions]);
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
}

/** One row per configured provider, using each server's existing session controls. */
function OrganizationSignIns({
  identity,
  servers,
  accountRows,
  memberships,
}: {
  identity: FederatedIdentity;
  servers: () => Promise<readonly SessionSnapshot[]>;
  accountRows?: ReactNode;
  memberships: readonly Membership[];
}) {
  const [ids, setIds] = useState<readonly string[]>([]);
  useEffect(() => {
    let active = true;
    void servers()
      .then((list) => {
        if (active)
          setIds(list.flatMap((server) => server.authority?.id ?? []));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [servers]);
  const sessions = useMemo(
    () => ids.flatMap((id) => identity.forServer?.(id) ?? []),
    [identity, ids],
  );
  const states = useSessions(sessions);
  // Kept here, not in a row: a sign-out that fails still leaves signed-in,
  // so its row goes, and the failure must outlive it.
  const [failures, setFailures] = useState<
    ReadonlyMap<FederatedIdentity, SignOutFailure>
  >(new Map());
  const report = (session: FederatedIdentity, failure?: SignOutFailure) =>
    setFailures((current) => {
      const next = new Map(current);
      if (failure) next.set(session, failure);
      else next.delete(session);
      return next;
    });
  const signOut = (session: FederatedIdentity) => {
    const authority = session.snapshot().authority;
    if (!authority) return;
    report(session);
    void session.signOut().catch((error: unknown) =>
      report(session, {
        authority,
        failure: error instanceof Error ? error.message : "",
      }),
    );
  };
  // Native reports a sign-out it couldn't finish, such as a storage failure,
  // as that server's snapshot with `cleanup` rather than an error. Read from
  // the session, it survives Settings closing and a reload until cleanup ends.
  // Any other unavailable session, such as a failed restore, still has a
  // record that may be valid; signing out would delete it.
  const unfinished = new Map(failures);
  sessions.forEach((session, index) => {
    const state = states[index];
    if (state?.cleanup && state.authority)
      unfinished.set(session, {
        authority: state.authority,
        failure: state.failure ?? "",
      });
  });
  const problems = [...unfinished].map(([session, problem]) => (
    <UnfinishedSignOut
      key={problem.authority.id}
      problem={problem}
      state={states[sessions.indexOf(session)]}
      onRetry={() => signOut(session)}
    />
  ));
  // The first server's own row would repeat its failure without naming it.
  const first = identity.snapshot().authority?.id;
  const firstFailed = [...unfinished.values()].some(
    ({ authority }) => authority.id === first,
  );
  const accountDetails = accountRows && (
    <div className={styles.accountEndnote}>{accountRows}</div>
  );
  if (sessions.length === 0)
    return (
      <>
        {!firstFailed ? (
          <OrganizationSignIn
            identity={identity}
            accountRows={accountRows}
            memberships={memberships}
          />
        ) : (
          accountDetails && (
            <div className={styles.accountList}>{accountDetails}</div>
          )
        )}
        {problems}
      </>
    );
  return (
    <section className={styles.accounts} aria-label="Accounts">
      <div className={styles.accountList}>
        {sessions.map((session, index) => {
          const state = states[index];
          if (
            !state?.authority ||
            (state.status !== "signed-in" && unfinished.has(session))
          )
            return null;
          const details = state.authority.id === first;
          return (
            <AccountCard
              key={state.authority.id}
              state={state}
              identity={session}
              memberships={memberships}
              endnote={details && state.status !== "restoring" && accountRows}
            >
              <OrganizationSignIn
                identity={session}
                listed
                onSignOut={() => signOut(session)}
              />
            </AccountCard>
          );
        })}
        {firstFailed && accountDetails}
        {problems}
      </div>
    </section>
  );
}

type SignOutFailure = Readonly<{
  authority: NonNullable<SessionSnapshot["authority"]>;
  failure: string;
}>;

/** A server's row title: its name, and its host when that differs. */
function serverTitle(authority: NonNullable<SessionSnapshot["authority"]>) {
  const host = new URL(authority.identityOrigin).host;
  const name = serverName(authority);
  return name === host ? host : `${name} (${host})`;
}

function needsRenewal(state: SessionSnapshot) {
  return (
    state.status === "signed-in" &&
    !!state.expiresAt &&
    new Date(state.expiresAt).getTime() <= Date.now() + 7 * 86_400_000
  );
}

const ENDING_REASONS: Record<SignInEnding["reason"], string> = {
  expired: "Sign-in expired",
  "ended-by-server": "The server ended this sign-in",
  "signed-out": "Signed out on this device",
  // Found marked for removal: by a sign-out, an expiry or the server, in
  // another Buzz window or before a restart. Only the outcome is known, and
  // its time is when Buzz logged it.
  "already-ended": "Sign-in ended",
  "not-confirmed": "Sign-in check couldn’t finish",
  // A saved sign-in this device can't use stays saved until a new sign-in
  // replaces it; native doesn't list it again while its entry is kept.
  unusable: "Saved sign-in couldn’t be used",
};

/** What held up a check that left a sign-in unconfirmed (`unconfirmed()` in
 * mod.rs). Settings words its codes rather than showing them. */
const UNCONFIRMED_DETAILS: Readonly<Record<string, string>> = {
  "network-unavailable":
    "Buzz couldn’t complete the check with the sign-in server.",
  "network-timeout": "The sign-in check took too long.",
  "clock-unavailable": "Buzz couldn’t read this device’s clock.",
  "storage-unavailable": "Buzz couldn’t access secure storage.",
  "storage-busy": "Secure storage was busy.",
};

/** Why a saved sign-in couldn't be used here (`unusable_saved_record` in
 * mod.rs). */
const UNUSABLE_DETAILS: Readonly<Record<string, string>> = {
  "device-key-unavailable":
    "This computer’s secure key for it was missing or couldn’t be used.",
  "credential-mode-changed":
    "It was saved for another way of signing in than the server uses now.",
  "dpop-refused": "The server didn’t accept this computer’s secure key.",
};

/** The detail lines for each reason whose failure code Settings words. */
const ENDING_DETAILS: Partial<
  Record<SignInEnding["reason"], Readonly<Record<string, string>>>
> = {
  "not-confirmed": UNCONFIRMED_DETAILS,
  unusable: UNUSABLE_DETAILS,
};

/** What lets the next check pass, for each `UNCONFIRMED_DETAILS` code. */
const UNCONFIRMED_ADVICE: Readonly<Record<string, string>> = {
  "network-unavailable": "Check your connection, then choose Check again.",
  "network-timeout": "Check your connection, then choose Check again.",
  "clock-unavailable":
    "Check your device’s date and time settings, then choose Check again.",
  "storage-unavailable":
    "Check your system’s credential permissions, then choose Check again.",
  "storage-busy": "Close another Buzz instance, then choose Check again.",
};

/** Network and clock checks run only once a saved sign-in was read. A
 * storage failure can come before Buzz knows whether one is saved. */
const READ_SAVED_SIGN_IN = new Set([
  "network-unavailable",
  "network-timeout",
  "clock-unavailable",
]);

/** A failed check's live error: what it knows of the saved sign-in, what
 * held it up and what lets Check again pass. */
function uncheckedSignIn(failure: string) {
  const detail = UNCONFIRMED_DETAILS[failure];
  const saved = READ_SAVED_SIGN_IN.has(failure)
    ? "Your sign-in is still saved on this device."
    : "Buzz couldn’t check for a saved sign-in on this device.";
  return detail && `${saved} ${detail} ${UNCONFIRMED_ADVICE[failure]}`;
}

/** What held up a check that couldn't finish, or why a saved sign-in
 * couldn't be used, when Buzz knows. */
function endingDetail({ reason, failure }: SignInEnding) {
  return failure ? ENDING_DETAILS[reason]?.[failure] : undefined;
}

/** A sign-out native couldn't finish, with Try again. Its server's card
 *  isn't shown meanwhile, so the card's recent sign-in events are listed
 *  here; a session still signed in keeps its card, and them. */
function UnfinishedSignOut({
  problem: { authority, failure },
  state,
  onRetry,
}: {
  problem: SignOutFailure;
  state: SessionSnapshot | undefined;
  onRetry: () => void;
}) {
  return (
    <div>
      <p role="alert" className="text-body-sm text-danger">
        {`Couldn’t sign out of ${serverName(authority)}. ${recoveryMessage(failure)}`}
      </p>
      <Button type="button" onClick={onRetry}>
        Try again
      </Button>
      {state?.status !== "signed-in" && (
        <SignInEndings endings={state?.endings} />
      )}
    </div>
  );
}
/** Why this host's latest sign-ins ended, newest first, so a sign-in
 * prompt has a visible cause. */
function SignInEndings({
  endings = [],
}: {
  endings?: readonly SignInEnding[] | undefined;
}) {
  if (endings.length === 0) return null;
  // Two endings can share a second and a reason: each repeat keys by how
  // many came before it.
  const repeats = new Map<string, number>();
  const keyed = endings.map((ending) => {
    const same = `${ending.at} ${ending.reason} ${ending.failure ?? ""}`;
    const count = repeats.get(same) ?? 0;
    repeats.set(same, count + 1);
    return { ending, key: `${same} ${count}` };
  });
  // Closed at first, below the account's status and actions; opening it
  // grows the page in place. Every time is when Buzz logged the event.
  return (
    <details
      aria-label="Recent sign-in events"
      className={`text-caption ${styles.signInEvents}`}
    >
      <summary className="text-secondary">Recent sign-in events</summary>
      {/* biome-ignore lint/a11y/noRedundantRoles: WebKit drops the implicit list role under list-style: none, so VoiceOver in the desktop app loses the count. */}
      <ul role="list" className={styles.signInEventList}>
        {keyed.reverse().map(({ ending, key }) => {
          const detail = endingDetail(ending);
          return (
            <li key={key} className={styles.signInEvent}>
              <span className="text-standard">
                {ENDING_REASONS[ending.reason] ?? ending.reason}
              </span>
              <span className="text-subtle">
                Recorded{" "}
                <time dateTime={ending.at}>
                  {new Date(ending.at).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </time>
              </span>
              {detail && (
                <span className={`text-secondary ${styles.signInEventDetail}`}>
                  {detail}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** One host and its current sign-in, with its actions and endnote below. */
function AccountCard({
  state,
  identity,
  children,
  endnote,
  memberships,
}: {
  state: SessionSnapshot;
  identity: FederatedIdentity;
  children: ReactNode;
  endnote?: ReactNode;
  memberships: readonly Membership[];
}) {
  const tilt = useIdentityTilt();
  const communityArtwork = useRef<HTMLDivElement>(null);
  const reflectionRegions = useCallback(
    () =>
      Array.from(
        communityArtwork.current?.querySelectorAll<HTMLElement>(
          "[data-community-icon]",
        ) ?? [],
        (element) => ({
          x: element.offsetLeft,
          y: element.offsetTop,
          width: element.offsetWidth,
          height: element.offsetHeight,
        }),
      ),
    [],
  );
  const authority = state.authority;
  const communities = useSignInMemberships(
    identity,
    authority?.communityHosts ?? [],
    memberships,
  );
  if (!authority) return null;
  const name = serverTitle(authority);
  const signedIn = state.status === "signed-in";
  const status = state.failure
    ? "Needs attention"
    : signedIn
      ? "Signed in"
      : state.status === "restoring"
        ? "Checking sign-in…"
        : state.status === "signing-in"
          ? "Signing in…"
          : "Not signed in";
  return (
    <article
      className={styles.accountEntry}
      aria-label={name}
      data-connected={signedIn}
      data-account-status={state.status}
      onPointerMove={tilt.onPointerMove}
      onPointerLeave={tilt.onPointerLeave}
    >
      <motion.div
        className={`interaction-panel text-standard ${styles.accountCard}`}
        style={tilt.style}
      >
        <div className="grid gap-1">
          <h4 className="m-0 text-body-lg">{name}</h4>
          {signedIn && (
            <p className="m-0 text-body-sm text-secondary">
              Signed in as{" "}
              <span className="text-label-sm text-standard">
                {state.email ?? "your organization account"}
              </span>
            </p>
          )}
          <p
            className={
              signedIn && !state.failure
                ? "sr-only"
                : "m-0 text-body-sm text-secondary"
            }
          >
            {status}
          </p>
        </div>
        {needsRenewal(state) && state.expiresAt && (
          <p className="m-0 text-caption text-secondary">
            Expires at{" "}
            {new Date(state.expiresAt).toLocaleString(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </p>
        )}
        {communities.length > 0 && (
          <section
            aria-label="Saved communities for this host"
            className="grid gap-2"
          >
            <p className="m-0 text-caption text-secondary">
              {signedIn ? "Used to access" : "Sign in to access"}
            </p>
            <div className={styles.communityAssets} ref={communityArtwork}>
              <span className={styles.communityIcons}>
                {communities.slice(0, 6).map((membership) => {
                  const name = communityName(membership);
                  return (
                    <Tooltip key={membership.id} content={name}>
                      <span
                        className={styles.communityIcon}
                        role="img"
                        aria-label={name}
                        // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users focus named artwork to read its tooltip.
                        tabIndex={0}
                        data-community-icon=""
                      >
                        <Avatar
                          src={communityIcon(
                            membership.publishedIcon ?? membership.icon,
                          )}
                          alt=""
                          fallback={name}
                          shape="squircle"
                          size="fill"
                        />
                      </span>
                    </Tooltip>
                  );
                })}
                {communities.length > 6 && (
                  <span className="text-caption text-subtle">
                    +{communities.length - 6}
                  </span>
                )}
              </span>
              <IdentityReflection
                x={tilt.x}
                y={tilt.y}
                active={!tilt.reducedMotion}
                surface="film"
                regions={reflectionRegions}
              />
            </div>
            <span className="sr-only">
              {communities.map(communityName).join(", ")}
            </span>
          </section>
        )}
      </motion.div>
      <div className={styles.accountFooter}>
        {endnote && <div>{endnote}</div>}
        <div className={styles.accountActions}>{children}</div>
      </div>
      <SignInEndings endings={state.endings} />
    </article>
  );
}

/** A provider's existing sign-in controls; `listed` places its row among accounts. */
function OrganizationSignIn({
  identity,
  accountRows,
  listed = false,
  memberships = [],
  onSignOut,
}: {
  identity: FederatedIdentity;
  accountRows?: ReactNode;
  listed?: boolean;
  memberships?: readonly Membership[];
  onSignOut?: () => void;
}) {
  const state = useSyncExternalStore(
    identity.subscribe,
    identity.snapshot,
    identity.snapshot,
  );
  const [failure, setFailure] = useState<{
    revision: string;
    message: string;
  } | null>(null);
  const problem =
    (failure?.revision === state.revision ? failure.message : "") ||
    state.failure;
  const trigger = useRef<HTMLButtonElement>(null);
  const [errorOpen, setErrorOpen] = useState(false);
  const [confirmRevision, setConfirmRevision] = useState<string | null>(null);
  // The session a browser renewal started from, while that renewal runs.
  // Native's `renewing` says so too, after this page was left and reopened.
  const [renewal, setRenewal] = useState<string | null>(null);
  // Renew and Cancel replace each other, on a click or when a renewal fails,
  // times out or finishes. The one that had focus hands it to its
  // replacement, unless the person has moved focus elsewhere.
  const handoff = useRef<Element | null>(null);
  const actions = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const from = handoff.current;
    if (!from || from.isConnected) return;
    handoff.current = null;
    const active = document.activeElement;
    if (!active || active === document.body || active.contains(actions.current))
      trigger.current?.focus();
  });
  useEffect(() => setErrorOpen(!!problem), [problem]);
  // Cancel shows as soon as Renew is chosen, but native records the renewal
  // only once it starts the browser step. A Cancel before then waits for it,
  // so the click ends that step instead of finding nothing to cancel.
  const [cancelPending, setCancelPending] = useState<string | null>(null);
  useEffect(() => {
    if (!cancelPending || !state.renewing) return;
    setCancelPending(null);
    if (cancelPending === state.revision)
      void run(() => identity.cancelSignIn());
  });
  if (!state.authority || state.status === "unconfigured") return null;
  // A failed restore keeps its stored session, which may still be valid: no
  // sign-in or sign-out, only a check that retries the restore.
  // A check that couldn't finish ran no browser step: say what kept it
  // from finishing and what Check again does, not the generic sign-in advice.
  const explanation =
    problem &&
    ((state.status === "unavailable" &&
      identity.recheck &&
      !state.cleanup &&
      uncheckedSignIn(problem)) ||
      recoveryMessage(problem));
  const recheck = state.status === "unavailable" && identity.recheck && (
    <Button
      size="sm"
      type="button"
      onClick={() => run(() => identity.recheck?.())}
    >
      Check again
    </Button>
  );
  if (state.status === "unavailable" && !listed)
    return (
      <>
        {problem && (
          <p role="alert" className="mt-6 text-body-sm text-danger">
            {explanation}
          </p>
        )}
        {recheck && <div className={styles.accountActions}>{recheck}</div>}
        <SignInEndings endings={state.endings} />
      </>
    );
  const organization =
    state.authority.organization ||
    new URL(state.authority.identityOrigin).host;
  const signedIn = state.status === "signed-in";
  const signingIn = state.status === "signing-in";
  const renewing = needsRenewal(state);
  const signOutLabel = listed
    ? `Sign out of ${new URL(state.authority.identityOrigin).host}`
    : "Sign out of organization";
  function run(operation: () => Promise<unknown> | undefined) {
    setFailure(null);
    setErrorOpen(false);
    return Promise.resolve()
      .then(operation)
      .then(() => {
        // Native can return the same retained refusal on a retry.
        if (identity.snapshot().failure) setErrorOpen(true);
      })
      .catch((error: unknown) => {
        setFailure({
          revision: state.revision,
          message:
            error instanceof Error ? error.message : "Sign-in unavailable",
        });
        setErrorOpen(true);
      });
  }
  // The current session stays live while the browser step runs; Cancel ends
  // only that step.
  const renew = () => {
    const revision = state.revision;
    setRenewal(revision);
    void run(() => {
      const current = identity.snapshot();
      return current.status === "signed-in" && current.revision === revision
        ? identity.signIn()
        : Promise.resolve();
    }).finally(() => {
      setRenewal((pending) => (pending === revision ? null : pending));
      // A renewal that ended before native recorded it has nothing to cancel.
      setCancelPending((pending) => (pending === revision ? null : pending));
    });
  };
  const content = (
    <>
      <PopoverRoot
        open={!listed && !!problem && errorOpen}
        onOpenChange={(open, details) => {
          // The trigger starts sign-in; failures alone open its supporting popup.
          if (details.reason !== "trigger-press") setErrorOpen(open);
        }}
      >
        {/* biome-ignore lint/a11y/noStaticElementInteractions: observes focus within its buttons, so a swap can hand it on. */}
        <div
          onFocus={(event) => {
            handoff.current = event.target;
          }}
          onBlur={(event) => {
            // Focus lost to removal has no next target; a move elsewhere has one.
            if (
              event.relatedTarget &&
              !actions.current?.contains(event.relatedTarget)
            )
              handoff.current = null;
          }}
          ref={(element) => {
            actions.current = element;
            // The primary action owns return focus, including SplitButton’s first half.
            trigger.current = element?.querySelector("button") ?? null;
          }}
        >
          {signedIn && (state.renewing || renewal === state.revision) ? (
            <span className="flex items-center gap-3">
              <span className="text-body-sm text-subtle" role="status">
                Finish in your browser
              </span>
              <Button
                variant="subtle"
                size="sm"
                type="button"
                onClick={() => {
                  if (state.renewing) void run(() => identity.cancelSignIn());
                  else setCancelPending(state.revision);
                }}
              >
                Cancel
              </Button>
            </span>
          ) : renewing ? (
            <SplitButton
              variant="prominent"
              size="sm"
              onClick={renew}
              menuLabel={`More actions for ${organization}`}
              menu={
                <MenuItem onClick={() => setConfirmRevision(state.revision)}>
                  Sign out
                </MenuItem>
              }
            >
              Renew sign-in
            </SplitButton>
          ) : state.status === "unavailable" ? (
            recheck
          ) : (
            <PopoverTrigger
              render={
                <Button
                  variant={signedIn || signingIn ? "subtle" : "prominent"}
                  size="sm"
                  type="button"
                  disabled={state.status === "restoring"}
                  aria-label={signedIn ? signOutLabel : undefined}
                  onClick={() => {
                    if (signedIn) setConfirmRevision(state.revision);
                    else
                      run(() =>
                        signingIn ? identity.cancelSignIn() : identity.signIn(),
                      );
                  }}
                >
                  {signedIn
                    ? listed
                      ? "Sign out"
                      : "Sign out of organization"
                    : signingIn
                      ? "Cancel sign-in"
                      : "Sign in"}
                </Button>
              }
            />
          )}
          {listed && problem && (
            <p role="alert" className="text-body-sm text-danger">
              {explanation}
            </p>
          )}
        </div>
        <PopoverPopup
          anchor={trigger}
          side="bottom"
          align="end"
          size="compact"
          finalFocus={trigger}
          aria-label="Account sign-in error"
        >
          <p role="alert" className="m-0 text-body-sm">
            {explanation}
          </p>
        </PopoverPopup>
      </PopoverRoot>
      {signedIn && confirmRevision === state.revision && (
        <AlertDialog
          title={`Sign out of ${organization}?`}
          description={`Your Buzz identity stays on this device. You and your agents can’t reconnect to communities that require your ${organization} login until you sign back in.`}
          finalFocus={trigger}
          onClose={() => setConfirmRevision(null)}
          actions={
            <>
              <Button onClick={() => setConfirmRevision(null)}>Cancel</Button>
              <Button
                variant="prominent"
                onClick={() => {
                  setConfirmRevision(null);
                  run(() => {
                    const current = identity.snapshot();
                    return current.status === "signed-in" &&
                      current.revision === confirmRevision
                      ? onSignOut
                        ? Promise.resolve(onSignOut())
                        : identity.signOut()
                      : Promise.resolve();
                  });
                }}
              >
                Sign out
              </Button>
            </>
          }
        />
      )}
    </>
  );
  return listed ? (
    content
  ) : (
    <section className={styles.accounts} aria-label="Accounts">
      <div className={styles.accountList}>
        <AccountCard
          state={state}
          identity={identity}
          memberships={memberships}
          endnote={state.status !== "restoring" && accountRows}
        >
          {content}
        </AccountCard>
      </div>
    </section>
  );
}

/** What a backup waiting on this device's sign-in or link asks for. */
function waitingFeedback(
  reason: Extract<BackupStatus, { status: "waiting" }>["reason"],
  declined: boolean | undefined,
) {
  if (reason !== "no_session")
    return BACKUP_FAILURES.not_linked.message.replace(/\.$/, "");
  // A key whose owner hasn't said no is asked to sign in so it can be backed up.
  return declined === false
    ? "This device hasn’t backed up your key. Sign in to Builderlab to back it up."
    : "Sign in to Builderlab to back up your key";
}

/** The line the card's back shows for the native backup state. */
function backupFeedback(
  status: BackupStatus | undefined,
  page: { waiting: boolean; unknown: boolean; declined: boolean | undefined },
) {
  if (page.waiting) return "Back up this key to Builderlab";
  if (page.unknown) return "Backup status unknown";
  if (status?.status === "waiting")
    return waitingFeedback(status.reason, page.declined);
  if (status?.status !== "failed") return undefined;
  const problem = BACKUP_FAILURES[status.kind];
  return ("cause" in problem ? problem.cause : problem.message).replace(
    /\.$/,
    "",
  );
}

function BackupRecovery({
  viewer,
  management,
  status,
  statusError,
  identity,
  offered,
  confirmed,
  openBuilderlab,
  declined,
  accountError,
  accountPending,
  onStatusError,
  onRetry,
  signIn,
  finalFocus,
}: {
  viewer: string;
  management: IdentityManagement | undefined;
  status: BackupStatus | undefined;
  statusError: boolean;
  identity: Identity;
  offered: boolean;
  /** The page's backup confirmation, as the badge shows it. */
  confirmed: boolean;
  openBuilderlab: (() => void) | undefined;
  /** While backup waits on a sign-in: whether this key's saved choice is "no". */
  declined: boolean | undefined;
  accountError: boolean;
  accountPending: boolean;
  onStatusError(failed: boolean): void;
  onRetry(): void;
  /** Signs in again, asking for credentials, where the session needs a fresh
   * authentication; undefined when this build can't. */
  signIn: (() => Promise<unknown>) | undefined;
  finalFocus(): HTMLButtonElement | null;
}) {
  const { backup } = identity;
  const [asking, setAsking] = useState(false);
  const action = useRef<HTMLButtonElement>(null);
  const backedUp = useRef(false);
  const close = useCallback((saved?: boolean) => {
    backedUp.current = saved === true;
    setAsking(false);
  }, []);
  const needsConsent =
    status?.status === "waiting" && status.reason === "no_consent";
  const waiting = offered && needsConsent;
  const needsSignIn =
    status?.status === "waiting" && status.reason === "no_session";
  // A saved "no" is never asked again: with no sign-in, there's nothing to say.
  const quiet = needsSignIn && declined === true;
  const settled =
    !!status &&
    status.status !== "running" &&
    status.status !== "idle" &&
    !needsConsent;
  const [failedAt, setFailedAt] = useState<number>();
  const [starting, setStarting] = useState(false);
  const pending = useRef(false);
  const current = useRef(true);
  useEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
    };
  }, []);
  // A confirmed key's backup is not in question when the account read fails.
  const accountProblem = accountError && !confirmed;
  const running = !!management && status?.status === "running";
  // A new native status retires a failed-start message from an earlier pass.
  const failure = failedAt !== undefined && failedAt === status?.seq;
  const failed = status?.status === "failed";
  const feedback = backupFeedback(status, {
    waiting,
    unknown: statusError || accountProblem,
    declined,
  });
  // These waits' next step is on Builderlab's Settings page: its sign-in, for
  // a key whose owner hasn't said no, or the fix for its link.
  const fixOnBuilderlab =
    (status?.status === "waiting" && status.reason === "not_linked") ||
    (status?.status === "failed" && status.kind === "other_key_linked");
  const onBuilderlab = (needsSignIn && declined === false) || fixOnBuilderlab;
  const at =
    openBuilderlab && onBuilderlab
      ? (feedback?.indexOf("Builderlab") ?? -1)
      : -1;
  // The session is still live but the issuer wants a fresh sign-in, which
  // retrying the same session can't give: signing in again here does, then retries.
  const reauthenticates =
    status?.status === "failed" &&
    status.kind === "reauthentication_required" &&
    !!signIn;
  // Retry backup is offered only where another attempt can change the answer:
  // after the fix on Builderlab's page, or for a failure that may clear. With
  // no session, a sign-in on this page hands native one, which starts its own
  // pass; a refusal answers the same way again. An ended sign-in keeps Retry:
  // its session can still be live here, with no sign-in control to offer.
  const retryable =
    statusError ||
    accountProblem ||
    fixOnBuilderlab ||
    (status?.status === "failed" && status.kind === "signed_out") ||
    !(
      (status?.status === "waiting" && status.reason === "no_session") ||
      (status?.status === "failed" && !BACKUP_FAILURES[status.kind].retryable)
    );
  async function retry() {
    if (pending.current || running) return;
    pending.current = true;
    onRetry();
    setStarting(true);
    setFailedAt(undefined);
    try {
      if (!management) {
        const next = await backup.refresh().catch(() => undefined);
        if (!current.current) return;
        if (next?.management?.pubkey !== viewer) {
          onStatusError(true);
          return;
        }
        onStatusError(false);
        if (next.status === "running") return;
      }
      const ticket = await backup.retry();
      if (current.current && typeof ticket !== "number")
        setFailedAt(backup.snapshot()?.seq);
    } catch {
      if (current.current) setFailedAt(backup.snapshot()?.seq);
    } finally {
      pending.current = false;
      if (current.current) setStarting(false);
    }
  }
  async function signInAgain() {
    if (!signIn || pending.current || running) return;
    pending.current = true;
    setStarting(true);
    let signedIn = false;
    try {
      await signIn();
      signedIn = true;
    } catch {
      // A sign-in that didn't finish leaves this failure, and its button, showing.
    } finally {
      pending.current = false;
      if (current.current) setStarting(false);
    }
    if (signedIn && current.current) await retry();
  }
  // A confirmed backup needs no recovery: a failed re-check leaves it backed up.
  const recovery =
    !!management &&
    !confirmed &&
    !quiet &&
    (offered || management.policy === "organization-managed") &&
    (status?.status === "failed" ||
      (status?.status === "waiting" && !needsConsent) ||
      management.policy === "organization-managed");
  const busy = starting || running || (accountProblem && accountPending);
  if (
    !waiting &&
    !asking &&
    !statusError &&
    !accountProblem &&
    !recovery &&
    !busy &&
    !failure
  )
    return null;
  return (
    <div className={styles.keyNotice}>
      {(waiting ||
        statusError ||
        accountProblem ||
        (!confirmed && failed) ||
        (!confirmed && status?.status === "waiting")) && (
        <p
          role={statusError || accountProblem ? "status" : undefined}
          className="m-0 text-center text-caption text-subtle"
        >
          {feedback && at >= 0 ? (
            <>
              {feedback.slice(0, at)}
              <SettingsSectionLink
                section="block.builderlab/login"
                open={openBuilderlab}
              >
                Builderlab
              </SettingsSectionLink>
              {feedback.slice(at + "Builderlab".length)}
            </>
          ) : (
            feedback
          )}
        </p>
      )}
      {failure && (
        <p role="alert" className="m-0 text-body-sm text-danger">
          Couldn’t start the backup. Try signing in again.
        </p>
      )}
      {waiting ? (
        <Button
          ref={action}
          variant="prominent"
          onClick={() => setAsking(true)}
        >
          Back up key
        </Button>
      ) : reauthenticates ? (
        <Button
          loading={busy}
          loadingAppearance="disabled"
          disabled={busy}
          onClick={() => void signInAgain()}
        >
          Sign in again
        </Button>
      ) : (
        (busy || retryable) && (
          <Button
            loading={busy}
            loadingAppearance="disabled"
            disabled={busy}
            onClick={() => void retry()}
          >
            Retry backup
          </Button>
        )
      )}
      {asking && (
        <BackupPrompt
          identity={identity}
          pubkey={viewer}
          ended={settled}
          onClose={close}
          finalFocus={() =>
            (backedUp.current ? null : action.current) ?? finalFocus()
          }
        />
      )}
    </div>
  );
}

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { samePluginRelease } from "../plugins/same-release";
import type { PluginManager } from "../plugins/manager";
import { pendingManaged } from "../plugins/managed";
import { canRetryPlugin } from "../plugins/manager";
import type { PluginInstallRequests } from "../plugins/installer";
import type { ManagedChange } from "../plugins/types";
import {
  createPluginUpdates,
  type PluginUpdate,
  type PluginUpdates as Updates,
  pluginUpdateSource,
  updateFailure,
  updateSourceKey,
} from "../plugins/updates";
import {
  recordUpdateNotice,
  saveShownUpdateTargets,
  shownUpdateTargets,
  setUpdateNoticeInterval,
  updateNoticeWait,
  useUpdateNoticeInterval,
  useUpdateNoticeSchedule,
  type UpdateNoticeInterval,
} from "../plugins/update-notice-preference";
import type { AppServices } from "./services";
import { Button } from "../shared/design-system/ui/Button";
import { LoadingRegion } from "../shared/design-system/ui/LoadingRegion";
import { ToastNotice } from "../shared/design-system/ui/Toast";
import {
  MenuGroupLabel,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
  MenuSubmenu,
  MenuSubmenuTrigger,
  MenuSubmenuPopup,
  MenuIcon,
  MenuSeparator,
  MenuTrailing,
} from "../shared/design-system/ui/Menu";
import {
  DotsThreeIcon,
  DownloadIcon,
  SquaresFourIcon,
  XIcon,
} from "../shared/design-system/icons";
import { IconButton } from "../shared/design-system/ui/IconButton";
import styles from "./PluginUpdates.module.css";
import { RecommendationCount } from "./RecommendationCount";
import { PluginImport } from "./PluginImport";
import { PluginUpdateBatchReview } from "./PluginUpdateBatchReview";
import { pluginAccessIncreases } from "./PluginAccessReview";
import { PluginMenu } from "./PluginMenu";

/** An update the top bar offers, under its installed plugin's name. */
type AvailableUpdate = {
  update: PluginUpdate;
  name: string;
  /** Its permissions or publisher changed, so the review asks about them. */
  review: boolean;
};
const Context = createContext<{
  updates: readonly PluginUpdate[];
  available: readonly AvailableUpdate[];
  /** The update whose click is being prepared into a review. */
  preparing: string | undefined;
  recommended: readonly string[];
  busy: boolean;
  open(update: PluginUpdate, returnFocus?: () => HTMLElement | null): void;
  /** Hides updates from the top bar until Buzz restarts or a newer release
   * arrives. */
  dismiss(updates: readonly PluginUpdate[]): void;
  manage(): void;
  /** Plugins the owner asked to check again, while that check runs. */
  checking: readonly string[];
  checkAgain(id: string): Promise<void>;
} | null>(null);
const noSubscribe = () => () => {};
const empty: readonly PluginUpdate[] = [];
const noUpdates = () => empty;
const noQueueRevision = () => 0;
type PendingNotificationAction = {
  store: Updates;
  update: PluginUpdate;
  queueId?: string;
  returnFocus?: (() => HTMLElement | null) | undefined;
};

export function PluginUpdates({
  plugins,
  relay,
  installRequests,
  navigation,
  children,
}: {
  plugins: PluginManager;
  relay: AppServices["relay"];
  installRequests: PluginInstallRequests;
  navigation: Pick<AppServices["navigation"], "open">;
  children: ReactNode;
}) {
  const [store, setStore] = useState<Updates>();
  const [action, setAction] = useState<PluginUpdate>();
  const [actionQueueId, setActionQueueId] = useState<string>();
  const pendingAction = useRef<PendingNotificationAction | undefined>(
    undefined,
  );
  const [pendingUpdate, setPendingUpdate] = useState<PluginUpdate>();
  const reviewLeaseRevision = useRef<number | undefined>(undefined);
  const returnFocus = useRef<(() => HTMLElement | null) | undefined>(undefined);
  const state = useSyncExternalStore(plugins.subscribe, plugins.snapshot);
  const updates = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    store?.snapshot ?? noUpdates,
  );
  const queueRevision = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    store?.revision ?? noQueueRevision,
  );
  const reviewRevision = useSyncExternalStore(
    installRequests.subscribeReview,
    installRequests.reviewRevision,
  );
  const authorizeGit = async (repository: string) =>
    (await relay.snapshot().session.authorizeGit?.(repository)) ?? null;
  const openPluginSettings = useCallback(
    (pluginId: string) =>
      void navigation.open({
        version: 1,
        kind: "settings",
        section: "plugins",
        pluginId,
      }),
    [navigation],
  );
  useEffect(() => {
    const online = () => navigator.onLine !== false;
    const updates = createPluginUpdates(
      plugins,
      async (repository) =>
        (await relay.snapshot().session.authorizeGit?.(repository)) ?? null,
      online,
    );
    setStore(updates);
    const unregisterUpdates = installRequests.registerUpdates(updates);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const ready = () => document.visibilityState !== "hidden";
    // A check that failed when the connection dropped is throttled like any
    // other, so the connection's return checks it again at once. The intent
    // lasts until a check can run: the window may be hidden. A check that
    // starts on the returned connection spends it; one that joins a check in
    // flight keeps it, since that check may be the one that dropped, and a
    // forced check follows its failure.
    let reconnect = false;
    let running = 0;
    // Only a Git check can fail from the connection; a folder error stays.
    const failed = () =>
      updates
        .snapshot()
        .some((update) => update.error && "repository" in update.source);
    const check = async (force = false) => {
      clearTimeout(timer);
      if (!ready()) return;
      if (reconnect && running === 0 && online()) {
        reconnect = false;
        force ||= failed();
      }
      running++;
      const pending = updates.check(force).finally(() => running--);
      const localDelay = updates.nextCheck();
      if (localDelay !== undefined) timer = setTimeout(scheduled, localDelay);
      const delay = await pending;
      if (disposed || !ready()) return;
      if (reconnect && online()) {
        reconnect = false;
        if (failed()) return check(true);
      }
      if (delay === undefined) return;
      clearTimeout(timer);
      timer = setTimeout(scheduled, delay);
    };
    const scheduled = () => void check();
    const reconnected = () => {
      reconnect = true;
      void check();
    };
    scheduled();
    const unsubscribe = plugins.subscribe(scheduled);
    document.addEventListener("visibilitychange", scheduled);
    window.addEventListener("online", reconnected);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", scheduled);
      window.removeEventListener("online", reconnected);
      unsubscribe();
      unregisterUpdates();
      updates.dispose();
    };
  }, [plugins, relay, installRequests]);
  useEffect(
    () => () => {
      pendingAction.current = undefined;
    },
    [],
  );
  const configuration = state.configuration;
  const catalog =
    configuration.status === "ready" ? configuration.catalog : undefined;
  const clearPendingAction = useCallback(
    (intent: NonNullable<typeof pendingAction.current>) => {
      if (pendingAction.current !== intent) return false;
      pendingAction.current = undefined;
      setPendingUpdate(undefined);
      return true;
    },
    [],
  );
  const continueNotificationAction = async (
    intent: NonNullable<typeof pendingAction.current>,
  ) => {
    const store = intent.store;
    try {
      const checking = store.capability.getSnapshot().status === "checking";
      await store.check(!checking);
      await store.folderReads();
      if (pendingAction.current !== intent) return;
      const current = store
        .snapshot()
        .find((item) => item.id === intent.update.id);
      if (
        !current?.candidate ||
        !current.token ||
        current.installedEnabled !== intent.update.installedEnabled ||
        current.updateChoice !== intent.update.updateChoice ||
        updateSourceKey(current.source) !==
          updateSourceKey(intent.update.source)
      ) {
        clearPendingAction(intent);
        openPluginSettings(intent.update.id);
        return;
      }
      const queued = store.capability.queueUpdates([current.token]);
      if (queued) {
        intent.queueId = queued.id;
        return;
      }
    } catch {
      // The notification remains a route to the plugin's actionable settings state.
    }
    if (clearPendingAction(intent)) openPluginSettings(intent.update.id);
  };
  const open = (
    update: PluginUpdate,
    focusTarget?: () => HTMLElement | null,
  ) => {
    if (state.busy || action || pendingAction.current) return;
    if (!store || !update.token) {
      openPluginSettings(update.id);
      return;
    }
    const intent: PendingNotificationAction = {
      store,
      update,
      returnFocus: focusTarget,
    };
    pendingAction.current = intent;
    setPendingUpdate(update);
    const queued = store.capability.queueUpdates([update.token]);
    if (queued) {
      intent.queueId = queued.id;
      return;
    }
    if (store.isCurrentToken(update.token)) {
      if (clearPendingAction(intent)) openPluginSettings(update.id);
      return;
    }
    void continueNotificationAction(intent);
  };
  const dismiss = (dismissed: readonly PluginUpdate[]) => {
    const intent = pendingAction.current;
    if (intent && dismissed.some((update) => update.id === intent.update.id)) {
      clearPendingAction(intent);
      if (intent.queueId) intent.store.capability.cancelQueue(intent.queueId);
    }
    for (const update of dismissed) store?.later(update);
  };
  useEffect(() => {
    if (
      !store ||
      action ||
      state.busy ||
      queueRevision !== store.revision() ||
      reviewRevision !== installRequests.reviewRevision()
    )
      return;
    const review = store.startNextReview(installRequests.tryHoldReview);
    if (!review) return;
    const intent = pendingAction.current;
    const notificationReview = intent?.queueId === review.queueId;
    if (intent && notificationReview) clearPendingAction(intent);
    reviewLeaseRevision.current = installRequests.reviewRevision();
    // A notification can wait for another review while the person moves focus.
    if (notificationReview && intent.returnFocus) {
      returnFocus.current = intent.returnFocus;
    } else {
      const focused = document.activeElement as HTMLElement;
      returnFocus.current = () => focused;
    }
    setAction(review.update);
    setActionQueueId(review.queueId);
  }, [
    store,
    action,
    state.busy,
    queueRevision,
    reviewRevision,
    installRequests,
    clearPendingAction,
  ]);
  const pendingQueueId = pendingAction.current?.queueId;
  const pendingQueue = pendingQueueId
    ? store?.capability.getQueue(pendingQueueId)
    : undefined;
  useEffect(() => {
    const intent = pendingAction.current;
    if (!intent) return;
    if (intent.store !== store || (intent.queueId && !pendingQueue)) {
      if (clearPendingAction(intent)) openPluginSettings(intent.update.id);
      return;
    }
    if (!pendingQueue || action) return;
    if (
      !["failed", "cancelled", "completed", "partial"].includes(
        pendingQueue.status,
      )
    )
      return;
    if (clearPendingAction(intent) && pendingQueue.status === "failed")
      openPluginSettings(intent.update.id);
  }, [store, action, pendingQueue, openPluginSettings, clearPendingAction]);
  const activeReview = store?.getActiveReview();
  const endReview = useCallback(
    (review: NonNullable<typeof activeReview>, error?: string) =>
      store?.endReview(review.queueId, review.token, error),
    [store],
  );
  const installed =
    action && catalog?.plugins.find((p) => p.manifest.id === action.id);
  const source = action && pluginUpdateSource(plugins, action.id);
  // Keep stale tokens rendered so their explicit confirmation guard can explain the refusal.
  const validAction =
    action &&
    installed &&
    source &&
    action.token &&
    activeReview &&
    actionQueueId !== undefined &&
    activeReview.queueId === actionQueueId &&
    activeReview.token === action.token &&
    reviewLeaseRevision.current === installRequests.reviewRevision() &&
    samePluginRelease(installed, {
      revision: action.installedRevision,
      publisher: action.installedPublisher,
    }) &&
    updateSourceKey(source) === updateSourceKey(action.source);
  const review = activeReview;
  const reviewToken = action?.token;
  const queuedUpdate =
    reviewToken &&
    actionQueueId !== undefined &&
    review &&
    review.queueId === actionQueueId &&
    review.token === reviewToken
      ? {
          origin: review.callerId,
          validate: () =>
            reviewLeaseRevision.current === installRequests.reviewRevision()
              ? store?.capability.getSnapshot().status === "checking"
                ? {
                    message:
                      "Checking for updates. Try again when the check finishes.",
                    transient: true as const,
                  }
                : store?.isCurrentToken(reviewToken)
                  ? undefined
                  : "The update candidate changed after it was checked. Check for updates again before reviewing it."
              : "Another plugin review opened. Close it before confirming this update.",
          confirmed: () => store?.beginOperation(review.queueId, reviewToken),
          settled: (
            outcome: "installed" | "updated" | "cancelled" | "unavailable",
          ) => store?.finishReview(review.queueId, reviewToken, outcome),
          ended: (error?: string) => endReview(review, error),
        }
      : undefined;
  useEffect(() => {
    if (action && !validAction && !state.busy) {
      const review = store?.getActiveReview();
      if (
        review &&
        review.queueId === actionQueueId &&
        review.token === action.token
      )
        endReview(
          review,
          reviewLeaseRevision.current === installRequests.reviewRevision()
            ? "The installed plugin changed after this update was checked."
            : "Another plugin review opened. Close it before confirming this update.",
        );
      setAction(undefined);
      setActionQueueId(undefined);
    }
  }, [
    action,
    actionQueueId,
    validAction,
    state.busy,
    store,
    endReview,
    installRequests,
  ]);
  useEffect(() => {
    if (
      action &&
      (activeReview?.queueId !== actionQueueId ||
        activeReview?.token !== action.token)
    ) {
      setAction(undefined);
      setActionQueueId(undefined);
    }
  }, [action, actionQueueId, activeReview]);
  const needsReview = (update: PluginUpdate) => {
    const previous = catalog?.plugins.find((p) => p.manifest.id === update.id);
    return (
      !previous ||
      !update.candidate ||
      pluginAccessIncreases(update.candidate.manifest, previous.manifest) ||
      (update.candidate.publisher ?? null) !== (previous.publisher ?? null)
    );
  };
  const managed =
    configuration.status === "ready" ? configuration.managed : undefined;
  const [seenAutomatic, setSeenAutomatic] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const automatic =
    managed?.status === "ready"
      ? (managed.automatic ?? []).filter(
          (change) => !seenAutomatic.has(automaticKey(change)),
        )
      : [];
  const [recovering, setRecovering] = useState<readonly string[]>([]);
  const [checking, setChecking] = useState<readonly string[]>([]);
  const checkAgain = async (id: string) => {
    if (!store) return;
    setChecking((ids) => (ids.includes(id) ? ids : [...ids, id]));
    try {
      await store.check(true);
      await store.folderReads();
    } finally {
      setChecking((ids) => ids.filter((item) => item !== id));
    }
  };
  // New updates reach the top bar at most once per interval; the Profile
  // menu and Settings list every update.
  const schedule = useUpdateNoticeSchedule();
  const [admitted, setAdmitted] = useState<Admissions>(() => new Map());
  // Notices shown before this start. × in this session ends the restore.
  const [restored] = useState(() => new Set(Object.keys(shownUpdateTargets())));
  const [due, setDue] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed interval, another window's notice, the end of the wait or the end of a check admits again.
  useEffect(() => {
    if (!store) return;
    const status = store.capability.getSnapshot().status;
    // Folder reads stay out of the shared status, but a check isn't done for
    // notices until its folder results are in.
    const checking = status === "checking" || store.folderReading();
    const configured =
      plugins.snapshot().configuration.status === "ready" &&
      status !== "unavailable";
    const next = new Map<string, PluginUpdate>();
    for (const [id, shown] of admitted) {
      const current = updates.find((update) => update.id === id);
      // While configuration recovers in place, the store lists no updates.
      // A shown notice stays admitted, unseen, until the target can be
      // checked again.
      if (!configured) {
        if (!store.hidden(shown)) next.set(id, shown);
      }
      // A notice the person acts on follows the candidate its refresh found.
      else if (
        current?.candidate &&
        !store.hidden(current) &&
        (pendingUpdate?.id === id || action?.id === id)
      )
        next.set(id, current);
      // A check, a new store, a failed check or a refused review can drop the
      // candidate until the next check. The notice stays only while the
      // plugin keeps the same target; a check that finds no release ends it.
      else if (
        !current?.candidate &&
        (current?.error || checking || status === "stale") &&
        !store.hidden(shown) &&
        sameTarget(shown, installedTarget(plugins, id))
      )
        next.set(id, shown);
    }
    // Shown notices are saved so they survive a restart; × hides one only
    // until then. The same rules end a saved notice: a changed target, or a
    // check that finds no release.
    const saved = shownUpdateTargets();
    const shown: Record<string, string> = {};
    for (const [id, key] of Object.entries(saved)) {
      const target = configured ? installedTarget(plugins, id) : undefined;
      const current = updates.find((update) => update.id === id);
      if (
        !configured ||
        (target &&
          targetKey(target) === key &&
          (current?.candidate ||
            current?.error ||
            checking ||
            status === "stale"))
      )
        shown[id] = key;
      else restored.delete(id);
    }
    const waiting: PluginUpdate[] = [];
    for (const update of updates) {
      if (update.candidate && store.hidden(update)) restored.delete(update.id);
      if (!update.candidate || store.hidden(update) || next.has(update.id))
        continue;
      if (
        onScreen(admitted, store, update) ||
        (restored.has(update.id) && shown[update.id] === targetKey(update))
      )
        next.set(update.id, update);
      else waiting.push(update);
    }
    const wait = waiting.length ? updateNoticeWait() : 0;
    // A check publishes each plugin's result as it arrives. Admit them as one
    // batch when the check ends, so the first doesn't hold back the rest.
    if (waiting.length && !wait && !checking) {
      for (const update of waiting) next.set(update.id, update);
      recordUpdateNotice();
    }
    for (const [id, update] of next) shown[id] = targetKey(update);
    if (JSON.stringify(shown) !== JSON.stringify(saved))
      saveShownUpdateTargets(shown);
    if (!sameAdmissions(admitted, next)) setAdmitted(next);
    if (!wait) return;
    const timer = setTimeout(() => setDue((count) => count + 1), wait);
    return () => clearTimeout(timer);
  }, [
    store,
    updates,
    state,
    queueRevision,
    pendingUpdate,
    action,
    admitted,
    schedule,
    due,
  ]);
  // A failed check stays on its Settings row. A dismissed update stays in the
  // Profile menu and Settings. An update under review stays listed, so the
  // top-bar action keeps its shape and can take focus back.
  const visibleUpdates = updates.filter(
    (update) =>
      update.candidate &&
      ((!!store &&
        !store.hidden(update) &&
        onScreen(admitted, store, update)) ||
        update.id === pendingUpdate?.id ||
        update.id === action?.id),
  );
  // A clicked update stays offered while it is prepared, even if a check
  // retires its candidate meanwhile.
  const offered =
    pendingUpdate &&
    !visibleUpdates.some((update) => update.id === pendingUpdate.id)
      ? [...visibleUpdates, pendingUpdate]
      : visibleUpdates;
  const available = offered.map((update) => ({
    update,
    name:
      catalog?.plugins.find((p) => p.manifest.id === update.id)?.manifest
        .name ?? update.id,
    review: needsReview(update),
  }));
  return (
    <Context
      value={{
        updates,
        available,
        preparing: pendingUpdate?.id,
        open,
        dismiss,
        manage: () =>
          void navigation.open({
            version: 1,
            kind: "settings",
            section: "plugins",
          }),
        checking,
        checkAgain,
        busy: state.busy || !!action || !!pendingUpdate,
        recommended: pendingManaged(managed).map((entry) => entry.id),
      }}
    >
      {children}
      {managed?.status === "ready" && automatic.length > 0 && (
        <ToastNotice
          key={automatic.map(automaticKey).join(" ")}
          title={automaticTitle(managed.source, automatic)}
          description={
            automatic.length > 1
              ? automatic.map((change) => change.name).join(", ")
              : automatic[0]?.action === "installed"
                ? "It’s on now. You can turn it off or remove it in Manage plugins."
                : `It now runs the version ${managed.source} recommends.`
          }
          tone="info"
          timeout={8000}
          onDismiss={() =>
            setSeenAutomatic(
              (seen) => new Set([...seen, ...automatic.map(automaticKey)]),
            )
          }
          closeLabel="Dismiss automatic plugin changes"
          navigation={{
            label: "Manage plugins",
            open: () =>
              void navigation.open({
                version: 1,
                kind: "settings",
                section: "plugins",
              }),
          }}
        />
      )}
      {plugins.imports && (
        <PluginUpdateBatchReview
          batch={installRequests.urlUpdates}
          state={state}
          onUpdated={(updated) =>
            setRecovering((ids) => [...new Set([...ids, ...updated])])
          }
        />
      )}
      {validAction && catalog && (
        <PluginImport
          key={`${action.id}:${updateSourceKey(action.source)}:${action.token}`}
          plugins={plugins}
          catalog={catalog}
          busy={state.busy}
          updateId={action.id}
          updateAction={{
            source: action.source,
            ...(action.candidate
              ? {
                  candidateRevision: action.candidate.revision,
                  candidatePublisher: action.candidate.publisher ?? null,
                }
              : {}),
          }}
          reviewRequested
          authorizeGit={authorizeGit}
          returnFocus={() => {
            const target = returnFocus.current?.();
            return target?.isConnected ? target : null;
          }}
          queuedUpdate={queuedUpdate}
          onClosed={() => {
            setRecovering((ids) =>
              ids.includes(action.id) ? ids : [...ids, action.id],
            );
            setAction(undefined);
          }}
        />
      )}
      {catalog?.plugins
        .filter((plugin) => recovering.includes(plugin.manifest.id))
        .map((recovery) => {
          const activation = state.activation[recovery.manifest.id];
          return activation?.status === "failed" ? (
            <ToastNotice
              key={recovery.manifest.id}
              title={`${recovery.manifest.name} cannot start`}
              description={`${activation.error}${recovery.rollbackBlockedReason ? ` ${recovery.rollbackBlockedReason}` : ""}`}
              tone="error"
            >
              <Button
                size="sm"
                disabled={
                  state.busy ||
                  !canRetryPlugin(
                    recovery,
                    activation,
                    configuration.status === "ready" &&
                      configuration.externalPluginsPaused,
                  )
                }
                onClick={() => plugins.retryPlugin(recovery.manifest.id)}
              >
                Retry activation
              </Button>
              <PluginMenu
                plugin={recovery}
                plugins={plugins}
                busy={state.busy}
                label="Plugin recovery actions"
              />
            </ToastNotice>
          ) : null;
        })}
    </Context>
  );
}

type Admissions = ReadonlyMap<string, PluginUpdate>;
const noticeKey = (update: PluginUpdate) =>
  JSON.stringify([
    updateSourceKey(update.source),
    update.candidate?.revision,
    update.candidate?.publisher ?? null,
  ]);
type Target = Pick<
  PluginUpdate,
  "installedRevision" | "installedPublisher" | "source" | "updateChoice"
>;
/** What the plugin runs and where it checks, from the catalog. */
const installedTarget = (
  plugins: PluginManager,
  id: string,
): Target | undefined => {
  const { configuration } = plugins.snapshot();
  const plugin =
    configuration.status === "ready"
      ? configuration.catalog.plugins.find((item) => item.manifest.id === id)
      : undefined;
  const source = pluginUpdateSource(plugins, id);
  return plugin && source
    ? {
        installedRevision: plugin.revision,
        installedPublisher: plugin.publisher ?? null,
        source,
        updateChoice: plugin.updateChecks ?? null,
      }
    : undefined;
};
const targetKey = (target: Target) =>
  JSON.stringify([
    target.installedRevision,
    target.installedPublisher,
    updateSourceKey(target.source),
    target.updateChoice,
  ]);
const sameTarget = (a: Target, b: Target | undefined) =>
  !!b && targetKey(a) === targetKey(b);
/** A plugin's notice, once shown, takes its newer releases in place until
 * Later hides it. A release for a changed target (installed release, source
 * or check choice) waits for the next interval. */
const onScreen = (
  admitted: Admissions,
  store: Updates,
  update: PluginUpdate,
) => {
  const shown = admitted.get(update.id);
  return (
    !!shown &&
    sameTarget(shown, update) &&
    (noticeKey(shown) === noticeKey(update) || !store.hidden(shown))
  );
};
const sameAdmissions = (a: Admissions, b: Admissions) =>
  a.size === b.size && [...b].every(([id, update]) => a.get(id) === update);

const automaticKey = (change: ManagedChange) =>
  `${change.id}:${change.revision}`;

function automaticTitle(source: string, changes: readonly ManagedChange[]) {
  const [change] = changes;
  if (changes.length === 1 && change)
    return `${source} ${change.action} ${change.name}`;
  const actions = new Set(changes.map((item) => item.action));
  const verb = actions.size > 1 ? "installed or updated" : change?.action;
  return `${source} ${verb} ${changes.length} plugins`;
}

export function PluginUpdatesMenu({
  onManage,
  recommendations,
  returnFocus,
}: {
  onManage(): void;
  recommendations: number;
  returnFocus?: () => HTMLElement | null;
}) {
  const context = useContext(Context);
  // A failed check is reported on its plugin's row in Manage plugins.
  const updates = (context?.updates ?? empty).filter(
    (update) => update.candidate,
  );
  const count =
    recommendations +
    updates.filter((update) => !context?.recommended.includes(update.id))
      .length;
  const label = (
    <>
      <MenuIcon>
        <SquaresFourIcon aria-hidden="true" size={16} />
      </MenuIcon>
      Plugins
      {count > 0 && (
        <MenuTrailing>
          <RecommendationCount count={count} />
        </MenuTrailing>
      )}
    </>
  );
  if (!updates.length) return <MenuItem onClick={onManage}>{label}</MenuItem>;
  return (
    <MenuSubmenu>
      <MenuSubmenuTrigger>{label}</MenuSubmenuTrigger>
      <MenuSubmenuPopup>
        {updates.map((update) => (
          <MenuItem
            key={update.id}
            disabled={context?.busy}
            onClick={() => context?.open(update, returnFocus)}
          >
            Update {update.candidate?.manifest.name ?? update.id}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem onClick={onManage}>Manage plugins</MenuItem>
      </MenuSubmenuPopup>
    </MenuSubmenu>
  );
}

/** Top-bar update action, beside Buzz's own, while plugin updates are
 * available. One update opens its review; several share a menu so the top
 * bar stays compact. Hover or focus reveals a dismiss button that hides the
 * offered updates until Buzz restarts or a newer release; they stay in the
 * Profile menu and Settings. */
export function PluginUpdateAction() {
  const context = useContext(Context);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLSpanElement>(null);
  const returnFocus = () => trigger.current;
  const available = context?.available ?? [];
  if (!context || !available.length) return null;
  const { busy, preparing, open } = context;
  const [only] = available;
  // The dismiss half follows the action half: inert while Buzz is busy with
  // something else, and still offered while a click is being prepared.
  const dismissButton = (label: string, pending: boolean) => (
    <IconButton
      data-dismiss-action=""
      size="sm"
      variant="prominent"
      aria-label={label}
      title={label}
      disabled={busy && !pending}
      icon={<XIcon size={16} />}
      onClick={() => {
        // The action unmounts once dismissed, so hand focus to a neighbour.
        focusNextTopBarControl(root.current);
        context.dismiss(available.map(({ update }) => update));
      }}
    />
  );
  if (available.length === 1 && only) {
    const pending = preparing === only.update.id;
    const label = pending
      ? `Preparing ${only.name} update`
      : only.review
        ? `Review permissions to update ${only.name}`
        : only.update.installedEnabled
          ? `Update ${only.name}. ${only.name} reloads after you confirm.`
          : `Update ${only.name}. You confirm before it installs.`;
    return (
      <span
        ref={root}
        data-buzz-ui=""
        className={`buzz-split-button ${styles.action}`}
        data-variant="prominent"
        data-joined="reveal"
      >
        <Button
          ref={trigger}
          size="sm"
          variant="prominent"
          aria-label={label}
          title={label}
          disabled={busy}
          loading={pending}
          focusableWhenDisabled={pending}
          onClick={() => open(only.update, returnFocus)}
        >
          <DownloadIcon size={16} />
          <ActionLabel text={`Update ${only.name}`} />
        </Button>
        {dismissButton(`Dismiss ${only.name} update`, pending)}
      </span>
    );
  }
  const pending = available.find(({ update }) => update.id === preparing);
  const action = `Update ${available.length} plugins`;
  const label = pending ? `Preparing ${pending.name} update` : action;
  return (
    <span
      ref={root}
      data-buzz-ui=""
      className={`buzz-split-button ${styles.action}`}
      data-variant="prominent"
      data-joined="reveal"
    >
      <MenuRoot>
        <MenuTrigger
          ref={trigger}
          disabled={busy}
          render={(props) => (
            <Button
              {...props}
              size="sm"
              variant="prominent"
              aria-label={label}
              title={label}
              disabled={busy}
              loading={!!pending}
              focusableWhenDisabled={!!pending}
            >
              <DownloadIcon size={16} />
              <ActionLabel text={action} />
            </Button>
          )}
        />
        <MenuPopup align="end">
          {available.map(({ update, name }) => (
            <MenuItem
              key={update.id}
              disabled={busy}
              onClick={() => open(update, returnFocus)}
            >
              Update {name}
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuItem onClick={context.manage}>Manage plugins</MenuItem>
        </MenuPopup>
      </MenuRoot>
      {dismissButton("Dismiss plugin updates", !!pending)}
    </span>
  );
}

/** The action's text. Its resting width is held by a hidden copy, so the
 * revealed dismiss takes space from the text, which truncates, instead of
 * widening the action. */
function ActionLabel({ text }: { text: string }) {
  return (
    <span className={styles.label} data-text={text}>
      <span>{text}</span>
    </span>
  );
}

/** Focuses the first control after `action` in the top bar that takes
 * focus, or else the nearest one before it. */
function focusNextTopBarControl(action: HTMLElement | null) {
  const bar = action?.parentElement;
  if (!action || !bar) return;
  const controls = [
    ...bar.querySelectorAll<HTMLElement>(
      "button:not(:disabled), a[href], [tabindex]",
    ),
  ].filter((control) => !action.contains(control) && control.tabIndex >= 0);
  const following = controls.filter(
    (control) =>
      action.compareDocumentPosition(control) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const preceding = controls
    .filter((control) => !following.includes(control))
    .reverse();
  for (const control of [...following, ...preceding]) {
    control.focus();
    if (document.activeElement === control) return;
  }
}

/** A failed check, on its plugin's row in Settings → Plugins: what happened,
 * Check again, and Git's text behind Details. Check again clears it while
 * the check runs. Nothing shows outside `PluginUpdates`. */
export function PluginUpdateFailure({
  pluginId,
  className,
  returnFocus,
}: {
  pluginId: string;
  className?: string | undefined;
  /** Where focus goes when Check again clears the status. */
  returnFocus?: () => HTMLElement | null | undefined;
}) {
  const context = useContext(Context);
  // Nothing else reports a failed Check again, so its failure is announced.
  // Once the row clears, a later background failure returns unannounced.
  const [asked, setAsked] = useState(false);
  const update = context?.updates.find(
    (item) => item.id === pluginId && item.error,
  );
  const checking = context?.checking.includes(pluginId);
  if (asked && !checking && !update?.error) setAsked(false);
  if (checking)
    return (
      <LoadingRegion
        pending
        label="Checking for updates…"
        statusVisibility="screen-reader"
      >
        {null}
      </LoadingRegion>
    );
  if (!context || !update?.error) return null;
  const cause = updateFailure(update);
  return (
    <div className={className}>
      <div className="flex flex-wrap items-center gap-2">
        <p
          className="m-0 text-body-sm error"
          role={asked ? "alert" : undefined}
        >
          Couldn’t check for updates.{cause ? ` ${cause}` : ""}
        </p>
        <Button
          size="sm"
          variant="subtle"
          onClick={() => {
            setAsked(true);
            returnFocus?.()?.focus();
            void context.checkAgain(pluginId);
          }}
        >
          Check again
        </Button>
      </div>
      {update.error !== cause && (
        <details>
          <summary className="text-body-sm">Details</summary>
          <p className="m-0 text-body-sm text-subtle">{update.error}</p>
        </details>
      )}
    </div>
  );
}

const noticeChoices: readonly {
  value: UpdateNoticeInterval;
  label: string;
}[] = [
  { value: "1h", label: "Every hour" },
  { value: "2h", label: "Every 2 hours" },
  { value: "4h", label: "Every 4 hours" },
  { value: "1d", label: "Once a day" },
];

/** How often automatic plugin update notices may appear on this device. */
export function PluginUpdateNoticeMenu() {
  const interval = useUpdateNoticeInterval();
  const label = "Top bar update notices";
  return (
    <MenuRoot>
      <MenuTrigger
        render={
          <IconButton
            aria-label={label}
            title={label}
            hint="familiar"
            icon={<DotsThreeIcon size={16} aria-hidden="true" />}
          />
        }
      />
      <MenuPopup align="end" aria-label={label}>
        <MenuRadioGroup
          value={interval}
          onValueChange={setUpdateNoticeInterval}
        >
          <MenuGroupLabel>{label}</MenuGroupLabel>
          {noticeChoices.map(({ value, label }) => (
            <MenuRadioItem key={value} value={value} closeOnClick>
              {label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </MenuRoot>
  );
}

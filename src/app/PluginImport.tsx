import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import { Field } from "../shared/design-system/ui/Field";
import { Input } from "../shared/design-system/ui/Input";
import { Checkbox, CheckboxGroup } from "../shared/design-system/ui/Checkbox";
import { Radio, RadioGroup } from "../shared/design-system/ui/RadioGroup";
import { Switch } from "../shared/design-system/ui/Switch";
import { Button } from "../shared/design-system/ui/Button";
import { LoadingRegion } from "../shared/design-system/ui/LoadingRegion";
import { Dialog } from "../shared/design-system/ui/Dialog";
import { readPluginFolder } from "./plugin-folder-drop";
import styles from "./PluginImport.module.css";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { FolderOpenIcon } from "../shared/design-system/icons/index";
import {
  PluginAccessReview,
  PluginBatchAccessReview,
} from "./PluginAccessReview";
import {
  sharedPluginUpdateChecks,
  pluginUpdateCheck,
  type PluginUpdateChecks,
} from "../plugins/update-checks";
import { gitScope } from "../plugins/git-scope";
import type { PluginManager } from "../plugins/manager";
import { samePluginRelease } from "../plugins/same-release";
import type { Catalog, ImportPreview, PluginInfo } from "../plugins/types";

type ImportCandidate = ImportPreview["candidates"][number];
import {
  pluginUpdateSource,
  updateSourceKey,
  type PluginUpdateSource,
} from "../plugins/updates";
import type { GitPluginSource } from "../features/navigation/targets";

// The native importer has one slot, shared by successive dialogs.
const importOperations = new WeakMap<object, Promise<void>>();
import type {
  PluginInstallOutcome,
  GitPluginInstallRequest,
  PluginInstallRequest,
} from "../plugins/installer";

const shortCommit = (commit: string) => commit.slice(0, 12);
const sourceLabel = (repository: string, path: string) =>
  path === "." ? repository : `${repository} · ${path}`;
const trimSlash = (value: string) => value.replace(/\/+$/, "");
const folderText = (path: string | undefined) =>
  !path || path === "." ? "" : path;
const requester = ({ id, name }: PluginInstallRequest["origin"]) =>
  name === id ? id : `${name} (${id})`;
const gitReferenceDescription =
  "Copy a plugin listing’s Ref into this field. Leave blank to scan the repository’s default branch.";
// These exact refusal strings are produced by crates/plugin-manager/src/imports.rs.
const gitSizeRecoveryHints = new Map([
  [
    "Git output exceeds the import size limit",
    "Try another branch or tag. If the same output limit persists, ask the publisher for a ref or repository that Buzz can read.",
  ],
  [
    "Repository exceeds the 256 MiB import limit",
    "Try another branch or tag with a smaller plugin source. If it still exceeds the limit, ask the publisher for a smaller plugin-focused repository.",
  ],
  [
    "Repository has more than 20,000 files; enter the folder to import from",
    "Choose Back, enter the plugin folder in Folder, then try again.",
  ],
  [
    "Repository exceeds the import entry limit",
    "Try another branch or tag with fewer repository entries. If it still exceeds the limit, ask the publisher for a plugin-focused repository.",
  ],
  [
    "File exceeds its size limit",
    "Try another branch or tag with a smaller plugin file. If it still exceeds the limit, ask the publisher to provide a smaller file.",
  ],
]);
const scopedFileCountRefusalSuffix =
  " has more than 20,000 files; choose a smaller folder";

type PluginImportError = {
  message: string;
  recoveryHint?: string;
  closeOnDismiss?: boolean;
};

function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function gitSizeRecoveryHint(message: string) {
  const hintMessage = message.replace(
    / \(repository access rule .+, agent socket .+\)$/,
    "",
  );
  const exactHint = gitSizeRecoveryHints.get(hintMessage);
  if (exactHint) return exactHint;
  if (
    hintMessage.length > scopedFileCountRefusalSuffix.length &&
    hintMessage.endsWith(scopedFileCountRefusalSuffix)
  ) {
    return "Choose Back, enter a smaller folder path in Folder, then try again.";
  }
}

export function importLocation(
  preview: Pick<ImportPreview, "source" | "commit">,
  path: string | undefined,
) {
  if (!path || path === ".") return preview.source;
  if (preview.commit) return `${preview.source} · ${path}`;
  const windows = /^(?:[a-z]:\\|\\\\)/i.test(preview.source);
  const separator = windows ? "\\" : "/";
  const source = preview.source.replace(windows ? /\\+$/ : /\/+$/, "");
  return `${source}${separator}${path.replaceAll("/", separator)}`;
}

export function importRollbackWarning(
  candidate: { publisher?: string | null; revision: string } | undefined,
  existing: PluginInfo | undefined,
) {
  return candidate?.publisher && existing && !existing.hasSignature
    ? "You cannot roll back to the unsigned revision after this update."
    : candidate?.revision === existing?.revision &&
        existing?.rollbackBlockedReason
      ? `${existing.rollbackBlockedReason}.`
      : null;
}

export function PluginImport({
  initialGit,
  updateAction,
  requestSignal,
  initialUpdateAvailable = false,
  updateChecks,
  plugins,
  catalog,
  busy,
  authorizeGit,
  actionTarget,
  statusTarget,
  updateId,
  onClosed,
  onOpenInstalled,
  reviewRequested = false,
  onReviewHandled,
  returnFocus,
  request,
  onRequestSettled,
  onRequestClaimed,
  onRequestConfirmed,
  onRequestEnded,
  holdReview,
  queuedUpdate,
}: {
  initialGit?: GitPluginSource | undefined;
  updateAction?:
    | {
        source: PluginUpdateSource;
        candidateRevision?: string;
        candidatePublisher?: string | null;
      }
    | undefined;
  requestSignal?: AbortSignal | undefined;
  initialUpdateAvailable?: boolean;
  updateChecks?: PluginUpdateChecks | undefined;
  plugins: PluginManager;
  catalog: Catalog;
  busy: boolean;
  actionTarget?: HTMLElement | null;
  statusTarget?: HTMLElement | null;
  updateId?: string;
  onClosed?: () => void;
  onOpenInstalled?: (id: string) => void;
  reviewRequested?: boolean;
  onReviewHandled?: () => void;
  returnFocus?: () => HTMLElement | null;
  /** A source to review, prefilled; the user still finds, reviews and confirms it. */
  request?: GitPluginInstallRequest | undefined;
  onRequestSettled?:
    | ((id: number, outcome: PluginInstallOutcome) => void)
    | undefined;
  onRequestClaimed?: ((id: number) => boolean) | undefined;
  onRequestConfirmed?: ((id: number) => () => void) | undefined;
  /** The review went away; a confirmed install still settles its own outcome. */
  onRequestEnded?: ((id: number) => void) | undefined;
  /** Marks a review dialog as open so a plugin request cannot open a second one. */
  holdReview?: (() => () => void) | undefined;
  queuedUpdate?:
    | {
        origin?: string | undefined;
        validate(): string | { message: string; transient: true } | undefined;
        confirmed(): (() => void) | undefined;
        settled(outcome: PluginInstallOutcome): void;
        ended(error?: string): void;
      }
    | undefined;
  /** Signs in to the selected community's Buzz git; null for other repositories. */
  authorizeGit?: (
    repository: string,
  ) => Promise<{ repository: string; token: string } | null>;
}) {
  const imports = plugins.imports;
  const [open, setOpen] = useState(!!initialGit);
  const [dragging, setDragging] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const checkAgain = useRef<HTMLButtonElement>(null);
  const currentPlugin = catalog.plugins.find(
    (item) => item.manifest.id === updateId,
  );
  const recordedSource = updateAction?.source ?? currentPlugin?.updateSource;
  // A URL install is pinned to one artifact; it updates through its recommendation.
  const savedSource =
    recordedSource && "url" in recordedSource ? undefined : recordedSource;
  const checks = useMemo(
    () => updateChecks ?? sharedPluginUpdateChecks(imports),
    [updateChecks, imports],
  );
  const checkSnapshot = useSyncExternalStore(checks.subscribe, checks.snapshot);
  const sourceCheck = pluginUpdateCheck(checkSnapshot, currentPlugin);
  const checkedRelease = sourceCheck?.release;
  const checking = !!sourceCheck?.checking;
  const checkError = sourceCheck?.error;
  const [repository, setRepository] = useState(
    initialGit?.repository ??
      (savedSource && "repository" in savedSource
        ? savedSource.repository
        : ""),
  );
  const [reference, setReference] = useState(
    initialGit?.reference ??
      (savedSource && "reference" in savedSource ? savedSource.reference : ""),
  );
  const [folder, setFolder] = useState("");
  // A link is newer than a plugin's request, so it replaces it rather than
  // inheriting the request's pinned commit and folder.
  const dropRequestForLink = useEffectEvent(() => {
    if (bound) releaseRequest("cancelled");
  });
  useEffect(() => {
    if (!initialGit || requestSignal?.aborted) return;
    dropRequestForLink();
    setRepository(initialGit.repository);
    setReference(initialGit.reference);
    setOpen(true);
  }, [initialGit, requestSignal]);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [reviewing, setReviewing] = useState(false);
  // Snapshot at review entry: our own install catalog refresh must not turn a
  // new install into an update while its enable operation is still pending.
  const [reviewExisting, setReviewExisting] = useState<Map<string, PluginInfo>>(
    () => new Map(),
  );
  const [installProgress, setInstallProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [abandonable, setAbandonable] = useState(false);
  const mounted = useRef(true);
  const [bound, setBound] = useState<GitPluginInstallRequest>();
  const catalogById = useMemo(
    () => new Map(catalog.plugins.map((item) => [item.manifest.id, item])),
    [catalog.plugins],
  );
  const distinctCandidateIds = useMemo(
    () =>
      new Set(preview?.candidates.map((item) => item.manifest.id) ?? []).size,
    [preview],
  );
  const multiSelect =
    !updateId && !bound && !!preview && distinctCandidateIds > 1;
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectedCandidates = useMemo(
    () =>
      preview
        ? preview.candidates.filter((item) => selectedSet.has(item.path))
        : [],
    [preview, selectedSet],
  );
  const installableIds = useMemo(() => {
    if (!preview) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const item of preview.candidates) {
      if (catalogById.has(item.manifest.id) || seen.has(item.manifest.id))
        continue;
      seen.add(item.manifest.id);
      ids.push(item.manifest.id);
    }
    return ids;
  }, [preview, catalogById]);
  const selectedIds = useMemo(
    () => new Set(selectedCandidates.map((item) => item.manifest.id)),
    [selectedCandidates],
  );
  const allInstallableSelected =
    installableIds.length > 0 &&
    installableIds.every((id) => selectedIds.has(id));
  const batchReview = reviewing && selectedCandidates.length > 1;
  const batchTargets = batchReview
    ? selectedCandidates.filter((item) => !reviewExisting.has(item.manifest.id))
    : [];
  const batchExisting = batchReview
    ? selectedCandidates.filter((item) => reviewExisting.has(item.manifest.id))
    : [];
  const batchAllExisting = batchReview && batchTargets.length === 0;
  const candidate =
    selectedCandidates.length === 1 ? selectedCandidates[0] : undefined;
  const existing = candidate
    ? reviewExisting.get(candidate.manifest.id)
    : undefined;
  const singleReviewTarget = batchReview
    ? batchTargets.length === 1
      ? batchTargets[0]
      : undefined
    : candidate;
  const installTargets = batchReview
    ? batchTargets
    : candidate
      ? [candidate]
      : [];
  function updateMultiSelection(nextPaths: string[]) {
    if (!preview) return;
    const added = nextPaths.find((path) => !selectedSet.has(path));
    const addedId = added
      ? preview.candidates.find((item) => item.path === added)?.manifest.id
      : undefined;
    const nextSet = new Set(nextPaths);
    setSelected(
      preview.candidates
        .filter(
          (item) =>
            nextSet.has(item.path) &&
            (!addedId || item.path === added || item.manifest.id !== addedId),
        )
        .map((item) => item.path),
    );
  }
  // A link pinned to a commit and folder names one immutable plugin, so like a plugin's
  // request it may update an imported plugin from the same source instead of being a duplicate.
  const pinnedLink =
    !bound &&
    !!initialGit?.commit &&
    initialGit.path !== undefined &&
    existing?.source === "external";
  const requested = (!!bound || pinnedLink) && !updateId;
  // Native saves the requested ref for later updates, so the review must show a change to it.
  const trackedReference =
    existing?.updateSource && "reference" in existing.updateSource
      ? existing.updateSource.reference
      : undefined;
  const requestedReference = requested
    ? (bound?.source.reference ?? initialGit?.reference)
    : undefined;
  const changesReference =
    trackedReference !== undefined &&
    requestedReference !== undefined &&
    requestedReference !== trackedReference;
  const [showUnchanged, setShowUnchanged] = useState(false);
  const unchangedTrigger = useRef<HTMLButtonElement>(null);
  const unchangedBack = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    (showUnchanged ? unchangedBack.current : unchangedTrigger.current)?.focus();
  }, [showUnchanged]);
  const previewRegion = useRef<HTMLElement>(null);
  const [error, setError] = useState<PluginImportError | null>(null);
  const browse = useRef<HTMLButtonElement>(null);
  const errorBack = useRef<HTMLButtonElement>(null);
  const previewBack = useRef<HTMLButtonElement>(null);
  const sourceTrigger = useRef<HTMLElement | null>(null);
  const installButton = useRef<HTMLButtonElement>(null);
  const errorReturnsToBack = useRef(false);
  useLayoutEffect(() => {
    if (!open || loading || discarding) return;
    if (preview) {
      const checked = !reviewing
        ? previewRegion.current?.querySelector<HTMLElement>(
            '[role="radio"][aria-checked="true"], input[type="radio"]:checked, [role="checkbox"][aria-checked="true"]',
          )
        : null;
      (
        checked ?? (updateId ? installButton.current : previewBack.current)
      )?.focus();
    } else if (sourceTrigger.current) {
      if (
        sourceTrigger.current === document.body ||
        !sourceTrigger.current.isConnected
      )
        browse.current?.focus();
      else sourceTrigger.current.focus();
      sourceTrigger.current = null;
    }
  }, [open, preview, loading, discarding, reviewing, updateId]);
  const errorTrigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (busy || loading || discarding) return;
    if (error) errorBack.current?.focus();
    else if (errorTrigger.current) {
      if (errorTrigger.current === document.body) browse.current?.focus();
      else if (errorTrigger.current.isConnected) errorTrigger.current.focus();
      else if (errorReturnsToBack.current) previewBack.current?.focus();
      else (installButton.current ?? previewBack.current)?.focus();
      errorTrigger.current = null;
    }
  }, [error, busy, loading, discarding]);
  // Pending operations disable their control, so callers capture the return
  // target before starting rather than reading focus when the failure arrives.
  function showError(
    reason: unknown,
    returnTo: Element | null,
    transient = false,
    fromGit = false,
  ) {
    if (!error) {
      errorTrigger.current = returnTo as HTMLElement | null;
      errorReturnsToBack.current = returnTo === previewBack.current;
    }
    if (!transient) rememberQueuedUpdateFailure(String(reason));
    recordError(reason, fromGit);
  }
  function recordError(reason: unknown, fromGit = false) {
    const message = String(reason);
    const recoveryHint = fromGit
      ? gitSizeRecoveryHint(errorMessage(reason))
      : undefined;
    setError(recoveryHint ? { message, recoveryHint } : { message });
  }
  const [enableOnInstall, setEnableOnInstall] = useState(true);
  const lifetime = useRef({ active: true, token: "", installing: false });
  const pending = useRef(false);
  const lastClaimed = useRef(0);
  const boundId = useRef<number>(undefined);
  const settleRequest = useRef(onRequestSettled);
  const endRequest = useRef(onRequestEnded);
  const queuedUpdateRef = useRef(queuedUpdate);
  const queuedUpdateEnded = useRef(false);
  const hadQueuedUpdate = useRef(false);
  const lastQueuedUpdateFailure = useRef<string | undefined>(undefined);
  const queuedUpdateError = useRef<string | undefined>(undefined);
  useEffect(() => {
    settleRequest.current = onRequestSettled;
    endRequest.current = onRequestEnded;
    queuedUpdateRef.current = queuedUpdate;
    if (queuedUpdate && !hadQueuedUpdate.current)
      queuedUpdateEnded.current = false;
    hadQueuedUpdate.current = !!queuedUpdate;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        const id = boundId.current;
        if (mounted.current) return;
        if (id !== undefined) {
          if (endRequest.current) endRequest.current(id);
          else settleRequest.current?.(id, "cancelled");
        } else if (
          !lifetime.current.installing &&
          queuedUpdateRef.current &&
          !queuedUpdateEnded.current
        ) {
          queuedUpdateEnded.current = true;
          queuedUpdateRef.current.ended(
            lastQueuedUpdateFailure.current ?? queuedUpdateError.current,
          );
        }
      });
    };
  }, []);
  useEffect(() => {
    if (!open || !holdReview) return;
    return holdReview();
  }, [open, holdReview]);
  const claimRequest = useEffectEvent((next: GitPluginInstallRequest) => {
    // The store refuses a confirmed request first: its install, perhaps in a
    // replaced importer, still reports the outcome.
    if (onRequestClaimed && !onRequestClaimed(next.id)) return;
    if (open || loading || discarding || preview || pending.current) {
      onRequestSettled?.(next.id, "unavailable");
      return;
    }
    boundId.current = next.id;
    setBound(next);
    setRepository(next.source.repository);
    setReference(next.source.reference);
    setOpen(true);
  });
  useEffect(() => {
    if (updateId || !request || request.id <= lastClaimed.current) return;
    lastClaimed.current = request.id;
    claimRequest(request);
  }, [request, updateId]);
  function releaseRequest(outcome: PluginInstallOutcome) {
    if (!bound) return;
    onRequestSettled?.(bound.id, outcome);
    boundId.current = undefined;
    setBound(undefined);
    setRepository("");
    setReference("");
  }
  function rememberQueuedUpdateFailure(failure: string) {
    if (!updateAction || !queuedUpdate) return;
    lastQueuedUpdateFailure.current = failure;
  }
  function settleQueuedUpdate(outcome: PluginInstallOutcome) {
    if (!queuedUpdate || queuedUpdateEnded.current) return;
    queuedUpdateEnded.current = true;
    queuedUpdate.settled(outcome);
  }
  useEffect(() => {
    const current = { active: true, token: "", installing: false };
    lifetime.current = current;
    return () => {
      current.active = false;
      if (current.token && !current.installing)
        void imports?.discard(current.token).catch(() => {});
    };
  }, [imports]);

  const updating = !!existing;
  const installedSource = existing?.updateSource;
  const conflict =
    requested &&
    existing?.source === "external" &&
    candidate &&
    preview &&
    !(
      installedSource &&
      "repository" in installedSource &&
      trimSlash(installedSource.repository) === trimSlash(preview.source) &&
      installedSource.path === candidate.path
    )
      ? `${existing.manifest.name} is already installed from ${
          installedSource && "repository" in installedSource
            ? sourceLabel(installedSource.repository, installedSource.path)
            : installedSource && "url" in installedSource
              ? installedSource.url
              : installedSource
                ? sourceLabel(installedSource.root, installedSource.path)
                : "an unknown source"
        }; remove it first to install it from ${sourceLabel(preview.source, candidate.path)}.`
      : null;
  // A folder update reads its saved folder; only Git updates are pinned.
  const updateGit =
    updateAction && "repository" in updateAction.source
      ? updateAction.source
      : undefined;
  const constraint = updateGit ?? (bound ? bound.source : initialGit);
  const linkConstrained = !bound && !!(constraint?.commit || constraint?.path);
  const pinned = bound
    ? requested
      ? bound.source.commit
      : undefined
    : constraint?.commit;
  const pinError =
    pinned && preview && preview.commit?.toLowerCase() !== pinned
      ? "This repository is not at the commit that was requested. Nothing was installed."
      : null;
  const candidateDriftError = (
    reviewedCandidate = candidate,
  ): string | null => {
    if (!updateAction || !reviewedCandidate) return null;
    if (
      updateAction.candidateRevision !== undefined &&
      reviewedCandidate.revision !== updateAction.candidateRevision
    )
      return "The update candidate changed after it was checked. Check for updates again before reviewing it.";
    if (
      updateAction.candidatePublisher !== undefined &&
      (reviewedCandidate.publisher ?? null) !== updateAction.candidatePublisher
    )
      return "The update publisher changed after it was checked. Check for updates again before reviewing it.";
    return null;
  };
  const updateError = pinError ?? candidateDriftError();
  queuedUpdateError.current = updateError ?? undefined;
  const duplicate = updating && !updateId && (!requested || !!conflict);
  const updateTarget = updateId
    ? currentPlugin
    : requested && !conflict
      ? existing
      : undefined;
  const upToDate =
    !conflict &&
    !pinError &&
    !changesReference &&
    // An identical package can still establish a missing source. Native keeps
    // its enabled state and existing rollback target for the same revision.
    !(updateId && !savedSource) &&
    !!existing &&
    samePluginRelease(candidate, updateId ? currentPlugin : existing);
  const updateAvailable =
    !error &&
    !(checkError && !preview) &&
    (preview
      ? !upToDate
      : checkedRelease !== undefined
        ? !samePluginRelease(checkedRelease, currentPlugin)
        : initialUpdateAvailable);
  useEffect(() => {
    if (!reviewRequested || loading) return;
    if (error) {
      onReviewHandled?.();
      return;
    }
    if (!preview || (updateAction && !candidate)) return;
    setOpen(true);
    onReviewHandled?.();
  }, [
    reviewRequested,
    loading,
    preview,
    error,
    updateAction,
    candidate,
    onReviewHandled,
  ]);

  const startRequestedReview = useEffectEvent(() => {
    if (!savedSource) {
      setOpen(true);
      onReviewHandled?.();
      return;
    }
    if (!preview && !pending.current && !error) prepareReview();
  });
  useEffect(() => {
    if (!reviewRequested || busy) return;
    const current = lifetime.current;
    queueMicrotask(() => {
      if (current.active) startRequestedReview();
    });
  }, [reviewRequested, busy]);

  const linkedRequest = useRef<AbortSignal | GitPluginSource>(undefined);
  const startLinkedGit = useEffectEvent(() => {
    if (!initialGit || requestSignal?.aborted || !imports || busy) return;
    const request = requestSignal ?? initialGit;
    if (linkedRequest.current === request) return;
    linkedRequest.current = request;
    void loadGit(initialGit.repository, initialGit.reference, true);
  });
  useEffect(() => {
    if (!initialGit || requestSignal?.aborted || !imports || busy) return;
    const current = lifetime.current;
    queueMicrotask(() => {
      if (current.active) startLinkedGit();
    });
  }, [initialGit, requestSignal, imports, busy]);

  // A request retired by its requester while Find or an install is in flight is
  // released once that settles; until then it can't be confirmed. Release is
  // attempted once per request: if discard fails, the error stays up and
  // closing the dialog retries.
  const retired = !!bound && request?.id !== bound.id;
  const releaseAttempted = useRef<number>(undefined);
  const releaseExternally = useEffectEvent(() => {
    if (!bound || pending.current || releaseAttempted.current === bound.id)
      return;
    releaseAttempted.current = bound.id;
    void close();
  });
  useEffect(() => {
    if (retired && !busy && !loading && !discarding) releaseExternally();
  }, [retired, busy, loading, discarding]);

  const blocked = busy || loading || discarding;
  const canAbandonPreview =
    abandonable &&
    loading &&
    !busy &&
    !discarding &&
    !lifetime.current.installing;

  async function load(
    operation: () => Promise<ImportPreview | null>,
    linked = false,
    fromGit = false,
  ) {
    if (!imports || pending.current || blocked) return;
    const observe =
      currentPlugin && savedSource
        ? checks.observe(currentPlugin, updateAction?.source)
        : undefined;
    const returnTo = document.activeElement as HTMLElement | null;
    sourceTrigger.current = returnTo;
    pending.current = true;
    const current = lifetime.current;
    setLoading(true);
    setAbandonable(linked);
    if (!savedSource) setError(null);
    setPreview(null);
    setShowUnchanged(false);
    setEnableOnInstall(true);
    const previous = importOperations.get(imports);
    const acquisition = (async () => {
      if (previous) await previous;
      if (!current.active) return null;
      const result = await operation();
      if (!current.active && result) {
        await imports?.discard(result.token);
        return null;
      }
      return result;
    })();
    importOperations.set(
      imports,
      acquisition.then(
        () => {},
        () => {},
      ),
    );
    try {
      const result = await acquisition;
      if (!result && updateId && savedSource)
        throw new Error("No update source found. Try again.");
      const next =
        result && updateId
          ? {
              ...result,
              warnings: savedSource
                ? result.warnings.filter((warning) =>
                    warning.startsWith(
                      savedSource.path === "."
                        ? "Selected folder:"
                        : `${savedSource.path}:`,
                    ),
                  )
                : result.warnings,
              candidates: result.candidates.filter(
                (item) =>
                  item.manifest.id === updateId &&
                  (!savedSource || item.path === savedSource.path),
              ),
            }
          : result;
      if (!current.active) {
        if (next) await imports?.discard(next.token);
        return;
      }
      current.token = next?.token ?? "";
      if (next && updateId) {
        if (!next.candidates.length) {
          await imports?.discard(next.token);
          current.token = "";
          const prefix =
            savedSource?.path === "."
              ? "Selected folder:"
              : `${savedSource?.path}:`;
          const warning = next.warnings.find((warning) =>
            warning.startsWith(prefix),
          );
          const failure =
            warning ??
            (savedSource
              ? "The saved folder or repository no longer contains this plugin at its installed path."
              : "This source does not contain the installed plugin. Choose a source with the same plugin ID.");
          rememberQueuedUpdateFailure(failure);
          throw new Error(failure);
        }
      }
      if (next?.candidates.length === 1 && next.candidates[0])
        observe?.(next.candidates[0], null, next.candidates[0]);
      lastQueuedUpdateFailure.current = undefined;
      setError(null);
      setPreview(next);
      const single =
        next?.candidates.length === 1 ? next.candidates[0] : undefined;
      const singleExisting = single
        ? catalogById.get(single.manifest.id)
        : undefined;
      setReviewing(!!single);
      setReviewExisting(
        single && singleExisting
          ? new Map([[single.manifest.id, singleExisting]])
          : new Map(),
      );
      setSelected(single ? [single.path] : []);
    } catch (reason) {
      if (current.active) {
        observe?.(undefined, String(reason));
        showError(reason, returnTo, false, fromGit);
      }
    } finally {
      pending.current = false;
      if (current.active) {
        setLoading(false);
      }
    }
  }
  async function loadGit(
    repository: string,
    reference: string,
    linked = false,
  ) {
    if (!imports) return;
    const { commit, path } = (linked ? initialGit : constraint) ?? {};
    const scope = gitScope(
      commit,
      path ?? (folder.trim().replace(/\/+$/, "") || undefined),
    );
    await load(
      async () => {
        const signed = await authorizeGit?.(repository);
        const result = signed
          ? await imports.git(
              signed.repository,
              reference,
              signed.token,
              ...scope,
            )
          : scope.length
            ? await imports.git(repository, reference, undefined, ...scope)
            : await imports.git(repository, reference);
        return requestedFolder(result, path);
      },
      linked,
      true,
    );
  }
  async function requestedFolder(
    result: ImportPreview | null,
    path: string | undefined,
  ) {
    if (!result || path === undefined) return result;
    const candidates = result.candidates.filter((item) => item.path === path);
    if (candidates.length) return { ...result, candidates };
    await imports?.discard(result.token).catch(() => {});
    const failure = `This repository has no plugin at ${path}. Nothing was installed.`;
    rememberQueuedUpdateFailure(failure);
    throw new Error(failure);
  }
  async function dismiss() {
    if (blocked || pending.current || !preview) return;
    pending.current = true;
    setDiscarding(true);
    try {
      await imports?.discard(preview.token);
      lifetime.current.token = "";
      setPreview(null);
      setSelected([]);
      setReviewExisting(new Map());
      setShowUnchanged(false);
    } catch (reason) {
      showError(reason, previewBack.current);
    } finally {
      pending.current = false;
      setDiscarding(false);
    }
  }
  async function close() {
    if (canAbandonPreview) {
      lifetime.current.active = false;
      setOpen(false);
      onClosed?.();
      return true;
    }
    if (blocked || pending.current) return false;
    const current = lifetime.current;
    const returnTo = document.activeElement;
    pending.current = true;
    setDiscarding(true);
    try {
      if (lifetime.current.token)
        await imports?.discard(lifetime.current.token);
      current.token = "";
      if (!current.active) {
        onClosed?.();
        return false;
      }
      setPreview(null);
      setSelected([]);
      setReviewExisting(new Map());
      errorTrigger.current = null;
      setError(null);
      setDragging(false);
      setShowUnchanged(false);
      releaseRequest("cancelled");
      setOpen(false);
      onClosed?.();
      return true;
    } catch (reason) {
      if (current.active) showError(reason, returnTo);
      return false;
    } finally {
      pending.current = false;
      if (current.active) setDiscarding(false);
    }
  }
  const rollbackWarning = importRollbackWarning(candidate, existing);
  function prepareReview() {
    if (!imports) return;
    setOpen(true);
    if (savedSource && "root" in savedSource && updateId) {
      void load(() => imports.previewFolder(updateId), !!updateAction);
      return;
    }
    checkSavedSource(false);
  }
  function checkSavedSource(checkOnly = true) {
    const source = savedSource;
    if (!imports || !source) return;
    if (checkOnly) {
      if (currentPlugin) void checks.check(currentPlugin, authorizeGit);
      return;
    }
    if (!("repository" in source)) return;
    const acquire = async () => {
      if (lifetime.current.token) {
        await imports.discard(lifetime.current.token);
        lifetime.current.token = "";
      }
      const signed = await authorizeGit?.(source.repository);
      return imports.git(
        signed?.repository ?? source.repository,
        source.reference,
        signed?.token,
        ...gitScope(updateGit?.commit, source.path),
      );
    };
    void load(acquire, !!updateAction, true);
  }
  async function installCandidate() {
    if (
      !imports ||
      !preview ||
      !installTargets.length ||
      blocked ||
      retired ||
      pending.current ||
      pinError
    )
      return;
    const targets = installTargets;
    lastQueuedUpdateFailure.current = undefined;
    if (requested && existing) {
      const snapshot = plugins.snapshot();
      const live =
        snapshot.configuration.status === "ready"
          ? snapshot.configuration.catalog.plugins.find(
              (item) => item.manifest.id === existing.manifest.id,
            )
          : undefined;
      if (
        live?.revision !== existing.revision ||
        live.enabled !== existing.enabled ||
        JSON.stringify(live.updateSource) !==
          JSON.stringify(existing.updateSource)
      ) {
        const message =
          "The installed plugin changed. Close this review and check again.";
        showError(message, installButton.current);
        return;
      }
    }
    if (updateAction && updateId) {
      const source = pluginUpdateSource(plugins, updateId);
      if (
        !source ||
        updateSourceKey(source) !== updateSourceKey(updateAction.source)
      ) {
        const message =
          "The plugin source changed. Close this review and check again.";
        showError(message, installButton.current);
        return;
      }
    }
    if (candidate) {
      const candidateError = candidateDriftError(candidate);
      if (candidateError) {
        showError(candidateError, installButton.current);
        return;
      }
    }
    const validationError = queuedUpdate?.validate();
    if (validationError) {
      showError(
        typeof validationError === "string"
          ? validationError
          : validationError.message,
        installButton.current,
        typeof validationError !== "string" && validationError.transient,
      );
      return;
    }
    const requestId = bound?.id;
    const unconfirmQueue = queuedUpdate?.confirmed();
    if (queuedUpdate && !unconfirmQueue) {
      const message =
        "This update review is no longer active. Check for updates again before reviewing it.";
      showError(message, installButton.current);
      return;
    }
    const current = lifetime.current;
    current.installing = true;
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    importOperations.set(imports, settled);
    pending.current = true;
    setLoading(true);
    setError(null);
    const unconfirmRequest =
      requestId === undefined ? undefined : onRequestConfirmed?.(requestId);
    const installed: ImportCandidate[] = [];
    let currentTarget: ImportCandidate | undefined;
    const enableFailures: { name: string; reason: string }[] = [];
    const trimPeriod = (text: string) => text.replace(/\.+$/, "");
    const formatEnableSummary = () =>
      enableFailures
        .map(({ name, reason }) => `${name}: ${trimPeriod(reason)}`)
        .join("; ");
    const formatBatchFailure = (
      target: ImportCandidate | undefined,
      reason: string,
    ) => {
      if (targets.length <= 1 || !target) return reason;
      const enableNote = enableFailures.length
        ? ` Could not enable ${formatEnableSummary()}.`
        : "";
      if (!installed.length)
        return `Could not install ${target.manifest.name}: ${reason}`;
      return `Could not install ${target.manifest.name}: ${reason} (${installed.length} earlier ${installed.length === 1 ? "plugin" : "plugins"} installed).${enableNote}`;
    };
    const clearInstalledFromSelection = () => {
      if (!installed.length) return;
      const installedPaths = new Set(installed.map((item) => item.path));
      setSelected((prev) => prev.filter((path) => !installedPaths.has(path)));
    };
    try {
      for (const [index, target] of targets.entries()) {
        if (!current.active && index > 0) return;
        currentTarget = target;
        if (targets.length > 1 && current.active) {
          setInstallProgress({ done: index, total: targets.length });
        }
        const success = await plugins.installImport(preview.token, target.path);
        if (!success) {
          const reason =
            plugins.snapshot().error ??
            "Plugin installation wasn’t confirmed. Check the preview and try again.";
          const failure = formatBatchFailure(target, reason);
          lastQueuedUpdateFailure.current = failure;
          if (current.active) {
            clearInstalledFromSelection();
            showError(failure, installButton.current);
          }
          return;
        }
        installed.push(target);
        if (targets.length > 1 && enableOnInstall) {
          try {
            const enabled = await plugins.change("enable", target.manifest.id);
            if (!enabled) {
              enableFailures.push({
                name: target.manifest.name,
                reason: plugins.snapshot().error ?? "Could not enable plugin",
              });
            }
          } catch (reason) {
            enableFailures.push({
              name: target.manifest.name,
              reason: reason instanceof Error ? reason.message : String(reason),
            });
          }
        }
      }
      // Native keeps the prepared preview after install.
      current.token = "";
      await imports.discard(preview.token).catch(() => {});
      if (targets.length === 1 && !existing && enableOnInstall && targets[0])
        await plugins.change("enable", targets[0].manifest.id);
      if (!current.active) {
        if (requestId !== undefined)
          settleRequest.current?.(
            requestId,
            existing ? "updated" : "installed",
          );
        else settleQueuedUpdate(existing ? "updated" : "installed");
        onClosed?.();
        return;
      }
      if (!updateId) {
        setPreview(null);
        setSelected([]);
        setReviewExisting(new Map());
      } else if (existing && candidate) {
        setReviewExisting(
          new Map([
            [
              existing.manifest.id,
              {
                ...existing,
                revision: candidate.revision,
              },
            ],
          ]),
        );
      }
      releaseRequest(existing ? "updated" : "installed");
      if (requestId === undefined)
        settleQueuedUpdate(existing ? "updated" : "installed");
      if (enableFailures.length) {
        const first = enableFailures[0];
        const message =
          enableFailures.length === 1 && first
            ? `Installed ${installed.length} plugins, but ${first.name} could not be enabled: ${trimPeriod(first.reason)}. It remains disabled.`
            : `Installed ${installed.length} plugins, but ${enableFailures.length} could not be enabled and remain disabled: ${formatEnableSummary()}.`;
        errorTrigger.current = null;
        setError({ message, closeOnDismiss: true });
        return;
      }
      setOpen(false);
      onClosed?.();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      const failure = formatBatchFailure(currentTarget, message);
      lastQueuedUpdateFailure.current = failure;
      if (current.active) {
        clearInstalledFromSelection();
        showError(failure, installButton.current);
      }
    } finally {
      unconfirmRequest?.();
      unconfirmQueue?.();
      current.installing = false;
      if (
        !current.active &&
        queuedUpdateRef.current &&
        !queuedUpdateEnded.current
      ) {
        queuedUpdateEnded.current = true;
        queuedUpdateRef.current.ended(
          lastQueuedUpdateFailure.current ?? queuedUpdateError.current,
        );
      }
      if (!current.active && current.token) {
        await imports.discard(current.token).catch(() => {});
        current.token = "";
      }
      release();
      pending.current = false;
      if (current.active) {
        setLoading(false);
        setInstallProgress(null);
      }
    }
  }
  if (!imports) return null;
  const addButton = (
    <Button
      ref={trigger}
      size="sm"
      aria-label={
        updateId
          ? `Update ${catalog.plugins.find((item) => item.manifest.id === updateId)?.manifest.name ?? "plugin"}`
          : undefined
      }
      disabled={blocked}
      loading={discarding && !open}
      onClick={async () => {
        if (blocked || pending.current) return;
        pending.current = true;
        setDiscarding(true);
        try {
          setOpen(true);
        } catch (reason) {
          showError(reason, trigger.current);
          setOpen(true);
        } finally {
          pending.current = false;
          setDiscarding(false);
        }
      }}
    >
      {updateId ? "Update" : "Add"}
    </Button>
  );
  const updateActions = (
    <>
      {!savedSource && !preview && !updateAvailable && addButton}
      {savedSource && (
        <Button
          ref={checkAgain}
          variant="subtle"
          size="sm"
          disabled={blocked || checking}
          focusableWhenDisabled
          onClick={() => checkSavedSource()}
        >
          Check for updates
        </Button>
      )}
      {updateAvailable && (
        <Button
          ref={trigger}
          variant="prominent"
          size="sm"
          disabled={blocked}
          onClick={() => {
            prepareReview();
          }}
        >
          Update
        </Button>
      )}
    </>
  );
  return (
    <>
      {!updateId &&
        (actionTarget ? createPortal(addButton, actionTarget) : addButton)}
      {updateId && !updateAction && (
        <section aria-label="Plugin updates" className="text-body-sm">
          <h3 className={`${styles.sourceHeading} text-caption`}>
            {savedSource && "repository" in savedSource
              ? "Source repository"
              : "Source folder"}
          </h3>
          {savedSource ? (
            <code className={styles.sourcePath}>
              {"root" in savedSource
                ? importLocation(
                    { source: savedSource.root, commit: null },
                    savedSource.path,
                  )
                : `${savedSource.repository} · ${savedSource.reference || "Repository default"} · ${savedSource.path}`}
            </code>
          ) : (
            <p className="m-0 text-muted">
              No saved source. Choose a folder or repository to update this
              plugin.
            </p>
          )}
          <LoadingRegion
            pending={checking || (loading && !open)}
            label="Checking for updates…"
          >
            {null}
          </LoadingRegion>
          {(error || checkError) && !open ? (
            <p role="alert">
              Source{" "}
              {savedSource && "repository" in savedSource
                ? "repository"
                : "folder"}{" "}
              unavailable. {error?.message ?? checkError}
            </p>
          ) : null}
          {(preview || checkedRelease !== undefined) &&
          !open &&
          !error &&
          !checkError &&
          !updateAvailable ? (
            statusTarget ? (
              createPortal(<span role="status">Up to date</span>, statusTarget)
            ) : (
              <p role="status">Up to date</p>
            )
          ) : null}
          {actionTarget
            ? createPortal(updateActions, actionTarget)
            : updateActions}
        </section>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) void close();
        }}
        title={
          showUnchanged ? (
            "Unchanged declarations"
          ) : error?.closeOnDismiss ? (
            "Plugins installed"
          ) : error || !preview ? (
            updateId ? (
              "Update plugin"
            ) : (
              "Add a plugin"
            )
          ) : reviewing ? (
            duplicate || batchAllExisting ? (
              "Already installed"
            ) : existing ? (
              `Update ${existing.manifest.name}`
            ) : batchTargets.length > 1 ? (
              <>
                Review access for <strong>{batchTargets.length} plugins</strong>
              </>
            ) : (
              <>
                Review{" "}
                <strong>
                  {singleReviewTarget?.manifest.name ?? "Unknown"} Plugin
                </strong>{" "}
                access
              </>
            )
          ) : preview.candidates.length ? (
            multiSelect ? (
              "Choose plugins"
            ) : (
              "Choose a plugin"
            )
          ) : (
            "No plugins found"
          )
        }
        description={
          updateAction
            ? "Save unfinished forms and stop active plugin workers before you update. Updating an enabled plugin reloads it immediately."
            : error || showUnchanged
              ? undefined
              : preview
                ? reviewing
                  ? updating || batchAllExisting
                    ? undefined
                    : "Only install code you trust."
                  : preview.candidates.length
                    ? multiSelect
                      ? "Select one or more plugins to review before installing."
                      : "Select a plugin to review before installing."
                    : "Try another folder or repository."
                : "Load built plugins containing manifest.json and plugin.js. Buzz doesn’t build source code or run install scripts."
        }
        size={
          error || (reviewing && (updating || batchAllExisting))
            ? "compact"
            : "wide"
        }
        footerGap={reviewing && updating ? "compact" : "default"}
        leadingActions={
          !error &&
          !showUnchanged &&
          reviewing &&
          candidate &&
          updateTarget?.source === "external" &&
          !updateTarget.enabled ? (
            <p className="m-0 text-body-sm text-muted">
              This plugin will stay disabled.
            </p>
          ) : reviewing &&
            installTargets.length > 0 &&
            !updateId &&
            (!existing || loading) &&
            !error ? (
            <Switch
              label={
                installTargets.length > 1 ? "Enable plugins" : "Enable plugin"
              }
              checked={enableOnInstall}
              disabled={blocked}
              onCheckedChange={setEnableOnInstall}
            />
          ) : undefined
        }
        actions={
          error ? (
            <Button
              ref={errorBack}
              type="button"
              disabled={busy || discarding}
              loading={loading}
              onClick={() => {
                if (error.closeOnDismiss) void close();
                else if (!preview && savedSource) prepareReview();
                else setError(null);
              }}
            >
              {error.closeOnDismiss
                ? "Done"
                : !preview && savedSource
                  ? "Try again"
                  : "Back"}
            </Button>
          ) : showUnchanged ? (
            <Button ref={unchangedBack} onClick={() => setShowUnchanged(false)}>
              Back
            </Button>
          ) : preview ? (
            <>
              {!(reviewing && updating) && (
                <Button
                  ref={previewBack}
                  type="button"
                  disabled={blocked}
                  onClick={() => {
                    if (
                      reviewing &&
                      preview.candidates.length > 1 &&
                      !(savedSource && "root" in savedSource)
                    ) {
                      setReviewing(false);
                    } else void dismiss();
                  }}
                >
                  Back
                </Button>
              )}
              {reviewing && duplicate && existing && onOpenInstalled && (
                <Button
                  variant="prominent"
                  disabled={blocked}
                  onClick={async () => {
                    const id = existing.manifest.id;
                    if (await close()) onOpenInstalled(id);
                  }}
                >
                  Open in Buzz
                </Button>
              )}
              {reviewing &&
                (batchAllExisting ||
                  (duplicate ? !onOpenInstalled : upToDate)) && (
                  <Button disabled={blocked} onClick={() => void close()}>
                    Done
                  </Button>
                )}
              {!reviewing && preview.candidates.length > 1 && (
                <Button
                  variant="prominent"
                  type="button"
                  disabled={blocked || selectedCandidates.length === 0}
                  onClick={() => {
                    if (currentPlugin && savedSource && candidate)
                      checks.observe(currentPlugin, updateAction?.source)(
                        candidate,
                        null,
                        candidate,
                      );
                    setReviewExisting(
                      new Map(
                        selectedCandidates
                          .map((item) => {
                            const match = catalogById.get(item.manifest.id);
                            return match
                              ? ([item.manifest.id, match] as const)
                              : null;
                          })
                          .filter(
                            (entry): entry is readonly [string, PluginInfo] =>
                              entry !== null,
                          ),
                      ),
                    );
                    setReviewing(true);
                  }}
                >
                  Continue
                </Button>
              )}
              {reviewing &&
                installTargets.length > 0 &&
                !upToDate &&
                !conflict &&
                !updateError &&
                (!existing || !!updateId || requested) && (
                  <Button
                    ref={installButton}
                    variant="prominent"
                    type="button"
                    disabled={
                      blocked || retired || existing?.source === "bundled"
                    }
                    onClick={() => void installCandidate()}
                  >
                    {updating
                      ? "Update"
                      : installTargets.length > 1
                        ? `Install ${installTargets.length} plugins`
                        : "Install plugin"}
                  </Button>
                )}
            </>
          ) : undefined
        }
        onEscape={() => {
          if (!showUnchanged) return false;
          setShowUnchanged(false);
          return true;
        }}
        dismissOnOutsideClick
        preventClose={blocked && !canAbandonPreview}
        finalFocus={() =>
          returnFocus?.() ?? trigger.current ?? checkAgain.current
        }
      >
        {error && (
          <p role="alert" className="error break-words">
            <span>{error.message}</span>
            {error.recoveryHint &&
              !bound &&
              !linkConstrained &&
              !savedSource && (
                <>
                  <br />
                  <span>{error.recoveryHint}</span>
                </>
              )}
          </p>
        )}
        {showUnchanged && candidate && (
          <PluginAccessReview
            manifest={candidate.manifest}
            previousManifest={existing?.manifest}
            unchangedOnly
          />
        )}
        <div hidden={!!error || showUnchanged}>
          <div hidden={!!preview || (!!updateId && !!savedSource)}>
            {(!updateId || !savedSource) && (
              <div className={styles.columns}>
                {!bound && (
                  <section
                    aria-label="Add from folder"
                    className={styles.folder}
                    data-dragging={dragging || undefined}
                    onDragOver={(event) => {
                      if (!event.dataTransfer.types.includes("Files")) return;
                      event.preventDefault();
                      event.stopPropagation();
                      event.dataTransfer.dropEffect = blocked ? "none" : "copy";
                      setDragging(!blocked);
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setDragging(false);
                      const items = Array.from(event.dataTransfer.items);
                      const entry =
                        items.length === 1
                          ? items[0]?.webkitGetAsEntry?.()
                          : null;
                      const current = lifetime.current;
                      void load(async () => {
                        if (!entry?.isDirectory)
                          throw new Error("Drop one folder, or choose Browse.");
                        const upload = await readPluginFolder(entry);
                        if (!current.active) return null;
                        const next = await imports.files(
                          upload.source,
                          upload.files,
                        );
                        return next
                          ? {
                              ...next,
                              warnings: [...upload.warnings, ...next.warnings],
                            }
                          : null;
                      });
                    }}
                  >
                    <FolderOpenIcon size={32} aria-hidden="true" />
                    <p className="m-0 text-body-sm">
                      Drop a plugin folder here
                    </p>
                    <Button
                      size="sm"
                      ref={browse}
                      aria-label="Browse plugin folder"
                      disabled={blocked}
                      onClick={() => void load(() => imports.folder())}
                    >
                      Browse
                    </Button>
                  </section>
                )}
                <form
                  aria-label="Add from Git"
                  className={styles.git}
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (repository.trim()) void loadGit(repository, reference);
                  }}
                >
                  <SettingsGroup layout="form">
                    <Field label="Git or GitHub repository">
                      <Input
                        required
                        value={repository}
                        disabled={blocked}
                        readOnly={!!bound || linkConstrained}
                        placeholder="https://github.com/owner/repository"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(event) => setRepository(event.target.value)}
                      />
                    </Field>
                    <Field
                      label="Branch or tag (optional)"
                      description={
                        !bound && !linkConstrained
                          ? gitReferenceDescription
                          : undefined
                      }
                    >
                      <Input
                        value={reference}
                        disabled={blocked}
                        readOnly={!!bound || linkConstrained}
                        placeholder="Repository default"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(event) => setReference(event.target.value)}
                      />
                    </Field>
                    <Field label="Folder (optional)">
                      <Input
                        value={
                          bound || linkConstrained
                            ? folderText(constraint?.path)
                            : folder
                        }
                        disabled={blocked}
                        readOnly={!!bound || linkConstrained}
                        placeholder="Whole repository"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(event) => setFolder(event.target.value)}
                      />
                    </Field>
                    {(bound || linkConstrained) && (
                      <p className="m-0 break-all text-caption text-muted">
                        {bound
                          ? `Opened from ${requester(bound.origin)}. `
                          : "Opened from a link. "}
                        {constraint?.commit
                          ? `Pinned to commit ${shortCommit(constraint.commit)} on ${constraint.reference || "the repository default branch"}. Nothing is installed unless that commit is verified to be on it. `
                          : ""}
                        {constraint?.path && constraint.path !== "."
                          ? `Plugin folder: ${constraint.path}. Only this folder is read. `
                          : ""}
                        {bound
                          ? "Review the source, then choose Find to read it. Nothing is installed until you confirm."
                          : "Nothing is installed until you confirm."}
                      </p>
                    )}
                    <p className="m-0 text-caption text-muted">
                      HTTPS or SSH; GitHub owner/repository also works. SSH uses
                      your agent and known hosts. Password prompts and
                      credential helpers are not used. Buzz git repositories in
                      this community sign in with your account.
                    </p>
                    <div className="justify-self-start">
                      <Button
                        type="submit"
                        size="sm"
                        aria-label="Find plugins"
                        disabled={blocked || !repository.trim()}
                      >
                        Find
                      </Button>
                    </div>
                  </SettingsGroup>
                </form>
              </div>
            )}
          </div>
          {loading && !preview && (
            <p role="status">
              Reading plugin folders… Git imports may take up to a minute.
            </p>
          )}
          {loading && preview && (
            <p role="status">
              {updating
                ? "Updating plugin…"
                : installProgress
                  ? `Installing plugins (${installProgress.done + 1} of ${installProgress.total})…`
                  : "Installing plugin…"}
            </p>
          )}
          {preview && (
            <section ref={previewRegion} aria-label="Plugin import preview">
              <div className="flex flex-col gap-4">
                {!reviewing &&
                  (preview.candidates.length === 0 || preview.commit) && (
                    <div className="min-w-0 text-body-sm">
                      {preview.candidates.length === 0 && (
                        <p className="m-0 break-all text-caption text-muted">
                          Source:{" "}
                          <code className={styles.sourcePath}>
                            {preview.source}
                          </code>
                        </p>
                      )}
                      {preview.commit && (
                        <p className="m-0 break-all text-caption text-muted">
                          Commit: {preview.commit}
                        </p>
                      )}
                    </div>
                  )}
                {preview.candidates.length === 0 ? (
                  <p className="m-0">
                    No built plugins found. Build the plugin first, then choose
                    its output folder, or use a repository that includes built
                    artifacts.
                  </p>
                ) : !reviewing && preview.candidates.length > 1 ? (
                  multiSelect ? (
                    <div className="flex flex-col gap-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-caption text-muted">
                          {selectedCandidates.length} of{" "}
                          {preview.candidates.length} selected
                        </span>
                        <Button
                          variant="subtle"
                          size="sm"
                          disabled={
                            busy ||
                            (!allInstallableSelected &&
                              selectedCandidates.length === 0 &&
                              installableIds.length === 0)
                          }
                          onClick={() => {
                            if (
                              allInstallableSelected ||
                              (installableIds.length === 0 &&
                                selectedCandidates.length > 0)
                            ) {
                              setSelected([]);
                            } else {
                              const covered = new Set(selectedIds);
                              const next = new Set(selectedSet);
                              for (const item of preview.candidates) {
                                if (
                                  catalogById.has(item.manifest.id) ||
                                  covered.has(item.manifest.id)
                                )
                                  continue;
                                covered.add(item.manifest.id);
                                next.add(item.path);
                              }
                              setSelected(
                                preview.candidates
                                  .filter((item) => next.has(item.path))
                                  .map((item) => item.path),
                              );
                            }
                          }}
                        >
                          {allInstallableSelected ||
                          (installableIds.length === 0 &&
                            selectedCandidates.length > 0)
                            ? "Deselect all"
                            : "Select all"}
                        </Button>
                      </div>
                      <Field label="Choose plugins" labelVisibility="hidden">
                        <CheckboxGroup
                          aria-label="Choose plugins"
                          value={selected}
                          disabled={busy}
                          onValueChange={updateMultiSelection}
                        >
                          {preview.candidates.map((item) => {
                            const installed = catalogById.get(item.manifest.id);
                            return (
                              <Checkbox
                                key={item.path}
                                value={item.path}
                                variant="card"
                                label={item.manifest.name}
                                description={
                                  <span className="block break-all text-caption text-muted">
                                    <code className={styles.sourcePath}>
                                      {importLocation(preview, item.path)}
                                    </code>{" "}
                                    · {item.manifest.id}
                                    {installed &&
                                      (installed.source === "bundled"
                                        ? " · Included with Buzz"
                                        : " · Already installed")}
                                  </span>
                                }
                              />
                            );
                          })}
                        </CheckboxGroup>
                      </Field>
                    </div>
                  ) : (
                    <Field label="Choose a plugin" labelVisibility="hidden">
                      <RadioGroup
                        name="plugin-folder"
                        aria-label="Choose a plugin"
                        value={selected[0] ?? ""}
                        disabled={busy}
                        onValueChange={(value) => {
                          setSelected(value ? [value] : []);
                        }}
                      >
                        {preview.candidates.map((item) => (
                          <Radio
                            key={item.path}
                            value={item.path}
                            variant="card"
                            label={item.manifest.name}
                            description={
                              <span className="block break-all text-caption text-muted">
                                <code className={styles.sourcePath}>
                                  {importLocation(preview, item.path)}
                                </code>{" "}
                                · {item.manifest.id}
                              </span>
                            }
                          />
                        ))}
                      </RadioGroup>
                    </Field>
                  )
                ) : null}
                {preview.warnings.length > 0 &&
                  (!reviewing || preview.candidates.length === 1) && (
                    <section
                      aria-label="Skipped folders"
                      className="text-body-sm"
                    >
                      <p className="m-0 text-label">
                        Folders skipped ({preview.warnings.length})
                      </p>
                      <p className="mb-0 mt-1 text-muted">
                        These folders couldn’t be loaded as plugins. Other
                        listed plugins can still be installed.
                      </p>
                      <ul className="mb-0 mt-2 list-disc space-y-1 break-words pl-4">
                        {preview.warnings.map((warning) => (
                          <li key={warning}>{warning}</li>
                        ))}
                      </ul>
                    </section>
                  )}
                {reviewing &&
                  candidate &&
                  existing &&
                  (candidate.publisher ?? null) !==
                    (existing.publisher ?? null) && (
                    <p className="m-0 break-all text-body-sm">
                      Publisher: {candidate.publisher ?? "Unsigned"}. Previous
                      publisher: {existing.publisher ?? "Unsigned"}.
                    </p>
                  )}
                {reviewing && candidate && updateTarget && changesReference && (
                  <p className="m-0 break-all text-body-sm">
                    Future updates will follow{" "}
                    {requestedReference || "the repository default"} instead of{" "}
                    {trackedReference || "the repository default"}.
                  </p>
                )}
                {reviewing && updating && (
                  <section aria-label="Update source" className="text-body-sm">
                    <div className="flex items-center gap-2 mb-2">
                      <span className="text-muted">
                        {preview.commit ? "Source" : "Source folder"}
                      </span>
                    </div>
                    <code className={styles.sourcePath}>
                      {importLocation(preview, candidate?.path)}
                    </code>
                  </section>
                )}
                {reviewing && (bound || queuedUpdate?.origin) && (
                  <p className="m-0 text-caption text-muted">
                    Opened from{" "}
                    {bound ? requester(bound.origin) : queuedUpdate?.origin}.
                  </p>
                )}
                {reviewing && updateError && error?.message !== updateError && (
                  <p className="m-0">{updateError}</p>
                )}
                {reviewing && (requested || pinned) && preview.commit && (
                  <p className="m-0 break-all text-caption text-muted">
                    Commit {shortCommit(preview.commit)}
                    {pinned && !pinError
                      ? ` (matches the requested commit, verified on ${constraint?.reference || "the repository default branch"})`
                      : ""}
                  </p>
                )}
                {reviewing && conflict && <p className="m-0">{conflict}</p>}
                {reviewing && updating && !updateId && !requested && (
                  <p>
                    This plugin is already installed. Open its details to manage
                    it.
                  </p>
                )}
                {batchAllExisting && (
                  <p className="m-0">
                    These plugins are already installed. Open their details to
                    manage them.
                  </p>
                )}
                {batchReview &&
                  batchTargets.length > 0 &&
                  batchExisting.length > 0 && (
                    <p className="m-0 text-body-sm text-muted">
                      Already installed (will be skipped):{" "}
                      {batchExisting
                        .map((item) => item.manifest.name)
                        .join(", ")}
                      .
                    </p>
                  )}
                {batchReview && batchTargets.length > 1 && (
                  <PluginBatchAccessReview
                    manifests={batchTargets.map((item) => item.manifest)}
                  />
                )}
                {reviewing &&
                  singleReviewTarget &&
                  (existing?.source !== "bundled" || loading) &&
                  !conflict &&
                  (!existing || !!updateId || requested) && (
                    <PluginAccessReview
                      manifest={singleReviewTarget.manifest}
                      previousManifest={existing?.manifest}
                      unchangedTrigger={unchangedTrigger}
                      onShowUnchanged={() => setShowUnchanged(true)}
                    />
                  )}
                {reviewing && existing?.source === "bundled" && !loading && (
                  <p className="m-0 text-body-sm">
                    This plugin is included with Buzz. Update Buzz to get its
                    latest version.
                  </p>
                )}
                {reviewing &&
                  (updateId || (requested && !conflict)) &&
                  candidate &&
                  existing?.source === "external" &&
                  rollbackWarning && (
                    <p className="m-0 text-body-sm">{rollbackWarning}</p>
                  )}
              </div>
            </section>
          )}
        </div>
      </Dialog>
    </>
  );
}

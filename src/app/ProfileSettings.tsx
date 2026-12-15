import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { Select } from "../shared/design-system/ui/Select";
import { useProfileGeneration } from "../features/relay/react";
import { ProfileBackdrop } from "../features/profiles/ProfileBackdrop";
import hero from "../features/profiles/ProfileHero.module.css";
import { useAvatarPreview } from "../features/profiles/use-avatar-preview";
import { LoadingRegion } from "../shared/design-system/ui/LoadingRegion";
import type { RelaySession } from "../features/relay/session";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import { Header } from "../shared/design-system/ui/Header";
import { profileDefault } from "../features/communities/profile-default";
import { AvatarEditor } from "../features/profiles/AvatarEditor";
import { Button } from "../shared/design-system/ui/Button";
import { ToastNotice } from "../shared/design-system/ui/Toast";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import styles from "./ProfileSettings.module.css";
import type {
  Communities,
  PersonalProfile,
} from "../features/communities/service";
import {
  canSaveProfile,
  ProfileFields,
  profilesEqual,
} from "../features/communities/ProfileFields";
import * as communityApi from "../features/communities/api";
import {
  backgroundProfileWrites,
  beginProfileSave,
  endProfileSave,
  isCurrentProfileSave,
} from "../features/communities/profile-saves";
import type { Membership } from "../features/communities/service";
import { communityName } from "../features/communities/names";
import { profileTimeZone } from "../features/profiles/local-time";
import { TimeZoneField } from "../features/profiles/TimeZoneField";
import {
  setTimeZonePromptPreference,
  useTimeZonePromptPreference,
} from "../features/profiles/time-zone-prompt-preference";
import {
  answerTimeZone,
  forgetTimeZoneAnswers,
  deviceTimeZone,
  keptHandle,
  withDeviceTimeZone,
} from "../features/profiles/share-time-zone";

type LoadedProfile = Awaited<ReturnType<typeof communityApi.inspectProfile>>;

/** The profile content with `tz` shared as chosen. An empty `tz` records the
 * opt-out, so sharing by default never brings it back. */
function withTimeZone(
  existing: Record<string, unknown>,
  tz: string | undefined,
): Record<string, unknown> {
  return { ...existing, tz: tz ?? "" };
}

function selectedProfileSession(
  communities: Communities,
  communityId: string | undefined,
) {
  const client = communities.snapshot();
  const connection = communities.relay.snapshot();
  return communityId &&
    client.selected === communityId &&
    connection.viewer === client.viewer &&
    connection.status === "ready"
    ? connection.session
    : undefined;
}
function cachedProfile(session: RelaySession | undefined) {
  const event = session?.viewer
    ? session.profiles.event?.(session.viewer)
    : undefined;
  if (!event) return null;
  try {
    return communityApi.profileFromEvent(event);
  } catch {
    return null;
  }
}
function mergeRefreshedDraft(
  draft: PersonalProfile,
  before: PersonalProfile,
  after: PersonalProfile,
): PersonalProfile {
  return {
    name: draft.name === before.name ? after.name : draft.name,
    picture: draft.picture === before.picture ? after.picture : draft.picture,
    about:
      (draft.about ?? "") === (before.about ?? "")
        ? (after.about ?? "")
        : (draft.about ?? ""),
  };
}

export function ProfileSettings({
  communities,
  community,
  onUnsavedChange,
}: {
  communities: Communities;
  community?: Membership | undefined;
  onUnsavedChange?: ((unsaved: boolean) => void) | undefined;
}) {
  const client = useSyncExternalStore(
    communities.subscribe,
    communities.snapshot,
  );
  const pendingFocus = useRef<HTMLInputElement | null>(null);
  const actionsRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    // Capture focus before the conditional actions leave the DOM.
    return () => {
      if (node.contains(document.activeElement))
        pendingFocus.current =
          node.closest("form")?.querySelector<HTMLInputElement>("input") ??
          null;
    };
  }, []);
  useLayoutEffect(() => {
    // The form fields may still be disabled during ref cleanup. Wait until
    // React has committed their enabled state; unmounting runs no handoff.
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target?.isConnected) target.focus();
  });
  const communityId = community?.id;
  const [loaded, setLoaded] = useState<LoadedProfile | null>(() =>
    cachedProfile(selectedProfileSession(communities, communityId)),
  );
  const [loadStatus, setLoadStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >(community ? "idle" : "ready");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const timeZonePreference = useTimeZonePromptPreference();
  const [draft, setDraft] = useState<PersonalProfile | null>(null);
  // Unset until the time zone is edited; null clears the shared zone.
  const [tzDraft, setTzDraft] = useState<string | null>();
  const latestPersisted = useRef<PersonalProfile>(client.profile);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  // Publication has been sent, so the save finishes even if Settings closes.
  const [dispatched, setDispatched] = useState(false);
  const [uploading, setUploading] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [error, setError] = useState("");
  // A scope change discards drafts; Retry keeps the same scope's useful content.
  const profileScope = `${client.viewer ?? ""}:${communityId ?? "local"}`;
  const previousScope = useRef(profileScope);
  useLayoutEffect(() => {
    if (previousScope.current === profileScope) return;
    previousScope.current = profileScope;
    setDraft(null);
    setTzDraft(undefined);
    setLoaded(cachedProfile(selectedProfileSession(communities, communityId)));
    setLoadStatus(communityId ? "idle" : "ready");
    setSaved(false);
    setLoadError("");
    setError("");
  }, [communities, communityId, profileScope]);
  useEffect(() => {
    void loadAttempt;
    if (!communityId) {
      setLoadStatus("ready");
      return;
    }
    if (!client.relayAvailable || !client.viewer) return;
    let current = true;
    const session = selectedProfileSession(communities, communityId);
    const seed = cachedProfile(session);
    if (seed) setLoaded(seed);
    setLoadStatus("loading");
    setLoadError("");
    const read = session
      ? communityApi.inspectProfile(communityId, session)
      : communityApi.inspectProfile(communityId);
    void read.then(
      (result) => {
        if (!current) return;
        // An avatar upload may finish before React commits this fresh read.
        const fresh = result.exists
          ? result.profile
          : communities.snapshot().profile;
        latestPersisted.current = fresh;
        if (seed)
          setDraft((draft) =>
            draft ? mergeRefreshedDraft(draft, seed.profile, fresh) : null,
          );
        setLoaded(result);
        setLoadStatus("ready");
      },
      (reason) => {
        if (!current) return;
        setLoadStatus("error");
        setLoadError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      current = false;
    };
  }, [
    communities,
    communityId,
    loadAttempt,
    client.relayAvailable,
    client.viewer,
  ]);
  const profilePending =
    client.status === "loading" ||
    (!!community && loadStatus !== "ready" && loadStatus !== "error");
  const previewReady =
    client.status === "ready" && (!community || loaded !== null);
  const persisted =
    community && loaded?.exists ? loaded.profile : client.profile;
  latestPersisted.current = persisted;
  const session = selectedProfileSession(communities, communityId);
  const thumbnailMedia = session?.media;
  const viewer = session?.viewer;
  const verified = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        session?.profiles.subscribe(listener) ?? (() => {}),
      [session],
    ),
    () =>
      viewer ? session?.profiles.snapshot().get(viewer)?.verified : undefined,
  );
  // Only a community that admitted this device through its own federated
  // authorization gets the verified name, as the background sync does;
  // anywhere else a save keeps kind:0's names and adds no protection.
  const readFederated = () => session?.live.snapshot()?.federated === true;
  const federated = useSyncExternalStore(
    useCallback(
      (listener: () => void) => session?.live.subscribe(listener) ?? (() => {}),
      [session],
    ),
    readFederated,
  );
  const profileGeneration = useProfileGeneration(session?.profiles);
  useEffect(() => {
    void profileGeneration;
    if (viewer) void session?.profiles.ensure([viewer]).catch(() => {});
  }, [session, viewer, profileGeneration]);
  const verifiedName = verified
    ? {
        name: verified.fullName ?? verified.displayName,
        username: verified.username,
        issuerLabel: verified.issuerLabel,
        status: verified.status,
      }
    : undefined;
  // A checked verified name is what every save writes. With only a cached
  // head, lock the name over a valid signed name, which every save keeps; an
  // empty signed name stays editable so it can be repaired.
  const checkedName =
    verified?.status === "checked" && federated
      ? verifiedName?.name
      : undefined;
  const lockedName =
    checkedName || persisted.name.trim() ? verifiedName : undefined;
  const savedName = checkedName ?? persisted.name;
  const edited = lockedName
    ? { ...(draft ?? persisted), name: savedName }
    : (draft ?? persisted);
  const profile = previewReady ? edited : { name: "", picture: "", about: "" };
  // A profile without a `tz` key gets this device's zone by default, so the
  // control shows that zone as shared and any save writes it; unchecking
  // records the opt-out.
  const tzByDefault = !!community && !!loaded && !("tz" in loaded.existing);
  const persistedTz =
    community && loaded
      ? tzByDefault
        ? deviceTimeZone()
        : profileTimeZone(loaded.existing.tz)
      : undefined;
  const tz = tzDraft === undefined ? persistedTz : (tzDraft ?? undefined);
  const tzChanged = tzDraft !== undefined && tz !== persistedTz;
  // A locked name is never the user's edit, so only the rest can be dirty.
  const profileEdited =
    draft !== null &&
    !profilesEqual(
      edited,
      lockedName ? { ...persisted, name: savedName } : persisted,
    );
  const hasChanges = profileEdited || tzChanged;
  // A dispatched save continues after Settings closes, so it is not
  // discardable. Before then (the fresh read), closing would drop the edit.
  const discardable = hasChanges && !dispatched;
  useEffect(() => {
    if (!discardable) return;
    onUnsavedChange?.(true);
    return () => onUnsavedChange?.(false);
  }, [discardable, onUnsavedChange]);
  const backdrop = useAvatarPreview(
    profile.picture,
    community?.id,
    "small",
    thumbnailMedia,
  );
  return (
    <section aria-labelledby="profile-settings-title">
      <Header
        id="profile-settings-title"
        title="Profile"
        subtitle={
          community
            ? "Update this community’s profile. Other community profiles stay unchanged."
            : "Used for new communities. Existing community profiles stay unchanged."
        }
      />
      <div>
        {client.status === "unavailable" ? (
          <p role="status">
            Your local identity is unavailable. Connect your identity to edit
            your profile.
          </p>
        ) : community && !client.relayAvailable ? (
          <p role="status">
            Community profiles are not available in this build yet.
          </p>
        ) : (
          <LoadingRegion
            pending={profilePending}
            label={
              client.status === "loading"
                ? "Opening your local identity…"
                : `Loading your profile in ${community ? communityName(community) : "this community"}…`
            }
            feedback={
              loadStatus === "error" && community ? (
                <div>
                  <p role="alert" className="error">
                    Your profile in {communityName(community)} couldn’t be
                    loaded. {loadError}
                  </p>
                  <Button
                    type="button"
                    onClick={() => setLoadAttempt((value) => value + 1)}
                  >
                    Retry loading profile
                  </Button>
                </div>
              ) : undefined
            }
          >
            <div
              className={styles.editor}
              data-placeholder={!previewReady || undefined}
              inert={!previewReady}
              aria-hidden={!previewReady || undefined}
            >
              <section aria-label="Profile preview" className={hero.hero}>
                <ProfileBackdrop src={backdrop} />
                <div>
                  <AvatarEditor
                    personal
                    size="compact"
                    value={profile.picture}
                    name={verifiedName?.name ?? profile.name}
                    community={community?.id}
                    {...(thumbnailMedia ? { thumbnailMedia } : {})}
                    disabled={saving || !previewReady}
                    onBusyChange={setUploading}
                    onChange={(picture) => {
                      // Apply only the completed picture, never the upload's old name/bio.
                      setDraft((current) => ({
                        ...(current ?? latestPersisted.current),
                        picture,
                      }));
                      setSaved(false);
                      setError("");
                    }}
                  />
                </div>
                <div className={styles.previewCopy}>
                  <h3 className="text-body-lg">
                    {verifiedName?.name ??
                      (profile.name.trim() || "Your profile")}
                  </h3>
                  {profile.about?.trim() ? (
                    <p className={`${styles.about} text-body-sm text-muted`}>
                      {profile.about.trim()}
                    </p>
                  ) : null}
                </div>
              </section>
              <SettingsGroup layout="form">
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (
                      saving ||
                      uploading ||
                      !hasChanges ||
                      !canSaveProfile(profile) ||
                      (community && (!loaded || loadStatus !== "ready"))
                    )
                      return;
                    let next = {
                      ...profile,
                      name: profile.name.trim(),
                      about: profile.about?.trim() ?? "",
                    };
                    // Capture once before async work: selection may change during Save.
                    const session = selectedProfileSession(
                      communities,
                      community?.id,
                    );
                    const { scope } = communities.relay.snapshot();
                    const inspect = (id: string) =>
                      session
                        ? communityApi.inspectProfile(id, session)
                        : communityApi.inspectProfile(id);
                    const saveGeneration = beginProfileSave(communities);
                    setSaving(true);
                    setSaved(false);
                    setError("");
                    void (async () => {
                      try {
                        if (community && loaded) {
                          // A background write already handed to the writer
                          // would land after this save; read after it instead.
                          const background =
                            backgroundProfileWrites(communities);
                          if (background) await background;
                          // Preserve fields outside this editor even if another client edited them.
                          const latest = await inspect(community.id);
                          if (!mounted.current) return;
                          // Admission can drop while the save waits; write the
                          // verified names only while it still holds.
                          const admitted = readFederated()
                            ? checkedName
                            : undefined;
                          // A save about `tz` alone keeps fields another
                          // client changed since Settings opened.
                          if (
                            !profileEdited &&
                            latest.exists &&
                            (admitted || latest.profile.name.trim())
                          )
                            next = {
                              ...latest.profile,
                              name: latest.profile.name.trim(),
                              about: latest.profile.about?.trim() ?? "",
                            };
                          // Never write the old name back over the checked one.
                          // A locked name the user can't edit keeps kind:0's
                          // current one, even if another device changed it.
                          if (admitted) next = { ...next, name: admitted };
                          else if (lockedName)
                            next = {
                              ...next,
                              name:
                                latest.profile.name.trim() || persisted.name,
                            };
                          // The checked username, or kind:0's own handle
                          // while the display name stays as it is.
                          const handle = admitted
                            ? verified?.username
                            : lockedName ||
                                next.name === latest.profile.name.trim()
                              ? keptHandle(latest.existing)
                              : undefined;
                          setDispatched(true);
                          await communityApi.publishProfile(
                            community.id,
                            next,
                            tzChanged
                              ? withTimeZone(latest.existing, tz)
                              : // Any save shares the default zone the box
                                // shows, unless a zone arrived since.
                                tzByDefault
                                ? withDeviceTimeZone(latest.existing, tz)
                                : latest.existing,
                            handle,
                            latest.signedAt,
                            !!admitted || latest.protected === true,
                          );
                          // Once dispatched, finish on this session even if Settings closes.
                          const confirmed = await inspect(community.id);
                          if (
                            !confirmed.exists ||
                            !profilesEqual(confirmed.profile, next) ||
                            (handle !== undefined &&
                              confirmed.existing.name !== handle.trim()) ||
                            (tzChanged &&
                              profileTimeZone(confirmed.existing.tz) !== tz)
                          )
                            throw new Error(
                              "Your profile change is not current. Your edits are retained; save again to retry.",
                            );
                          // A zone chosen here answers the change prompt
                          // for the zone this device is in.
                          const device = deviceTimeZone();
                          if (tzChanged && tz && scope && device)
                            answerTimeZone(scope, device);
                          setLoaded(confirmed);
                        }
                        if (isCurrentProfileSave(communities, saveGeneration))
                          communities.saveProfile(
                            profileDefault(
                              // A locked name belongs to its community: the
                              // device default keeps its own name.
                              lockedName
                                ? {
                                    ...next,
                                    name: communities.snapshot().profile.name,
                                  }
                                : next,
                              communities.snapshot().profile,
                              community?.id,
                            ),
                          );
                        setDraft(null);
                        setTzDraft(undefined);
                        setSaved(true);
                      } catch (reason) {
                        if (mounted.current)
                          setError(
                            reason instanceof Error
                              ? reason.message
                              : String(reason),
                          );
                      } finally {
                        endProfileSave(communities);
                        if (mounted.current) {
                          setSaving(false);
                          setDispatched(false);
                        }
                      }
                    })();
                  }}
                >
                  <ProfileFields
                    profile={profile}
                    showAvatar={false}
                    disabled={saving || !previewReady}
                    verifiedName={lockedName}
                    onChange={(next) => {
                      setDraft(next);
                      setSaved(false);
                      setError("");
                    }}
                  />
                  {community && (
                    <TimeZoneField
                      value={tz}
                      fallback={persistedTz}
                      byDefault={tzByDefault && !tzChanged}
                      disabled={saving || !previewReady}
                      onChange={(next) => {
                        setTzDraft(next ?? null);
                        setSaved(false);
                        setError("");
                      }}
                    />
                  )}
                  {error && (
                    <p role="alert" className="error">
                      {error}
                    </p>
                  )}
                  {hasChanges && (
                    <div
                      ref={actionsRef}
                      className="mt-6 flex flex-wrap items-center justify-end gap-3"
                    >
                      <Button
                        type="button"
                        disabled={saving || uploading}
                        onClick={() => {
                          setDraft(null);
                          setTzDraft(undefined);
                          setSaved(false);
                          setError("");
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="submit"
                        loading={saving}
                        disabled={
                          uploading ||
                          !canSaveProfile(profile) ||
                          (!!community && loadStatus !== "ready")
                        }
                        variant="primary"
                      >
                        Save
                      </Button>
                    </div>
                  )}
                  {saved && (
                    <ToastNotice
                      title="Profile updated"
                      tone="success"
                      timeout={5000}
                      onDismiss={() => setSaved(false)}
                    />
                  )}
                </form>
              </SettingsGroup>
              {community && (
                <SettingsGroup>
                  <PreferenceRow
                    title="When this computer’s time zone differs from my profile"
                    subtitle="Applies to every community on this computer."
                    trailing={
                      <Select
                        variant="compact"
                        label="When this computer’s time zone differs from my profile"
                        value={timeZonePreference}
                        groups={[
                          {
                            label: "Time zone",
                            options: [
                              { value: "always", label: "Always update" },
                              { value: "ask", label: "Ask" },
                              { value: "never", label: "Never" },
                            ],
                          },
                        ]}
                        onValueChange={(value) => {
                          if (
                            value !== "ask" &&
                            value !== "always" &&
                            value !== "never"
                          )
                            return;
                          // An earlier Not now does not hold back Always update.
                          if (value === "always")
                            try {
                              forgetTimeZoneAnswers();
                            } catch {
                              // Kept: the next move to another zone updates.
                            }
                          setTimeZonePromptPreference(value);
                        }}
                      />
                    }
                  />
                </SettingsGroup>
              )}
            </div>
          </LoadingRegion>
        )}
      </div>
    </section>
  );
}

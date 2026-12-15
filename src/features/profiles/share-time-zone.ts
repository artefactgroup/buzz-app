import { profileFromEvent } from "../communities/api";
import {
  backgroundProfileWrites,
  profileSaveGeneration,
  profileSavedSince,
  trackBackgroundProfileWrite,
} from "../communities/profile-saves";
import type { Communities, PersonalProfile } from "../communities/service";
import { RefusalError } from "../relay/errors";
import { newer, type EventData } from "../relay/events";
import { profileTimeZone, sameTimeZone } from "./local-time";

export const deviceTimeZone = () =>
  profileTimeZone(new Intl.DateTimeFormat().resolvedOptions().timeZone);

/** `existing` with this device's zone added when the profile has never had a
 * `tz` key; an empty `tz` is an opt-out and stays. */
export function withDeviceTimeZone(
  existing: Record<string, unknown>,
  zone: string | undefined,
): Record<string, unknown> {
  return zone && !("tz" in existing) ? { ...existing, tz: zone } : existing;
}

// Community and viewer pairs already settled. A pair whose profile was read
// is remembered on this device, so sharing by default happens at most once per
// device: a later missing `tz` (another app rewrote the profile) stays alone.
const storageKey = "buzz-shared-time-zones.v1";
let settled: Set<string> | undefined;
function settledPairs() {
  if (settled) return settled;
  settled = new Set();
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(saved))
      for (const key of saved) if (typeof key === "string") settled.add(key);
  } catch {}
  return settled;
}
function storeSettled() {
  try {
    localStorage.setItem(storageKey, JSON.stringify([...settledPairs()]));
  } catch {}
}
// Each pair's background profile work, chained so that no two runs (nor a
// run and a time zone update) interleave between their read and publish.
const chains = new Map<string, Promise<unknown>>();
function chained<T>(key: string, run: () => Promise<T>): Promise<T> {
  const current = (chains.get(key) ?? Promise.resolve()).then(run, run);
  const settled = current.catch(() => {});
  chains.set(key, settled);
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return current;
}
// Name syncs the writer refused this session, per kind:0 event and names.
const refused = new Set<string>();
// Pairs whose name was synced this session: one rename each, so a relay
// whose verified names keep changing can't keep re-signing kind:0.
const renamed = new Set<string>();

type ProfileRead = ReturnType<typeof profileFromEvent>;

/** The viewer's relay-verified names, from a checked verified profile. */
export type VerifiedNames = Readonly<{
  displayName: string;
  fullName?: string;
  username: string;
}>;

/** The name a profile synced to `verified` carries: what Settings shows. */
export const verifiedProfileName = (verified: VerifiedNames) =>
  verified.fullName ?? verified.displayName;

/** Whether kind:0 carries the verified username as `name` and the verified
 * name as `display_name`. */
function carriesVerifiedName(
  { name, display_name }: Record<string, unknown>,
  verified: VerifiedNames,
) {
  return (
    typeof name === "string" &&
    typeof display_name === "string" &&
    name.trim() === verified.username &&
    display_name.trim() === verifiedProfileName(verified)
  );
}

/** kind:0's `name`, when a write that doesn't edit names can hand it back to
 * the writer as the handle unchanged. */
export function keptHandle({ name }: Record<string, unknown>) {
  return typeof name === "string" &&
    name &&
    name.length <= 100 &&
    name === name.trim()
    ? name
    : undefined;
}

/** Whether the profile writer would leave the profile's other fields as they
 * are. Syncing, it writes both name fields; otherwise it writes the shown
 * name as `display_name` and hands kind:0's `name` back as the handle. */
function preserved(
  { exists, existing, profile }: ProfileRead,
  syncing = false,
) {
  if (!exists) return false;
  const written: Record<string, unknown> = {
    picture: profile.picture,
    about: profile.about?.trim() ?? "",
  };
  const name = profile.name.trim();
  if (!syncing) {
    written.display_name = name;
    written.name = keptHandle(existing) ?? name;
  }
  return (
    (syncing || !!name) &&
    !Object.entries(written).some(
      ([field, value]) => field in existing && existing[field] !== value,
    )
  );
}

/** What a background write would change in `read`: the synced name, when
 * kind:0 lacks the verified name and the sync wasn't refused, and the device
 * zone, when the zone is still to be shared and the writer keeps every other
 * field. */
function plan(
  read: ProfileRead,
  zone: string | undefined,
  verified: VerifiedNames | undefined,
  allowed: (names: VerifiedNames) => boolean,
) {
  const synced =
    verified &&
    !carriesVerifiedName(read.existing, verified) &&
    allowed(verified)
      ? verified
      : undefined;
  const keeps = preserved(read, !!synced);
  return {
    synced,
    keeps,
    tz: !!zone && !("tz" in read.existing) && keeps,
  };
}

/** Brings the viewer's own kind:0 in step with this device, once per trigger:
 * a fresh read of the profile, a change to it, or the viewer's verified
 * profile becoming checked. It syncs the name to the checked verified name
 * and shares the device zone once per device per community, in one write.
 * A strong read just before publishing is what gets published, so a lagging
 * read never reverts a newer profile. It never creates a profile, never
 * changes a field other than the names and `tz`, and stands aside while a
 * profile save is running or after one started. Resolves whether it
 * published; a failed read or publish leaves the next trigger to try. */
export async function reconcileProfile(
  options: Parameters<typeof attemptReconcile>[0],
): Promise<boolean> {
  const saves = profileSaveGeneration(options.communities);
  // The trigger read stays off the chain, so a time zone update never waits
  // for a background read.
  let events: readonly EventData[];
  try {
    events = await options.read;
  } catch {
    return false;
  }
  if (options.signal?.aborted) return false;
  return chained(`${options.community}\n${options.viewer}`, () =>
    attemptReconcile(options, events, saves),
  );
}

async function attemptReconcile(
  {
    community,
    viewer,
    communities,
    inspect,
    publish,
    signal,
    zone,
    verified = () => undefined,
  }: {
    community: string;
    viewer: string;
    /** The app's communities, whose profile saves this write stands aside for. */
    communities: Communities;
    /** The read of the viewer's profile that triggers the run. */
    read: Promise<readonly EventData[]>;
    /** A strong read of the viewer's profile, as `inspectProfile` returns. */
    inspect(): Promise<ProfileRead>;
    publish(
      profile: PersonalProfile,
      existing: Record<string, unknown>,
      handle?: string,
      after?: number,
      protect?: boolean,
    ): Promise<void>;
    signal?: AbortSignal;
    /** This device's zone, from `deviceTimeZone()`. */
    zone: string | undefined;
    /** The viewer's verified names, only while their verified profile is
     * checked under the community's current authority. */
    verified?: () => VerifiedNames | undefined;
  },
  events: readonly EventData[],
  saves: ReturnType<typeof profileSaveGeneration>,
): Promise<boolean> {
  // A run queued behind another may already be unwanted.
  if (signal?.aborted) return false;
  const key = `${community}\n${viewer}`;
  const pairs = settledPairs();
  let latest: EventData | undefined;
  for (const event of events)
    if (event.kind === 0 && event.pubkey === viewer)
      latest = newer(latest, event);
  const sharing = !pairs.has(key);
  // Without a profile or a zone, settle only for this launch.
  if (!latest || !zone) pairs.add(key);
  const head = latest;
  if (!head) return false;
  const deviceZone = sharing ? zone : undefined;
  const wanted = (current: ProfileRead) => {
    const next = plan(
      current,
      deviceZone,
      verified(),
      (names) => !renamed.has(key) && !refused.has(refusal(names)),
    );
    return { ...next, sync: !!next.synced && next.keeps };
  };
  const refusal = (names: VerifiedNames) =>
    `${head.id}\n${names.username}\n${verifiedProfileName(names)}`;
  // The zone is settled on this device once kind:0 has a `tz` key, an
  // opt-out included, or once it is shared. A profile without one that the
  // writer cannot keep yet stays unsettled, so a later name sync can share it.
  const settle = (read: ProfileRead) => {
    if (!deviceZone || !("tz" in read.existing)) return;
    pairs.add(key);
    storeSettled();
  };
  let first: ReturnType<typeof wanted>;
  try {
    const read = profileFromEvent(head);
    settle(read);
    first = wanted(read);
  } catch {
    return false;
  }
  if (!first.sync && !first.tz) return false;
  let current: ProfileRead;
  try {
    current = await inspect();
  } catch {
    return false;
  }
  if (signal?.aborted || profileSavedSince(communities, saves)) return false;
  settle(current);
  const next = wanted(current);
  if (!next.sync && !next.tz) return false;
  const synced = next.sync ? next.synced : undefined;
  try {
    const write = publish(
      synced
        ? { ...current.profile, name: verifiedProfileName(synced) }
        : current.profile,
      next.tz ? withDeviceTimeZone(current.existing, zone) : current.existing,
      synced ? synced.username : keptHandle(current.existing),
      current.signedAt,
      // A synced name is this community's binding: keep it here, as any
      // later write keeps a protected head protected.
      !!synced || current.protected === true,
    );
    trackBackgroundProfileWrite(communities, write);
    await write;
    // An accepted duplicate may be a write that lost: settle only what landed.
    const landed = await inspect();
    if (synced && !carriesVerifiedName(landed.existing, synced)) return false;
    if (next.tz && landed.existing.tz !== zone) return false;
    if (synced) renamed.add(key);
    if (next.tz) {
      pairs.add(key);
      storeSettled();
    }
    return true;
  } catch (error) {
    // Unpublished: a zone is left for the next trigger. A name the writer
    // refused waits for the next session or a changed profile; one that
    // failed in transit is tried again.
    if (synced && error instanceof RefusalError) refused.add(refusal(synced));
    return false;
  }
}

/** Replaces the profile's saved zone with `zone` because its owner asked: a
 * strong read supplies what is published, and a second confirms it. A profile
 * that shares no zone, or already shares `zone`, is left alone. It runs on
 * the same chain as `reconcileProfile` for the pair, so neither overwrites
 * the other. Resolves whether it published. Throws when the zone was not
 * saved: the writer would change another field, or a profile save is
 * running. */
export function updateTimeZone(
  options: Parameters<typeof attemptUpdate>[0],
): Promise<boolean> {
  if (!profileTimeZone(options.zone))
    return Promise.reject(new Error("Not a time zone"));
  return chained(`${options.community}\n${options.viewer}`, () =>
    attemptUpdate(options),
  );
}

async function attemptUpdate({
  communities,
  zone,
  inspect,
  publish,
}: {
  community: string;
  viewer: string;
  communities: Communities;
  zone: string;
  inspect(): Promise<ProfileRead>;
  publish(
    profile: PersonalProfile,
    existing: Record<string, unknown>,
    handle?: string,
    after?: number,
    protect?: boolean,
  ): Promise<void>;
}): Promise<boolean> {
  // A background write already handed to the writer would land after this.
  await backgroundProfileWrites(communities);
  const saves = profileSaveGeneration(communities);
  const current = await inspect();
  const saved = profileTimeZone(current.existing.tz);
  if (!saved || sameTimeZone(saved, zone)) return false;
  if (!preserved(current) || profileSavedSince(communities, saves))
    throw new Error("The profile cannot be updated from here");
  const write = publish(
    current.profile,
    { ...current.existing, tz: zone },
    keptHandle(current.existing),
    current.signedAt,
    current.protected === true,
  );
  trackBackgroundProfileWrite(communities, write);
  await write;
  if ((await inspect()).existing.tz !== zone)
    throw new Error("The time zone change is not current");
  return true;
}

const answerEvent = "buzz-time-zone-change-answered";
const answerPrefix = "buzz-time-zone-change-answered.v1:";
const answerKey = (scope: string) => `${answerPrefix}${scope}`;
// Answers this window could not save; they hold until it closes.
const unsavedAnswers = new Map<string, string>();

/** The device zone the profile's owner last answered the change prompt for. */
export function timeZoneAnswer(scope: string): string | undefined {
  try {
    return (
      unsavedAnswers.get(scope) ??
      localStorage.getItem(answerKey(scope)) ??
      undefined
    );
  } catch {
    return undefined;
  }
}

/** Remembers the answer for `zone`. Every window shares it. */
export function answerTimeZone(scope: string, zone: string) {
  unsavedAnswers.delete(scope);
  try {
    localStorage.setItem(answerKey(scope), zone);
  } catch {
    unsavedAnswers.set(scope, zone);
  }
  window.dispatchEvent(new Event(answerEvent));
}

/** Forgets the answer, as when the device moves on or the community is left.
 * Throws when storage refuses. */
export function forgetTimeZoneAnswer(scope: string) {
  unsavedAnswers.delete(scope);
  localStorage.removeItem(answerKey(scope));
  globalThis.window?.dispatchEvent(new Event(answerEvent));
}

/** Forgets every profile's answer on this device. Throws when storage
 * refuses. */
export function forgetTimeZoneAnswers() {
  unsavedAnswers.clear();
  for (const key of Object.keys(localStorage))
    if (key.startsWith(answerPrefix)) localStorage.removeItem(key);
  window.dispatchEvent(new Event(answerEvent));
}

export function subscribeTimeZoneAnswer(scope: string, listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== answerKey(scope) && event.key !== null) return;
    unsavedAnswers.delete(scope);
    listener();
  };
  window.addEventListener(answerEvent, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(answerEvent, listener);
    window.removeEventListener("storage", storage);
  };
}

/** Test seam: forget which communities were settled. */
export function resetSharedTimeZones() {
  settled = undefined;
  try {
    localStorage.removeItem(storageKey);
  } catch {}
  chains.clear();
  refused.clear();
  renamed.clear();
}

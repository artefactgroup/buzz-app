import type { ReadFilter } from "./events.ts";
import { ReadError } from "./errors.ts";

/** Admission owns starts, not retries or delivery semantics. An admitted write is
 * still sent once; a lost response is never permission to repeat it. */
export class ApiPaused extends ReadError {
  constructor(retryAfterMs: number) {
    super(
      "unavailable",
      `Relay requests paused; retry in ${Math.ceil(retryAfterMs / 1000)}s`,
      429,
      retryAfterMs,
    );
    this.name = "ApiPaused";
  }
}
export class ApiNotSent extends Error {}
export class ApiCapacity extends ApiNotSent {
  constructor() {
    super("Too many relay requests in progress");
    this.name = "ApiCapacity";
  }
}
export type ApiFailure = Readonly<{
  error: string;
  code?: string;
  /** The relay's id for this failure (`/buzz/v1` errors), for support. */
  requestId?: string;
  quota?: "api";
  paused?: true;
  retryAfterMs?: number;
  sent?: false;
  /** A relay-shaped 401/403. An edge or proxy page (for example a VPN still
   * reconnecting) has the same status but is not the relay's answer. */
  denied?: true;
  /** The relay refused this account at its front door, for every request in
   * the community, not one item: its sign-in ended or it has no access. */
  admission?: CommunityRefusal;
}>;
export type CommunityRefusal = "sign-in" | "access";
/** The development broker's mark on a response whose relay request the
 * community refused (`relay-broker.mjs`). */
export const BROKER_REFUSAL_HEADER = "x-buzz-refusal";
/** The relay's exact NIP-FI denial bodies (buzz-auth `nip_fi/denial.rs`): plain
 * text with one trailing LF, decided before any route. Exact bytes and status
 * only; any other text, such as an edge proxy's page, stays untrusted. Each maps
 * to its Nostr wording so logs and the broker's JSON carry the same reason.
 * `authorization unavailable` (503) is an outage and stays one. */
const COMMUNITY_REFUSALS: ReadonlyMap<
  string,
  { status: number; error: string; admission: CommunityRefusal }
> = new Map([
  [
    "authentication required\n",
    {
      status: 401,
      error: "auth-required: authentication required",
      admission: "sign-in",
    },
  ],
  [
    "evidence rejected\n",
    {
      status: 403,
      error: "restricted: evidence rejected",
      admission: "sign-in",
    },
  ],
  [
    "authorization denied\n",
    {
      status: 403,
      error: "restricted: authorization denied",
      admission: "access",
    },
  ],
]);
/** A community without NIP-FI refuses a key it doesn't admit with JSON, before
 * any route (buzz-relay `api/mod.rs` `admit_member`): one that isn't a member,
 * or one it banned. Its media routes refuse both with their own spelling
 * (buzz-relay `api/media.rs` `membership_denial`). Exact status and `error`
 * only, keyed by that `error`. */
const MEMBERSHIP_REFUSALS: ReadonlyMap<
  string,
  { status: number; error: string; admission: CommunityRefusal }
> = new Map([
  [
    "relay_membership_required",
    {
      status: 403,
      error: "restricted: not a relay member",
      admission: "access",
    },
  ],
  [
    "relay membership required",
    {
      status: 403,
      error: "restricted: not a relay member",
      admission: "access",
    },
  ],
  [
    "blocked: you are banned from this community",
    {
      status: 403,
      error: "blocked: you are banned from this community",
      admission: "access",
    },
  ],
]);
const REFUSALS = [
  ...COMMUNITY_REFUSALS.values(),
  ...MEMBERSHIP_REFUSALS.values(),
];
/** The refusal a read's error reports, when it was the relay's community-wide
 * one (its `ApiFailure.error`): a refusal met while connecting. */
export function refusalOfError(error: unknown): CommunityRefusal | undefined {
  const text = error instanceof Error ? error.message : String(error);
  return REFUSALS.find((refusal) => refusal.error === text)?.admission;
}
/** Native classifies the same bodies in `relay.rs` (`community_refusal`). */
function communityRefusal(
  status: number,
  text: string,
): ApiFailure | undefined {
  const refusal = COMMUNITY_REFUSALS.get(text);
  if (!refusal || refusal.status !== status) return undefined;
  return { error: refusal.error, denied: true, admission: refusal.admission };
}
const MAX_ERROR_BYTES = 4096;
const MAX_PAUSE_MS = 86401000;
const AUTHORIZATION_UNAVAILABLE = "authorization unavailable\n";
const SHARED_ADMISSION_UNAVAILABLE =
  "rate-limited: shared admission unavailable";

function retryAfterMs(headers: Headers): number | undefined {
  const value = headers.get("retry-after");
  if (!value) return;
  if (/^[0-9]+$/.test(value))
    return Math.min(Number(value) * 1000, MAX_PAUSE_MS);
  if (
    !/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      value,
    )
  )
    return;
  const date = Date.parse(value);
  if (Number.isFinite(date))
    return Math.min(Math.max(0, date - Date.now()), MAX_PAUSE_MS);
}
export const LEGACY_ARTIFACT_VIEW_ERROR =
  'artifact must be "current", "history" or "head"';
export const RELAY_FILTER_REFUSAL = "invalid filters";
/** Only a correlated relay quota reason becomes a shared API cooldown. Local
 * broker concurrency 429 and arbitrary response text must not impersonate it. */
export function apiFailure(status: number, value: unknown): ApiFailure {
  const body =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const reason = typeof body.error === "string" ? body.error : "";
  if (status === 400 && reason === LEGACY_ARTIFACT_VIEW_ERROR)
    return { error: reason };
  // Keep a fixed reason through broker normalization. Relay details can echo
  // filter values, so do not forward them to callers.
  if (
    status === 400 &&
    (reason === RELAY_FILTER_REFUSAL ||
      reason.startsWith("invalid filters: ") ||
      reason === "too many explicit channels" ||
      reason === "mixed search and non-search filters not supported")
  )
    return { error: RELAY_FILTER_REFUSAL };
  if (status === 429 && /^rate-limited: quota exceeded(?:;|$)/.test(reason)) {
    const hint = /^rate-limited: quota exceeded; retry in (\d+)s$/.exec(reason);
    const seconds = hint ? Number(hint[1]) : 60;
    // Unsupported/missing hints fail closed rather than draining the known-busy lane.
    const bounded =
      Number.isSafeInteger(seconds) && seconds <= 86400 ? seconds : 86400;
    return {
      error: `rate-limited: quota exceeded; retry in ${bounded}s`,
      quota: "api",
      retryAfterMs: (bounded + 1) * 1000,
    };
  }
  if (
    status === 429 &&
    body.paused === true &&
    body.sent === false &&
    typeof body.retryAfterMs === "number" &&
    Number.isFinite(body.retryAfterMs) &&
    body.retryAfterMs >= 0 &&
    body.retryAfterMs <= MAX_PAUSE_MS
  )
    return {
      error: new ApiPaused(body.retryAfterMs).message,
      paused: true,
      sent: false,
      retryAfterMs: body.retryAfterMs,
    };
  // Never forward arbitrary upstream response text into the browser. These local
  // broker messages are useful; all other bodies get a bounded status summary.
  const known = ["Live stream capacity reached", "Relay unreachable"];
  // A community's own membership refusal, or one the broker already classified
  // and forwarded as JSON.
  const member = MEMBERSHIP_REFUSALS.get(reason);
  const forwarded =
    member?.status === status
      ? member
      : REFUSALS.find(
          (refusal) =>
            refusal.status === status &&
            refusal.error === reason &&
            refusal.admission === body.admission,
        );
  if (forwarded)
    return {
      error: forwarded.error,
      denied: true,
      admission: forwarded.admission,
    };
  return {
    error: known.includes(reason) ? reason : `Relay request failed (${status})`,
    ...(body.sent === false ? { sent: false } : {}),
    ...((status === 401 || status === 403) && reason ? { denied: true } : {}),
  };
}
/** A route's own reading of a JSON error body it knows: an exact refusal to
 * keep, and for an API whose errors are structured, whether the relay denied
 * the request or rate-limited the lane. Undefined leaves the generic reading. */
export type FailureReason = (
  body: unknown,
  status: number,
  headers: Headers,
) =>
  | string
  | Pick<
      ApiFailure,
      "error" | "code" | "requestId" | "denied" | "quota" | "retryAfterMs"
    >
  | undefined;
/** Consumes one bounded error body. `reason` may keep an exact upstream refusal.
 * `sharedPauseMs` comes from raw relay evidence and stays with the host lane. */
export async function readApiFailure(
  response: Response,
  reason?: FailureReason,
): Promise<ApiFailure & { sharedPauseMs?: number }> {
  if (!response.body) return apiFailure(response.status, undefined);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "",
    bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BYTES)
        return apiFailure(response.status, undefined);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      if (response.status === 503 && text === AUTHORIZATION_UNAVAILABLE) {
        const sharedPauseMs = retryAfterMs(response.headers);
        if (sharedPauseMs !== undefined)
          return { ...apiFailure(response.status, undefined), sharedPauseMs };
      }
      return (
        communityRefusal(response.status, text) ??
        apiFailure(response.status, undefined)
      );
    }
    const failure = apiFailure(response.status, body);
    // Migration-budget refusals reuse this reason and carry `sent: false`.
    // History shedding can return a generic database error on one query.
    const sharedPauseMs =
      response.status === 503 &&
      failure.sent !== false &&
      (body as { error?: unknown } | null)?.error ===
        SHARED_ADMISSION_UNAVAILABLE
        ? retryAfterMs(response.headers)
        : undefined;
    const allowed = failure.quota
      ? undefined
      : reason?.(body, response.status, response.headers);
    return {
      ...failure,
      ...(typeof allowed === "string" ? { error: allowed } : allowed),
      ...(sharedPauseMs !== undefined ? { sharedPauseMs } : {}),
    };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** What a prepared request is. Reads are never refused here: the reader bounds
 * its own jobs, and a refused read would only fail something a person waits on.
 * Artifact publications may hold all but a few write slots, so a burst of task
 * writes always leaves a message room. */
export type ApiWork = "request" | "read" | "artifact";
/** One host/principal API lane. It sends every request at once: the relay's
 * own gates and quotas bound load, and the reader orders reads. The lane
 * shares the relay's quota cooldowns and bounds outstanding signing work. */
export function createApiAdmission() {
  const preparingLimit = 128;
  const artifactPreparingLimit = 120;
  let pausedUntil = 0,
    active = 0,
    preparing = 0,
    preparingWrites = 0,
    preparingArtifacts = 0,
    presenceBusy = false,
    presenceNext = 0;
  const pauseError = () =>
    new ApiPaused(Math.max(0, pausedUntil - performance.now()));
  return {
    /** Lossy snapshot lease, paced apart from ordinary requests. */
    tryPresence() {
      if (
        presenceBusy ||
        performance.now() < Math.max(pausedUntil, presenceNext)
      )
        return;
      presenceBusy = true;
      presenceNext = performance.now() + 5000;
      return () => {
        presenceBusy = false;
      };
    },
    presenceIdle: () => !presenceBusy && performance.now() >= presenceNext,
    /** Retain ownership across asynchronous auth and its final dispatch. A
     * cancelled unabortable write keeps its slot until it settles: repeatedly
     * cancelling must not admit an unbounded number of outstanding writes. */
    async prepare<T>(
      work: () => Promise<T>,
      kind: ApiWork = "request",
    ): Promise<T> {
      if (performance.now() < pausedUntil) throw pauseError();
      const write = kind !== "read";
      const artifact = kind === "artifact";
      if (
        (write && preparingWrites >= preparingLimit) ||
        (artifact && preparingArtifacts >= artifactPreparingLimit)
      )
        throw new ApiCapacity();
      preparing++;
      if (write) preparingWrites++;
      if (artifact) preparingArtifacts++;
      try {
        return await work();
      } finally {
        preparing--;
        if (write) preparingWrites--;
        if (artifact) preparingArtifacts--;
      }
    },
    idle: () => !active && !preparing && performance.now() >= pausedUntil,
    pause(milliseconds: number) {
      if (!Number.isFinite(milliseconds) || milliseconds < 0)
        throw new Error("Invalid API pause");
      pausedUntil = Math.max(
        pausedUntil,
        performance.now() + Math.min(milliseconds, MAX_PAUSE_MS),
      );
    },
    async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      signal?.throwIfAborted();
      if (performance.now() < pausedUntil) throw pauseError();
      active++;
      try {
        return await work();
      } finally {
        active--;
      }
    },
  };
}

/** Wrap the actual fetch boundary in both hosts. No transparent request retry.
 * Normalize bounded error evidence while preserving the original status/headers. */
export async function admittedApiRequest(
  lane: ReturnType<typeof createApiAdmission>,
  request: () => Promise<Response>,
  signal?: AbortSignal,
  reason?: FailureReason,
  migrationWrite = false,
): Promise<Response> {
  return lane.run(async () => {
    const response = await request();
    if (response.ok) return response;
    const { sharedPauseMs, ...failure } = await readApiFailure(
      response,
      reason,
    );
    if (sharedPauseMs !== undefined) lane.pause(sharedPauseMs);
    // The relay adds Retry-After to the migration budget's refusals. The
    // shared API quota response has no such header, even for a tagged write.
    if (
      failure.quota === "api" &&
      failure.retryAfterMs !== undefined &&
      !(migrationWrite && response.headers.has("retry-after"))
    )
      lane.pause(failure.retryAfterMs);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    // A 401/403 page that is not the relay's own answer (an edge proxy
    // while a VPN reconnects) is a gateway failure, not a denial.
    const status =
      (response.status === 401 || response.status === 403) && !failure.denied
        ? 502
        : response.status;
    return Response.json(failure, { status, headers });
  }, signal);
}

/** The optional lane accepts only this bounded presence shape, never a priority hint. */
export function presenceFilter(raw: unknown): raw is ReadFilter[] {
  if (!Array.isArray(raw) || raw.length !== 1) return false;
  const filter = raw[0];
  return (
    !!filter &&
    Object.keys(filter).sort().join(",") === "authors,kinds,limit" &&
    Array.isArray(filter.kinds) &&
    filter.kinds.length === 1 &&
    filter.kinds[0] === 20001 &&
    Array.isArray(filter.authors) &&
    filter.authors.length > 0 &&
    filter.authors.length <= 256 &&
    filter.limit === filter.authors.length &&
    new Set(filter.authors).size === filter.authors.length &&
    filter.authors.every(
      (key: unknown) => typeof key === "string" && /^[0-9a-f]{64}$/.test(key),
    )
  );
}
export async function presenceText(response: Response): Promise<string> {
  if (!response.body) throw new Error("Presence body missing");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0,
    text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > 1024 * 1024)
        throw new Error("Presence response exceeds capacity");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export type ReadErrorKind =
  | "cancelled"
  | "denied"
  | "unavailable"
  | "invalid-request"
  | "invalid-response";
export class ReadError extends Error {
  constructor(
    readonly kind: ReadErrorKind,
    message: string,
    readonly status?: number,
    /** Host API admission delay, not proof of history completeness or denial. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ReadError";
  }
}
/** A request the relay or a validator refused as written: sending it again
 * unchanged fails the same way. */
export class RefusalError extends Error {
  override name = "RefusalError";
}
/** HTTP statuses where the same request can succeed later unchanged. */
export function transientStatus(status: number) {
  return status === 408 || status === 429 || status >= 500;
}
/** An HTTP status that refuses the request itself, so sending it again
 * cannot succeed. Anything else (auth, rate limits, outages) may pass later. */
export function refusalStatus(status: number) {
  return status === 400 || status === 413 || status === 422;
}
export function httpReadError(status: number) {
  return new ReadError(
    status === 401 || status === 403 ? "denied" : "unavailable",
    `Relay read failed (${status})`,
    status,
  );
}
/** Shared taxonomy for broker, signed transport and query lifecycle. The exact
 * legacy fixture phrase is accepted during migration, not arbitrary status text. */
export function readErrorKind(error: unknown): ReadErrorKind {
  if (error instanceof ReadError) return error.kind;
  if (error instanceof Error && error.name === "AbortError") return "cancelled";
  if (
    error instanceof Error &&
    /^Relay read failed \((401|403)\)$/.test(error.message)
  )
    return "denied";
  return "unavailable";
}
/** Native IPC rejects with plain strings, so its transport failures are known
 * by message (src-tauri/src/relay.rs `send` and `read_response`), plus the
 * NIP-11 discovery read that every native connection starts with. */
const NATIVE_TRANSIENT = new Set([
  "Relay request could not be confirmed",
  "Relay response was interrupted",
  "Community discovery failed",
  "Saved sign-in could not be confirmed",
  "network-unavailable",
  "network-timeout",
]);
/** The shapes V8, JavaScriptCore and SpiderMonkey give the TypeError they
 * throw for a bad value in our own code: `x is not a function`, `undefined is
 * not an object`, `Cannot read properties of undefined`, `x is undefined`.
 * fetch's network TypeError ("Failed to fetch", "Load failed", "NetworkError
 * when attempting to fetch resource.") and WebKit's NSURLError text ("The
 * network connection was lost.") never take them. */
const CODE_TYPE_ERROR =
  /\bis not (?:a function|a constructor|an object|iterable|defined)\b|\bis (?:undefined|null)\b|^Cannot (?:read|set|destructure|convert|access|assign|create|use)\b|^can't (?:access|assign|convert|define|redefine|delete)\b|^Illegal invocation\b|^Assignment to constant\b/;

/** A TypeError that fetch would not raise: a bug in this code, or an engine
 * missing an API it uses. Engines word network failures too many ways to
 * list, so an unknown TypeError stays a network failure. */
function isCodeTypeError(error: unknown): boolean {
  return error instanceof TypeError && CODE_TYPE_ERROR.test(error.message);
}

/** True when trying the same read again can succeed without anyone acting:
 * the relay or network was unavailable, slow, or the read was cancelled. A
 * denial, an invalid response or a deterministic local check is not. */
export function isTransientFailure(error: unknown): boolean {
  if (error instanceof ReadError)
    return error.kind === "unavailable" || error.kind === "cancelled";
  if (typeof error === "string") return NATIVE_TRANSIENT.has(error);
  // fetch rejects with TypeError when the network is unreachable.
  if (
    (error instanceof TypeError && !isCodeTypeError(error)) ||
    (error instanceof Error &&
      (error.name === "AbortError" ||
        error.name === "TimeoutError" ||
        NATIVE_TRANSIENT.has(error.message)))
  )
    return true;
  // A wrapper that only adds context (Preference decode: …) keeps its cause.
  return error instanceof Error && error.cause !== undefined
    ? isTransientFailure(error.cause)
    : false;
}

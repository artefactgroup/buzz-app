// The dev broker's side of the relay's `/buzz/v1` read state: which requests
// it will sign, and the byte budgets it reads them under. The list-read query
// rules match native `activity_read` (src-tauri/src/relay.rs); both hosts
// check a write body with `intentBody`.
import { intentBody } from "../src/features/relay/activity-api.ts";

/** Room for 100 intents with ids and targets, far below what a page needs. */
export const ACTIVITY_REQUEST_BYTES = 64 * 1024;
/** Native `relay_http` refuses responses past the same size (`MAX_RESPONSE`). */
export const ACTIVITY_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Whole-upload deadline, so a trickled body cannot hold the route open. */
export const ACTIVITY_UPLOAD_MS = 10_000;

/** Each list-read parameter the app sends, as native `activity_param` bounds it. */
const ACTIVITY_PARAMS = {
  limit: (value) => /^[0-9]{1,3}$/.test(value) && +value >= 1 && +value <= 500,
  before: (value) => /^[A-Za-z0-9_-]{1,512}$/.test(value),
  since: (value) => /^[0-9.]{1,64}$/.test(value),
};
/** One `name=value` pair's name when the name is known, not yet seen, and
 * its value is within bounds; undefined otherwise. */
function activityParam(pair, seen) {
  const [name, value, extra] = pair.split("=");
  if (!Object.hasOwn(ACTIVITY_PARAMS, name) || seen.has(name)) return;
  if (value === undefined || extra !== undefined) return;
  return ACTIVITY_PARAMS[name](value) ? name : undefined;
}

/** The one list read the app makes, checked on the raw query exactly as
 * native does: a page (`limit` and `before`, either optional) or a `since`
 * read.
 * No percent-encoding, empty pair or repeated name gets through. */
export function activityReadPath(search) {
  const pairs = search.startsWith("?") ? search.slice(1).split("&") : [];
  const seen = new Set();
  for (const pair of pairs) {
    const name = activityParam(pair, seen);
    if (!name) return;
    seen.add(name);
  }
  const sinceAlone = !seen.has("since") || seen.size === 1;
  if (!seen.size || !sinceAlone) return;
  return `/buzz/v1/me/activity${search}`;
}

/** The body to sign for `POST /me/read-state` (`intentBody`), as text.
 * Undefined for anything else. */
export function activityIntentBody(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  const body = intentBody(parsed);
  return body && JSON.stringify(body);
}

/** The request body as text, or null once it passes the byte budget. A body
 * still arriving at the deadline destroys the request. */
export async function readActivityRequest(req) {
  const deadline = setTimeout(() => req.destroy(), ACTIVITY_UPLOAD_MS);
  deadline.unref();
  try {
    const chunks = [];
    let bytes = 0;
    for await (const part of req) {
      bytes += part.byteLength;
      if (bytes > ACTIVITY_REQUEST_BYTES) return null;
      chunks.push(part);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    clearTimeout(deadline);
  }
}

/** A relay response past the budget; other read failures keep their own cause. */
export class ActivityResponseTooLarge extends Error {
  constructor() {
    super("Relay read state response is too large");
  }
}

/** The relay's response body as text, refusing one past the native limit. */
export async function readActivityResponse(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > ACTIVITY_RESPONSE_BYTES) throw new ActivityResponseTooLarge();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

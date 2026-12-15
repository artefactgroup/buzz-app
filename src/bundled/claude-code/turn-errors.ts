// What a failed Claude turn's report says when the failure is about
// credentials: which of Claude's errors those are, and how the person
// recovers, in Markdown. None of this lives in `auth.tsx`: every way of
// authenticating gets the same recognition, and says only how its
// credentials are recovered (`ClaudeTurnRecovery`). Security reviews'
// failures are not turns' and stay with `ClaudeAuth.explain`.
import { withProviderWords } from "../../features/agents/failure-words";

/** What Claude's error says went wrong with its credentials, if anything. */
export type ClaudeTurnErrorKind =
  | "oauth-session-expired"
  | "oauth-token-expired"
  | "auth-rejected"
  | "sign-in-required"
  | "unknown";

/** How Claude's credentials are recovered, as last known:
 * `interactive` signs in again in setup; `own-setup` is the person's own
 * Claude setup, fixed with the Claude CLI, beside a saved API key or not;
 * `api-key` is a key added or replaced in setup. */
export type ClaudeTurnRecovery =
  | Readonly<{ mode: "interactive" }>
  | Readonly<{ mode: "own-setup"; savedKey: boolean }>
  | Readonly<{ mode: "api-key" }>;

export type ClaudeTurnErrorContext = Readonly<{
  /** Where credentials are managed: a `buzz://settings` link. */
  settings: string;
  recovery: ClaudeTurnRecovery;
  /** Whether the error is Buzz's own refusal to start Claude, which the
   * authentication method words, rather than anything Claude said. */
  refusedByBuzz: (raw: string) => boolean;
}>;

/** A sign-in that ran out and that Claude could not renew by itself. */
const SESSION_EXPIRED = /OAuth session expired\b[^\n]*could not be refreshed/i;
/** Claude's own token ran out. Only as Claude's statement: opening the error
 * or a line of it, or as the message Anthropic refused it with. Mid-sentence
 * it is someone else's token, such as an MCP server's. */
const TOKEN_EXPIRED = /(?:^|["\n])\s*OAuth token has expired\b/i;
/** Anthropic refused the credentials; turns end with "Invalid API key · Fix
 * external API key". */
export const REJECTED =
  /authentication_error|invalid x-api-key|invalid api key/i;
/** Claude has nothing to authenticate with: it says so, or says to run
 * `/login`. Not "not logged into" or "not logged in to" something else, and
 * not `/login` as a path or part of a URL. */
const SIGNED_OUT = /\bnot logged in\b(?!\s+to\b)|\brun\s+\/login(?![\w/])/i;

/** Which credential failure Claude's error reports. The most specific wins:
 * Anthropic refuses an expired session or token as a failure to
 * authenticate, in the words a refused key gets, and no key replaces
 * either. Anything else is unknown, however much it mentions OAuth or
 * expiry. */
export function classifyClaudeTurnError(raw: string): ClaudeTurnErrorKind {
  if (SESSION_EXPIRED.test(raw)) return "oauth-session-expired";
  if (TOKEN_EXPIRED.test(raw)) return "oauth-token-expired";
  if (REJECTED.test(raw)) return "auth-rejected";
  if (SIGNED_OUT.test(raw)) return "sign-in-required";
  return "unknown";
}

/** The explanation, and whether the error it explains is Claude's words. */
function explained(
  raw: string,
  { settings, recovery, refusedByBuzz }: ClaudeTurnErrorContext,
): Readonly<{ text: string; said: boolean }> | undefined {
  const link = `[Settings](${settings})`;
  if (refusedByBuzz(raw))
    return {
      text:
        recovery.mode === "interactive"
          ? `Claude Code is signed out. Head to ${link} to sign in.`
          : `Claude is missing an API key. Head to ${link} to add one.`,
      said: false,
    };
  const kind = classifyClaudeTurnError(raw);
  if (kind === "unknown") return undefined;
  const expired = kind === "oauth-session-expired";
  let text: string;
  if (recovery.mode === "interactive")
    text = expired
      ? `Claude Code's sign-in on this computer expired. Head to ${link} to sign in again.`
      : kind === "auth-rejected"
        ? `Claude Code could not authenticate. Head to ${link} to sign in again.`
        : `Claude Code is signed out. Head to ${link} to sign in.`;
  // An expired session is never the key's, so no key is offered for it; the
  // link is to review the setup, not a promise of signing in there.
  else if (expired)
    text = `Claude's connection on this computer expired. Use the Claude CLI to make sure your connection is working; Buzz offers to resume requests you sent once it does. Open ${link} to review your Claude setup.`;
  // Claude's words don't say which credential failed, except an expired
  // token, which is never the key's. Beside the person's own setup, a saved
  // key is still what protected launches use.
  else if (recovery.mode === "own-setup")
    text =
      recovery.savedKey && kind !== "oauth-token-expired"
        ? `Claude could not authenticate. Protected agents use the API key in ${link}: replace it there if it was revoked or ran out of credit. Other agents use your own Claude setup: fix it with the Claude CLI. Buzz offers to resume requests you sent once it works again.`
        : "Claude could not authenticate with your own Claude setup. Fix it with the Claude CLI; Buzz offers to resume requests you sent once it works again.";
  else
    text =
      kind === "auth-rejected"
        ? `Anthropic rejected Claude's API key. It may have been revoked or run out of credit. Head to ${link} to replace it.`
        : `Claude could not authenticate. Open ${link} to check its API key, or use the Claude CLI to set up your own connection. Buzz offers to resume requests you sent once it works again.`;
  return { text, said: true };
}

/** A failed turn's error as the person can act on it, in Markdown, without
 * Claude's words; undefined for an error that isn't about credentials. Only
 * reads what it is given: it checks, signs in and restarts nothing. */
export function explainClaudeTurnError(
  raw: string,
  context: ClaudeTurnErrorContext,
) {
  return explained(raw, context)?.text;
}

/** A failed turn's error as its report in the conversation says it: the
 * explanation, then Claude's words quoted once; Buzz's own refusal unquoted,
 * since Claude said nothing; and any other error exactly as it came. */
export function formatClaudeTurnError(
  raw: string,
  context: ClaudeTurnErrorContext,
) {
  const found = explained(raw, context);
  if (!found) return raw;
  return found.said ? withProviderWords(found.text, "Claude", raw) : found.text;
}

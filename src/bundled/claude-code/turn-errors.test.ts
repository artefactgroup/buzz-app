import { expect, it } from "vitest";
import {
  type ClaudeTurnErrorContext,
  type ClaudeTurnRecovery,
  classifyClaudeTurnError,
  explainClaudeTurnError,
  formatClaudeTurnError,
} from "./turn-errors";

/** As a turn fails once a sign-in ran out, though setup still finds it. */
const EXPIRED =
  "Failed to authenticate: OAuth session expired and could not be refreshed";
const settings = "buzz://settings?section=agents";
/** Buzz's own refusal, as an authentication method words it. */
const REFUSED = "Claude can't start without credentials.";
const context = (recovery: ClaudeTurnRecovery): ClaudeTurnErrorContext => ({
  settings,
  recovery,
  refusedByBuzz: (raw) => raw.includes(REFUSED),
});
const INTERACTIVE = context({ mode: "interactive" });
/** An expired token as Anthropic refuses it: a failure to authenticate, in
 * the words a refused key gets, though no key is involved. */
const TOKEN_EXPIRED = `API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}} · Please run /login`;

it.each([
  [EXPIRED, "oauth-session-expired"],
  // An expired session is also a failure to authenticate: expiry wins.
  [
    `API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth session expired and could not be refreshed"}}`,
    "oauth-session-expired",
  ],
  ["Invalid API key · Fix external API key", "auth-rejected"],
  [
    `API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`,
    "auth-rejected",
  ],
  // Claude suggests `/login` for a refused key too: the refusal wins.
  ["Invalid API key · Please run /login", "auth-rejected"],
  ["Not logged in · Please run /login", "sign-in-required"],
  ["OAuth token has expired. Please run /login", "oauth-token-expired"],
  ["OAuth token has expired", "oauth-token-expired"],
  // An expired token is refused as a key is: the expiry wins.
  [TOKEN_EXPIRED, "oauth-token-expired"],
  ["Error: overloaded", "unknown"],
  ["OAuth session expired", "unknown"],
  // Someone else's sign-in or token, and `/login` as a path.
  ["MCP server example: OAuth token expired, reconnecting", "unknown"],
  ["MCP server example: OAuth token has expired", "unknown"],
  ["gh: You are not logged into any GitHub hosts", "unknown"],
  ["example-cli: not logged in to example.org", "unknown"],
  ["The request expired and could not be retried", "unknown"],
  ["fetch failed: https://example.org/login returned 503", "unknown"],
  ["POST /login returned 503", "unknown"],
  ["open /login/config.json", "unknown"],
] as const)("reads %j as %s", (raw, kind) => {
  expect(classifyClaudeTurnError(raw)).toBe(kind);
});

it("sends an interactive sign-in to Settings to sign in again, never to a key", () => {
  const explanations = [
    explainClaudeTurnError(EXPIRED, INTERACTIVE),
    explainClaudeTurnError("Invalid API key · Please run /login", INTERACTIVE),
    explainClaudeTurnError("Not logged in · Please run /login", INTERACTIVE),
    explainClaudeTurnError(TOKEN_EXPIRED, INTERACTIVE),
    explainClaudeTurnError(REFUSED, INTERACTIVE),
  ];
  for (const explanation of explanations) {
    expect(explanation).toContain(`[Settings](${settings}) to sign in`);
    expect(explanation).not.toMatch(/key|token|CLI/i);
  }
  expect(explainClaudeTurnError("Error: overloaded", INTERACTIVE)).toBe(
    undefined,
  );
});

it("never says a replaced API key fixes an expired token", () => {
  expect(
    explainClaudeTurnError(TOKEN_EXPIRED, context({ mode: "api-key" })),
  ).not.toMatch(/rejected|replace/i);
  // Beside the person's own setup a saved key runs protected agents only, and
  // a Claude started with a key sends no token.
  const besideKey = context({ mode: "own-setup", savedKey: true });
  for (const raw of ["OAuth token has expired", TOKEN_EXPIRED]) {
    const explanation = explainClaudeTurnError(raw, besideKey);
    expect(explanation).toContain("Claude CLI");
    expect(explanation).not.toMatch(/key|replace|Settings/i);
  }
});

it.each([
  { mode: "interactive" },
  { mode: "own-setup", savedKey: false },
  { mode: "own-setup", savedKey: true },
  { mode: "api-key" },
] as const)(
  "quotes Claude once, Buzz's own refusal never, and leaves other errors alone ($mode, $savedKey)",
  (recovery) => {
    const told = context(recovery);
    const report = formatClaudeTurnError(EXPIRED, told);
    expect(report).toBe(
      `${explainClaudeTurnError(EXPIRED, told)}\n\nClaude said:\n> ${EXPIRED}`,
    );
    expect(report.split(EXPIRED)).toHaveLength(2);
    expect(formatClaudeTurnError(REFUSED, told)).toBe(
      explainClaudeTurnError(REFUSED, told),
    );
    const other = "  Error: overloaded\n";
    expect(formatClaudeTurnError(other, told)).toBe(other);
  },
);

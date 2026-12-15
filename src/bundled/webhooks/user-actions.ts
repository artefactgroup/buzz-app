import { coversCommunity } from "../../features/federated-identity/community-hosts";
import type { SignInServer } from "./agent-keys";
import type { UserAction } from "./card-layout";
import { httpsOrigin } from "./gateway";
import { httpsUrl } from "./message-data";

export const USER_ACTIONS = "v3/actions";

export type ActionFailure = {
  message: string;
  connectionUrl?: string | undefined;
};

const unavailable: ActionFailure = {
  message: "Actions aren't available in this community.",
};
const signedOut: ActionFailure = {
  message: "Sign in to your community and try again.",
};
const unsupportedSession: ActionFailure = {
  message: "Actions aren't supported with this sign-in.",
};
const accountChanged: ActionFailure = {
  message: "Your account changed. Try again.",
};
const rejected: ActionFailure = { message: "The action failed. Try again." };
// What native answers when it refuses a call before sending anything.
const refusals: Readonly<Record<string, ActionFailure>> = {
  "Authenticated operation is not granted": unavailable,
  "Sign in to your community first": signedOut,
  "Federated session changed": accountChanged,
  "This operation does not support a device-bound session": unsupportedSession,
};
export const unconfirmed: ActionFailure = {
  message:
    "Couldn't confirm the action. Check the incident before trying again.",
};

export async function executeUserAction(
  identity: SignInServer,
  community: string,
  action: UserAction,
): Promise<ActionFailure | undefined> {
  const relay = httpsOrigin(community);
  const account = identity.forCommunity?.(relay);
  const before = account?.snapshot();
  const session = await account?.recheck?.()?.catch(() => null);
  if (session === null)
    return { message: "Couldn't check your sign-in. Try again." };
  const authority = session?.authority;
  // A community no sign-in server covers falls back to the build's own
  // server, whose account must not act for it.
  if (!authority || !coversCommunity(authority.communityHosts, relay))
    return unavailable;
  if (session.status !== "signed-in") return signedOut;
  if (session.deviceBound) return unsupportedSession;
  // Another account can replace this one before or after the recheck answers.
  // The request binds to the live session, so that must still be the one the
  // click was made under and the one just checked.
  if (
    (before?.status === "signed-in" && before.revision !== session.revision) ||
    account?.snapshot().revision !== session.revision
  )
    return accountChanged;
  let response: Awaited<ReturnType<SignInServer["request"]>>;
  try {
    response = await identity.request({
      path: `${authority.apiBasePath}${USER_ACTIONS}`,
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: action.id, payload: action.payload }),
      relay,
    });
  } catch (error) {
    if (error instanceof Error && Object.hasOwn(refusals, error.message))
      return refusals[error.message];
    throw error;
  }
  switch (response.status) {
    case 200:
      try {
        if (JSON.parse(response.body)?.action === action.id) return;
      } catch {}
      return unconfirmed;
    case 400:
    case 409:
    case 422:
    case 429:
      return rejected;
    case 401:
      return signedOut;
    case 403:
      try {
        const body = JSON.parse(response.body);
        if (body?.error === "provider_connection_required")
          return {
            message: "Connect your provider account and try again.",
            connectionUrl: httpsUrl(body.connectionUrl),
          };
      } catch {}
      return { message: "You don't have permission to run this action." };
    case 404:
    case 405:
    case 501:
      return unavailable;
    case 503:
      // A gateway also answers 503 when the action ran but its reply was lost.
      try {
        if (JSON.parse(response.body)?.error === "action_unavailable")
          return {
            message: "This action is currently unavailable. Try again later.",
          };
      } catch {}
      return unconfirmed;
    // Any other reply, such as a gateway's, can follow an applied action.
    default:
      return unconfirmed;
  }
}

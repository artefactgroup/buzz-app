import type { AgentProviderSnapshot } from "../../features/agents/service";
import type { LoginSnapshot } from "./session";

/** What the agents page shows for Builderlab while signed in as `state`. */
export function providerState(state: LoginSnapshot): AgentProviderSnapshot {
  if (state.status === "signed-in")
    return state.account?.canUseRemoteAgents
      ? { readiness: "ready" }
      : {
          readiness: "attention",
          attentionLabel: null,
          attentionDescription: "Unavailable for this account",
        };
  if (state.status === "pending")
    // Finding the community's sign-in server runs no session, so its dialog
    // can close. Any other pending state may be a sign-in that goes on to
    // open the browser, such as one restoring a saved sign-in first.
    return state.serverUnknown
      ? { readiness: "checking" }
      : { readiness: "checking", blocking: true };
  return { readiness: "attention", attentionLabel: "Log in to Builderlab" };
}

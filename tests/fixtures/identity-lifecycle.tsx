// Deterministic UI recording only: no real account, login, key, credential store or relay.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { mockIPC } from "@tauri-apps/api/mocks";
import { IdentityLifecycle } from "../../src/features/identity/IdentityLifecycle";
import type {
  FederatedIdentity,
  SessionSnapshot,
  SignInOptions,
} from "../../src/features/federated-identity/service";
import { Button } from "../../src/shared/design-system/ui/Button";
import "@fontsource-variable/inter/wght.css";
import "@fontsource/jetbrains-mono/400.css";
import "../../src/shared/styles/globals.css";
const owner = "ab".repeat(32);
const agent = "cd".repeat(32);
const agentName = new URLSearchParams(location.search).has("longAgentName")
  ? "Atlas — a locally managed research assistant for the example workspace with a deliberately long display name"
  : "Atlas";
const actionId = "00000000-0000-4000-8000-000000000001";
const cooling =
  new URLSearchParams(location.search).get("eligibility") === "cooldown";
let paired = !cooling;
let repaired = false;
let approved = false;
let purpose: string | undefined;
let finishLogin: ((complete: boolean) => void) | undefined;
let publishLogin: (() => void) | undefined;
let state: SessionSnapshot = {
  status: "signed-in",
  authority: {
    id: "example",
    identityOrigin: "https://identity.example",
    apiBasePath: "/api/",
    signIn: "on-demand",
    organization: null,
    communityHosts: ["relay.example"],
  },
  revision: "initial",
  email: "person@example.org",
  failure: null,
  expiresAt: null,
  expiring: false,
  cleanup: false,
};
const listeners = new Set<() => void>();
const publish = () => {
  for (const listener of listeners) listener();
};
const response = (body: object) => ({
  status: 200,
  headers: {},
  body: JSON.stringify(body),
});
const federated: FederatedIdentity = {
  apiAvailable: true,
  snapshot: () => state,
  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  async signIn(_options?: SignInOptions) {
    state = { ...state, renewing: true };
    publish();
    const completed = await new Promise<boolean>((resolve) => {
      finishLogin = resolve;
    });
    const installed = {
      ...state,
      renewing: false,
      ...(completed ? { revision: crypto.randomUUID() } : {}),
    };
    if (completed) {
      // Native can answer IPC before the final session event reaches the UI.
      publishLogin = () => {
        state = installed;
        publish();
      };
    } else {
      state = installed;
      publish();
    }
    return installed;
  },
  async cancelSignIn() {
    finishLogin?.(false);
    finishLogin = undefined;
  },
  async signInLink() {
    return null;
  },
  async signOut() {
    return state;
  },
  async request(input) {
    const route = input.path.split("/nostr-identities/")[1];
    const body = JSON.parse(input.body ?? "{}");
    if (route === "current")
      return response({
        identity: paired ? { pubkey_hex: owner } : null,
        capabilities: {
          can_repair_identity: true,
          can_permanently_retire_identity: true,
          can_reconsent_local_agents: true,
        },
        ...(repaired ? { latest_repair_id: actionId } : {}),
      });
    if (route === "unpair") {
      paired = false;
      return response({ state: "unpaired" });
    }
    if (route === "repair-eligibility")
      return cooling
        ? {
            status: 429,
            headers: { "Retry-After": "90" },
            body: JSON.stringify({ error: "identity_repair_cooldown" }),
          }
        : response({ state: "eligible", pubkey_hex: owner });
    if (route === "actions/start") {
      purpose = body.purpose;
      return response({
        action_id: actionId,
        state: "login_required",
        purpose,
        pubkey_hex: owner,
      });
    }
    if (route === "actions/status")
      return response({
        action_id: actionId,
        state: "verified",
        purpose,
        pubkey_hex: owner,
      });
    if (route === "challenge")
      return response({
        origin: "https://identity.example",
        challenge_id: actionId,
        nonce: "a".repeat(43),
        verification_code: "123456",
        expires_at: "2030-01-01T00:00:00Z",
        correlation_id: "example-request",
      });
    if (route === "verify") {
      paired = repaired = true;
      return response({ identity: { pubkey_hex: owner } });
    }
    if (route === "retire") {
      paired = false;
      return response({
        state: "completed",
        action_id: actionId,
        pubkey_hex: owner,
      });
    }
    if (route === "agent-consents")
      return response({
        state: "consented",
        pubkey_hex: owner,
        target_repair_id: actionId,
      });
    throw new Error("Unexpected fixture route");
  },
};
mockIPC((command) => {
  if (command === "identity_sign_builderlab_binding") return { pubkey: owner };
  if (command === "federated_identity_relink_candidates")
    return [{ pubkey: agent, name: agentName, stopped: !approved }];
  if (command === "federated_identity_relink_agents") {
    approved = true;
    return [{ pubkey: agent, outcome: "enrolled" }];
  }
  throw new Error("Unexpected fixture command");
});
function Fixture() {
  const [dark, setDark] = useState(false);
  return (
    <main className="min-h-screen bg-panel p-4 text-standard">
      <aside aria-label="Recording controls">
        <p>UI fixture only. No live login or account changes.</p>
        <Button
          onClick={() => {
            document.documentElement.dataset.colorMode = dark
              ? "light"
              : "dark";
            setDark(!dark);
          }}
        >
          Switch theme
        </Button>
        <Button
          onClick={() => {
            finishLogin?.(true);
            finishLogin = undefined;
          }}
        >
          Complete simulated login
        </Button>
        <Button
          onClick={() => {
            publishLogin?.();
            publishLogin = undefined;
          }}
        >
          Publish sign-in event
        </Button>
      </aside>
      <h1 className="text-heading">Identity</h1>
      <IdentityLifecycle federated={federated} viewer={owner} />
    </main>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);

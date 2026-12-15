// Controlled component state; no credentials, relay, or live account.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { IdentitySettings } from "../../src/app/IdentitySettings";
import { BuilderlabIdentityRow } from "../../src/bundled/builderlab/login/IdentityRow";
import type { BuilderlabSession } from "../../src/bundled/builderlab/session";
import type { Identity } from "../../src/features/identity/service";
import type { BackupStatus } from "../../src/features/identity/backup";
import type {
  FederatedIdentity,
  SessionSnapshot,
  SignInEnding,
} from "../../src/features/federated-identity/service";
import { Dialog } from "../../src/shared/design-system/ui/Dialog";
import { ToastProvider } from "../../src/shared/design-system/ui/Toast";
import { useKeyboardFocusVisibility } from "../../src/shared/design-system/useKeyboardFocusVisibility";
import "../../src/shared/styles/globals.css";
import "@fontsource-variable/inter/wght.css";

const accounts = new URLSearchParams(location.search).has("accounts");
// Ten synthetic sign-in events on the first server, oldest first.
const events: SignInEnding[] = new URLSearchParams(location.search).has(
  "events",
)
  ? (
      [
        ["expired", null],
        ["signed-out", null],
        ["not-confirmed", "network-timeout"],
        ["already-ended", null],
        ["ended-by-server", "reauthentication-required"],
        ["not-confirmed", "clock-unavailable"],
        ["unusable", "dpop-refused"],
        ["not-confirmed", "storage-busy"],
        ["expired", null],
        ["not-confirmed", "network-unavailable"],
      ] as const
    ).map(([reason, failure], day) => ({
      at: new Date(Date.UTC(2026, 10, 18 + day, 17, 30)).toISOString(),
      reason,
      failure,
    }))
  : [];
const viewer = "ab".repeat(32);
const status: BackupStatus = {
  seq: 1,
  pass: 1,
  builderlab: !accounts,
  status: "failed",
  kind: "unconfirmed",
  management: {
    pubkey: viewer,
    policy: "organization-managed",
    initialBackupConfirmed: false,
  },
};
const listeners = new Set<() => void>();
const forbidden = async () => {
  throw new Error(
    "Layout fixture cannot sign in, upload, export or remove keys",
  );
};
const identity = {
  backup: {
    snapshot: () => status,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ready: async () => status,
    refresh: async () => status,
    retry: forbidden,
  },
  exportKey: forbidden,
  signOut: forbidden,
  wipeRefusal: async () => "Removal is unavailable in this fixture",
} as unknown as Identity;
function session(
  id: string,
  organization: string | null,
  signedIn: boolean,
  endings: readonly SignInEnding[] = [],
): FederatedIdentity {
  const state: SessionSnapshot = {
    status: signedIn ? "signed-in" : "signed-out",
    authority: {
      id,
      identityOrigin: `https://${id}`,
      apiBasePath: "/api/",
      signIn: "on-demand",
      organization,
      communityHosts: [],
    },
    revision: id,
    email: signedIn ? "member@example.com" : null,
    expiresAt: signedIn
      ? new Date(Date.now() + 86_400_000).toISOString()
      : null,
    expiring: false,
    cleanup: false,
    failure: null,
    endings,
  };
  return {
    apiAvailable: true,
    snapshot: () => state,
    subscribe: () => () => {},
    signIn: forbidden,
    cancelSignIn: forbidden,
    signOut: forbidden,
    request: forbidden,
  };
}
const signedIn = session("accounts.example.org", "Example Org", true, events);
// `?cleanup`: native couldn't finish the first server's sign-out.
const unfinished: SessionSnapshot = {
  ...signedIn.snapshot(),
  status: "unavailable",
  email: null,
  expiresAt: null,
  cleanup: true,
  failure: "storage-denied",
};
const primary: FederatedIdentity = new URLSearchParams(location.search).has(
  "cleanup",
)
  ? { ...signedIn, snapshot: () => unfinished }
  : signedIn;
const secondary = session("app.builderlab.xyz", null, false);
const federated = {
  ...primary,
  forServer: (id: string) =>
    id === "accounts.example.org" ? primary : secondary,
};
const servers = async () => [primary.snapshot(), secondary.snapshot()];
const login = {
  status: "signed-in",
  account: {
    subject: "fixture",
    email: "member@example.com",
    canUseRemoteAgents: true,
    canUseBuilderlabDecisions: false,
    canUseHostedTranscription: false,
  },
} as const;
const builderlab = {
  providerName: "Example Org",
  snapshot: () => login,
  subscribe: () => () => {},
} as BuilderlabSession;
function Fixture() {
  useKeyboardFocusVisibility();
  const [open, setOpen] = useState(true);
  return (
    <ToastProvider>
      <Dialog
        open={open}
        title="Settings"
        size="expanded"
        onOpenChange={setOpen}
      >
        <div className="buzz-settings-page">
          <IdentitySettings
            viewer={viewer}
            identity={identity}
            federatedIdentity={accounts ? federated : undefined}
            servers={accounts ? servers : undefined}
            accountRows={
              accounts && (
                <BuilderlabIdentityRow
                  session={builderlab}
                  active={() => true}
                  openSettings={() => {}}
                />
              )
            }
          />
        </div>
      </Dialog>
    </ToastProvider>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);

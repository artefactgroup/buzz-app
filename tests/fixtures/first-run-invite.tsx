// First run with an invite link, on mocked native IPC and a sign-in the test
// finishes. No Keychain, browser, Builderlab or live relay: every answer here
// is fixture data, and the key is generated in the page.
import { mockIPC } from "@tauri-apps/api/mocks";
import { Context } from "@deepseek-ai/cordis";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { createRoot } from "react-dom/client";
import type { Credential } from "../../src/bundled/builderlab/session";
import { createInviteIntent } from "../../src/features/communities/invite-intent";
import type { InviteLink } from "../../src/features/communities/invite-link";
import { createCommunities } from "../../src/features/communities/service";
import type {
  SessionSnapshot,
  SignInOptions,
} from "../../src/features/federated-identity/service";
import { createIdentity } from "../../src/features/identity/service";
import { Welcome } from "../../src/features/identity/Welcome";
import { connectNativeTransport } from "../../src/features/relay/native";
import "../../src/shared/styles/globals.css";
import "@fontsource-variable/inter/wght.css";

declare global {
  interface Window {
    firstRun: {
      /** Opens the community's invite link, as the OS hands it to Buzz. */
      openLink(code?: string): void;
      /** The browser finishing the sign-in that waits, as `email`. */
      finishSignIn(): void;
      /** The browser failing the sign-in that waits. */
      failSignIn(message: string): void;
      /** Each sign-in's options, in order. */
      signIns: SignInOptions[];
      /** Every native command the page sent, in order. */
      commands: string[];
    };
  }
}

const community = "https://design.communities.buzz.xyz";
const key = generateSecretKey();
const relayKey = getPublicKey(generateSecretKey());
let created = false;
const commands: string[] = [];
mockIPC(async (command, payload) => {
  commands.push(command);
  const args = payload as Record<string, unknown>;
  if (command === "identity_restore") return created ? getPublicKey(key) : null;
  if (command === "identity_legacy_available") return false;
  if (command === "nsec_backup_available") return false;
  if (command === "nsec_backup_choice")
    return { available: false, pubkey: getPublicKey(key), automatic: null };
  if (command === "identity_create") {
    created = true;
    return getPublicKey(key);
  }
  if (command === "relay_sign")
    return finalizeEvent(
      args.event as Parameters<typeof finalizeEvent>[0],
      key,
    );
  if (command === "relay_verify_signatures")
    return (args.events as unknown[]).map(() => true);
  if (command !== "relay_http") return undefined;
  const answer = (status: number, value?: unknown) => ({
    status,
    headers: {},
    body: value === undefined ? "" : JSON.stringify(value),
  });
  if (args.community !== community) return answer(404);
  if (args.path === "/")
    return answer(200, {
      name: "Design Club",
      software: "https://github.com/block/buzz",
      self: relayKey,
    });
  if (args.path === "/query")
    return answer(403, { error: "membership required" });
  return answer(404);
});

const servers = async (): Promise<SessionSnapshot[]> => [
  {
    status: "signed-out",
    authority: {
      id: "bb-public",
      identityOrigin: "https://app.builderlab.xyz",
      apiBasePath: "/api/goose/",
      signIn: "on-demand",
      organization: null,
      communityHosts: ["*.communities.buzz.xyz"],
    },
    revision: "",
    email: null,
    failure: null,
    expiresAt: null,
    expiring: false,
    cleanup: false,
  },
];
const credential: Credential = {
  revision: "fixture-revision",
  account: {
    subject: "fixture-user",
    email: "ada@example.com",
    canUseRemoteAgents: false,
    canUseBuilderlabDecisions: false,
    canUseHostedTranscription: false,
  },
};

const signIns: SignInOptions[] = [];
let waiting:
  | { resolve: (value: Credential) => void; reject: (error: Error) => void }
  | undefined;
const connect = (signal: AbortSignal, options: SignInOptions) =>
  new Promise<Credential>((resolve, reject) => {
    signIns.push(options);
    waiting = { resolve, reject };
    signal.addEventListener("abort", () => reject(new Error("Canceled")));
  });

const intent = createInviteIntent();
let pending: InviteLink | undefined;
const offer = () => {
  if (pending && intent.firstRun.offer(pending)) pending = undefined;
};
intent.firstRun.subscribe(offer);
window.firstRun = {
  openLink(code = "design-invite") {
    pending = { community, code };
    offer();
  },
  finishSignIn: () => waiting?.resolve(credential),
  failSignIn: (message) => waiting?.reject(new Error(message)),
  signIns,
  commands,
};

const identity = createIdentity();
const communities = createCommunities(
  new Context(),
  false,
  undefined,
  "",
  undefined,
  identity.ready,
  connectNativeTransport,
);
const refused = () => Promise.reject(new Error("Not part of this fixture"));
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <Welcome
      identity={identity}
      communities={communities}
      invites={{ firstRun: intent.firstRun, open: () => {} }}
      connect={connect}
      servers={servers}
      account={() => ({
        linkedKey: () => Promise.resolve(null),
        communityList: () => Promise.resolve({ owned: [], canCreate: false }),
        knownCommunities: () => Promise.resolve([]),
        saveCommunity: () => Promise.resolve(),
        bind: () => Promise.resolve(),
        bindLegacy: refused,
        unbind: refused,
        backUp: () => Promise.resolve(),
        backupStatus: () => Promise.resolve("unavailable" as const),
        recovery: {
          subscribe: () => () => {},
          snapshot: () => ({ status: "idle" }) as never,
          beginRecovery: refused,
          installRecovery: refused,
          cancelRecovery: () => Promise.resolve(true),
        },
        communityAvailable: refused,
        createCommunity: refused,
      })}
    >
      <main>
        <h1>Signed in</h1>
      </main>
    </Welcome>,
  );

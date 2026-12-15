// How Buzz's Claude authenticates: with the person's own Claude setup when
// it already works (such as Amazon Bedrock or Google Vertex AI, as
// `claude auth status` finds it), and otherwise with an
// Anthropic API key, pasted in setup and kept by native code in the OS
// credential store (`claude_key.rs`), which gives it to `claude` as
// `ANTHROPIC_API_KEY`, never as an argument, and never back to the app.
//
// Builds can replace this one file with another way to sign in, so the rest
// of the plugin reaches authentication only through its exports: keep their
// names and shapes when changing it. The optional ClaudeAuth.Settings surface
// belongs to this authentication method; other implementations may omit it.
// Which of a turn's errors are about credentials is not this file's to say
// (`turn-errors.ts`): it says only how they are recovered (`turnRecovery`).
import { invoke, isTauri } from "@tauri-apps/api/core";
import { type ComponentType, type ReactNode, useEffect, useState } from "react";
import { ClaudeSettings, type ClaudeConnection } from "./ClaudeSettings";
import { ApiKeyForm } from "../../features/settings/ApiKeyForm";
import inlineStyles from "../../shared/InlineReference.module.css";
import { deviceEnvNames, ownEnvNames } from "../agents/agent-env";
import { ENV, type Spawn } from "./claude";
import type { ClaudeNative } from "./native";
import { PROCESS_LIMIT } from "./sessions";
import type { ClaudeSetup } from "./setup";
import {
  type ClaudeTurnRecovery,
  explainClaudeTurnError,
  REJECTED,
} from "./turn-errors";

const NO_KEY =
  "Claude needs an Anthropic API key. Add one in Settings → Claude.";
/** What setup says while Claude has no working setup: either way works. */
export const CONNECT =
  "Buzz can help you configure your Claude setup with an API key, or use the Claude CLI to configure your own connection and refresh Buzz.";
/** What setup says first: the key is one for all of Claude, not per agent. */
export const KEY_ONCE = `${CONNECT} Create a key at console.anthropic.com and paste it below.`;
const REJECTED_KEY =
  "Anthropic rejected the Claude API key. It may have been revoked or run out of credit. Paste a working key in Settings → Claude.";

/** Runs one process as a setup step, its output shown; throws unless it
 * succeeds. */
export type Step = (
  id: string,
  args: readonly string[],
  label: string,
) => Promise<void>;
type Env = Readonly<Record<string, string | null>>;

/** How long `claude auth status` may take; it reads only local settings. */
const STATUS_TIMEOUT_MS = 15_000;
type Connection = Readonly<{
  account?: string;
  /** Which sign-in the person's own setup has, when Claude says: a new one
   * changes it, though an expired one still reads as signed in. */
  login?: string;
}>;

/** The person's own Claude setup, which works without Buzz's key: what
 * `claude auth status` finds in `~/.claude`, its settings and the app's
 * environment, asked as every Claude starts (`ENV`) and without the key:
 * found, or undefined when it is signed out; throws when Claude cannot say,
 * such as before Buzz's copy is installed. Which setup it is stays Claude's
 * own, so nothing names it. It reads only local settings, so revoked
 * credentials still count until a turn fails. */
async function ownConnection(spawn: Spawn): Promise<Connection | undefined> {
  let stdout = "";
  const process = await spawn("claude", {
    args: ["auth", "status", "--json"],
    env: ENV,
    onStdout: (text) => {
      stdout += text;
    },
  });
  const timer = setTimeout(() => void process.kill(), STATUS_TIMEOUT_MS);
  try {
    await process.end();
    await process.exited;
  } finally {
    clearTimeout(timer);
  }
  // Signed out exits 1, still with its JSON.
  const status = JSON.parse(stdout) as {
    loggedIn?: unknown;
    authMethod?: unknown;
    loginExpiresAt?: unknown;
  } | null;
  if (!status || typeof status !== "object")
    throw new Error("Claude did not report its setup");
  if (status.loggedIn !== true) return undefined;
  const { authMethod, loginExpiresAt } = status;
  return typeof loginExpiresAt === "string"
    ? { login: `${String(authMethod)} ${loginExpiresAt}` }
    : {};
}

/** The native store never returns saved credentials to setup or Settings.
 * Native code injects the key into the Claude processes that request it. */
const nativeStore = ():
  | Readonly<{
      /** Whether a key is saved. */
      status(): Promise<boolean>;
      /** Saves the key without echoing it. */
      save(key: string): Promise<void>;
      clear(): Promise<void>;
    }>
  | undefined =>
  isTauri()
    ? {
        status: async () => (await invoke("claude_api_key_status")) === true,
        save: (value) => invoke("claude_api_key_set", { value }),
        clear: () => invoke("claude_api_key_clear"),
      }
    : undefined;

/** Whether Claude leads the Harness list and is new agents' default
 * (`src/bundled/index.ts`). Not here: Claude asks for an API key before its
 * first agent, so Codex leads. A build whose Claude signs in without that
 * friction can put it first. */
export const leadsHarnesses = false;

/** Why a new protected Claude agent can't be made yet. */
export const PROTECTED_NEEDS =
  "Protected Claude agents need your own Claude sign-in or a saved API key. Keys on the device list don't count.";

/** Claude's credentials on this computer. */
export class ClaudeAuth {
  /** Which way this build authenticates. */
  readonly id = "buzz-claude-auth:api-key";
  /** What the agent type's row asks for while Claude cannot run. */
  readonly attentionLabel = "Add Claude API key";
  /** Ends "Claude 2.1.0 …" while Claude cannot run. */
  readonly needs = "needs an Anthropic API key";
  /** An interactive sign-in setup runs as its step, when there is one. It
   * must reject unless the person ended up signed in: setup reports one that
   * resolves as a success and starts running sessions again for it. */
  readonly signIn: ((step: Step) => Promise<void>) | undefined = undefined;
  private saved: Promise<boolean> | undefined;
  /** The person's own setup, asked once until checked again. */
  private own: Promise<Connection | undefined> | undefined;
  /** Whether the last answer found the person's own setup; undefined until
   * one has. */
  private owned: boolean | undefined;
  private readonly listeners = new Set<() => void>();
  /** Told when a key is saved, which may let failed turns carry on. */
  private readonly saves = new Set<() => void>();

  private readonly store;

  constructor(
    private readonly spawn: Spawn | undefined,
    private readonly native?: Pick<ClaudeNative, "reviewHome">,
  ) {
    this.store = spawn ? nativeStore() : undefined;
  }

  /** Optional management UI for this build's authentication method. */
  get Settings():
    | ComponentType<{
        setup: ClaudeSetup;
        active(): boolean;
        connection?: ClaudeConnection | undefined;
      }>
    | undefined {
    return ({ setup, active, connection }) => (
      <ClaudeSettings
        setup={setup}
        active={active}
        read={this.credentials}
        connect={CONNECT}
        clearKey={() => this.clear()}
        connection={connection}
      />
    );
  }

  /** Told when a key is saved: unlike `subscribe`, never when one is
   * cleared or the person's own setup goes. */
  onSaved(listener: () => void) {
    this.saves.add(listener);
    return () => void this.saves.delete(listener);
  }

  /** Asks Claude which sign-in the person's own setup has: undefined when
   * it has none, or one that has expired by its own account; otherwise a
   * value a new sign-in changes. Rejects when Claude can't say. Its own
   * probe, so it never changes what launches and checks were told. */
  async login(): Promise<string | undefined> {
    if (!this.spawn) return undefined;
    const own = await ownConnection(this.spawn);
    // A setup launches no longer match is asked again at the next launch.
    if (!!own !== this.owned && this.ownCurrent) this.own = undefined;
    if (!own) return undefined;
    const expires = own.login && Date.parse(own.login.split(" ").pop() ?? "");
    if (expires && expires <= Date.now()) return undefined;
    return own.login ?? "";
  }

  /** Told when the credentials change, so running sessions start again. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Whether a key is saved, asked once until it is saved again or checked;
   * no key is asked again each time. */
  /** Whether a key was saved, as last asked: protected launches use it even
   * beside the person's own setup. */
  private keySaved = false;
  /** Whether `owned` is the latest probe's answer, not one before a probe
   * that failed. */
  private ownCurrent = false;
  /** Whether `keySaved` is an answer yet, not its starting value. */
  private keyKnown = false;

  /** Whether a key is saved: the only key reviews run with. */
  has() {
    const store = this.store;
    if (!store) return Promise.resolve(false);
    if (this.saved) return this.saved;
    const asking = store.status();
    this.saved = asking;
    // Only a saved key is kept: another Buzz on this computer may save one.
    const forget = () => {
      if (this.saved === asking) this.saved = undefined;
    };
    asking.then((saved) => {
      this.keySaved = saved;
      this.keyKnown = true;
      if (!saved) forget();
    }, forget);
    return asking;
  }

  /** The person's own setup, asked once until it is checked again. An
   * answer Claude could not give is not kept. A change of answer is a change
   * of credentials, so listeners are told. */
  /** The person's own setup, or none when the host is too full to ask, as
   * for any check that cannot make room. */
  private settled() {
    return this.connection().catch((error: unknown) => {
      if (error === PROCESS_LIMIT) return undefined;
      throw error;
    });
  }
  private connection() {
    const spawn = this.spawn;
    if (!spawn) return Promise.resolve(undefined);
    if (this.own) return this.own;
    const asking = ownConnection(spawn).then(
      (own) => {
        if (this.own === asking) {
          const changed = this.owned !== undefined && this.owned !== !!own;
          this.owned = !!own;
          this.ownCurrent = true;
          if (changed) for (const listener of this.listeners) listener();
        }
        return own;
      },
      (error: unknown) => {
        if (this.own === asking) {
          this.own = undefined;
          // `owned` keeps the last answer for ordinary agents, but it is no
          // longer current, so it can't admit a protected one.
          this.ownCurrent = false;
        }
        // A full host is not a missing setup: the turn makes room and asks
        // again.
        if (error === PROCESS_LIMIT) throw error;
        return undefined;
      },
    );
    this.own = asking;
    return asking;
  }

  /** Whether Claude runs with the person's own setup rather than the key, as
   * last checked. */
  get usesOwnSetup() {
    return this.owned === true;
  }

  /** Whether Claude can run turns: an account to show, or undefined. The
   * person's own setup comes first, so a key never overrides it; then the
   * saved key, or the device list's, which ordinary agents start with. */
  async check(): Promise<Connection | undefined> {
    this.saved = undefined;
    this.own = undefined;
    const own = await this.settled();
    if (own) {
      const { login: _, ...connection } = own;
      return connection;
    }
    // Asked together, so the device list adds no wait to the check.
    const [key, device] = await Promise.all([this.has(), deviceSetsKey()]);
    return key || device ? {} : undefined;
  }

  /** Whether a protected agent can run, as last sampled: the person's own
   * setup or a saved key. Protected launches never get the device list, so
   * it never counts. Undefined while either answer is unknown. */
  get protectedEligible(): boolean | undefined {
    if (this.keyKnown && this.keySaved) return true;
    if (!this.ownCurrent) return undefined;
    if (this.owned) return true;
    return this.keyKnown ? false : undefined;
  }

  /** `protectedEligible`, asked only for answers not yet sampled, so it
   * never starts a check over. */
  async protectedReady() {
    const known = this.protectedEligible;
    if (known !== undefined) return known;
    const quiet = () => undefined;
    let asking = this.connection();
    await Promise.all([asking.catch(quiet), this.has()]);
    // A newer check under way replaced that probe: its answer is the current one.
    while (this.own && this.own !== asking) {
      asking = this.own;
      await asking.catch(quiet);
    }
    // The current answer, never an older probe's: one a newer check replaced
    // may have answered yes after the newer one failed.
    const current = this.protectedEligible;
    // An answer Claude couldn't give is unknown, never a no.
    if (current === undefined)
      throw new Error("Claude couldn't say whether it is set up");
    return current;
  }

  /** What Settings needs, asked again: whether the person has a setup of
   * their own, and whether a key is saved, which security reviews still
   * need. */
  private readonly credentials = async () => {
    this.saved = undefined;
    this.own = undefined;
    const [own, key] = await Promise.all([this.settled(), this.has()]);
    return { own: !!own, key };
  };

  /** Saves `key` for every `claude` started from now on; what to say. A
   * save can't be stopped once it reaches the store, so `signal` only
   * stops one that hasn't. */
  async save(key: string, signal?: AbortSignal) {
    const store = this.store;
    if (!store) throw new Error("Claude runs only in the desktop app");
    signal?.throwIfAborted();
    try {
      await store.save(key);
      this.keySaved = true;
      this.keyKnown = true;
    } finally {
      // A refused save leaves the key as it was; anything else may not.
      this.saved = undefined;
    }
    for (const listener of this.listeners) listener();
    for (const listener of this.saves) listener();
    return "Saved the Anthropic API key.";
  }

  /** Removes the saved key and retires sessions using it through the same
   * credential-change notification as replacement. */
  async clear() {
    const store = this.store;
    if (!store) throw new Error("Claude runs only in the desktop app");
    try {
      await store.clear();
      this.keySaved = false;
      this.keyKnown = true;
    } finally {
      this.saved = undefined;
    }
    for (const listener of this.listeners) listener();
  }

  /** `spawn`, starting each `claude` as the person set it up when that
   * works, and otherwise with the saved key, which native code sets itself.
   * `required` refuses to start one with neither. Security reviews always
   * run with the key, and protected launches whenever one is saved. */
  authorize(spawn: Spawn, required = false): Spawn {
    return async (id, options) => {
      // Buzz's copy, and the protected release (`claude-protected-*`).
      if (id !== "claude" && !id.startsWith("claude-protected-"))
        return spawn(id, options);
      const args = options?.args ?? [];
      // The person's own setup is in `~/.claude`, so a Claude given a folder
      // of its own, a security review's, runs with the key. A protected
      // launch reads no settings files, where a setup can live (provider
      // variables, `apiKeyHelper`), and `auth status` cannot be asked that
      // way: it keeps the key when one is saved. Its version needs no
      // credentials.
      const ownSetupUsable =
        args[0] !== "--version" &&
        !options?.env?.CLAUDE_CONFIG_DIR &&
        (!args.includes("--setting-sources") || !(await this.has()));
      if (ownSetupUsable && (await this.connection()))
        return spawn(id, options);
      if (required && !(await this.has()) && !(await agentSetsKey(options)))
        throw new Error(NO_KEY);
      return spawn(id, {
        ...options,
        secrets: [...(options?.secrets ?? []), "anthropic-api-key"],
      });
    };
  }

  /** Security reviews' own Claude folder (absolute), which contained agents
   * cannot write, and what they authenticate with: the key, which
   * `authorize` asks native code for. */
  async review(): Promise<Readonly<{ home: string; env: Env }>> {
    const native = this.native;
    if (!native) throw new Error("Claude reviews need the desktop app");
    if (!(await this.has())) throw new Error(NO_KEY);
    const home = await native.reviewHome();
    if (!home.startsWith("/"))
      throw new Error("Claude's review folder is unreadable");
    return { home, env: {} };
  }

  /** A failed review's error, as the person can act on it. */
  explain(error: string) {
    return REJECTED.test(error) ? REJECTED_KEY : error;
  }

  /** How a failed turn's credentials are recovered, as last checked: read
   * when a failure is reported, and checking nothing itself. A saved key
   * beside the person's own setup is still what protected launches use. */
  get turnRecovery(): ClaudeTurnRecovery {
    return this.usesOwnSetup
      ? { mode: "own-setup", savedKey: this.keySaved }
      : { mode: "api-key" };
  }

  /** A failed turn's error as the person can act on it, linking `settings`,
   * without Claude's words. Kept so this file's exports stay as they were:
   * the plugin explains failed turns itself, from `turnRecovery`. */
  explainTurn(error: string, settings: string) {
    return (
      explainClaudeTurnError(error, {
        settings,
        recovery: this.turnRecovery,
        refusedByBuzz,
      }) ?? error
    );
  }
}

/** Whether the device's variables set an Anthropic API key. */
const deviceSetsKey = async () =>
  !!(await deviceEnvNames())?.includes("ANTHROPIC_API_KEY");

/** Whether the device's variables or the local agent's own set an Anthropic
 * API key, which native code gives its `claude` in place of the saved one. */
const agentSetsKey = async (options: Parameters<Spawn>[1]) =>
  !!options?.secrets?.includes("agent-env") &&
  (
    await Promise.all([
      deviceEnvNames(),
      ...(options.envAgent ? [ownEnvNames(options.envAgent)] : []),
    ])
  ).some((names) => names?.includes("ANTHROPIC_API_KEY"));

/** Whether a turn's error is Buzz's own refusal to start Claude without a
 * key, rather than anything Claude said. */
export const refusedByBuzz = (error: string) => error.includes(NO_KEY);

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Setup's ask while Claude cannot run: the key, once for every agent.
 * `onSaved` follows a saved key, so a surface can close. */
export function SignIn({
  setup,
  disabled = false,
  readOnly = false,
  variant = "full",
  onSaved,
  active,
  onSavingChange,
  render,
}: {
  setup: ClaudeSetup;
  disabled?: boolean;
  readOnly?: boolean;
  variant?: "full" | "compact" | "dialog";
  onSaved?: (() => void) | undefined;
  active?: (() => boolean) | undefined;
  onSavingChange?: ((saving: boolean) => void) | undefined;
  /** Keep the form owner alive while its navigated presentation is hidden. */
  render?: ((form: ReactNode) => ReactNode) | undefined;
}) {
  return (
    <div className="grid gap-3">
      {/* Settings puts the introduction in its shared page header. */}
      {variant !== "dialog" && (
        <p className="m-0 text-body-sm text-secondary">{KEY_ONCE}</p>
      )}
      <KeyForm
        setup={setup}
        disabled={disabled}
        readOnly={readOnly}
        onSaved={onSaved}
        active={active}
        onSavingChange={onSavingChange}
        render={render}
      />
    </div>
  );
}

/** Claude's settings once it can run: replacing the key. `onSaved` follows
 * a saved key, so a surface can close. `onSavingChange` tells of a save in
 * flight, so a surface starts nothing else over it. */
export function SignedIn({
  setup,
  onSaved,
  onSavingChange,
}: {
  setup: ClaudeSetup;
  onSaved?: (() => void) | undefined;
  onSavingChange?: ((saving: boolean) => void) | undefined;
}) {
  // Claude runs as the person set it up; there is no key to replace here.
  if (setup.auth.usesOwnSetup) return null;
  return (
    <div className="grid gap-2">
      <p className="m-0 text-body-sm text-subtle">
        Claude runs with your Anthropic API key.
      </p>
      <KeyForm
        setup={setup}
        replace
        onSaved={onSaved}
        onSavingChange={onSavingChange}
      />
    </div>
  );
}

/** Where an agent's own surface, such as its library card, says Claude
 * cannot run: setup is one step in Settings, not one per agent. */
export function Missing({
  openSettings,
}: {
  openSettings?: (() => void) | undefined;
}) {
  return (
    <p className="m-0 text-body-sm text-secondary">
      Claude is missing an API key.{" "}
      {openSettings ? (
        <>
          Head to{" "}
          <button
            type="button"
            className={inlineStyles.link}
            onClick={openSettings}
          >
            Settings
          </button>{" "}
          to add one.
        </>
      ) : (
        "Add one in Settings → Claude."
      )}
    </p>
  );
}

function KeyForm({
  setup,
  disabled = false,
  readOnly = false,
  replace = false,
  onSaved,
  active = () => true,
  onSavingChange,
  render,
}: {
  setup: ClaudeSetup;
  disabled?: boolean;
  readOnly?: boolean;
  replace?: boolean;
  onSaved?: (() => void) | undefined;
  active?: (() => boolean) | undefined;
  onSavingChange?: ((saving: boolean) => void) | undefined;
  render?: ((form: ReactNode) => ReactNode) | undefined;
}) {
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState<AbortController>();
  // Kept until the form closes.
  const [saved, setSaved] = useState<{ ok: boolean; text: string }>();
  // Closing the form cancels a save.
  useEffect(() => () => saving?.abort(), [saving]);
  const save = async () => {
    if (!active() || !key.trim() || saving || disabled) return;
    const controller = new AbortController();
    setSaving(controller);
    onSavingChange?.(true);
    setSaved(undefined);
    try {
      const text = await setup.auth.save(key.trim(), controller.signal);
      setKey("");
      setSaved({ ok: true, text });
      await setup.check();
      onSaved?.();
    } catch (error) {
      if (!controller.signal.aborted)
        setSaved({ ok: false, text: message(error) });
    } finally {
      setSaving(undefined);
      onSavingChange?.(false);
    }
  };
  const form = (
    <ApiKeyForm
      label={replace ? "Replace API key" : "Anthropic API key"}
      description={
        replace
          ? "Create a key at console.anthropic.com. Buzz keeps it securely on this computer and gives it only to Claude, so commands your Claude agents run can read it."
          : "Your key will be stored securely on this computer."
      }
      value={key}
      onValueChange={setKey}
      onSave={() => void save()}
      disabled={disabled}
      readOnly={readOnly}
      saving={!!saving}
      variant={replace ? "subtle" : "prominent"}
      feedback={
        saved && (
          <p
            role={saved.ok ? "status" : "alert"}
            className={
              saved.ok ? "m-0 text-body-sm text-subtle" : "buzz-field-error m-0"
            }
          >
            {saved.text}
          </p>
        )
      }
    />
  );
  return render ? render(form) : form;
}

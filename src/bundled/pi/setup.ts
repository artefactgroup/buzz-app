// Pi's providers, as Pi itself has them: the ones it offers, their models,
// saving a provider's key or signing in, and testing that a model answers.
// Keys and sign-ins go to Pi's own `~/.pi/agent/auth.json`, shared with the
// `pi` command, never into Buzz.
import type { ModelChoice } from "../../features/agents/ModelPicker";
import { withProviderWords } from "../../features/agents/failure-words";
import type { Pi, SignIn } from "./pi";
import type { ReviewPrompt } from "../../features/agent-protection/models";

export type Provider = Readonly<{
  id: string;
  name: string;
  /** Takes an API key, saved here. */
  key: boolean;
  /** Signs in with Pi's own sign-in, such as in the browser. */
  signsIn: boolean;
  /** Where Pi finds its credentials, when it has them. */
  configured?: string;
  /** An API key saved in Pi's `auth.json`, which can be removed here; not
   * one from the environment, or a sign-in made with the `pi` command. */
  saved?: boolean;
}>;

export type Providers = Readonly<{
  providers: readonly Provider[];
  /** What Pi's settings pick when an agent names no provider or model. */
  defaults: Readonly<{ provider?: string; model?: string; thinking?: string }>;
}>;

/** A model, with the thinking levels it supports, lowest first. */
export type PiModel = ModelChoice & Readonly<{ thinking: readonly string[] }>;

/** A provider's models sorted by label, so each family reads in order. */
export function shownModels(models: readonly PiModel[]): PiModel[] {
  return [...models].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, {
      numeric: true,
      sensitivity: "base",
    }),
  );
}

export type Tested = Readonly<{ ok: boolean; message: string }>;

/** Pi's own thinking level when its settings name none. */
export const DEFAULT_THINKING = "medium";
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** The level a model with `levels` runs at when asked for `level`, as Pi's
 * `clampThinkingLevel` picks it: that one, else the nearest, higher first. */
export function runsAt(levels: readonly string[], level: string) {
  if (levels.includes(level)) return level;
  const at = LEVELS.indexOf(level);
  const has = (item: string) => levels.includes(item);
  return (
    (at < 0
      ? undefined
      : (LEVELS.slice(at).find(has) ??
        LEVELS.slice(0, at).reverse().find(has))) ??
    levels[0] ??
    "off"
  );
}

/** A failed turn's error as its report in the conversation says it, in
 * Markdown: Pi's refusal to run a provider it has no key for links to
 * `settings`, where the key is saved once for every Pi agent. Pi's own words
 * are kept under it. */
export function explainTurn(error: string, settings: string) {
  const missing = /Provider is not configured: ([\w.-]+)/.exec(error);
  return missing
    ? withProviderWords(
        `Pi is missing an API key for ${missing[1]}. Head to [Settings](${settings}) to add one.`,
        "Pi",
        error,
      )
    : error;
}

export class PiSetup {
  private readonly listed = new Map<string, Promise<readonly PiModel[]>>();

  private workspaceRevision = 0;

  constructor(private readonly pi: Pick<Pi, "request" | "signIn">) {}

  /** Pi's providers and settings as they are now, which the `pi` command
   * changes. */
  providers(): Promise<Providers> {
    return this.pi.request<Providers>("providers");
  }

  /** What Pi's settings pick now, which the `pi` command changes. */
  defaults(): Promise<Providers["defaults"]> {
    return this.pi.request<Providers["defaults"]>("defaults");
  }

  /** Focus refreshes provider metadata. Only a change in sign-in should
   * invalidate a workspace listing already on screen. */
  modelsKey(id: string, providers?: Providers) {
    if (id !== "databricks") return id;
    const provider = providers?.providers.find((item) => item.id === id);
    return JSON.stringify([id, provider?.configured, this.workspaceRevision]);
  }

  /** A provider's models, from Pi's catalog. */
  models(id: string): Promise<readonly PiModel[]> {
    const listed = this.listed.get(id);
    if (listed) return listed;
    const listing = this.pi
      .request<{ id: string; name: string; thinking: string[] }[]>("models", {
        provider: id,
      })
      .then((models) =>
        shownModels(
          models.map((model) => ({
            id: model.id,
            label: model.name || model.id,
            thinking: model.thinking,
          })),
        ),
      );
    this.listed.set(id, listing);
    const clear = () => {
      if (this.listed.get(id) === listing) this.listed.delete(id);
    };
    // Share concurrent reads, but check the workspace again on the next open.
    void listing.then(id === "databricks" ? clear : undefined, clear);
    return listing;
  }

  /** Saves a provider's API key with Pi's own login. */
  async login(id: string, key: string) {
    await this.pi.request("login", { provider: id, key });
  }

  /** Signs in to a provider with Pi's own sign-in, which `signIn` answers.
   * The sign-in is saved in Pi, as the `pi` command's /login saves it. */
  async signIn(id: string, signIn: SignIn) {
    await this.pi.signIn(id, signIn);
    if (id === "databricks") {
      this.listed.delete(id);
      this.workspaceRevision++;
    }
  }

  /** Removes only that provider's saved API key from Pi's `auth.json`, with
   * Pi's own logout. */
  async logout(id: string) {
    await this.pi.request("logout", { provider: id });
  }

  /** Asks the model for one short reply, without tools. */
  test(choice: Readonly<{ provider: string; model: string }>): Promise<Tested> {
    return this.pi.request<Tested>("test", choice);
  }
  async review(
    choice: { provider?: string; id: string },
    prompt: ReviewPrompt,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const cancel = () => {
      void this.pi.request("cancel-review", { id }).catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await this.pi.request<{
        text: string;
        model: { provider: string; id: string };
      }>("review", { ...choice, model: choice.id, prompt, id });
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
}

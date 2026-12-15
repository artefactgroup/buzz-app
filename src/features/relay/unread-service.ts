// FOUNDATION: plugin-facing unread contributions. Plugins name inputs; the
// host keeps every unread, attention and notification decision.
import { Service, type Context } from "@deepseek-ai/cordis";
import { createContributions } from "../../plugins/contributions";
import {
  createQuietAgentRegistry,
  type QuietAgentConversations,
  type QuietAgentRegistry,
} from "./quiet-agents";

export interface Unread {
  /** While registered, agents' messages in the conversations it names are
   * quiet: see `QuietAgentConversations`. Returns a remover; disabling the
   * plugin removes it too. Check `typeof ctx.unread?.quietAgentConversations
   * === "function"`; older hosts count agents' messages like anyone's. */
  quietAgentConversations(contribution: QuietAgentConversations): () => void;
}
declare module "@deepseek-ai/cordis" {
  interface Context {
    unread: Unread;
  }
}

export class UnreadService extends Service implements Unread {
  private readonly contributions;
  /** Host-only reader shared by unread, notifications and agent tools. */
  readonly quietAgents: QuietAgentRegistry;
  constructor(ctx: Context) {
    super(ctx, "unread");
    this.contributions = createContributions<QuietAgentConversations>(ctx);
    const registry = createQuietAgentRegistry(this.contributions);
    this.quietAgents = registry;
    ctx.effect(() => () => registry.dispose());
  }
  quietAgentConversations(contribution: QuietAgentConversations) {
    if (
      !contribution ||
      typeof contribution.id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(contribution.id) ||
      typeof contribution.conversations !== "function" ||
      typeof contribution.subscribe !== "function" ||
      (contribution.mentionsOfMe !== undefined &&
        typeof contribution.mentionsOfMe !== "function") ||
      (contribution.mentionRefusalHint !== undefined &&
        typeof contribution.mentionRefusalHint !== "string")
    )
      throw new Error(
        "Quiet agent conversations need an id, conversations() and subscribe()",
      );
    return this.contributions.register(this.ctx, contribution);
  }
}

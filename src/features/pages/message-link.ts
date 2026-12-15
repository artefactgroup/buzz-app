import type { Navigation } from "../navigation/controller";
import {
  parseOpenTarget,
  type NavigationScope,
  type OpenTarget,
} from "../navigation/targets";
import type { PagesReader } from "./service";

type ConversationTarget = Extract<OpenTarget, { kind: "conversation" }>;

type Route = NonNullable<ReturnType<PagesReader["snapshot"]>[number]["route"]>;
const claimsThreadOpen = (route: Route | undefined) =>
  !!route?.resolveMessageLink && route.offerThreadOpens === true;

/** Whether a page may claim a message link when it is offered one. */
export const claimsMessageLinks = (pages: PagesReader) =>
  pages.snapshot().some((page) => page.route?.resolveMessageLink);

/** Whether a page may claim a thread the viewer opens, which only pages that
 * opt in with `offerThreadOpens` are offered. */
export const claimsThreadOpens = (pages: PagesReader) =>
  pages.snapshot().some((page) => claimsThreadOpen(page.route));

/** The longest pages may take to claim a thread the viewer opens or a link
 * they activate. The view waits, drawing nothing, until a page claims it or
 * this ends, so a slow or broken page delays an open by at most this. */
export const PAGE_CLAIM_LIMIT_MS = 250;

export async function offerMessageLink(
  pages: PagesReader,
  target: ConversationTarget,
  threadRootId: string,
  live: () => boolean,
  signal: AbortSignal,
  remaining: number,
  resolve: (target: OpenTarget) => boolean,
) {
  const { channelId, messageId, scope } = target;
  // A thread the viewer opened goes only to pages that asked for one.
  const threadOpen = target.messageLink === "thread";
  if (!messageId) return;
  const link = Object.freeze({ channelId, messageId, scope, threadRootId });
  // A provider that does not answer must leave time for ordinary presentation.
  const duration = Math.min(remaining, PAGE_CLAIM_LIMIT_MS);
  const deadline = performance.now() + duration;
  const budget = AbortSignal.any([
    signal,
    AbortSignal.timeout(Math.floor(duration)),
  ]);
  const candidates = [...pages.snapshot()].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  for (const page of candidates) {
    const route = page.route;
    if (
      !route?.resolveMessageLink ||
      (threadOpen && !claimsThreadOpen(route)) ||
      !pages.snapshot().includes(page)
    )
      continue;
    if (budget.aborted || performance.now() >= deadline || !live()) return;
    const removed = new AbortController();
    const stop = pages.subscribe(() => {
      if (!pages.snapshot().includes(page)) removed.abort();
    });
    const attempt = AbortSignal.any([budget, removed.signal]);
    let onAbort = () => {};
    try {
      if (attempt.aborted) continue;
      const cancelled = new Promise<undefined>((done) => {
        onAbort = () => done(undefined);
        attempt.addEventListener("abort", onAbort, { once: true });
      });
      const params = await Promise.race([
        route.resolveMessageLink(link, attempt),
        cancelled,
      ]);
      if (params === undefined || attempt.aborted || !live()) continue;
      const next = parseOpenTarget({
        version: 1,
        kind: "page",
        pluginId: page.pluginId,
        pageId: page.id,
        scope,
        route: { version: route.version, params },
      });
      if (
        next.kind === "page" &&
        next.route &&
        route.validate(next.route.params) &&
        !attempt.aborted &&
        performance.now() < deadline &&
        live() &&
        pages.snapshot().includes(page) &&
        resolve(next)
      )
        return;
    } catch {
      // A contribution cannot prevent the ordinary message reveal.
    } finally {
      attempt.removeEventListener("abort", onAbort);
      stop();
      removed.abort();
    }
  }
}

/** A thread the viewer chose from messages Buzz already holds, such as an
 * Activity row, so its root is known without reading it again. */
export type ChosenThread = Readonly<{
  scope: NavigationScope;
  channelId: string;
  messageId: string;
  threadRootId: string;
}>;

/** Offers a chosen thread to pages before a view that opens it in place,
 * such as Activity's tabs, which make no visit a page could claim. */
export type ThreadClaims = Readonly<{
  /** Whether a page may claim a thread; without one, open it at once. */
  available(): boolean;
  /** Resolves true when a page claimed the thread and its page opened.
   * `claimed` runs when a page claims it, before its page opens and
   * replaces the view that offered it. */
  offer(
    thread: ChosenThread,
    live: () => boolean,
    signal: AbortSignal,
    claimed?: () => void,
  ): Promise<boolean>;
}>;

export function threadClaims(
  pages: PagesReader,
  navigation: Pick<Navigation, "open">,
): ThreadClaims {
  return {
    available: () => claimsThreadOpens(pages),
    async offer({ threadRootId, ...link }, live, signal, onClaim) {
      let claimed = false;
      await offerMessageLink(
        pages,
        { version: 1, kind: "conversation", ...link, messageLink: "thread" },
        threadRootId,
        live,
        signal,
        PAGE_CLAIM_LIMIT_MS,
        (target) => {
          claimed = true;
          onClaim?.();
          void navigation.open(target);
          return true;
        },
      );
      return claimed;
    },
  };
}

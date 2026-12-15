// FOUNDATION: Read-only UI context predicates for keyboard and modal plugins.
import { Service, type Context } from "@deepseek-ai/cordis";
import {
  activeModal,
  hasOpenMenu,
  hasOpenSuggestion,
  observeOverlays,
} from "../../shared/design-system/overlayLayer";
import { pluginCallerLive } from "../../plugins/status";

export type ActivePane = "main" | "side" | "sidebar" | "other";

export type UiContextSnapshot = Readonly<{
  modalOpen: boolean;
  menuOpen: boolean;
  suggestionOpen: boolean;
  activePane: ActivePane;
}>;

export type UiContext = Readonly<{
  snapshot(): UiContextSnapshot;
  subscribe(listener: () => void): () => void;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    uiContext: UiContext;
  }
}

const SIDE_PANE = "[data-panel-workspace]";
const MAIN_PANE = "[data-main-workspace], [data-solo-focus-pane]";
const SIDEBAR_PANE =
  '#shell-navigation, nav[aria-label="Subscribed channels"], .shell-sidebar-default';

function readActivePane(document: Document | undefined): ActivePane {
  const active = document?.activeElement;
  if (!active || active === document?.body) return "other";
  if (active.closest(SIDE_PANE)) return "side";
  if (active.closest(MAIN_PANE)) return "main";
  if (active.closest(SIDEBAR_PANE)) return "sidebar";
  return "other";
}

function readSnapshot(document: Document | undefined): UiContextSnapshot {
  return Object.freeze({
    modalOpen: !!document && !!activeModal(document),
    menuOpen: hasOpenMenu(document),
    suggestionOpen: hasOpenSuggestion(document),
    activePane: readActivePane(document),
  });
}

const INACTIVE_SNAPSHOT = readSnapshot(undefined);

function sameSnapshot(a: UiContextSnapshot, b: UiContextSnapshot) {
  return (
    a.modalOpen === b.modalOpen &&
    a.menuOpen === b.menuOpen &&
    a.suggestionOpen === b.suggestionOpen &&
    a.activePane === b.activePane
  );
}

type Subscriber = Readonly<{ listener: () => void; ctx: Context }>;

export class UiContextService extends Service implements UiContext {
  private readonly host: Window | undefined;
  private readonly listeners = new Set<Subscriber>();
  private readonly state: {
    current: UiContextSnapshot;
    notified: UiContextSnapshot;
    stopObserving: (() => void) | undefined;
    scheduled: number | undefined;
  };

  constructor(
    ctx: Context,
    host: Window | undefined = typeof window === "undefined"
      ? undefined
      : window,
  ) {
    super(ctx, "uiContext");
    this.host = host;
    const initial = readSnapshot(host?.document);
    this.state = {
      current: initial,
      notified: initial,
      stopObserving: undefined,
      scheduled: undefined,
    };
    ctx.effect(() => () => {
      this.cancelScheduled();
      this.state.stopObserving?.();
      this.state.stopObserving = undefined;
      this.listeners.clear();
    });
  }

  private cancelScheduled() {
    if (this.state.scheduled !== undefined) {
      this.host?.cancelAnimationFrame(this.state.scheduled);
      this.state.scheduled = undefined;
    }
  }

  private refresh = () => {
    this.state.scheduled = undefined;
    const next = readSnapshot(this.host?.document);
    if (!sameSnapshot(this.state.current, next)) this.state.current = next;
    if (sameSnapshot(this.state.notified, next)) return;
    this.state.notified = this.state.current;
    for (const subscriber of [...this.listeners]) {
      // A plugin that is starting hears changes, so a snapshot read in apply
      // is never left behind. A stopped or reloaded one hears nothing.
      if (!pluginCallerLive(subscriber.ctx)) continue;
      try {
        subscriber.listener();
      } catch (error) {
        console.error("UI context listener failed", error);
      }
    }
  };

  private scheduleRefresh = () => {
    if (this.state.scheduled !== undefined) return;
    if (this.host?.requestAnimationFrame) {
      this.state.scheduled = this.host.requestAnimationFrame(this.refresh);
    } else {
      queueMicrotask(this.refresh);
    }
  };

  private attach() {
    if (this.state.stopObserving || !this.host) return;
    const host = this.host;
    const stopOverlays = observeOverlays(
      this.scheduleRefresh,
      host.document.body,
    );
    const onFocusOut = () => queueMicrotask(this.scheduleRefresh);
    host.addEventListener("focusin", this.scheduleRefresh, true);
    host.addEventListener("focusout", onFocusOut, true);
    this.state.stopObserving = () => {
      this.cancelScheduled();
      stopOverlays();
      host.removeEventListener("focusin", this.scheduleRefresh, true);
      host.removeEventListener("focusout", onFocusOut, true);
    };
  }

  private detachIfUnused() {
    if (this.listeners.size > 0 || !this.state.stopObserving) return;
    this.state.stopObserving();
    this.state.stopObserving = undefined;
  }

  snapshot(): UiContextSnapshot {
    // A plugin reads live state from apply on. A handle kept after its
    // plugin stopped or reloaded reads nothing live.
    if (!pluginCallerLive(this.ctx)) return INACTIVE_SNAPSHOT;
    const next = readSnapshot(this.host?.document);
    if (!sameSnapshot(this.state.current, next)) this.state.current = next;
    return this.state.current;
  }

  subscribe(listener: () => void): () => void {
    const subscriber: Subscriber = Object.freeze({ listener, ctx: this.ctx });
    // Registers inside the effect, so a stopped context throws before any
    // listener or observer is added.
    const dispose = this.ctx.effect(() => {
      this.listeners.add(subscriber);
      if (this.listeners.size === 1) {
        const snap = readSnapshot(this.host?.document);
        this.state.current = snap;
        this.state.notified = snap;
        this.attach();
      }
      return () => {
        this.listeners.delete(subscriber);
        this.detachIfUnused();
      };
    });
    return () => void dispose();
  }
}

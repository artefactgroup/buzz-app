// FOUNDATION: One dispatcher; plugin readiness/lifetime remain owned by Cordis.
import { TERMINAL_KEY_EVENT } from "./terminal-key-event";
import { Service, type Context } from "@deepseek-ai/cordis";
import {
  modalState,
  type ModalState,
} from "../../shared/design-system/overlayLayer";
import {
  createContributions,
  type Contribution,
} from "../../plugins/contributions";
import { pluginCallerActive } from "../../plugins/status";
import {
  inEditable,
  isBindingList,
  matches,
  normalizeShortcut,
  type KeyBinding,
  type NormalizedShortcut,
  type Shortcut,
} from "./bindings";
export type { KeyBinding, NormalizedShortcut, Shortcut } from "./bindings";
type HostShortcutDefinition = Shortcut & {
  /** Keyboard-only eligibility; programmatic host actions still use when(). */
  whenKeyboard?: ((event: KeyboardEvent) => boolean) | undefined;
  /** A recovery chord, such as Settings or Reload, that plugin keymap scopes
   * never see, so a broken plugin can't lock people out of it. */
  protectFromScopes?: boolean | undefined;
};
export type RegisteredShortcut = Contribution<NormalizedShortcut>;
/** Host-only: a field matches it itself, so it is listed in Settings but never reserved or run. */
export type HostShortcut = NormalizedShortcut &
  Pick<HostShortcutDefinition, "whenKeyboard"> &
  Readonly<{ local: boolean; protectFromScopes: boolean }>;
/** Keymap scope handler pushed onto `ctx.shortcuts.pushScope`. Return `true`
 * (or call `event.preventDefault()`) to consume the key before lower scopes,
 * target handlers, and normal shortcut dispatch run. Scopes never see keys
 * while a modal dialog is open, keys typed into a password field, or Buzz's
 * recovery chords such as Settings and Reload. */
// biome-ignore lint/suspicious/noConfusingVoidType: allows preventDefault-only handlers with void return type
export type KeymapScopeHandler = (event: KeyboardEvent) => boolean | void;
export type Shortcuts = {
  register(shortcut: Shortcut): void;
  /** Push a keymap scope onto the priority stack (topmost runs first, in
   * capture phase). Automatically removed when the returned disposer runs or
   * the plugin stops. */
  pushScope(handler: KeymapScopeHandler): () => void;
  snapshot(): readonly RegisteredShortcut[];
  subscribe(listener: () => void): () => void;
  /** Observes ordinary Reload Buzz without consuming it; absent on older hosts. */
  onReload?(listener: () => void | Promise<void>): () => void;
};
/** Device-local user rebinds, keyed by host id or namespaced contribution key. */
export type BindingOverrides = {
  /** A stored override is a nonempty alias list; anything else means the default. */
  resolve(key: string): readonly KeyBinding[] | undefined;
};
declare module "@deepseek-ai/cordis" {
  interface Context {
    shortcuts: Shortcuts;
  }
}

/** Events dispatched programmatically by the host itself (such as
 * `message.openActions`'s Shift+F10) bypass plugin keymap scopes so a scope
 * cannot swallow or recurse on them. */
const hostDispatchedEvents = new WeakSet<Event>();
export function markHostKeyEvent(event: Event) {
  hostDispatchedEvents.add(event);
}

const MODAL = 'dialog[open], [aria-modal="true"]';
/** Secret fields keep their keys from plugin scopes even when revealed as
 * plain text: mark them with `data-secret-input`. */
const SECRET_INPUT = 'input[type="password"], [data-secret-input]';
type Scope = {
  handler: KeymapScopeHandler;
  ctx: Context;
  /** False once removed, so a dispatch already under way skips it. */
  active: boolean;
};
function eligibleIn(
  shortcut: Shortcut,
  editable: boolean,
  modal: ModalState,
  keyboardEligible?: () => boolean,
) {
  try {
    return (
      (!editable || shortcut.allowInEditable) &&
      (!modal ||
        shortcut.allowInModal ||
        (modal === "visit" && shortcut.allowInVisit)) &&
      (!shortcut.when || shortcut.when()) &&
      (!keyboardEligible || keyboardEligible())
    );
  } catch (error) {
    console.error(`Shortcut predicate failed: ${shortcut.id}`, error);
    return false;
  }
}
function runShortcut(shortcut: Shortcut) {
  try {
    void Promise.resolve(shortcut.run()).catch((error) =>
      console.error(`Shortcut failed: ${shortcut.id}`, error),
    );
  } catch (error) {
    console.error(`Shortcut failed: ${shortcut.id}`, error);
  }
}
export class ShortcutsService extends Service implements Shortcuts {
  private readonly contributions;
  private readonly reloadObservers;
  private nextReloadObserver = 0;
  private readonly hostBindings = new Map<string, HostShortcut>();
  private readonly hostListeners = new Set<() => void>();
  private readonly scopes: Scope[] = [];
  private hostReady: readonly HostShortcut[] = Object.freeze([]);
  private readonly host: Window | undefined;
  constructor(
    ctx: Context,
    host: Window | undefined = typeof window === "undefined"
      ? undefined
      : window,
    overrides?: BindingOverrides,
  ) {
    super(ctx, "shortcuts");
    this.host = host;
    this.contributions = createContributions<NormalizedShortcut>(ctx);
    this.reloadObservers = createContributions<{
      id: string;
      listener: () => void | Promise<void>;
    }>(ctx);
    const apple = /Mac|iPhone|iPad/.test(host?.navigator.platform ?? "");
    // The effective chord is resolved at match time, so a rebind never requires
    // re-registration and survives plugin disable/enable. Anything that is not
    // a binding list (a malformed store entry, an inherited property under a
    // key such as "constructor") means the default, so dispatch cannot throw.
    const bindingsFor = (shortcut: NormalizedShortcut, key: string) => {
      const override = overrides?.resolve(key);
      return isBindingList(override) ? override : shortcut.binding;
    };
    // Scopes run in capture phase, before any dialog or field sees the key,
    // so Buzz keeps modals, secret entry and its recovery chords to itself.
    const scopesMayHandle = (event: KeyboardEvent) => {
      const path = event.composedPath();
      if (
        modalState(host?.document) ||
        path.some((target) => (target as Element).matches?.(MODAL)) ||
        (path[0] as Element | undefined)?.matches?.(SECRET_INPUT)
      )
        return false;
      for (const shortcut of this.hostBindings.values())
        if (
          shortcut.protectFromScopes &&
          matches(bindingsFor(shortcut, shortcut.id), event, apple)
        )
          return false;
      return true;
    };
    const dispatchScopes = (event: KeyboardEvent) => {
      if (
        this.scopes.length === 0 ||
        hostDispatchedEvents.has(event) ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.getModifierState("AltGraph") ||
        !scopesMayHandle(event)
      )
        return;
      const consume = () => {
        event.preventDefault();
        event.stopPropagation();
      };
      for (const entry of [...this.scopes].reverse()) {
        if (!entry.active || !pluginCallerActive(entry.ctx)) continue;
        try {
          if (entry.handler(event) === true || event.defaultPrevented)
            return consume();
        } catch (error) {
          console.error("Keymap scope handler failed", error);
          // It claimed the key before it threw: lower scopes don't get it.
          if (event.defaultPrevented) return consume();
        }
      }
    };
    const dispatch = (event: KeyboardEvent) => {
      if (
        hostDispatchedEvents.has(event) ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.getModifierState("AltGraph")
      )
        return;
      // Match registered bindings before inspecting the DOM: ordinary typing
      // rarely matches a chord, so avoid full-document modal queries,
      // composedPath scans and contribution sorting on every keystroke.
      let reserved: HostShortcut | undefined;
      for (const shortcut of this.hostBindings.values()) {
        if (
          shortcut.local ||
          !matches(bindingsFor(shortcut, shortcut.id), event, apple)
        )
          continue;
        if (!reserved) reserved = shortcut;
        if (isBindingList(overrides?.resolve(shortcut.id))) {
          reserved = shortcut;
          break;
        }
      }
      let matchingContributions:
        | ReturnType<typeof this.contributions.snapshot>[number][]
        | undefined;
      if (!reserved) {
        for (const shortcut of this.contributions.snapshot()) {
          if (matches(bindingsFor(shortcut, shortcut.key), event, apple)) {
            if (!matchingContributions) matchingContributions = [shortcut];
            else matchingContributions.push(shortcut);
          }
        }
        if (!matchingContributions) return;
      }
      const editable = inEditable(event);
      const modal =
        modalState(host?.document) ||
        event
          .composedPath()
          .some((target) => (target as Element).matches?.(MODAL));
      const shortcut = reserved
        ? eligibleIn(
            reserved,
            editable,
            modal,
            () => !reserved.whenKeyboard || reserved.whenKeyboard(event),
          )
          ? reserved
          : undefined
        : matchingContributions
            ?.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
            .find((candidate) => eligibleIn(candidate, editable, modal));
      if (!shortcut) return;
      event.preventDefault();
      if (event.repeat && !shortcut.repeat) return;
      runShortcut(shortcut);
    };
    // Only xterm needs an early handoff: ordinary editors still handle keys first.
    const terminalKey = (event: Event) =>
      dispatch((event as CustomEvent<KeyboardEvent>).detail);
    ctx.effect(() => {
      host?.addEventListener("keydown", dispatchScopes, true);
      host?.addEventListener(TERMINAL_KEY_EVENT, terminalKey);
      host?.addEventListener("keydown", dispatch);
      return () => {
        host?.removeEventListener("keydown", dispatchScopes, true);
        host?.removeEventListener("keydown", dispatch);
        host?.removeEventListener(TERMINAL_KEY_EVENT, terminalKey);
        for (const scope of this.scopes) scope.active = false;
        this.scopes.length = 0;
        this.hostBindings.clear();
        this.publishHost();
      };
    });
  }
  /** Host composition only: runs a host shortcut if it is eligible now, for
   * a non-keyboard request such as macOS mouse back/forward: the chord's own
   * eligibility, outside any editable. Plugins use `ctx.commands`. */
  runHost(id: string): boolean {
    if (this.ctx.pluginOwner)
      throw new Error("Only Buzz can run host shortcuts");
    const shortcut = this.hostBindings.get(id);
    if (
      !shortcut ||
      shortcut.local ||
      !eligibleIn(shortcut, false, modalState(this.host?.document))
    )
      return false;
    runShortcut(shortcut);
    return true;
  }
  snapshot = () => this.contributions.snapshot();
  subscribe = (listener: () => void) => this.contributions.subscribe(listener);
  register(shortcut: Shortcut) {
    this.contributions.register(this.ctx, normalizeShortcut(shortcut));
  }
  pushScope(handler: KeymapScopeHandler): () => void {
    const entry: Scope = { handler, ctx: this.ctx, active: false };
    // Pushes inside the effect, so a stopped context throws before the stack
    // changes, as contributions register.
    const dispose = this.ctx.effect(() => {
      entry.active = true;
      this.scopes.push(entry);
      return () => {
        entry.active = false;
        const index = this.scopes.indexOf(entry);
        if (index !== -1) this.scopes.splice(index, 1);
      };
    });
    return () => void dispose();
  }
  onReload(listener: () => void | Promise<void>): () => void {
    if (typeof listener !== "function")
      throw new TypeError("Reload observer must be a function");
    return this.reloadObservers.register(this.ctx, {
      id: String(this.nextReloadObserver++),
      listener,
    });
  }
  /** Host composition only: queue observers without delaying ordinary dispatch. */
  notifyReload() {
    if (this.ctx.pluginOwner)
      throw new Error("Only Buzz can notify reload observers");
    for (const entry of this.reloadObservers.snapshot()) {
      void Promise.resolve()
        .then(() => {
          // A plugin can disable, reload or unregister before this microtask runs.
          if (!this.reloadObservers.snapshot().includes(entry)) return;
          const listener = entry.listener;
          return listener();
        })
        .catch((error) =>
          console.error(`Reload observer failed: ${entry.pluginId}`, error),
        );
    }
  }
  /** Host composition only; not part of the injected plugin contract. */
  registerHost(shortcut: HostShortcutDefinition, { local = false } = {}) {
    if (this.ctx.pluginOwner)
      throw new Error("Only Buzz can register host shortcuts");
    const entry: HostShortcut = Object.freeze({
      ...normalizeShortcut(shortcut),
      local,
      whenKeyboard: shortcut.whenKeyboard,
      protectFromScopes: shortcut.protectFromScopes === true,
    });
    if (this.hostBindings.has(entry.id))
      throw new Error(`Host shortcut already registered: ${entry.id}`);
    this.hostBindings.set(entry.id, entry);
    this.publishHost();
    return () => {
      if (this.hostBindings.get(entry.id) !== entry) return;
      this.hostBindings.delete(entry.id);
      this.publishHost();
    };
  }
  /** Host-only read path for Settings; plugins keep seeing only contributions. */
  hostSnapshot() {
    if (this.ctx.pluginOwner)
      throw new Error("Only Buzz can read host shortcuts");
    return this.hostReady;
  }
  hostSubscribe(listener: () => void) {
    if (this.ctx.pluginOwner)
      throw new Error("Only Buzz can subscribe to host shortcuts");
    this.hostListeners.add(listener);
    return () => {
      this.hostListeners.delete(listener);
    };
  }
  private publishHost() {
    this.hostReady = Object.freeze([...this.hostBindings.values()]);
    for (const listener of this.hostListeners) listener();
  }
}

import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { PanelPane } from "../../features/panels/opening-pane";
import type {
  ChannelPanelContext,
  PanelContext,
  Panels,
  RegisteredPanel,
} from "../../features/panels/service";
import { Panel } from "../../shared/design-system/ui/Panel";
import { PanelDock } from "../../features/panels/PanelDock";
import { PanelView } from "../../features/panels/PanelView";
import { isBundledContribution } from "../../plugins/provenance";
import styles from "./Channels.module.css";
import { focusDock } from "./useCoveredByDock";

// Keep the PR shortcut beside the call control and Canvas beside the menu.
const trailingLaunchers = [
  "buzz.github/object",
  "buzz.huddles/huddles",
  "buzz.channels/canvas",
];

/** A retained side panel opening; it holds no DOM elements. */
export type ChannelDrawerOpening = Readonly<{
  panel: RegisteredPanel;
  context: ChannelPanelContext;
  target: string;
}>;
type Opening = ChannelDrawerOpening & {
  readonly trigger?: HTMLElement | null;
};
/** The page's tab workspace, which owns `channelPlacement: "tab"` panels. */
export type ChannelPanelTabs = {
  /** Side panels show only while the pane is open; closing it retains them. */
  paneOpen: boolean;
  pressed(panel: RegisteredPanel, context: ChannelPanelContext): boolean;
  toggle(
    panel: RegisteredPanel,
    context: ChannelPanelContext,
    target: string,
  ): void;
};
/** Page-local presentation; optional plugins retain their own work outside this mount. */
export function useChannelPanels(
  panels: Panels,
  context?: ChannelPanelContext,
  onOpen?: () => void,
  tabs?: ChannelPanelTabs,
  /** Opens a target as a channel tab; drawer panels and launchers share it.
   * A panel in the side column opens from the side pane. */
  opener?: Readonly<{
    canOpen(target: string): boolean;
    open(target: string, pane?: "side"): boolean;
  }>,
  openMembers?: () => void,
  /** The channel's side-column opening, retained across visits until closed. */
  side?: Readonly<{
    opening: ChannelDrawerOpening | undefined;
    set(opening: ChannelDrawerOpening | undefined): void;
    /** Focus after closing when the opening's trigger has since been replaced. */
    fallbackFocus?: RefObject<HTMLElement | null> | undefined;
  }>,
) {
  const available = useSyncExternalStore(
    panels.subscribe,
    panels.snapshot,
    panels.snapshot,
  );
  // Bottom drawers belong to this mount and channel. Side-column panels stay
  // with their channel in `side`, so returning shows them until closed.
  const [local, setLocal] = useState<Opening>();
  // A retained opening's trigger stays with this mount, never in the store.
  const triggers = useRef(new WeakMap<ChannelDrawerOpening, HTMLElement>());
  const opened = side?.opening ?? local;
  const setOpened = (next: Opening | undefined) => {
    if (side && next?.panel.channelPlacement === "side") {
      const { trigger, ...retained } = next;
      if (trigger) triggers.current.set(retained, trigger);
      setLocal(undefined);
      side.set(retained);
      return;
    }
    setLocal(next);
    if (side?.opening) side.set(undefined);
  };
  const mounted = useRef<ChannelPanelContext>(undefined);
  useLayoutEffect(() => {
    mounted.current = context;
    return () => {
      mounted.current = undefined;
    };
  }, [context]);
  const selected =
    opened &&
    context &&
    opened.context.scope === context.scope &&
    opened.context.channelId === context.channelId &&
    available.includes(opened.panel)
      ? opened
      : undefined;
  const retained = side?.opening;
  const forgetRetained = side?.set;
  useLayoutEffect(() => {
    if (local && local !== selected) setLocal(undefined);
    // A disabled or replaced contribution never reopens; an unavailable
    // channel only hides its panel until access returns.
    if (retained && !available.includes(retained.panel))
      forgetRetained?.(undefined);
  }, [local, selected, retained, forgetRetained, available]);
  const shown =
    selected?.panel.channelPlacement !== "side" || tabs?.paneOpen !== false
      ? selected
      : undefined;
  const activeOpening = useRef<Opening>(undefined);
  useLayoutEffect(() => {
    activeOpening.current = selected;
    return () => {
      activeOpening.current = undefined;
    };
  }, [selected]);
  // A launcher under a floating dock is inert until the close commits, so its
  // target resolves then. A dock that still covers it keeps focus instead.
  const focusUncovered =
    useRef<() => HTMLElement | null | undefined>(undefined);
  useLayoutEffect(() => {
    const resolve = focusUncovered.current;
    focusUncovered.current = undefined;
    const target = resolve?.();
    const cover = target?.isConnected && target.closest("[inert]");
    if (cover) focusDock(cover.parentElement);
    else if (target?.isConnected) target.focus();
  });
  const hide = (opening: Opening) => {
    if (activeOpening.current !== opening) return;
    setOpened(undefined);
    // A retained opening restored by a remounted page has no trigger.
    const trigger = opening.trigger ?? triggers.current.get(opening);
    const resolve = () =>
      trigger?.isConnected ? trigger : side?.fallbackFocus?.current;
    const target = resolve();
    if (target?.closest("[inert]")) focusUncovered.current = resolve;
    else target?.focus();
  };
  const openerCanOpen = opener?.canOpen;
  const canOpen = useCallback(
    (target: string) => !!openerCanOpen?.(target),
    [openerCanOpen],
  );
  const openingContext = (opening: Opening): PanelContext => ({
    channelId: opening.context.channelId,
    canOpen,
    open: (target) =>
      activeOpening.current === opening &&
      !!(opening.panel.channelPlacement === "side"
        ? opener?.open(target, "side")
        : opener?.open(target)),
  });
  const bound = (binding: ChannelPanelContext, panel: RegisteredPanel) =>
    mounted.current === binding && panels.snapshot().includes(panel);
  return {
    close: () => setOpened(undefined),
    launchers: context && (
      <div className={styles.channelLaunchers}>
        {available
          .filter((panel) => panel.channelLauncher)
          .sort(
            (a, b) =>
              trailingLaunchers.indexOf(a.key) -
              trailingLaunchers.indexOf(b.key),
          )
          .map((panel) => {
            const Launcher = panel.channelLauncher;
            if (!Launcher) return null;
            const tabbed = panel.channelPlacement === "tab";
            if (tabbed && !tabs) return null;
            const launcher = (
              <Launcher
                key={`${panel.key}:${panel.revision}`}
                context={context}
                pressed={
                  tabbed
                    ? !!tabs?.pressed(panel, context)
                    : shown?.panel === panel
                }
                openMembers={
                  openMembers
                    ? () => {
                        if (bound(context, panel)) openMembers();
                      }
                    : undefined
                }
                available={() => bound(context, panel)}
                // Presentation can ask during render, before the binding is live.
                canOpen={(target) =>
                  panels.snapshot().includes(panel) && !!opener?.canOpen(target)
                }
                open={(target) =>
                  bound(context, panel) && !!opener?.open(target)
                }
                toggle={(target) => {
                  if (!bound(context, panel)) return;
                  if (tabbed) tabs?.toggle(panel, context, target);
                  else if (shown?.panel === panel) hide(shown);
                  else {
                    onOpen?.();
                    setOpened({
                      panel,
                      context,
                      target,
                      trigger:
                        document.activeElement instanceof HTMLElement
                          ? document.activeElement
                          : null,
                    });
                  }
                }}
              />
            );
            return isBundledContribution(panel) ? (
              launcher
            ) : (
              <span
                key={`${panel.key}:${panel.revision}`}
                className={styles.pluginLauncher}
              >
                {launcher}
              </span>
            );
          })}
      </div>
    ),
    side: selected?.panel.channelPlacement === "side" && (
      // Its own landing, like PanelCard's, for focus handed to a floating dock.
      <Panel
        flat
        tabIndex={-1}
        aria-label={`${selected.panel.title} panel`}
        onKeyDown={(event) => {
          // Shift+Escape is Mark all as read, not a dismissal.
          if (event.key === "Escape" && !event.shiftKey) {
            event.stopPropagation();
            hide(selected);
          }
        }}
      >
        {/* It sits in the side pane, so its links open there. */}
        <PanelPane.Provider value="side">
          <PanelView
            panel={selected.panel}
            opening={selected}
            target={selected.target}
            channelContext={context}
            context={openingContext(selected)}
            close={() => hide(selected)}
          />
        </PanelPane.Provider>
      </Panel>
    ),
    content: (
      <PanelDock
        open={!!selected && selected.panel.channelPlacement !== "side"}
        className={styles.channelDrawer}
      >
        {selected && selected.panel.channelPlacement !== "side" && (
          <section aria-label={`${selected.panel.title} drawer`}>
            <PanelView
              panel={selected.panel}
              opening={selected}
              target={selected.target}
              channelContext={context}
              context={openingContext(selected)}
              close={() => hide(selected)}
            />
          </section>
        )}
      </PanelDock>
    ),
  };
}

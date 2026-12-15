import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChannelHeaderMenu } from "../../bundled/channels/ChannelHeaderMenu";
import { canStartLinkedChat } from "../../bundled/channels/StartLinkedChat";
import { channelTabs } from "../../bundled/channels/useChannelTabState";
import { channelIcon } from "../channels/channel-icon";
import { NavigationCard } from "../../shared/design-system/ui/NavigationItem";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { MenuIcon, MenuItem } from "../../shared/design-system/ui/Menu";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import { PlusIcon } from "../../shared/design-system/icons";
import type { ChannelSummary } from "../relay/contracts";
import { viewerMember } from "../relay/membership";
import type { RelaySession } from "../relay/session";
import type {
  SoloChannelGroupProps,
  SoloRowControl,
} from "./solo-navigation-contract";
import { headerCreateAction } from "./header-create-action";
import { placeAfterName } from "./place-after-name";
import { RegionDestinationContext } from "./SoloDestination";
import { SoloDisclosure } from "./SoloDisclosure";
import { SpringLoadedNavigationItem } from "./SpringLoadedNavigationItem";
import { conversationTarget, matchesConversation } from "./routes";
import rowStyles from "../../bundled/channels/SoloWorkspaces.module.css";
import styles from "./RegionChannelGroup.module.css";

const ChannelGroupsContext = createContext<ReadonlyMap<string, ChannelSummary>>(
  new Map(),
);

/** One local roster lookup shared by every group; mounting groups starts no reads. */
export function RegionChannelGroups({
  session,
  children,
}: {
  session: RelaySession;
  children: ReactNode;
}) {
  const list = useSyncExternalStore(
    session.channels.subscribeList,
    session.channels.list,
    session.channels.list,
  );
  const channels = useMemo(
    () => new Map(list.channels.map((channel) => [channel.id, channel])),
    [list],
  );
  return (
    <ChannelGroupsContext value={channels}>{children}</ChannelGroupsContext>
  );
}

/** A group that asked for a Team row. `activate` runs one of its row controls. */
type TeamRowOwner = { activate?: ((id: string) => void) | undefined };
/** What the row needs from a control before it mounts: its geometry and menu item. */
type TeamRowControlShape = Readonly<{
  id: string;
  icon: boolean;
  text?: string | undefined;
  menuLabel?: string | undefined;
}>;
type TeamRowGroup = Readonly<{
  owner: TeamRowOwner | undefined;
  slot: HTMLElement | undefined;
  /** The owner's row controls; the row reserves their place after the name. */
  controls: readonly TeamRowControlShape[] | undefined;
  /** Where the row shows the controls, a sibling of its button. */
  controlSlot: HTMLElement | undefined;
  /** The owner's `tileAttention`, for the channel's tile. */
  attention: string | undefined;
}>;
type TeamRowEntry = {
  owners: TeamRowOwner[];
  slots: HTMLElement[];
  controls: {
    owner: TeamRowOwner;
    shapes: readonly TeamRowControlShape[];
  }[];
  controlSlots: HTMLElement[];
  attention: { owner: TeamRowOwner; text: string }[];
  snapshot?: TeamRowGroup;
};
const teamRowStores = new WeakMap<
  RelaySession,
  ReturnType<typeof createTeamRowGroups>
>();

/** Which group holds each channel's Team row, and where that row shows it. */
function createTeamRowGroups() {
  const entries = new Map<string, TeamRowEntry>();
  const listeners = new Map<string, Set<() => void>>();
  const publish = (id: string) => {
    const entry = entries.get(id);
    if (
      entry &&
      entry.owners.length +
        entry.slots.length +
        entry.controls.length +
        entry.controlSlots.length +
        entry.attention.length
    ) {
      // The first group keeps the row; the newest mounted row shows it.
      const owner = entry.owners[0];
      entry.snapshot = {
        owner,
        slot: entry.slots.at(-1),
        controls:
          owner &&
          entry.controls.find((controls) => controls.owner === owner)?.shapes,
        controlSlot: entry.controlSlots.at(-1),
        attention:
          owner &&
          entry.attention.find((attention) => attention.owner === owner)?.text,
      };
    } else entries.delete(id);
    for (const listener of [...(listeners.get(id) ?? [])]) listener();
  };
  const hold = <T,>(
    id: string,
    key: "owners" | "slots" | "controls" | "controlSlots" | "attention",
    item: T,
  ) => {
    const entry = entries.get(id) ?? {
      owners: [],
      slots: [],
      controls: [],
      controlSlots: [],
      attention: [],
    };
    entries.set(id, entry);
    (entry[key] as T[]).push(item);
    publish(id);
    return () => {
      const items = entries.get(id)?.[key] as T[] | undefined;
      const index = items?.indexOf(item) ?? -1;
      if (index < 0) return;
      items?.splice(index, 1);
      publish(id);
    };
  };
  return {
    get: (id: string) => entries.get(id)?.snapshot,
    subscribe(id: string, listener: () => void) {
      const set = listeners.get(id) ?? new Set();
      listeners.set(id, set.add(listener));
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(id);
      };
    },
    claim: (id: string, owner: TeamRowOwner) => hold(id, "owners", owner),
    show: (id: string, slot: HTMLElement) => hold(id, "slots", slot),
    controls: (
      id: string,
      owner: TeamRowOwner,
      shapes: readonly TeamRowControlShape[],
    ) => hold(id, "controls", { owner, shapes }),
    showControls: (id: string, slot: HTMLElement) =>
      hold(id, "controlSlots", slot),
    attention: (id: string, owner: TeamRowOwner, text: string) =>
      hold(id, "attention", { owner, text }),
  };
}

function teamRowGroups(session: RelaySession) {
  let store = teamRowStores.get(session);
  if (!store) {
    store = createTeamRowGroups();
    teamRowStores.set(session, store);
  }
  return store;
}

function useTeamRowGroup(session: RelaySession | undefined, channelId: string) {
  const store = session && teamRowGroups(session);
  const subscribe = useCallback(
    (listener: () => void) =>
      store?.subscribe(channelId, listener) ?? (() => {}),
    [store, channelId],
  );
  const snapshot = () => store?.get(channelId);
  return [useSyncExternalStore(subscribe, snapshot, snapshot), store] as const;
}

/** A Team row's control parts: `space` follows the name inside the row's
 * button, and `slot`, a sibling of that button, shows the controls over it. */
export const TeamRowControlsContext = createContext<
  Readonly<{ space: ReactNode; slot: ReactNode }> | undefined
>(undefined);

/** Why a Team channel's tile needs the viewer, from its group's `tileAttention`. */
export const TeamRowTileAttentionContext = createContext<string | undefined>(
  undefined,
);

/** Returns focus to a channel's Team row, or to a surviving heading when a
 * contribution hid the row. */
function focusTeamRow(channelId: string, section: string) {
  const candidates = [
    document.querySelector<HTMLElement>(
      `button[data-channel-id="${CSS.escape(channelId)}"]`,
    ),
    document.querySelector<HTMLElement>(
      `[data-sidebar-section="${CSS.escape(section)}"] summary`,
    ),
    document.querySelector<HTMLElement>("[data-solo-heading]"),
    ...document.querySelectorAll<HTMLElement>(
      '[data-sidebar-section^="solo-region:"] summary',
    ),
  ];
  for (const candidate of candidates) {
    if (!candidate || candidate.closest("[hidden], [inert]")) continue;
    candidate.focus();
    if (document.activeElement === candidate) return;
  }
}

/** Frames a Team channel row with the region group that asked for its place. */
export function TeamRowChannelGroup({
  session,
  channelId,
  tiled = false,
  children,
}: {
  session: RelaySession;
  channelId: string;
  /** The row is a tile in a card shown as icons. */
  tiled?: boolean;
  children: ReactNode;
}) {
  const [group, store] = useTeamRowGroup(session, channelId);
  const slot = useCallback(
    (node: HTMLDivElement) => store?.show(channelId, node),
    [store, channelId],
  );
  const controlSlot = useCallback(
    (node: HTMLDivElement) => {
      const hide = store?.showControls(channelId, node);
      const unplace = placeAfterName(node, "data-team-row-control-space");
      return () => {
        unplace();
        hide?.();
      };
    },
    [store, channelId],
  );
  const shapes = group?.controls;
  const controls = useMemo(
    () =>
      shapes?.length
        ? {
            space: (
              <span
                className={`${styles.controlSpace} text-caption`}
                data-team-row-control-space=""
                aria-hidden="true"
              >
                {shapes.map((shape) => (
                  <span
                    key={shape.id}
                    className={styles.control}
                    data-icon={shape.icon ? "" : undefined}
                    data-text={shape.text ? "" : undefined}
                  >
                    {shape.icon && <span className={styles.controlIcon} />}
                    {shape.text && (
                      <span className={styles.controlText}>{shape.text}</span>
                    )}
                  </span>
                ))}
              </span>
            ),
            slot: (
              <div
                ref={controlSlot}
                className={styles.controlSlot}
                data-team-row-control-slot=""
              />
            ),
          }
        : undefined,
    [shapes, controlSlot],
  );
  if (!group?.owner) return children;
  // A tile has no room for the group: without a slot, it stays unmounted.
  if (tiled)
    return (
      <TeamRowTileAttentionContext value={group.attention}>
        {children}
      </TeamRowTileAttentionContext>
    );
  return (
    <div className={styles.teamRow} data-team-row-channel-group={channelId}>
      <TeamRowControlsContext value={controls}>
        {children}
      </TeamRowControlsContext>
      <div ref={slot} className={styles.teamRowSlot} />
    </div>
  );
}

/** The Actions menu items of a Team row's controls, in control order, for
 * the controls that give one, while the row shows them. */
export function TeamRowControlMenuItems({
  session,
  channelId,
}: {
  session: RelaySession;
  channelId: string;
}) {
  const [group] = useTeamRowGroup(session, channelId);
  const owner = group?.owner;
  if (!group?.controls || !group.controlSlot || !owner?.activate) return null;
  return group.controls.map(
    (shape) =>
      shape.menuLabel !== undefined && (
        <MenuItem key={shape.id} onClick={() => owner.activate?.(shape.id)}>
          {shape.menuLabel}
        </MenuItem>
      ),
  );
}

/** One row control; keyboard focus returns to its row, or a surviving
 * heading, if the control goes away. */
function TeamRowControl({
  channelId,
  control,
  onActivate,
}: {
  channelId: string;
  control: SoloRowControl;
  onActivate(): void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    // Read while the row is mounted: a hidden row can detach the control first.
    const section =
      node
        .closest("[data-sidebar-section]")
        ?.getAttribute("data-sidebar-section") ?? "";
    let held = document.activeElement === node;
    const enter = () => {
      held = true;
    };
    const leave = (event: FocusEvent) => {
      if (event.relatedTarget) held = false;
      // Focus moved to the page, not out with a removed control.
      else
        queueMicrotask(() => {
          if (node.isConnected) held = false;
        });
    };
    node.addEventListener("focus", enter);
    node.addEventListener("blur", leave);
    return () => {
      node.removeEventListener("focus", enter);
      node.removeEventListener("blur", leave);
      if (!held && document.activeElement !== node) return;
      queueMicrotask(() => {
        if (document.activeElement !== document.body || node.isConnected)
          return;
        focusTeamRow(channelId, section);
      });
    };
  }, [channelId]);
  const button = (
    <Button
      ref={ref}
      variant="subtle"
      size="xs"
      data-team-row-control=""
      data-icon={hasIcon(control.icon) ? "" : undefined}
      data-text={control.text ? "" : undefined}
      aria-label={control.label}
      aria-current={control.selected ? "page" : undefined}
      title={control.wrapControls ? undefined : control.label}
      // The row's drag and spring-loading start on pointerdown.
      onPointerDown={(event) => event.stopPropagation()}
      onClick={onActivate}
    >
      {hasIcon(control.icon) && (
        <span className={styles.controlIcon} aria-hidden="true">
          {control.icon}
        </span>
      )}
      {control.text && (
        <span className={styles.controlText}>{control.text}</span>
      )}
    </Button>
  );
  // Like SoloHeaderLeading, wrapControls gets a container of the button.
  const wrapped = <span className={styles.controlWrap}>{button}</span>;
  return control.wrapControls?.(wrapped) ?? wrapped;
}

/** Whether an icon draws anything: conditional JSX can pass `false` or "". */
function hasIcon(icon: ReactNode) {
  return icon != null && typeof icon !== "boolean" && icon !== "";
}

/** Row controls the host can draw: each needs an icon or text. */
function drawableControls(controls: SoloChannelGroupProps["rowControls"]) {
  return (controls ?? []).filter(
    (control) => hasIcon(control.icon) || !!control.text,
  );
}

export function RegionChannelGroup(props: SoloChannelGroupProps) {
  const context = useContext(RegionDestinationContext);
  const channels = useContext(ChannelGroupsContext);
  const trigger = useRef<HTMLButtonElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLButtonElement>(null);
  const channel = channels.get(props.channelId);
  const expandable = props.expandable !== false;
  const expanded = expandable && props.expanded;
  const eligible = (item: ChannelSummary | undefined) =>
    !!(
      context?.active() &&
      context.session.viewer &&
      item &&
      (item.channelType === "stream" || item.channelType === "forum") &&
      viewerMember(item, context.session.viewer)
    );
  const shown = !!context && eligible(channel);
  const [owner] = useState<TeamRowOwner>(() => ({}));
  const [teamRow, teamRows] = useTeamRowGroup(
    shown && props.placement === "team-row" ? context.session : undefined,
    props.channelId,
  );
  useLayoutEffect(
    () => teamRows?.claim(props.channelId, owner),
    [teamRows, props.channelId, owner],
  );
  const rowControls = drawableControls(props.rowControls);
  // The row lays out from the controls' shapes: republish only when they change.
  const shapesKey = JSON.stringify(
    rowControls.map(
      (control): TeamRowControlShape => ({
        id: control.id,
        icon: hasIcon(control.icon),
        text: control.text || undefined,
        menuLabel: control.menuItem?.label,
      }),
    ),
  );
  const shapes = useMemo(
    () => JSON.parse(shapesKey) as readonly TeamRowControlShape[],
    [shapesKey],
  );
  useLayoutEffect(
    () =>
      shapes.length
        ? teamRows?.controls(props.channelId, owner, shapes)
        : undefined,
    [teamRows, props.channelId, owner, shapes],
  );
  const activateControl = (id: string) => {
    const latest = context?.session.channels
      .list()
      .channels.find((item) => item.id === props.channelId);
    if (eligible(latest))
      rowControls.find((control) => control.id === id)?.onActivate();
  };
  const tileAttention = props.tileAttention || undefined;
  useLayoutEffect(
    () =>
      tileAttention
        ? teamRows?.attention(props.channelId, owner, tileAttention)
        : undefined,
    [teamRows, props.channelId, owner, tileAttention],
  );
  // The Actions menu runs a control through the row's owner.
  useLayoutEffect(() => {
    owner.activate = rowControls.length ? activateControl : undefined;
  });
  const inTeamRow = !!teamRows && (!teamRow?.owner || teamRow.owner === owner);
  const portalSlot = inTeamRow ? teamRow?.slot : undefined;
  // The disclosure and create action leave with the group: return focus to its row.
  // A move to the region removes them before this cleanup runs, so track focus.
  const slotFocus = useRef<{ destination: boolean; collapsible: boolean }>(
    undefined,
  );
  useLayoutEffect(() => {
    if (!portalSlot) return;
    const channelId = props.channelId;
    // The row's section, read while the row is still mounted.
    const section =
      portalSlot
        .closest("[data-sidebar-section]")
        ?.getAttribute("data-sidebar-section") ?? "";
    const classify = (target: EventTarget | null) =>
      target instanceof Element
        ? {
            destination: !!target.closest("[data-solo-destination-root]"),
            collapsible: !!target.closest(
              "[data-solo-disclosure], [data-team-row-body]",
            ),
          }
        : undefined;
    if (document.activeElement && portalSlot.contains(document.activeElement)) {
      slotFocus.current = classify(document.activeElement);
    }
    const enter = (event: FocusEvent) => {
      slotFocus.current = classify(event.target);
    };
    const leave = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && portalSlot.contains(next)) return;
      if (next) slotFocus.current = undefined;
      // Focus moved to the page, not out with a removed control.
      else if (event.target instanceof Node) {
        const target = event.target;
        queueMicrotask(() => {
          if (target.isConnected) slotFocus.current = undefined;
        });
      }
    };
    portalSlot.addEventListener("focusin", enter);
    portalSlot.addEventListener("focusout", leave);
    return () => {
      portalSlot.removeEventListener("focusin", enter);
      portalSlot.removeEventListener("focusout", leave);
      const focus = slotFocus.current;
      slotFocus.current = undefined;
      const focused = document.activeElement;
      const held = focused && portalSlot.contains(focused);
      if (!focus || (!held && focused !== document.body)) return;
      // Destinations restore their own same-row/neighbor focus.
      if (focus.destination) return;
      queueMicrotask(() => {
        const current = document.activeElement;
        if (current !== document.body && !portalSlot.contains(current)) return;
        focusTeamRow(channelId, section);
      });
    };
  }, [portalSlot, props.channelId]);
  // When a Team-row group becomes non-expandable while its slot stays mounted,
  // focus inside the removed disclosure or body returns to the row.
  useLayoutEffect(() => {
    if (!portalSlot || !expandable) return;
    const channelId = props.channelId;
    const section =
      portalSlot
        .closest("[data-sidebar-section]")
        ?.getAttribute("data-sidebar-section") ?? "";
    return () => {
      const focus = slotFocus.current;
      if (!focus || focus.destination || !focus.collapsible) return;
      slotFocus.current = undefined;
      queueMicrotask(() => {
        if (document.activeElement !== document.body) return;
        focusTeamRow(channelId, section);
      });
    };
  }, [portalSlot, expandable, props.channelId]);
  // When an in-region group becomes non-expandable, focus inside the removed
  // disclosure or body returns to the group's channel heading button.
  const regionFocus = useRef<{ destination: boolean; collapsible: boolean }>(
    undefined,
  );
  useLayoutEffect(() => {
    const node = groupRef.current;
    if (!node || !shown || inTeamRow || !expandable) return;
    const classify = (target: EventTarget | null) =>
      target instanceof Element
        ? {
            destination: !!target.closest("[data-solo-destination-root]"),
            collapsible: !!target.closest(
              "[data-solo-disclosure], .navigation-card-body",
            ),
          }
        : undefined;
    if (document.activeElement && node.contains(document.activeElement)) {
      regionFocus.current = classify(document.activeElement);
    }
    const enter = (event: FocusEvent) => {
      regionFocus.current = classify(event.target);
    };
    const leave = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && node.contains(next)) return;
      if (next) regionFocus.current = undefined;
      else if (event.target instanceof Node) {
        const target = event.target;
        queueMicrotask(() => {
          if (target.isConnected) regionFocus.current = undefined;
        });
      }
    };
    node.addEventListener("focusin", enter);
    node.addEventListener("focusout", leave);
    return () => {
      node.removeEventListener("focusin", enter);
      node.removeEventListener("focusout", leave);
      const focus = regionFocus.current;
      regionFocus.current = undefined;
      if (!focus || focus.destination || !focus.collapsible) return;
      queueMicrotask(() => {
        if (document.activeElement !== document.body) return;
        const heading = headingRef.current;
        if (heading?.isConnected && !heading.closest("[hidden], [inert]")) {
          heading.focus();
        }
      });
    };
  }, [shown, inTeamRow, expandable]);
  if (!context || !shown || !channel) return null;
  const { session, navigator, scope, active } = context;
  const current = () =>
    session.channels
      .list()
      .channels.find((item) => item.id === props.channelId);
  // The create action keeps its channel rules: a live, unarchived channel the viewer
  // can write to. Starting a chat from a message needs only a writer.
  const writable = (item: ChannelSummary) =>
    canStartLinkedChat(session) &&
    !item.cached &&
    !item.archived &&
    !item.readOnly;
  const sourceCreateAction = headerCreateAction(props);
  const createAction =
    sourceCreateAction && writable(channel)
      ? {
          label: sourceCreateAction.label,
          onActivate: () => {
            const latest = current();
            if (eligible(latest) && latest && writable(latest))
              sourceCreateAction.onActivate();
          },
        }
      : undefined;
  const createButton = createAction && (
    <IconButton
      size="compact"
      data-solo-channel-create-action=""
      aria-label={`${createAction.label} in ${channel.name}`}
      title={createAction.label}
      icon={<PlusIcon size={15} strokeWidth={2.5} />}
      onClick={() => createAction.onActivate()}
    />
  );
  // The Team row's own icon is its leading slot: header extras stay in the region.
  const leading = inTeamRow ? undefined : props.headerLeading;
  const activateLeading = () => {
    if (eligible(current())) leading?.onActivate();
  };
  const boundLeading = leading && { ...leading, onActivate: activateLeading };
  const accessory =
    typeof props.headerAccessory === "boolean"
      ? undefined
      : props.headerAccessory;
  const disclosure =
    expandable || boundLeading ? (
      <SoloDisclosure
        leading={boundLeading}
        expandable={expandable}
        label={props.disclosureLabel}
        summary=""
        expanded={expanded}
        controls={props.controls}
        onToggle={() => {
          if (eligible(current())) props.onToggle();
        }}
      />
    ) : null;
  const select = () => {
    if (eligible(current())) props.onSelect();
  };
  const body = expandable ? (
    <div id={props.controls} hidden={!expanded}>
      {props.children}
    </div>
  ) : undefined;
  // A second group asking for the same row renders in place.
  if (inTeamRow) {
    const controlSlot =
      rowControls.length && teamRow?.controls?.length
        ? teamRow.controlSlot
        : undefined;
    return (
      <>
        {controlSlot &&
          createPortal(
            rowControls.map((control) => (
              <TeamRowControl
                key={control.id}
                channelId={props.channelId}
                control={control}
                onActivate={() => activateControl(control.id)}
              />
            )),
            controlSlot,
          )}
        {portalSlot &&
          createPortal(
            <>
              {disclosure}
              {createButton}
              {body && (
                /* Rows read the region's sidebar measurements. */
                <div
                  className={`${styles.teamRowBody} ${rowStyles.sidebarContents}`}
                  data-team-row-body=""
                >
                  {body}
                </div>
              )}
            </>,
            portalSlot,
          )}
      </>
    );
  }
  const Icon = channelIcon(channel);
  const openDetails = async () => {
    if (!eligible(current())) return;
    const opening = navigator.open(conversationTarget(scope, channel.id), {
      sidebar: "preserve",
    });
    const attempt = navigator.snapshot().attempt;
    const result = await opening;
    if (
      result.status !== "opened" ||
      attempt.signal.aborted ||
      !active() ||
      !eligible(current()) ||
      !matchesConversation(navigator.snapshot().entry.target, scope, channel.id)
    )
      return;
    channelTabs(session).openSettings(channel.id, attempt.id);
  };
  return (
    <div
      ref={groupRef}
      className={styles.group}
      data-solo-channel-group={channel.id}
    >
      <NavigationCard tone="tonal" body={body}>
        {/* Keep `disclosure` for the row-heading padding/action layout even when
            the disclosure caret and body are omitted (`expandable={false}`). */}
        <NavigationSectionHeading
          disclosure
          revealActions="in-flow"
          trailing={{
            metadata: props.headerMetadata,
            accessory: accessory != null && (
              <div
                className={`${styles.headerAccessory} flex shrink-0 items-center`}
              >
                {accessory}
              </div>
            ),
          }}
          actions={
            <>
              <ChannelHeaderMenu
                key={channel.id}
                channel={channel}
                session={session}
                trigger={trigger}
                size="compact"
                label={`Actions for ${channel.name}`}
                openDetails={() => void openDetails()}
                leadingAction={
                  leading && (
                    <MenuItem onClick={activateLeading}>
                      {leading.label}
                    </MenuItem>
                  )
                }
                startChat={
                  createAction && (
                    <MenuItem onClick={() => createAction.onActivate()}>
                      {createAction.label}
                    </MenuItem>
                  )
                }
                afterDetails={(close) =>
                  props.headerMenuActions?.map((action) => {
                    const item = (
                      <MenuItem
                        key={action.id}
                        label={action.label}
                        onBlur={(event) => {
                          // The menu restores focus to itself as the pointer
                          // leaves the item. Let the hint track that pointer.
                          if (
                            action.hint &&
                            event.relatedTarget ===
                              event.currentTarget.closest('[role="menu"]')
                          )
                            event.preventBaseUIHandler();
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.key !== "Escape" ||
                            event.nativeEvent.isComposing ||
                            !event.currentTarget.hasAttribute(
                              "aria-describedby",
                            )
                          )
                            return;
                          // The hint would otherwise consume Escape before the menu.
                          event.preventDefault();
                          event.stopPropagation();
                          close();
                        }}
                        onClick={() => {
                          if (eligible(current()))
                            void context.runAction(() => action.onSelect());
                        }}
                      >
                        {action.icon != null && (
                          <MenuIcon>{action.icon}</MenuIcon>
                        )}
                        {action.label}
                      </MenuItem>
                    );
                    return action.hint ? (
                      <Tooltip
                        key={action.id}
                        content={action.hint}
                        side="right"
                      >
                        {item}
                      </Tooltip>
                    ) : (
                      item
                    );
                  })
                }
              />
              {createButton}
            </>
          }
        >
          <div className={styles.heading}>
            {boundLeading && disclosure}
            <SpringLoadedNavigationItem
              ref={headingRef}
              label={channel.name}
              title={channel.name}
              icon={<Icon size={14} />}
              selected={!!props.selected}
              onClick={select}
              onSpring={select}
            />
            {!boundLeading && disclosure}
          </div>
        </NavigationSectionHeading>
      </NavigationCard>
    </div>
  );
}

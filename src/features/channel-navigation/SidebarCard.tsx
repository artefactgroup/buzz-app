import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuIcon,
  MenuItem,
  MenuSeparator,
} from "../../shared/design-system/ui/Menu";
import { SpringLoadedNavigationItem } from "./SpringLoadedNavigationItem";
import { OwnedContribution } from "../../plugins/OwnedContribution";
import styles from "../../bundled/channels/Channels.module.css";
import { SidebarCardFrame } from "../../bundled/channels/SidebarCardFrame";
import type { Navigation } from "../navigation/controller";
import { targetKey, type OpenTarget } from "../navigation/targets";
import { relayPartition } from "../relay/partition";
import {
  checkCardMenuActions,
  type RegisteredSidebarCard,
  type SidebarCardMenuAction,
  type SidebarCardRowProps,
  type SidebarSections,
} from "./sidebar-sections-service";
import {
  DroppableSidebarSection,
  useSidebarCardDnd,
} from "./ChannelSidebarDnd";
import { sidebarTarget } from "./routes";

function isWholeChannelDestination(
  destination: OpenTarget,
): destination is Extract<OpenTarget, { kind: "conversation" }> {
  return (
    destination.kind === "conversation" &&
    targetKey(destination) === targetKey(sidebarTarget(destination))
  );
}

function isSelectedDestination(destination: OpenTarget, target: OpenTarget) {
  const selectedKey = targetKey(target);
  if (targetKey(destination) === selectedKey) return true;
  if (isWholeChannelDestination(destination) && target.kind === "conversation")
    return targetKey(destination) === targetKey(sidebarTarget(target));
  if (
    destination.kind !== "page" ||
    target.kind !== "page" ||
    destination.scope !== undefined ||
    target.scope === undefined ||
    target.scope === null
  )
    return false;

  // An omitted page scope retains the current community.
  return targetKey({ ...destination, scope: target.scope }) === selectedKey;
}

type Move = { up?: () => void; down?: () => void } | undefined;

/** Every sidebar card's frame: Buzz's own chrome around the card's body. */
export function SidebarCard({
  entry,
  registry,
  scope,
  navigator,
  target,
  open,
  onToggle,
  groupIndex,
  reorderable,
  move,
  onRowsCommitted,
}: {
  entry: RegisteredSidebarCard;
  registry: Pick<SidebarSections, "snapshot">;
  /** The sidebar's community and viewer partition, for matching host rows. */
  scope?: string | undefined;
  navigator: Navigation;
  target: OpenTarget;
  open: boolean;
  onToggle: (open: boolean) => void;
  groupIndex: number;
  reorderable: boolean;
  move: Move;
  onRowsCommitted?: () => void;
}) {
  // A failed card stops rendering its body; Retry renders it again.
  const [attempt, setAttempt] = useState(0);
  const retry = useRef<HTMLButtonElement>(null);
  const sectionKey = `plugin:${entry.key}`;
  useLayoutEffect(() => {
    // Retry remounts the card: focus the new Retry, or the recovered header.
    if (!attempt || document.activeElement !== document.body) return;
    (
      retry.current ??
      document.querySelector<HTMLElement>(
        `[data-sidebar-section="${CSS.escape(sectionKey)}"] details > summary`,
      )
    )?.focus({ preventScroll: true });
  }, [attempt, sectionKey]);
  const place = { sectionKey, title: entry.title, reorderable, groupIndex };
  // Cards move among Buzz's own sections, but no conversation drops on one.
  const titled = {
    ...place,
    accepts: [],
    open,
    onToggle,
    // Move up and Move down show only on a card that can move.
    move: reorderable ? move : undefined,
    hideMoreActions: !reorderable,
  };
  return (
    <OwnedContribution
      entry={entry}
      registry={registry}
      resetIdentity={attempt}
      fallback={
        // Even a card without a header fails into a titled frame: its Retry
        // needs the card's name beside it.
        <DroppableSidebarSection {...titled}>
          <p role="alert">
            {entry.title} is unavailable. Other sidebar sections remain
            available.
          </p>
          <Button
            ref={retry}
            size="sm"
            onClick={() => setAttempt((count) => count + 1)}
          >
            Retry
          </Button>
        </DroppableSidebarSection>
      }
    >
      {(card, active) => (
        <CardContents
          entry={card}
          active={active}
          scope={scope}
          navigator={navigator}
          target={target}
          place={place}
          titled={titled}
          onRowsCommitted={onRowsCommitted}
        />
      )}
    </OwnedContribution>
  );
}

type CardState = {
  current: OpenTarget;
  scope: string | undefined;
  open: (destination: OpenTarget) => void;
  rowCommitted: () => void;
};
const Card = createContext<CardState | undefined>(undefined);

function CardContents({
  entry,
  active,
  scope,
  navigator,
  target,
  place,
  titled,
  onRowsCommitted,
}: {
  entry: RegisteredSidebarCard;
  active: () => boolean;
  scope: string | undefined;
  navigator: Navigation;
  target: OpenTarget;
  place: CardPlace;
  titled: Omit<
    Parameters<typeof DroppableSidebarSection>[0],
    "children" | "icon"
  >;
  onRowsCommitted: (() => void) | undefined;
}) {
  // The sidebar's target names only the open conversation; a row may name a
  // message or thread in it. Elsewhere, as under Settings, keep the target:
  // there a conversation's rows stay current, but a message's do not.
  const current = useSyncExternalStore(navigator.subscribe, () => {
    const open = navigator.snapshot().entry.target;
    return targetKey(sidebarTarget(open)) === targetKey(target) ? open : target;
  });
  const [actionError, setActionError] = useState(false);
  // The menu reads the latest items when it opens. Only a change in which
  // items show rerenders the card, so a body that sets fresh callbacks on
  // every render doesn't render itself again.
  const menuItems = useRef<readonly SidebarCardMenuAction[]>([]);
  const [menuShape, setMenuShape] = useState("[]");
  // Bad items fail the card wherever the body passes them, even from an
  // event handler, where a throw alone would never reach the card's boundary.
  const [menuError, setMenuError] = useState<{ error: unknown }>();
  if (menuError) throw menuError.error;
  // Stable for the body's lifetime, so its effect doesn't rerun whenever the
  // sidebar renders.
  const isActive = useRef(active);
  isActive.current = active;
  const setMenuActions = useCallback(
    (actions: readonly SidebarCardMenuAction[]) => {
      try {
        checkCardMenuActions(actions);
      } catch (error) {
        setMenuError({ error });
        throw error;
      }
      if (!isActive.current()) return;
      menuItems.current = [...actions];
      setMenuShape(
        JSON.stringify(
          actions.map(({ id, label, icon }) => [id, label, iconKey(icon)]),
        ),
      );
    },
    [],
  );
  const run = useCallback(
    (action: () => unknown) => {
      if (!active()) return;
      setActionError(false);
      try {
        void Promise.resolve(action()).catch(() => setActionError(true));
      } catch {
        setActionError(true);
      }
    },
    [active],
  );
  const openDestination = useCallback(
    (destination: OpenTarget) =>
      run(async () => {
        const result = await navigator.open(destination);
        // A page that shows its own failure in place needs no second notice.
        if (result.status === "failed" && !result.presented)
          throw new Error(`Couldn't open: ${result.reason}`);
      }),
    [navigator, run],
  );
  // Rows commit together: retry a pending reveal once per commit, not per row.
  const revealScheduled = useRef(false);
  const rowCommitted = useCallback(() => {
    if (revealScheduled.current || !onRowsCommitted) return;
    revealScheduled.current = true;
    queueMicrotask(() => {
      revealScheduled.current = false;
      onRowsCommitted();
    });
  }, [onRowsCommitted]);
  const sidebarScope =
    scope ??
    ("scope" in target && target.scope
      ? relayPartition(target.scope.communityOrigin, target.scope.viewer)
      : undefined);
  const state = useMemo(
    () => ({
      current,
      scope: sidebarScope,
      open: openDestination,
      rowCommitted,
    }),
    [current, sidebarScope, openDestination, rowCommitted],
  );
  const notice = actionError && (
    <p className={styles.contributionFeedback} role="alert">
      This sidebar action couldn’t finish.
    </p>
  );
  const Body = entry.component;
  if (!Body) return null;
  const body = (
    <Card value={state}>
      {/* A tall body scrolls inside its card instead of pushing the cards
          below it away. */}
      <div className={styles.contributionCardBody} data-contribution-body="">
        {/* A body that suspends waits in its own card, not the sidebar's. */}
        <Suspense fallback={null}>
          <Body
            target={current}
            open={openDestination}
            active={active}
            Row={SidebarCardRow}
            {...(entry.header === false ? {} : { setMenuActions })}
          />
        </Suspense>
      </div>
    </Card>
  );
  const unpadded = entry.padding === false;
  if (entry.header === false)
    return (
      <HeaderlessCard {...place} unpadded={unpadded} notice={notice}>
        {body}
      </HeaderlessCard>
    );
  const actions = (entry.actions ?? []).map((action) => (
    <IconButton
      key={action.id}
      size="compact"
      aria-label={action.label}
      title={action.label}
      icon={action.icon}
      onClick={() => run(() => action.onSelect())}
    />
  ));
  // The body's items follow Buzz's own Move up and Move down.
  const menuActions =
    menuShape !== "[]"
      ? (dismiss: () => void) => (
          <>
            {titled.move && <MenuSeparator />}
            {menuItems.current.map((action) => (
              <MenuItem
                key={action.id}
                onClick={() => {
                  dismiss();
                  // The body's latest callback for this item.
                  const latest = menuItems.current.find(
                    ({ id }) => id === action.id,
                  );
                  if (latest) run(() => latest.onSelect());
                }}
              >
                {action.icon && <MenuIcon>{action.icon}</MenuIcon>}
                {action.label}
              </MenuItem>
            ))}
          </>
        )
      : undefined;
  return (
    <DroppableSidebarSection
      {...titled}
      hideMoreActions={!!titled.hideMoreActions && !menuActions}
      menuActions={menuActions}
      unpadded={unpadded}
      icon={entry.icon}
      headerActions={actions}
      headerNotice={notice}
    >
      {body}
    </DroppableSidebarSection>
  );
}

// An icon's identity for the menu's shape: its element type and key, so
// swapping icons shows at once but recreating the same icon doesn't rerender.
const iconTypes = new WeakMap<object, number>();
let iconTypeCount = 0;
function iconKey(icon: SidebarCardMenuAction["icon"]) {
  if (!icon) return null;
  const { type, key } = icon;
  if (typeof type === "string") return [type, key];
  if (!iconTypes.has(type)) iconTypes.set(type, ++iconTypeCount);
  return [iconTypes.get(type), key];
}

type CardPlace = {
  sectionKey: string;
  title: string;
  reorderable: boolean;
  groupIndex: number;
};

/**
 * A card registered without a header: its body is the whole card. It is
 * named by its title, always shown, and moved by its body.
 */
function HeaderlessCard({
  sectionKey,
  title,
  reorderable,
  groupIndex,
  unpadded = false,
  notice,
  children,
}: CardPlace & {
  unpadded?: boolean;
  notice: ReactNode;
  children: ReactNode;
}) {
  const { frame, handle } = useSidebarCardDnd({
    sectionKey,
    reorderable,
    groupIndex,
    accepts: [],
    headerless: true,
    unpadded,
  });
  return (
    <SidebarCardFrame {...frame} headerless unpadded={unpadded}>
      {notice}
      {/* biome-ignore lint/a11y/useSemanticElements: a card body holds any content, not a form's fields. */}
      <div
        ref={handle?.ref}
        {...handle?.listeners}
        role="group"
        aria-label={title}
        className={styles.sectionContent}
      >
        {children}
      </div>
    </SidebarCardFrame>
  );
}

/** The host's sidebar row, handed to every card body as `Row`. */
function SidebarCardRow({
  label,
  icon,
  trailing,
  destination,
}: SidebarCardRowProps) {
  const card = useContext(Card);
  if (!card) throw new Error("A sidebar card row renders inside its card");
  const selected = isSelectedDestination(destination, card.current);
  const conversation = destination.kind === "conversation";
  const wholeChannel = isWholeChannelDestination(destination);
  const inSidebarScope =
    conversation &&
    card.scope !== undefined &&
    relayPartition(
      destination.scope.communityOrigin,
      destination.scope.viewer,
    ) === card.scope;
  const rowId = conversation
    ? wholeChannel && inSidebarScope
      ? destination.channelId
      : targetKey(destination)
    : undefined;
  // A body's own store updates rerender it, not the sidebar that reveals the
  // open destination: committed rows retry a pending reveal.
  const item = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    card.rowCommitted();
  });
  // A selected row past the card's limit scrolls into the card's own view,
  // so the sidebar's reveal finds it where the card shows it.
  useLayoutEffect(() => {
    const row = item.current;
    const body = row?.closest<HTMLElement>("[data-contribution-body]");
    if (!selected || !row || !body) return;
    const rowBox = row.getBoundingClientRect();
    const bodyBox = body.getBoundingClientRect();
    if (rowBox.top < bodyBox.top) body.scrollTop -= bodyBox.top - rowBox.top;
    else if (rowBox.bottom > bodyBox.bottom)
      body.scrollTop += rowBox.bottom - bodyBox.bottom;
  }, [selected]);
  return (
    <div ref={item} className={styles.contributionNavigationItem}>
      <SpringLoadedNavigationItem
        data-sidebar-row-id={rowId}
        data-sidebar-channel-id={wholeChannel ? rowId : undefined}
        label={label}
        icon={icon}
        trailing={
          trailing?.trim() ? (
            <span className={styles.contributionMetadata}>{trailing}</span>
          ) : undefined
        }
        selected={selected}
        onClick={() => card.open(destination)}
        // Only a conversation has a composer for the dragged files.
        onSpring={
          destination.kind === "conversation"
            ? () => card.open(destination)
            : undefined
        }
      />
    </div>
  );
}

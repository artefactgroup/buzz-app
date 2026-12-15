import { FadingLabel } from "./FadingLabel";
import { sidebarHome } from "./sidebar-sections";
import { activeChannelRows } from "../../features/channel-navigation/active-channel-rows";
import {
  TeamRowControlsContext,
  TeamRowTileAttentionContext,
} from "../../features/channel-navigation/RegionChannelGroup";
import {
  captureSidebarDeparture,
  recoverSidebarFocus,
} from "../../features/channel-navigation/sidebar-focus-recovery";
import { useSoloRowActivation } from "../../features/channel-navigation/useSoloRowActivation";
import { useSpringLoaded } from "../../features/messages/spring-loaded-drag";
import type { Navigation } from "../../features/navigation/controller";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import { Button } from "../../shared/design-system/ui/Button";
import {
  BellSlashIcon,
  PlusIcon,
  XIcon,
} from "../../shared/design-system/icons/index";
import {
  useChannelRowButtons,
  type ChannelRowButton,
} from "../../features/channel-navigation/ChannelNavigationState";
import { placeAfterName } from "../../features/channel-navigation/place-after-name";
import { keepPressedRowClick } from "../../features/channel-navigation/pressed-row-click";
import { useIsPresent } from "motion/react";
import {
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import styles from "./ChannelSidebarRow.module.css";

export function ChannelSidebarRow({
  channel,
  icon,
  tile,
  nameAccessory,
  title,
  subtitle,
  tooltip,
  badge,
  working = false,
  ordinary = false,
  muted = false,
  dmVisualSpacing = false,
  wrapSelect,
  selected,
  isSelected,
  rowIdentity,
  held = false,
  presenceDescription,
  sharedDescription,
  sharedAction,
  menuAction,
  rowActionKind,
  trailingActionCount,
  actionMenuOpen = false,
  onSelect,
  navigation,
  onRename,
  pendingClick,
  onPrepare,
  onHideDm,
}: {
  channel: ChannelSummary;
  icon: ReactNode;
  /** Draw the row as this identity tile, named by tooltip, in a card of icons. */
  tile?: ReactNode;
  nameAccessory?: ReactNode;
  /** Rendered in place of the channel name, which stays its text. */
  title?: ReactNode;
  /** Secondary muted line shown below the title. */
  subtitle?: ReactNode;
  /** The tile's tooltip when `title` isn't plain text; else the title or name. */
  tooltip?: string | undefined;
  badge?: ReactNode;
  /** Agents are working here; the badge reserves its own trailing space. */
  working?: boolean;
  /** Ordinary unread backlog emphasises the label. */
  ordinary?: boolean;
  muted?: boolean;
  dmVisualSpacing?: boolean;
  wrapSelect?: ((trigger: ReactElement) => ReactNode) | undefined;
  selected?: string | undefined;
  /** Explicit selection override when a row targets a thread rather than the whole channel. */
  isSelected?: boolean | undefined;
  /** Sidebar row identity attributes for plugin card rows instead of `data-channel-id`. */
  rowIdentity?:
    | Readonly<{
        sidebarRowId: string;
        sidebarChannelId?: string | undefined;
      }>
    | undefined;
  /** Just moved here: its card keeps it in view past the edge. */
  held?: boolean | undefined;
  presenceDescription?: string | undefined;
  sharedDescription?: string | undefined;
  sharedAction?: ReactNode;
  menuAction?: ReactNode;
  rowActionKind?: "channel" | "solo" | "card" | undefined;
  /** Number of compact trailing action buttons revealed on hover for `card` rows. */
  trailingActionCount?: number | undefined;
  actionMenuOpen?: boolean;
  onSelect: (id: string) => void;
  navigation?: Navigation | undefined;
  onRename?: ((id: string) => boolean) | undefined;
  pendingClick?: RefObject<ReturnType<typeof setTimeout> | undefined>;
  onPrepare: (id: string) => void;
  onHideDm?: (id: string) => void;
}) {
  const selectRef = useRef<HTMLButtonElement>(null);
  const present = useIsPresent();
  const rowSelected = isSelected ?? selected === channel.id;
  const hasSubtitle = subtitle != null && subtitle !== false && subtitle !== "";
  // A Team row's controls: a tile has no name to follow.
  const teamRowControls = useContext(TeamRowControlsContext);
  const rowControls = tile ? undefined : teamRowControls;
  // A Team tile shows why its group needs the viewer instead.
  const teamRowAttention = useContext(TeamRowTileAttentionContext);
  const tileAttention = tile ? teamRowAttention : undefined;
  // The selected row lends the channel menu's row buttons. Pointing at the
  // row or focusing its button reads their eligibility again, so a button can appear
  // or go away while the row is shown.
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const { lent: rowButtonsLent, buttons: rowButtons } = useChannelRowButtons(
    channel,
    !rowIdentity && rowSelected && !tile,
  );
  const rowButtonSlot = useCallback(
    (node: HTMLDivElement) =>
      placeAfterName(node, "data-row-button-space", { matchWidth: true }),
    [],
  );
  useLayoutEffect(() => {
    const button = selectRef.current;
    if (!button || !present) return;
    const document = button.ownerDocument;
    const section = button.closest("[data-sidebar-section]");
    return () => {
      if (document.activeElement !== button) return;
      if (rowIdentity) {
        const rows = [
          ...(section?.querySelectorAll<HTMLElement>(
            "button[data-sidebar-row-id]",
          ) ?? []),
        ];
        const index = rows.indexOf(button);
        const neighborIds = [
          ...rows.slice(index + 1),
          ...rows.slice(0, index).reverse(),
        ].map((row) => row.dataset.sidebarRowId ?? "");
        recoverSidebarFocus(captureSidebarDeparture(button), (sidebar) => {
          if (
            (document.activeElement !== document.body &&
              document.activeElement !== button) ||
            (button.isConnected && !button.closest("[inert]")) ||
            !sidebar?.isConnected
          )
            return;
          const sectionRows = [
            ...(section?.querySelectorAll<HTMLElement>(
              "button[data-sidebar-row-id]",
            ) ?? []),
          ].filter((row) => !row.closest("[inert]"));
          return [
            sectionRows.find(
              (row) => row.dataset.sidebarRowId === rowIdentity.sidebarRowId,
            ),
            ...neighborIds.map((id) =>
              sectionRows.find((row) => row.dataset.sidebarRowId === id),
            ),
            section?.querySelector<HTMLElement>("details > summary"),
          ];
        });
        return;
      }
      const rows = [
        ...(section?.querySelectorAll<HTMLElement>("button[data-channel-id]") ??
          []),
      ];
      const index = rows.indexOf(button);
      const neighborIds = [
        ...rows.slice(index + 1),
        ...rows.slice(0, index).reverse(),
      ].map((row) => row.dataset.channelId ?? "");
      // A plugin wrapper can remount this row and its neighbors. Resolve them
      // after the commit, excluding retained exits and focus moved elsewhere.
      recoverSidebarFocus(captureSidebarDeparture(button), (sidebar) => {
        if (
          (document.activeElement !== document.body &&
            document.activeElement !== button) ||
          (button.isConnected && !button.closest("[inert]")) ||
          !sidebar?.isConnected
        )
          return;
        const liveRows = activeChannelRows(sidebar);
        const sectionRows = activeChannelRows(section);
        return [
          liveRows.find(
            (row) =>
              row.dataset.channelId === channel.id &&
              (channel.channelType !== "solo" ||
                row.dataset.soloDestinationId === channel.id),
          ),
          ...neighborIds.map((id) =>
            sectionRows.find((row) => row.dataset.channelId === id),
          ),
          section?.querySelector<HTMLElement>("details > summary"),
        ];
      });
    };
  }, [channel.id, channel.channelType, present, rowIdentity]);
  const presenceId = useId();
  const attentionId = useId();
  const describedBy =
    [
      presenceDescription ? presenceId : sharedDescription,
      tileAttention && attentionId,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const activate = () => onSelect(channel.id);
  const soloActivation = useSoloRowActivation(
    navigation,
    pendingClick,
    activate,
    onRename ? () => onRename(channel.id) : undefined,
  );
  const springLoaded = useSpringLoaded(activate, rowSelected);
  const nameLine = (
    <span
      className={styles.nameContent}
      data-name-accessory={
        muted || nameAccessory || rowControls || rowButtons.length
          ? ""
          : undefined
      }
    >
      <FadingLabel className={styles.label}>
        {title ?? channel.name}
      </FadingLabel>
      {muted && (
        <span className={styles.muted} role="img" aria-label="Muted">
          <BellSlashIcon size={14} />
        </span>
      )}
      {nameAccessory}
      {rowControls?.space}
      {rowButtons.length > 0 && (
        <span
          className={styles.rowButtonSpace}
          data-row-button-space=""
          aria-hidden="true"
        >
          {rowButtons.map((button) => (
            <span
              key={button.key}
              className={`${styles.rowButtonFace} text-caption`}
            >
              <span className={styles.rowButtonIcon} />
              <span className={styles.rowButtonText}>{button.text}</span>
            </span>
          ))}
        </span>
      )}
    </span>
  );
  const selectButton = (
    <NavigationItem
      ref={selectRef}
      type="button"
      data-channel-id={rowIdentity ? undefined : channel.id}
      data-solo-destination-id={
        !rowIdentity && channel.channelType === "solo" ? channel.id : undefined
      }
      data-sidebar-row-id={rowIdentity?.sidebarRowId}
      data-sidebar-channel-id={rowIdentity?.sidebarChannelId}
      data-working={working || undefined}
      aria-current={rowSelected ? "page" : undefined}
      data-card-held={held || undefined}
      aria-describedby={describedBy}
      onPointerEnter={() => onPrepare(channel.id)}
      onFocus={() => {
        onPrepare(channel.id);
        if (rowButtonsLent) refresh();
      }}
      onPointerDown={
        sidebarHome(channel) === "channels" ? keepPressedRowClick : undefined
      }
      {...(onRename ? soloActivation : { onClick: activate })}
      {...springLoaded}
      selected={rowSelected}
      multiline={hasSubtitle && !tile}
      variant={tile ? "avatar" : "row"}
      label={
        hasSubtitle && !tile ? (
          <span className={styles.labelStack}>
            {nameLine}
            <span className={styles.subtitle} data-row-subtitle="">
              {subtitle}
            </span>
          </span>
        ) : (
          nameLine
        )
      }
      icon={
        tile ? (
          <span className={styles.tile} aria-hidden="true">
            {tile}
          </span>
        ) : (
          <span
            className={styles.iconSpace}
            data-channel-row-icon=""
            data-dm-visual={dmVisualSpacing || undefined}
          >
            {icon}
          </span>
        )
      }
      trailing={
        badge &&
        (tile ? (
          // Inside the button, like a row's badges, so unread scans that
          // resolve a marker to its row find it in either display.
          <span className={styles.tileBadge}>{badge}</span>
        ) : (
          <span className={styles.badges} data-working={working || undefined}>
            {badge}
          </span>
        ))
      }
    />
  );
  if (tile) {
    const name = tooltip ?? (typeof title === "string" ? title : channel.name);
    return (
      <div
        className={styles.tileRow}
        data-channel-sidebar-row=""
        data-ordinary={ordinary || undefined}
        data-selected={rowSelected || undefined}
      >
        {/* The activity popover owns the button, so the name hint sits around it. */}
        <Tooltip
          content={tileAttention ? `${name} · ${tileAttention}` : name}
          hint="dock"
        >
          <span className={styles.tileTarget}>
            {wrapSelect ? wrapSelect(selectButton) : selectButton}
          </span>
        </Tooltip>
        {tileAttention && (
          <>
            <span
              className={styles.tileAttention}
              data-tile-attention=""
              aria-hidden="true"
            />
            <span className="sr-only" id={attentionId}>
              {tileAttention}
            </span>
          </>
        )}
        {presenceDescription && (
          <span className="sr-only" id={presenceId}>
            {presenceDescription}
          </span>
        )}
      </div>
    );
  }
  const rowStyle =
    rowActionKind === "card" && trailingActionCount
      ? ({ "--card-action-count": trailingActionCount } as CSSProperties)
      : undefined;
  return (
    <div
      className={styles.row}
      style={rowStyle}
      data-channel-sidebar-row=""
      data-ordinary={ordinary || undefined}
      data-selected={rowSelected || undefined}
      data-multiline={hasSubtitle || undefined}
      data-working={working || undefined}
      data-row-action={rowActionKind}
      data-action-menu-open={actionMenuOpen || undefined}
      onPointerEnter={rowButtonsLent ? refresh : undefined}
    >
      <div className={styles.select}>
        {wrapSelect ? wrapSelect(selectButton) : selectButton}
        {presenceDescription && (
          <span className="sr-only" id={presenceId}>
            {presenceDescription}
          </span>
        )}
      </div>

      {rowControls?.slot}
      {rowButtons.length > 0 && (
        <div
          ref={rowButtonSlot}
          className={styles.rowButtonSlot}
          data-row-button-slot=""
        >
          {rowButtons.map((button) => (
            <RowButton
              key={button.key}
              channelId={channel.id}
              button={button}
            />
          ))}
        </div>
      )}
      {sharedAction}

      {menuAction}
      {channel.channelType === "dm" && onHideDm && (
        <span className={`${styles.more} ${styles.remove}`}>
          <IconButton
            type="button"
            size="compact"
            aria-label={`Remove ${channel.name} from DMs`}
            onClick={(event) => {
              const section = event.currentTarget.closest(
                "[data-sidebar-section]",
              );
              const rows = activeChannelRows(section);
              const index = rows.findIndex(
                (row) => row.dataset.channelId === channel.id,
              );
              const otherSection = [
                ...(section?.parentElement?.querySelectorAll<HTMLElement>(
                  "details > summary",
                ) ?? []),
              ].find((summary) => summary.parentElement !== section);
              (rows[index + 1] ?? rows[index - 1] ?? otherSection)?.focus();
              onHideDm(channel.id);
            }}
            icon={<XIcon size={15} aria-hidden="true" />}
          />
        </span>
      )}
    </div>
  );
}

/** A panel's button on the selected row; focus returns to the row if it goes. */
function RowButton({
  channelId,
  button,
}: {
  channelId: string;
  button: ChannelRowButton;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    return () => {
      if (!node || document.activeElement !== node) return;
      queueMicrotask(() => {
        if (document.activeElement !== document.body || node.isConnected)
          return;
        document
          .querySelector<HTMLElement>(
            `button[data-channel-id="${CSS.escape(channelId)}"]`,
          )
          ?.focus();
      });
    };
  }, [channelId]);
  return (
    <Button
      ref={ref}
      variant="subtle"
      size="xs"
      data-row-button={button.key}
      aria-label={button.label}
      title={button.label}
      // The row's drag and spring-loading start on pointerdown.
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => button.activate(event.currentTarget)}
    >
      <span className={styles.rowButtonIcon} aria-hidden="true">
        <PlusIcon size={14} strokeWidth={2.5} />
      </span>
      <span className={styles.rowButtonText}>{button.text}</span>
    </Button>
  );
}

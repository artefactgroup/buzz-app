import {
  SidebarViewMenuItems,
  type SidebarViewFilter,
  type SidebarViewSort,
  type SidebarViewSortModifier,
} from "./SidebarViewMenus";
import type { ChannelSummary } from "../../features/relay/contracts";
import { SidebarActiveDialog } from "./SidebarActiveDialog";
import { FadingLabel } from "./FadingLabel";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DOMAttributes,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CaretDownIcon,
  DotsThreeIcon,
  PlusIcon,
  TrashIcon,
} from "../../shared/design-system/icons";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import type { RelaySession } from "../../features/relay/session";
import { SidebarGroupIcon } from "./SidebarGroupIcon";
import { SidebarStarIcon } from "./SidebarStarIcon";
import { SidebarCardResize, useSidebarCardSize } from "./SidebarCardResize";
import {
  SidebarCardDisplayContext,
  useSidebarCardDisplay,
} from "./SidebarCardDisplay";
import {
  setSidebarUnreadsFirst,
  useSidebarUnreadsFirst,
} from "./SidebarUnreadsFirst";
import { SidebarCardFrame } from "./SidebarCardFrame";
import { SidebarSectionSubnav, useSidebarSubnav } from "./SidebarSectionSubnav";
import styles from "./Channels.module.css";

// Keep the trigger stable and build the latest actions only inside a mounted popup.
const RenderSectionActions = createContext<() => ReactNode>(() => null);

function SectionMenuContents() {
  const renderActions = useContext(RenderSectionActions);
  return renderActions();
}

export function SidebarSection({
  sectionKey,
  title,
  icon,
  session,
  open,
  onToggle,
  collapsible = true,
  headerMetadata,
  headerActions,
  headerNotice,
  hideMoreActions = false,
  createChannel,
  createSection,
  newMessage,
  sort,
  sortModifiers,
  filter,
  hiddenChannels,
  dropRef,
  dropTarget = false,
  dropEdge,
  dragHandle,
  dragging = false,
  move,
  onRemove,
  menuActions,
  channelCount,
  removalFocus,
  heightScope,
  iconView = false,
  unpadded = false,
  rename,
  children,
}: {
  sectionKey: string;
  title: string;
  icon?: ReactNode;
  session?: RelaySession | undefined;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** False keeps the card permanently expanded with no disclosure control. */
  collapsible?: boolean;
  /** Quiet text shown in the heading's trailing slot at rest. */
  headerMetadata?: string | undefined;
  headerActions?: ReactNode;
  headerNotice?: ReactNode;
  onRemove?: (() => unknown) | undefined;
  menuActions?:
    | ((
        dismiss: () => void,
        trigger: RefObject<HTMLButtonElement | null>,
      ) => ReactNode)
    | undefined;
  hideMoreActions?: boolean;
  /** Keep the disclosure affordance visible instead of revealing it on hover. */
  channelCount?: number | undefined;
  removalFocus?: (() => HTMLElement | null | undefined) | undefined;
  /** Where a card remembers the height its grip was left at; omit to fit. */
  heightScope?: string | undefined;
  /** Offer showing the card's rows as identity tiles instead of names. */
  iconView?: boolean;
  /** Let the card's body sit flush against the left, right and bottom edges. */
  unpadded?: boolean;
  createChannel?:
    | { available: boolean; open: (trigger: HTMLButtonElement) => void }
    | undefined;
  newMessage?: (() => void) | undefined;
  createSection?:
    | { available: boolean; open: (trigger: HTMLButtonElement) => void }
    | undefined;
  sort?: SidebarViewSort | undefined;
  sortModifiers?: readonly SidebarViewSortModifier[] | undefined;
  /** Showing only conversations active within a window. */
  filter?: SidebarViewFilter | undefined;
  /** Conversations the filter hides, listed in its submenu to open. */
  hiddenChannels?:
    | {
        rows: readonly ChannelSummary[];
        selected?: string | undefined;
        select: (id: string) => void;
      }
    | undefined;
  dropRef?: Ref<HTMLDivElement> | undefined;
  dropTarget?: boolean;
  /** Where a dragged group would land relative to this one. */
  dropEdge?: "before" | "after" | undefined;
  dragHandle?:
    | {
        ref: (node: HTMLElement | null) => void;
        listeners?: DOMAttributes<HTMLElement> | undefined;
      }
    | undefined;
  dragging?: boolean;
  /**
   * Renaming the card in place: double-click its header to start. A card that
   * can be renamed waits a beat before a click collapses it, so the clicks of
   * a double-click leave it where it is.
   */
  rename?:
    | {
        editing: boolean;
        start(): void;
        save(name: string, openedWith: string): Promise<unknown>;
        /** `focus` when the edit ended with focus still in it. */
        stop(focus: boolean): void;
      }
    | undefined;
  /** Single-pointer and keyboard reordering; an absent direction is disabled. */
  move?:
    | { up?: (() => void) | undefined; down?: (() => void) | undefined }
    | undefined;
  children: ReactNode;
}) {
  const id = useId();
  const cancelRemove = useRef<HTMLButtonElement>(null);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const closedWithPointerToggle = useRef(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [customFilterOpen, setCustomFilterOpen] = useState(false);
  const [display, setDisplay] = useSidebarCardDisplay(
    iconView ? heightScope : undefined,
    sectionKey,
  );
  const unreadsFirst = useSidebarUnreadsFirst(heightScope)(sectionKey);
  // The menu unmounts while hidden, so it must not reopen when shown again.
  const unreadsFirstChoice = heightScope
    ? {
        on: unreadsFirst,
        set: (on: boolean) =>
          setSidebarUnreadsFirst(heightScope, sectionKey, on),
      }
    : undefined;
  const displayChoice =
    iconView && heightScope ? { value: display, set: setDisplay } : undefined;
  // View choices stay reachable when the card's own actions are hidden.
  const viewChoices = !!(
    sort ||
    unreadsFirstChoice ||
    sortModifiers?.length ||
    filter ||
    displayChoice
  );
  const showMenu = !hideMoreActions || viewChoices;
  if (!showMenu && menuOpen) setMenuOpen(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const pendingToggle = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(pendingToggle.current), []);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const canRemove = !!onRemove && sectionKey.startsWith("group:");
  const remove = async () => {
    if (!onRemove || removing) return;
    setRemoving(true);
    setRemoveError("");
    try {
      await onRemove();
      setRemoveOpen(false);
    } catch (error) {
      setRemoveError(error instanceof Error ? error.message : String(error));
    } finally {
      setRemoving(false);
    }
  };
  const subnav = useSidebarSubnav();
  const inSubnav = subnav?.card === sectionKey;
  const titleLabel = (
    <span className={styles.sectionLabel}>
      {sectionKey === "starred" ? (
        <SidebarStarIcon />
      ) : typeof icon === "string" && session ? (
        <SidebarGroupIcon icon={icon} session={session} />
      ) : (
        icon
      )}
      <FadingLabel className={styles.sectionTitle}>{title}</FadingLabel>
    </span>
  );
  const nameEditor = rename?.editing && (
    <SectionNameEditor title={title} save={rename.save} stop={rename.stop} />
  );
  const workspace = sectionKey.startsWith("group:");
  const menu = useMemo(
    () =>
      showMenu && (
        <MenuRoot
          open={menuOpen}
          onOpenChange={(next, { reason, event }) => {
            closedWithPointerToggle.current =
              !next &&
              !inSubnav &&
              reason === "trigger-press" &&
              event instanceof MouseEvent &&
              event.detail > 0 &&
              window.matchMedia("(hover: hover)").matches;
            if (closedWithPointerToggle.current) {
              // The closing press would otherwise focus the hover-only button.
              event.preventDefault();
              actionsTrigger.current?.blur();
            }
            setMenuOpen(next);
          }}
        >
          <MenuTrigger
            ref={actionsTrigger}
            render={(props) => (
              <IconButton
                {...props}
                size="compact"
                aria-label={`More actions for ${title}`}
                icon={<DotsThreeIcon strokeWidth={2.5} size={15} />}
              />
            )}
          />
          <MenuPopup
            side={workspace ? "right" : "bottom"}
            align={workspace ? "start" : "end"}
            aria-label={`More actions for ${title}`}
            finalFocus={() => !closedWithPointerToggle.current}
          >
            <SectionMenuContents />
          </MenuPopup>
        </MenuRoot>
      ),
    [inSubnav, menuOpen, showMenu, title, workspace],
  );
  const headingActions = (
    <>
      <RenderSectionActions
        value={() => (
          <>
            <SidebarViewMenuItems
              title={title}
              sort={sort}
              unreadsFirst={unreadsFirstChoice}
              sortModifiers={sortModifiers}
              filter={filter}
              hidden={
                hiddenChannels && {
                  rows: hiddenChannels.rows,
                  selected: hiddenChannels.selected,
                  session,
                  select: (channel) => {
                    if (channel.channelType !== "solo") onToggle(true);
                    hiddenChannels.select(channel.id);
                    setMenuOpen(false);
                  },
                }
              }
              customFilter={() => {
                setMenuOpen(false);
                setCustomFilterOpen(true);
              }}
              display={displayChoice}
            />
            {viewChoices &&
              !hideMoreActions &&
              (createSection || move || menuActions) && <MenuSeparator />}
            {!hideMoreActions && createSection && (
              <MenuItem
                disabled={!createSection.available}
                onClick={() => {
                  setMenuOpen(false);
                  if (actionsTrigger.current)
                    createSection.open(actionsTrigger.current);
                }}
              >
                <MenuIcon>
                  <PlusIcon size={14} />
                </MenuIcon>
                Create workspace
              </MenuItem>
            )}
            {!hideMoreActions && move && (
              <>
                <MenuItem
                  disabled={!move.up}
                  onClick={() => {
                    move.up?.();
                    setMenuOpen(false);
                  }}
                >
                  <MenuIcon>
                    <ArrowUpIcon size={14} />
                  </MenuIcon>
                  Move up
                </MenuItem>
                <MenuItem
                  disabled={!move.down}
                  onClick={() => {
                    move.down?.();
                    setMenuOpen(false);
                  }}
                >
                  <MenuIcon>
                    <ArrowDownIcon size={14} />
                  </MenuIcon>
                  Move down
                </MenuItem>
              </>
            )}
            {!hideMoreActions &&
              menuActions?.(() => setMenuOpen(false), actionsTrigger)}

            {!hideMoreActions && canRemove && (
              <>
                <MenuSeparator />
                <MenuItem
                  tone="danger"
                  onClick={() => {
                    setRemoveError("");
                    setMenuOpen(false);
                    setRemoveOpen(true);
                  }}
                >
                  <MenuIcon>
                    <TrashIcon size={14} />
                  </MenuIcon>
                  Remove workspace
                </MenuItem>
              </>
            )}
          </>
        )}
      >
        {menu}
      </RenderSectionActions>
      {headerActions}
      {newMessage && (
        <IconButton
          hint="familiar"
          size="compact"
          aria-label="New message"
          title="New message"
          onClick={newMessage}
          icon={<PlusIcon strokeWidth={2.5} size={15} />}
        />
      )}
      {customFilterOpen && filter && (
        <SidebarActiveDialog
          seconds={filter.days === undefined ? undefined : filter.days * 86400}
          apply={async (seconds) => {
            try {
              await filter.change(seconds / 86400);
            } catch (cause) {
              // The dialog shows the failure; drop the card notice
              // behind it so the error isn't shown twice.
              filter.dismissError?.();
              throw cause;
            }
          }}
          close={() => {
            filter.dismissError?.();
            setCustomFilterOpen(false);
          }}
          finalFocus={actionsTrigger}
        />
      )}
      {canRemove && (
        <Dialog
          size="compact"
          open={removeOpen}
          onOpenChange={setRemoveOpen}
          dismissOnOutsideClick
          preventClose={removing}
          initialFocus={cancelRemove}
          finalFocus={() =>
            actionsTrigger.current?.isConnected
              ? actionsTrigger.current
              : (removalFocus?.() ?? false)
          }
          title={`Remove ${title}?`}
          description={`${channelCount === undefined ? "Assigned conversations" : `${channelCount} ${channelCount === 1 ? "conversation" : "conversations"}`} will return to their default sections.`}
          actions={
            <>
              <Button
                ref={cancelRemove}
                type="button"
                disabled={removing}
                onClick={() => setRemoveOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                loading={removing}
                onClick={() => void remove()}
              >
                Remove workspace
              </Button>
            </>
          }
        >
          {removeError && <p role="alert">{removeError}</p>}
          {removing && (
            <p role="status" className="sr-only">
              Removing section and waiting for confirmation…
            </p>
          )}
        </Dialog>
      )}
      {createChannel && (
        <IconButton
          size="compact"
          aria-label="Create channel"
          title={
            createChannel.available
              ? "Create channel"
              : "Channel creation unavailable"
          }
          disabled={!createChannel.available}
          onClick={(event) => createChannel.open(event.currentTarget)}
          icon={<PlusIcon strokeWidth={2.5} size={15} />}
        />
      )}
    </>
  );
  const isOpen = collapsible ? open : true;
  const headingMetadata =
    !inSubnav && headerMetadata?.trim() ? (
      <span className={styles.sectionMetadata} data-card-metadata="">
        {headerMetadata}
      </span>
    ) : undefined;
  return (
    <SidebarCardFrame
      sectionKey={sectionKey}
      dropRef={dropRef}
      dropTarget={dropTarget}
      dropEdge={dropEdge}
      dragging={dragging}
      menuOpen={menuOpen && !inSubnav}
      unpadded={unpadded}
    >
      <NavigationSectionHeading
        disclosure
        revealActions
        actions={inSubnav ? undefined : headingActions}
        trailing={headingMetadata ? { metadata: headingMetadata } : undefined}
      >
        {nameEditor && !inSubnav ? (
          nameEditor
        ) : collapsible ? (
          <details open={isOpen}>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: summary has native keyboard activation. */}
            <summary
              ref={dragHandle?.ref}
              tabIndex={0}
              {...dragHandle?.listeners}
              aria-label={title}
              aria-controls={id}
              onClick={(event) => {
                event.preventDefault();
                clearTimeout(pendingToggle.current);
                // Keyboard activation has no click count and toggles at once.
                if (!rename || event.detail === 0) onToggle(!isOpen);
                else if (event.detail === 1)
                  pendingToggle.current = setTimeout(
                    () => onToggle(!isOpen),
                    DOUBLE_CLICK_MS,
                  );
              }}
              onDoubleClick={
                rename &&
                ((event) => {
                  event.preventDefault();
                  clearTimeout(pendingToggle.current);
                  rename.start();
                })
              }
            >
              {titleLabel}
              <span
                className={`${styles.sidebarIcon} ${styles.sectionChevron}`}
                data-navigation-reveal=""
              >
                <CaretDownIcon strokeWidth={2.5} size={15} />
              </span>
            </summary>
          </details>
        ) : (
          <div
            ref={dragHandle?.ref}
            {...dragHandle?.listeners}
            className={styles.sectionStaticHeading}
            data-sidebar-static-heading=""
          >
            {titleLabel}
          </div>
        )}
      </NavigationSectionHeading>
      {headerNotice}
      <div
        id={id}
        className={styles.sectionContent}
        inert={!isOpen}
        hidden={!isOpen}
      >
        {display === "icons" ? (
          // Tiles keep the list's size, rounded up to fill their last row.
          <div className={styles.cardTiles} data-card-display="icons">
            <SidebarCardDisplayContext.Provider value="icons">
              {heightScope ? (
                <ResizableRows
                  scope={heightScope}
                  card={sectionKey}
                  label={title}
                  windowable={false}
                >
                  {children}
                </ResizableRows>
              ) : (
                children
              )}
            </SidebarCardDisplayContext.Provider>
          </div>
        ) : heightScope ? (
          <ResizableRows
            scope={heightScope}
            card={sectionKey}
            label={title}
            windowable={sectionKey !== "solo"}
          >
            {children}
          </ResizableRows>
        ) : (
          <div>{children}</div>
        )}
      </div>
      {heightScope && isOpen && (
        <SidebarSectionSubnav
          card={sectionKey}
          title={title}
          label={titleLabel}
          actions={inSubnav ? headingActions : undefined}
          editor={inSubnav ? nameEditor : undefined}
        >
          {display === "icons" ? (
            <div className={styles.cardTiles} data-card-display="icons">
              <SidebarCardDisplayContext.Provider value="icons">
                {children}
              </SidebarCardDisplayContext.Provider>
            </div>
          ) : (
            children
          )}
        </SidebarSectionSubnav>
      )}
    </SidebarCardFrame>
  );
}

function ResizableRows({
  scope,
  card,
  label,
  windowable = false,
  children,
}: {
  scope: string;
  card: string;
  label: string;
  windowable?: boolean;
  children: ReactNode;
}) {
  const [size, resize, toggle, tidy] = useSidebarCardSize(scope, card);
  const subnav = useSidebarSubnav();
  return (
    <SidebarCardResize
      label={label}
      size={size}
      onResize={resize}
      onToggle={toggle}
      tidy={tidy}
      onSeeMore={subnav && ((opener) => subnav.show(card, opener))}
      away={subnav?.card === card}
      windowable={windowable}
    >
      {children}
    </SidebarCardResize>
  );
}

/** How long a click on a renamable header waits for a second click. */
const DOUBLE_CLICK_MS = 220;

/**
 * The card's name, edited in place. Enter or leaving the field saves a
 * changed name; Escape keeps the old one. A failed save stays open with the
 * reason, so nothing typed is lost.
 */
function SectionNameEditor({
  title,
  save,
  stop,
}: {
  title: string;
  save(name: string, openedWith: string): Promise<unknown>;
  stop(focus: boolean): void;
}) {
  const form = useRef<HTMLFormElement>(null);
  // The title this edit started from: a rename from another device while it
  // is open must not count as a change here, nor be overwritten unawares.
  const [openedWith] = useState(title);
  // The edit's own stop, so a late save closes only this edit.
  const [stopThis] = useState(() => stop);
  const [name, setName] = useState(title);
  const [error, setError] = useState("");
  const saving = useRef(false);
  // Escape or a save ends the edit; the blur that follows must not save again.
  const done = useRef(false);
  const owns = () => !!form.current?.contains(document.activeElement);
  // `owned`: the edit held focus when it ended, or when its save began and
  // focus was only lost (to the page body) while saving, not moved elsewhere.
  const end = (owned = owns()) => {
    done.current = true;
    stopThis(owned);
  };
  const finish = async (keep: boolean) => {
    const next = name.trim();
    if (saving.current || done.current) return;
    if (!keep || !next || next === openedWith) return end();
    saving.current = true;
    setError("");
    const owned = owns();
    try {
      await save(next, openedWith);
      end(
        owns() ||
          (owned &&
            (!document.activeElement ||
              document.activeElement === document.body)),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      saving.current = false;
    }
  };
  return (
    <form
      ref={form}
      className={styles.sectionNameEditor}
      aria-label={`Rename ${title}`}
      onSubmit={(event) => {
        event.preventDefault();
        void finish(true);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void finish(false);
        }
      }}
    >
      <Field
        label="Workspace name"
        labelVisibility="hidden"
        error={error || undefined}
      >
        <Input
          controlSize="sm"
          value={name}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setName(event.currentTarget.value)}
          onBlur={() => void finish(true)}
        />
      </Field>
    </form>
  );
}

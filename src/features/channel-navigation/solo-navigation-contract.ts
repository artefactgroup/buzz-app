// FOUNDATION: Public Solo region contract. Ownership stays label-based and host-enforced.
import type { ComponentType, ReactElement, ReactNode } from "react";
import type { JsonValue } from "../navigation/targets";

export type SoloRegionBinding = Readonly<{
  scope: string;
  viewer: string;
  incarnation: string;
}>;
export type SoloRegionSnapshot = Readonly<{
  status: "loading" | "ready" | "unavailable";
  binding: SoloRegionBinding;
  revision: number;
  model?: unknown;
  notice?: string;
  /** Draws no region while ready; its chats stay out of the Solo list. */
  hidden?: boolean;
}>;
export type SoloRegionAction = Readonly<{
  id: string;
  label: string;
  icon: ReactElement | "plus" | "view";
  onSelect: () => void | Promise<void>;
  menu?: () => readonly Readonly<{
    id: string;
    label: string;
    checked?: boolean;
    group?: string;
    onSelect: () => void | Promise<void>;
  }>[];
}>;
export type SoloRegionSource = Readonly<{
  id: string;
  title: string;
  icon: ReactNode;
  order?: number;
  bind(binding: SoloRegionBinding, signal: AbortSignal): void;
  subscribe(listener: () => void): () => void;
  read(binding: SoloRegionBinding): SoloRegionSnapshot;
  component: ComponentType<SoloRegionProps>;
  /** Compose plugin content with ordinary chats in the host's existing workspace inventory. */
  composeWorkspaces?: true;
  /** Select a newly created host workspace using this source’s own selection policy. */
  openWorkspace?(
    binding: SoloRegionBinding,
    workspaceId: string,
  ): Promise<void>;
  actions?: (binding: SoloRegionBinding) => readonly SoloRegionAction[];
  /** Agents a draft from `openDraft` may address. Without it, any available agent. */
  draftAgent?(binding: SoloRegionBinding, pubkey: string): boolean;
  /** Static labels in the native draft title. Pure presentation, not placement
   * or parent authority. Input has the current workspace and original draft
   * context. At most 6 nonempty labels of at most 160 characters each;
   * empty/undefined keeps the default title. Re-read on source revisions. */
  draftHeader?(
    binding: SoloRegionBinding,
    input: SoloDraftStart,
  ): readonly string[] | undefined;
  /** On draft Send, after the start record is saved and before chat creation or
   * its first message. The host waits up to 3 seconds; rejection or timeout warns
   * and continues. Timed-out work is not canceled. Not called by createChat. */
  prepareStart?(
    binding: SoloRegionBinding,
    input: Readonly<{
      channelId: string;
      members: readonly string[];
      start: SoloDraftStart;
    }>,
  ): void | Promise<void>;
  /** Show and change this chat's workspace in its composer. Read from local
   * state; a change shows through `read`'s next revision. */
  workspace?(
    binding: SoloRegionBinding,
    channelId: string,
  ): SoloChatWorkspace | undefined;
}>;
/** A region chat's personal Solo workspace. */
export type SoloChatWorkspace = Readonly<{
  id?: string;
  /** Files the chat, or with no ID removes it; rejects with the reason to show. */
  file(workspaceId: string | undefined): Promise<void>;
}>;
/** How a chat this device sent from `openDraft` was started. */
export type SoloDraftStart = Readonly<{
  workspace?: string;
  /** Opaque JSON, retained in navigation history and the device's start record.
   * Keep secrets out of context. A key isolates this draft from workspace drafts. */
  draft?: Readonly<{ key?: string; context: JsonValue }>;
}>;
export type SoloChatInput = Readonly<{
  channelId: string;
  title: string;
  members: readonly string[];
  named?: boolean;
  ttlSeconds?: number;
}>;
export type SoloRegionHandle = Readonly<{
  label: string;
  /** Keyed draft context is retained in navigation and the saved start record. */
  draftContext: true;
  /** `ui.ChannelGroup` accepts `placement: "team-row"`. */
  teamRowChannelGroups: true;
  /** `ui.ChannelGroup` renders `rowControls` in Team-row placement. */
  teamRowControls: true;
  /** A Team-row group stays out of a channel tile, which shows `tileAttention`. */
  teamRowTiles: true;
  /** The same device state as component props, available before mount. */
  state(binding: SoloRegionBinding): SoloRegionProps["state"];
  /** Open New chat for this region. Its first send creates the chat with this
   * region's label; until then it is only a draft. */
  openDraft(binding: SoloRegionBinding, input?: SoloDraftStart): void;
  /** This device's record of a chat started from `openDraft`, kept until `forget`. */
  started(
    binding: SoloRegionBinding,
    channelId: string,
  ): SoloDraftStart | undefined;
  forget(binding: SoloRegionBinding, channelId: string): void;
  createChat(binding: SoloRegionBinding, input: SoloChatInput): Promise<void>;
  classify(binding: SoloRegionBinding, channelId: string): Promise<void>;
}>;
export type SoloRegionProps = Readonly<{
  binding: SoloRegionBinding;
  snapshot: SoloRegionSnapshot & Readonly<{ status: "ready" }>;
  live: ReadonlySet<string>;
  current?: string;
  revealRequests: Readonly<{
    subscribe(listener: (channelId: string) => void): () => void;
  }>;
  state: Readonly<{
    get(): JsonValue | undefined;
    set(value: JsonValue): boolean;
    subscribe(listener: () => void): () => void;
  }>;
  ui: Readonly<{
    Conversation: ComponentType<SoloConversationProps>;
    Card: ComponentType<SoloCardProps>;
    Disclosure: ComponentType<SoloDisclosureProps>;
    /** A workspace's native heading, disclosure and actions around source-owned content. */
    Workspace?: ComponentType<SoloWorkspaceProps>;
    /** A joined channel's native heading and actions around source-owned content. */
    ChannelGroup?: ComponentType<SoloChannelGroupProps>;
    /** `ui.ChannelGroup` accepts `expandable: false` to omit its disclosure and body. */
    channelGroupExpandable?: true;
    /** Workspace and ChannelGroup accept entries for their Solo overflow menus. */
    headerMenuActions?: true;
    /** Workspace and ChannelGroup accept `headerCreateAction`. Older hosts take
     * only the deprecated `onNewTask`. */
    headerCreateAction?: true;
    /** Workspace accepts `contentLabel`. Older hosts call its content "tasks". */
    workspaceContentLabel?: true;
    Chats?: ComponentType<Readonly<{ all?: boolean }>>;
    /** All ordinary chats without workspace chrome; keeps host rows and filing. */
    ChatList?: ComponentType;
  }>;
}>;
/** A leading action whose artwork shares the native disclosure slot. */
export type SoloHeaderLeading = Readonly<{
  /** Non-interactive artwork for the action button. */
  icon: ReactNode;
  label: string;
  onActivate(): void;
  /** Render the intact controls in a non-interactive anchor, for example for a hover card. */
  wrapControls?(controls: ReactNode): ReactNode;
}>;
/** A plugin control on a Team sidebar row, right after the channel name. */
export type SoloRowControl = Readonly<{
  /** Stable within the group; the host keys and orders by array position. */
  id: string;
  /** Non-interactive artwork, drawn as given (the host does not clip it). */
  icon?: ReactNode;
  /** Visible text. At least one of icon or text. Dropped below 12rem when an icon exists. */
  text?: string;
  /** Accessible name and tooltip. */
  label: string;
  /** The control's destination is open: aria-current="page" and the selected fill. */
  selected?: boolean;
  onActivate(): void;
  /** Optional item in the Team row's Actions and context menus that runs onActivate. */
  menuItem?: Readonly<{ label: string }>;
  /** Render the intact control in a non-interactive anchor, e.g. a hover card. */
  wrapControls?(controls: ReactNode): ReactNode;
}>;
/** A plugin's create action in a Workspace or ChannelGroup header: a compact
 * plus button among the header's actions, and an item in its Actions menu. */
export type SoloHeaderCreateAction = Readonly<{
  /** Short menu text and tooltip, such as "New doc". The button's accessible
   * name reads "<label> in <workspace or channel name>". */
  label: string;
  onActivate(): void;
}>;
export type SoloHeaderMenuAction = Pick<
  SoloRegionAction,
  "id" | "label" | "onSelect"
>;
export type SoloChannelGroupProps = Readonly<{
  channelId: string;
  selected?: boolean;
  onSelect(): void;
  /** Whether the group can expand to reveal `children`; defaults to `true`.
   * The plugin decides when a group has content to reveal. When `false`, the
   * host omits the disclosure control, leaves the body unmounted even if
   * `expanded` is `true`, does not call `onToggle`, and keeps header and row
   * controls. Older hosts without `ui.channelGroupExpandable` ignore this prop
   * and still render the disclosure control. */
  expandable?: boolean | undefined;
  expanded: boolean;
  controls: string;
  disclosureLabel: string;
  onToggle(): void;
  /** Offered only while the viewer can write to this live, unarchived
   * channel. The host checks again before it calls `onActivate`. In Team-row
   * placement the host shows only the button, which narrow rows hide, and adds
   * no Actions menu item. */
  headerCreateAction?: SoloHeaderCreateAction | undefined;
  /** @deprecated Use `headerCreateAction` where `ui.headerCreateAction` is
   * true. Shown as a create action labelled "New task"; ignored when
   * `headerCreateAction` is set. */
  onNewTask?(): void;
  headerLeading?: SoloHeaderLeading | undefined;
  /** Team-row placement only: controls after the channel name, in order. Other placements ignore them. */
  rowControls?: readonly SoloRowControl[] | undefined;
  /** Entries in the Solo channel overflow, after View channel details.
   * The host ignores these in Team-row placement. */
  headerMenuActions?:
    | readonly (SoloHeaderMenuAction &
        Readonly<{ icon?: ReactNode; hint?: string }>)[]
    | undefined;
  /** Independent header content that stays visible when collapsed. */
  headerAccessory?: ReactNode;
  /** Compact, non-interactive content shown in place of quiet header actions. */
  headerMetadata?: ReactNode;
  /** Shows the disclosure, create action and content with the channel's Team
   * sidebar row, which stays the heading, instead of in the region. */
  placement?: "team-row";
  /** Team-row placement only. A card shown as icons draws the channel as a
   * tile without the group: no disclosure, create action, row controls or
   * content. While this is set, the tile shows a dot and gives this text, e.g.
   * "2 items to review", in its hint and accessible description. */
  tileAttention?: string | undefined;
  children?: ReactNode;
}>;
export type SoloWorkspaceProps = Readonly<{
  id: string;
  selected?: boolean;
  onSelect?(): void;
  headerCreateAction?: SoloHeaderCreateAction | undefined;
  /** @deprecated Use `headerCreateAction` where `ui.headerCreateAction` is
   * true. Shown as a create action labelled "New task"; ignored when
   * `headerCreateAction` is set. */
  onNewTask?(): void;
  /** What the disclosure calls this content: a short plural noun in lower
   * case, such as "docs". The host names the disclosure "Show <label> in
   * <workspace name>" or "Hide …", and "Show <label> and chats in …" when the
   * workspace also lists its chats. Pass it where `ui.workspaceContentLabel`
   * is true. Without it, the host uses the deprecated label "tasks". */
  contentLabel?: string | undefined;
  headerLeading?: SoloHeaderLeading | undefined;
  headerMenuActions?: readonly SoloHeaderMenuAction[] | undefined;
  /** Independent header content that stays visible when collapsed. */
  headerAccessory?: ReactNode;
  /** Compact, non-interactive content shown in place of quiet header actions. */
  headerMetadata?: ReactNode;
  /** @deprecated Legacy no-op. Use the workspace disclosure to open it. */
  reveal?: string;
  dropTarget?: boolean;
  children?: ReactNode;
}>;
/** Host conversation behavior. The source composes the presentation from its parts. */
export type SoloConversationProps = Readonly<{
  channelId: string;
  /** Use a source-owned destination with the native row controls. */
  onOpen?(): void;
  /** Selection from the source-owned destination. */
  selected?: boolean;
  menuActions?: readonly SoloRegionAction[];
  /** Not called for a conversation outside this region. Renaming replaces it with the host editor. */
  children(conversation: SoloConversation): ReactNode;
}>;
export type SoloConversation = Readonly<{
  name: string;
  preview?: string;
  selected: boolean;
  /** Bound to this conversation. Put one primary Link and Actions inside Menu. */
  Link: ComponentType<SoloConversationLinkProps>;
  /** Context menu region with the standard chat actions and menuActions. */
  Menu: ComponentType<Readonly<{ children: ReactNode }>>;
  /** The overflow menu button. Pointer devices show it only while the Menu is active. */
  Actions: ComponentType;
  /** Shows content only at rest, or only while the Menu is hovered, focused, or open. Hidden content keeps its space. */
  Reveal: ComponentType<
    Readonly<{ on: "rest" | "active"; children: ReactNode }>
  >;
  Unread: ComponentType;
}>;
export type SoloConversationLinkProps = Readonly<{
  label: ReactNode;
  icon?: ReactNode;
  trailing?: ReactNode;
  multiline?: boolean;
  /** Navigates without focus identity, current state or rename. */
  secondary?: boolean;
  /** Double-click renames the primary link unless false. */
  rename?: boolean;
  "aria-label"?: string;
  "aria-describedby"?: string;
}>;
/** The shared navigation card; it owns hover, selection and drag-target paint. */
export type SoloCardProps = Readonly<{
  tone?: "default" | "tonal" | "inset";
  dropTarget?: boolean;
  footer?: ReactNode;
  body?: ReactNode;
  children: ReactNode;
}>;
export type SoloDisclosureProps = Readonly<{
  label: string;
  summary: string;
  expanded: boolean;
  controls: string;
  onToggle(): void;
}>;
export type SoloNavigation = Readonly<{
  version: 2;
  /** Non-composing sources receive `ui.Workspace` and `openWorkspace` routing
   * without consuming ordinary Solo chats or workspace sections. */
  independentWorkspaces?: true;
  workspaces: SoloWorkspaces;
  registerSource(source: SoloRegionSource): SoloRegionHandle;
  /** `registerWorkspaceCreateAction` exists. Absent on older hosts, whose
   * workspace New menus keep only the host's own items. */
  workspaceCreateActions?: true;
  /** Adds an item to each workspace section's New menu while the plugin runs.
   * Returns a function that removes it sooner. */
  registerWorkspaceCreateAction?(action: SoloWorkspaceCreateAction): () => void;
}>;
/** Where a create action runs. Only workspace sections offer contributed
 * actions; another kind would need its own opt-in on the action. */
export type SoloWorkspaceCreatePlace = Readonly<{
  kind: "workspace";
  /** The workspace's ID, as in `workspaces.snapshot()`. */
  id: string;
  /** The workspace's name as the sidebar shows it. */
  name: string;
}>;
/** An item in a workspace section's New menu, listed before the host's New
 * chat, New channel and New DM. */
export type SoloWorkspaceCreateAction = Readonly<{
  /** Unique within the plugin. */
  id: string;
  /** Short menu text, such as "New doc". The split button's primary reads
   * "<label> in <workspace>". At most 40 characters. */
  label: string;
  /** Decorative artwork for the split button's primary: an `svg` element,
   * such as a Tabler icon, which the host sizes like its own. */
  icon: ReactElement;
  /** Offer this as the primary until the person picks another item from the
   * menu. Among preferred actions the first in menu order wins. */
  preferred?: boolean | undefined;
  /** Menu order among contributed actions, lower first; default 0. Ties fall
   * to the plugin and action IDs. */
  order?: number | undefined;
  /** Starts the action. Show your own errors; the host only logs a rejection. */
  run(
    input: Readonly<{
      binding: SoloRegionBinding;
      place: SoloWorkspaceCreatePlace;
      /** The button or menu anchor to return focus to. */
      trigger: HTMLElement;
    }>,
  ): void | Promise<void>;
}>;

export type SoloWorkspaceSnapshot = Readonly<{
  status: "loading" | "ready" | "unavailable";
  workspaces: readonly Readonly<{ id: string; name: string }>[];
  canCreate: boolean;
  error?: string;
}>;
/** Personal Solo workspaces. Filing region content stays with the region owner. */
export type SoloWorkspaces = Readonly<{
  snapshot(binding: SoloRegionBinding): SoloWorkspaceSnapshot;
  subscribe(binding: SoloRegionBinding, listener: () => void): () => void;
  refresh(binding: SoloRegionBinding): Promise<void>;
  /** Retain the same id/name after an uncertain outcome; refresh before retrying. */
  create(
    binding: SoloRegionBinding,
    input: Readonly<{ id: string; name: string }>,
  ): Promise<void>;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    soloNavigation?: SoloNavigation;
  }
}

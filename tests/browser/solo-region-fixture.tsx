import type { BundledPlugin } from "../../src/plugins/manager";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { StarFilledIcon } from "../../src/shared/design-system/icons";
import { Avatar } from "../../src/shared/design-system/ui/Avatar";
import { IconButton } from "../../src/shared/design-system/ui/IconButton";
import type {
  SoloRegionBinding,
  SoloRegionProps,
  SoloRegionSnapshot,
} from "../../src/features/channel-navigation/solo-navigation-contract";

function HeaderAccessory({ label }: { label: string }) {
  const [marked, setMarked] = useState(false);
  return (
    <div className="flex min-w-16 justify-end">
      <IconButton
        size="compact"
        variant={marked ? "tint" : "ghost"}
        aria-label={label}
        aria-pressed={marked}
        icon={<StarFilledIcon size={15} />}
        onClick={() => setMarked(!marked)}
      />
    </div>
  );
}

function useHeaderSummary(label: string) {
  const [opened, setOpened] = useState(false);
  const [hovered, setHovered] = useState(false);
  return {
    icon: <StarFilledIcon size={15} aria-hidden="true" />,
    label: `${opened ? "Reopen" : "Open"} ${label} summary`,
    onActivate: () => setOpened((value) => !value),
    wrapControls: (controls: ReactNode) => (
      <span
        className="inline-flex shrink-0"
        data-fixture-summary-anchor=""
        data-hovered={hovered || undefined}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        {controls}
      </span>
    ),
  };
}

declare global {
  interface Window {
    fixtureSoloRegion?: {
      state(): SoloRegionProps["state"];
      classify(id: string): Promise<void>;
      createWorkspace(): Promise<void>;
      present(removed: string[], hidden: string[], first?: string): void;
      showHeaderMetadata(visible: boolean): void;
      status(status: "ready" | "loading"): void;
      addTransientRegion(): Promise<void>;
      removeTransientRegion(): Promise<void>;
    };
  }
}

export const soloRegionFixture: BundledPlugin = {
  manifest: {
    id: "fixture.solo-region",
    name: "Solo region fixture",
    apiVersion: 1,
  },
  module: {
    inject: ["soloNavigation"],
    apply(ctx) {
      if (!new URL(location.href).searchParams.has("solo-region-fixture"))
        return;
      let binding: SoloRegionBinding;
      let snapshot: SoloRegionSnapshot;
      let removed: string[] = [],
        hidden: string[] = [],
        first: string | undefined;
      let headerMetadataVisible = true;
      let notify = () => {};
      if (!ctx.soloNavigation) throw new Error("Solo navigation unavailable");
      const navigation = ctx.soloNavigation;
      const hitTargets = new URL(location.href).searchParams.has(
        "workspace-hit-targets",
      );
      const headerAccessories = new URL(location.href).searchParams.has(
        "header-accessories",
      );
      const leadingHeader = new URL(location.href).searchParams.has(
        "leading-header",
      );
      const wrapActions = new URL(location.href).searchParams.has(
        "wrap-conversation-actions",
      );
      const channelHeaderAccessory = new URL(location.href).searchParams.has(
        "channel-header-accessory",
      );
      const teamRowChannelGroup = new URL(location.href).searchParams.has(
        "team-row-channel-group",
      );
      const teamRowControls = new URL(location.href).searchParams.has(
        "team-row-controls",
      );
      const teamRowSecondControl = new URL(location.href).searchParams.has(
        "team-row-second-control",
      );
      const teamRowReadOnly = new URL(location.href).searchParams.has(
        "team-row-read-only",
      );
      const teamRowNonExpandable = new URL(location.href).searchParams.has(
        "team-row-non-expandable",
      );
      const teamRowTiles = new URL(location.href).searchParams.has(
        "team-row-tiles",
      );
      // A plugin that hides a row, as one does for channels it shows itself.
      const hiddenRow =
        new URL(location.href).searchParams.get("team-row-hide") ?? "beta";
      if (teamRowTiles)
        ctx.reflect.get("sidebarRows")?.register({
          version: 1,
          id: "hide-row",
          render: (row, Default) => (row.id === hiddenRow ? null : Default),
        });
      const channelMenuAction = new URL(location.href).searchParams.has(
        "channel-menu-action",
      );
      const independentWorkspaces = new URL(location.href).searchParams.has(
        "independent-workspaces",
      );
      if (independentWorkspaces && navigation.independentWorkspaces !== true)
        throw new Error("Independent workspaces capability unavailable");
      function Workspaces({
        ui,
        binding,
        state,
        onCreateInWorkspace,
      }: Pick<SoloRegionProps, "ui" | "binding"> & {
        state?: SoloRegionProps["state"] | undefined;
        onCreateInWorkspace?: ((workspaceId: string) => void) | undefined;
      }) {
        const [localSelected, setLocalSelected] = useState<string>();
        const savedSelected = useSyncExternalStore(
          (listener) => state?.subscribe(listener) ?? (() => {}),
          () => {
            const value = state?.get();
            return value &&
              typeof value === "object" &&
              !Array.isArray(value) &&
              typeof value.selectedWorkspace === "string"
              ? value.selectedWorkspace
              : undefined;
          },
        );
        const selected = state ? savedSelected : localSelected;
        const select = (workspaceId: string | undefined) => {
          if (state) state.set({ selectedWorkspace: workspaceId ?? null });
          else setLocalSelected(workspaceId);
        };
        const summary = useHeaderSummary("Work");
        const workspaces = useSyncExternalStore(
          (notify) => navigation.workspaces.subscribe(binding, notify),
          () => navigation.workspaces.snapshot(binding),
        );
        return workspaces.workspaces.map((workspace) =>
          ui.Workspace ? (
            <ui.Workspace
              key={workspace.id}
              id={workspace.id}
              selected={selected === workspace.id}
              onSelect={() => select(workspace.id)}
              headerCreateAction={{
                label: "New doc",
                onActivate: () => {
                  if (onCreateInWorkspace) onCreateInWorkspace(workspace.id);
                  else select(undefined);
                },
              }}
              contentLabel="docs"
              headerLeading={
                leadingHeader && workspace.id === "work" ? summary : undefined
              }
              headerMenuActions={
                independentWorkspaces && ui.headerMenuActions === true
                  ? [
                      {
                        id: "select-workspace",
                        label: "Select workspace",
                        onSelect: () => select(workspace.id),
                      },
                    ]
                  : undefined
              }
              headerAccessory={
                headerAccessories &&
                !leadingHeader &&
                workspace.id === "work" ? (
                  <HeaderAccessory label={`Mark ${workspace.name} workspace`} />
                ) : undefined
              }
              headerMetadata={
                headerMetadataVisible &&
                headerAccessories &&
                (workspace.id === "work" ||
                  (leadingHeader && workspace.id === "other")) ? (
                  <time dateTime="PT3M">3m</time>
                ) : undefined
              }
            >
              <button type="button">
                {independentWorkspaces
                  ? `${workspace.name} item`
                  : "Workspace item"}
              </button>
            </ui.Workspace>
          ) : null,
        );
      }
      function ChannelGroup({
        ui,
        id,
        nonExpandable = false,
      }: Pick<SoloRegionProps, "ui"> & {
        id: string;
        nonExpandable?: boolean;
      }) {
        const [expanded, setExpanded] = useState(nonExpandable);
        const [selected, select] = useState(false);
        const [openControl, setOpenControl] = useState<string>();
        const [loggingCall, setLoggingCall] = useState(false);
        const [createdDocs, setCreatedDocs] = useState(0);
        const summary = useHeaderSummary("Alpha");
        if (!ui.ChannelGroup) return null;
        if (nonExpandable && ui.channelGroupExpandable !== true)
          throw new Error("ChannelGroup expandable capability unavailable");
        const controls = nonExpandable
          ? teamRowControls
            ? [
                {
                  id: "owner",
                  icon: (
                    <Avatar
                      alt=""
                      fallback="Owner"
                      size="fill"
                      shape="squircle"
                    />
                  ),
                  text: "Owner",
                  label: `Open owner: ${id}`,
                  menuItem: { label: "Open owner" },
                  selected: openControl === "owner",
                  onActivate: () => {
                    select(false);
                    setOpenControl("owner");
                  },
                },
              ]
            : undefined
          : teamRowControls && id === "alpha"
            ? [
                {
                  id: "agent",
                  icon: (
                    <Avatar
                      alt=""
                      fallback="Contact"
                      size="fill"
                      shape="squircle"
                    />
                  ),
                  text: "Contact",
                  label: `Open contact: ${id}`,
                  menuItem: { label: "Open contact" },
                  selected: openControl === "agent",
                  onActivate: () => {
                    select(false);
                    setOpenControl("agent");
                  },
                },
                ...(teamRowSecondControl
                  ? [
                      {
                        id: "notes",
                        text: "Notes",
                        label: `Open notes: ${id}`,
                        selected: openControl === "notes",
                        onActivate: () => {
                          select(false);
                          setOpenControl("notes");
                        },
                      },
                    ]
                  : []),
              ]
            : undefined;
        return (
          <>
            {nonExpandable && (
              <output aria-label="Created docs">{createdDocs}</output>
            )}
            <ui.ChannelGroup
              channelId={id}
              {...(teamRowChannelGroup
                ? { placement: "team-row" as const }
                : {})}
              {...(nonExpandable ? { expandable: false } : {})}
              {...(teamRowTiles && id === "alpha"
                ? { tileAttention: "2 items to review" }
                : {})}
              selected={selected}
              onSelect={() => {
                select(true);
                setOpenControl(undefined);
              }}
              rowControls={controls}
              expanded={expanded}
              controls={`fixture-group-${id}`}
              disclosureLabel={
                nonExpandable
                  ? `Toggle ${id} docs`
                  : teamRowNonExpandable
                    ? `Toggle ${id} cases`
                    : `Toggle ${id} items`
              }
              onToggle={() => setExpanded(!expanded)}
              {...(teamRowReadOnly
                ? {}
                : {
                    headerCreateAction: nonExpandable
                      ? {
                          label: "New doc",
                          onActivate: () => {
                            select(false);
                            setCreatedDocs((count) => count + 1);
                          },
                        }
                      : {
                          label: "Log call",
                          onActivate: () => {
                            select(false);
                            if (teamRowChannelGroup) {
                              setExpanded(true);
                              setLoggingCall(true);
                            }
                          },
                        },
                  })}
              headerLeading={
                leadingHeader && id === "alpha" ? summary : undefined
              }
              headerMenuActions={
                channelMenuAction && id === "alpha"
                  ? [
                      {
                        id: "inspect-catalog",
                        label: "Inspect catalog",
                        icon: <span>★</span>,
                        hint: "Inspect the catalog for this channel",
                        onSelect: () => select(true),
                      },
                    ]
                  : undefined
              }
              headerAccessory={
                (!leadingHeader && id === "alpha") ||
                (channelHeaderAccessory && id === "gamma") ? (
                  <HeaderAccessory
                    label={
                      id === "alpha"
                        ? "Mark Alpha channel"
                        : "Mark long channel"
                    }
                  />
                ) : undefined
              }
              headerMetadata={
                headerMetadataVisible &&
                (id === "alpha" || (leadingHeader && id === "gamma")) ? (
                  <time dateTime="P1D">1d</time>
                ) : undefined
              }
            >
              <button type="button">
                {nonExpandable
                  ? "Linked doc"
                  : teamRowNonExpandable
                    ? "Open case"
                    : "Channel item"}
              </button>
              {loggingCall && <input aria-label="Call summary" />}
            </ui.ChannelGroup>
          </>
        );
      }
      const composing = new URL(location.href).searchParams.has(
        "compose-workspaces",
      );
      const stateFixture = new URL(location.href).searchParams.has(
        "region-state-fixture",
      );
      function SavedState({ state }: Pick<SoloRegionProps, "state">) {
        const value = useSyncExternalStore(
          state.subscribe,
          () => JSON.stringify(state.get()) ?? "absent",
        );
        return <output aria-label="Region state">{value}</output>;
      }
      const handle = ctx.soloNavigation.registerSource({
        ...(composing ? { composeWorkspaces: true } : {}),
        ...(independentWorkspaces
          ? {
              openWorkspace: async (currentBinding, workspaceId) => {
                handle
                  .state(currentBinding)
                  .set({ selectedWorkspace: workspaceId });
              },
              actions: (currentBinding) => [
                {
                  id: "new-item",
                  label: "New item",
                  icon: "plus",
                  onSelect: () => handle.openDraft(currentBinding),
                },
              ],
            }
          : {}),
        id: "work",
        title: independentWorkspaces ? "Items" : "Solo",
        icon: null,
        bind(next) {
          binding = next;
          snapshot = {
            status: stateFixture ? "loading" : "ready",
            binding,
            revision: 1,
          };
        },
        read: () => snapshot,
        subscribe(listener) {
          notify = listener;
          return () => {
            notify = () => {};
          };
        },
        component: ({ ui, live, binding, state }) => {
          if (independentWorkspaces && (ui.Chats || ui.ChatList))
            throw new Error(
              "Independent source must not receive chat composition",
            );
          return (
            <>
              {stateFixture && <SavedState state={state} />}
              {(hitTargets || independentWorkspaces) && (
                <Workspaces
                  ui={ui}
                  binding={binding}
                  state={independentWorkspaces ? state : undefined}
                  onCreateInWorkspace={
                    independentWorkspaces
                      ? (workspace) => handle.openDraft(binding, { workspace })
                      : undefined
                  }
                />
              )}
              {(headerAccessories ||
                teamRowChannelGroup ||
                channelMenuAction) && <ChannelGroup ui={ui} id="alpha" />}
              {(headerAccessories || teamRowNonExpandable) && (
                <ChannelGroup
                  ui={ui}
                  id="gamma"
                  nonExpandable={teamRowNonExpandable}
                />
              )}
              {/* A source can retain a keyed conversation across roster changes. */}
              {(first
                ? [first, ...[...live].filter((id) => id !== first)]
                : [...live]
              )
                .filter((id) => !removed.includes(id))
                .map((id) => (
                  <div
                    key={id}
                    style={
                      hidden.includes(id) ? { display: "none" } : undefined
                    }
                  >
                    <ui.Conversation channelId={id}>
                      {(c) => (
                        <ui.Card>
                          <c.Menu>
                            <c.Link label={c.name} />
                            {wrapActions ? (
                              <span className="pointer-events-none absolute end-0 top-0">
                                <c.Actions />
                              </span>
                            ) : (
                              <c.Actions />
                            )}
                          </c.Menu>
                        </ui.Card>
                      )}
                    </ui.Conversation>
                  </div>
                ))}
              {composing && ui.Chats && <ui.Chats all={!hitTargets} />}
            </>
          );
        },
      });
      const asCard = new URL(location.href).searchParams.has(
        "solo-region-card",
      );
      if (asCard) {
        const sections = ctx.reflect.get("sidebarSections");
        if (sections?.soloRegionCards !== true || !sections.registerCard)
          throw new Error("Solo region sidebar card capability unavailable");
        sections.registerCard({
          id: "work",
          title: independentWorkspaces ? "Items" : "Solo",
          soloRegion: handle,
        });
      }
      let disposeTransient = async () => {};
      window.fixtureSoloRegion = {
        state: () => handle.state(binding),
        createWorkspace: () =>
          navigation.workspaces.create(binding, {
            id: "fixture-workspace",
            name: "Work",
          }),
        async addTransientRegion() {
          const fiber = ctx.plugin({
            inject: ["soloNavigation"],
            apply(child) {
              let current: SoloRegionSnapshot;
              if (!child.soloNavigation)
                throw new Error("Solo navigation unavailable");
              child.soloNavigation.registerSource({
                id: "temporary",
                title: "Temporary",
                order: 100,
                icon: null,
                bind(binding) {
                  current = { status: "ready", binding, revision: 1 };
                },
                read: () => current,
                subscribe: () => () => {},
                component: () => null,
              });
            },
          });
          await fiber.await();
          disposeTransient = async () => {
            await fiber.dispose();
          };
        },
        removeTransientRegion: () => disposeTransient(),
        classify: (id) => handle.classify(binding, id),
        showHeaderMetadata(visible) {
          headerMetadataVisible = visible;
          snapshot = { ...snapshot, revision: snapshot.revision + 1 };
          notify();
        },
        status(status) {
          snapshot = { ...snapshot, status, revision: snapshot.revision + 1 };
          notify();
        },
        present(nextRemoved, nextHidden, nextFirst) {
          removed = nextRemoved;
          hidden = nextHidden;
          first = nextFirst;
          snapshot = { ...snapshot, revision: snapshot.revision + 1 };
          notify();
        },
      };
      ctx.effect(() => () => {
        delete window.fixtureSoloRegion;
      });
    },
  },
};

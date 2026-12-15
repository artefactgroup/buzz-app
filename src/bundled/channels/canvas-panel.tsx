import { viewerMember } from "../../features/relay/membership";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import type { Context } from "@deepseek-ai/cordis";
import { useListedChannel } from "../../features/relay/listed-channel";
import type {
  ChannelLauncherProps,
  PanelProps,
} from "../../features/panels/service";
import { usePanelTabTitle } from "../../features/panels/PanelWorkspace";
import { FileTextIcon } from "../../shared/design-system/icons";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { buzzLinkTarget } from "../../features/navigation/buzz-links";
import { CanvasEditor } from "./CanvasEditor";
import { openFromPanel, PanelPane } from "../../features/panels/opening-pane";
import {
  canvasReadOnly,
  isChannelCanvas,
} from "../../features/channel-templates/capability";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import { IconButton } from "../../shared/design-system/ui/IconButton";

function eligible(channel: ChannelSummary, session: RelaySession) {
  return (
    !channel.cached &&
    (!channel.readOnly || channel.viewerRole === "guest") &&
    viewerMember(channel, session.viewer)
  );
}

function CanvasLauncher({
  context,
  pressed,
  toggle,
  relay,
}: ChannelLauncherProps & { relay: RelayData }) {
  const connection = useRelayConnection(relay);
  const { channelId } = context;
  const { session } = connection;
  const canView = useListedChannel(
    session.channels,
    channelId,
    (channel) =>
      !!channel &&
      (channel.channelType === "stream" || channel.channelType === "forum") &&
      eligible(channel, session),
  );
  const active =
    connection.status === "ready" &&
    !connection.cached &&
    connection.scope === context.scope &&
    canView;
  const [present, setPresent] = useState<{
    session: RelaySession;
    channelId: string;
  }>();
  useEffect(() => {
    setPresent(undefined);
    if (!active) return;
    try {
      // One head read for the visible channel, then reuse the session's live
      // events and recovery refreshes. Drafts or rejected sends are not heads.
      const view = session.observe([
        { kinds: [40100], "#h": [channelId], limit: 1 },
      ]);
      const update = () => {
        const head = view
          .snapshot()
          .events.find(
            (event) =>
              isChannelCanvas(event, channelId) &&
              (event.delivery === undefined ||
                event.delivery === "accepted" ||
                event.delivery === "seen"),
          );
        setPresent((current) =>
          head?.content.trim()
            ? (current ?? { session, channelId })
            : undefined,
        );
      };
      view.subscribe(update);
      update();
      void view.refresh();
      return view.dispose;
    } catch {
      // The menu still opens the editor when the presence read is unavailable.
    }
  }, [active, channelId, session]);
  if (
    !active ||
    (!pressed &&
      (present?.session !== session || present.channelId !== channelId))
  )
    return null;
  return (
    <IconButton
      hint="familiar"
      size="toolbar"
      aria-label="View canvas"
      title="View canvas"
      aria-expanded={pressed}
      icon={<FileTextIcon size="1rem" aria-hidden="true" />}
      onClick={(event) => {
        event.currentTarget.focus();
        toggle(channelId);
      }}
    />
  );
}

// One element keeps the tab identity stable across renders.
const tabIcon = <FileTextIcon size="1rem" />;

export function registerCanvas(ctx: Context) {
  function Panel({ channelContext }: PanelProps) {
    usePanelTabTitle("Canvas", tabIcon);
    const pane = useContext(PanelPane);
    const state = useSyncExternalStore(ctx.relay.subscribe, ctx.relay.snapshot);
    const readOnly = useListedChannel(
      state.status === "ready" ? state.session.channels : undefined,
      channelContext?.channelId,
      canvasReadOnly,
    );
    if (
      !channelContext ||
      state.status !== "ready" ||
      state.scope !== channelContext.scope
    )
      return (
        <p role="status">
          Canvas is unavailable while the connection recovers.
        </p>
      );
    const { origin, viewer } = state;
    const openLink = (url: string) => {
      const target =
        origin &&
        viewer &&
        buzzLinkTarget(url, { viewer, communityOrigin: origin });
      if (!target) return false;
      openFromPanel(ctx.navigation, target, pane);
      return true;
    };
    return (
      <CanvasEditor
        key={`${state.scope}:${state.generation}:${channelContext.channelId}`}
        readOnly={readOnly}
        canvas={state.session.canvas}
        profiles={state.session.profiles}
        media={state.session.media}
        scope={state.scope}
        channelId={channelContext.channelId}
        openLink={openLink}
        codeBlocks={ctx.conversation.codeBlocks}
      />
    );
  }
  ctx.panels.register({
    id: "canvas",
    title: "Canvas",
    matches: () => false,
    channelLauncher: (props) => <CanvasLauncher {...props} relay={ctx.relay} />,
    channelPlacement: "tab",
    channelMenu: { label: "View canvas", eligible },
    component: Panel,
  });
}

import { useEffect, useLayoutEffect, useState } from "react";
import type { PagesReader } from "../../features/pages/service";
import type { RelayData } from "../../features/relay/service";
import { useChannelList, useRelayConnection } from "../../features/relay/react";
import { useSavedAgentState } from "../../features/solo/default-agent";
import { useAgentChoices } from "../../features/agents/use-choices";
import { canMessageAgent } from "../../features/agents/choices";
import { bestieChat } from "../../bundled/bestie/chat";
import type { Tours } from "../../features/tours/service";
import { useTourTurn } from "../../features/tours/react";
import { Tour, type TourPage } from "../../shared/design-system/ui/Tour";
import {
  SchematicCard,
  SchematicRow,
  SchematicScene,
} from "../../shared/design-system/ui/Schematic";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import {
  ArchiveIcon,
  ArrowRightIcon,
  ChatCircleIcon,
  LinkIcon,
  PointerIcon,
  RobotIcon,
} from "../../shared/design-system/icons";
import { BESTIE_PAGE } from "./bestie-context";
import {
  onPinnedAgentsTourReplay,
  pinnedAgentsTourKey,
} from "./pinned-agents-tour";
import styles from "./PinnedAgentsTour.module.css";

function Agent() {
  return (
    <Avatar
      alt=""
      fallback="Agent"
      fallbackContent={<RobotIcon />}
      shape="squircle"
      fallbackSurface="accent"
      size="default"
    />
  );
}

function Scene({ kind }: { kind: "start" | "context" | "keep" | "bestie" }) {
  return (
    <SchematicScene still>
      <div className={styles.scene} data-scene={kind}>
        {kind === "context" ? (
          <>
            <div className={styles.gestures}>
              <span className={styles.source}>
                <span className={styles.link}>
                  <LinkIcon />
                </span>
                <PointerIcon className={styles.pointer} />
              </span>
              <ArrowRightIcon />
              <Agent />
            </div>
            <div className={styles.gestures}>
              <span className={styles.source}>
                <Agent />
                <PointerIcon className={styles.pointer} />
              </span>
              <ArrowRightIcon />
              <SchematicCard>
                <SchematicRow lead="chat" tone="accent" />
              </SchematicCard>
            </div>
          </>
        ) : (
          <>
            <div className={styles.gestures}>
              {kind === "keep" ? <ChatCircleIcon /> : <Agent />}
              <ArrowRightIcon />
              {kind === "bestie" ? (
                <Agent />
              ) : kind === "keep" ? (
                <ArchiveIcon />
              ) : (
                <ChatCircleIcon />
              )}
            </div>
            <SchematicCard>
              <SchematicRow lead="chat" tone="accent" />
              <SchematicRow lead={kind === "bestie" ? "person" : "chat"} />
            </SchematicCard>
            {kind === "bestie" && (
              <span className="text-caption">Direct messages</span>
            )}
            {kind === "keep" && (
              <span className="text-caption">Move to workspace</span>
            )}
          </>
        )}
      </div>
    </SchematicScene>
  );
}

const pages: readonly TourPage[] = [
  {
    id: "start",
    title: "Start a quick chat with your agents",
    description:
      "Pin your favorite agents and start a temporary chat from anywhere.",
    visual: <Scene kind="start" />,
  },
  {
    id: "context",
    title: "Ask about a message or channel",
    description:
      "Drag a link to the agent or drag the agent onto anything in the app.",
    visual: <Scene kind="context" />,
  },
  {
    id: "keep",
    title: "Keep it going, or not",
    description:
      "Chats archive automatically. Move one to a workspace to keep it going.",
    visual: <Scene kind="keep" />,
  },
];
const bestiePage: TourPage = {
  id: "bestie",
  title: "Your Bestie is here",
  description: (
    <>
      Pinned agents replace the bestie shortcut. Your bestie DMs are back in{" "}
      <strong>Direct messages</strong>.
    </>
  ),
  visual: <Scene kind="bestie" />,
};

/** The shared Tour owns the controls; only the affected account gets page four. */
export function PinnedAgentsTour({
  anchor,
  tours,
  bestie,
  onDismiss,
}: {
  anchor: Element;
  tours: Tours;
  bestie: boolean;
  onDismiss(): void;
}) {
  // A late inventory update must not add/remove a page during the tour.
  const [shownPages] = useState(() =>
    bestie ? [...pages, bestiePage] : pages,
  );
  return (
    <Tour
      open
      label="Pinned agents tour"
      anchor={anchor}
      side="bottom"
      align="start"
      pages={shownPages}
      backdrop={{
        src: "/tour-card-bg.mp4",
        poster: "/tour-card-bg-poster.jpg",
      }}
      onDismiss={() => {
        tours.end(pinnedAgentsTourKey);
        onDismiss();
      }}
    />
  );
}

/** Mounted through the existing app-overlay slot, after shell layout. */
export function PinnedAgentsIntroduction({
  relay,
  tours,
  pages: registeredPages,
}: {
  relay: RelayData;
  tours: Tours | undefined;
  pages: PagesReader;
}) {
  const connection = useRelayConnection(relay);
  const { session, scope, viewer } = connection;
  const saved = useSavedAgentState(session, scope ?? "");
  const choices = useAgentChoices(session, true, true);
  const list = useChannelList(session.channels);
  const [anchor, setAnchor] = useState<Element | null>(null);
  const [replayScope, setReplayScope] = useState<string>();
  const replay = !!scope && replayScope === scope;
  useEffect(
    () =>
      onPinnedAgentsTourReplay((requested) => {
        if (requested === scope) setReplayScope(requested);
      }),
    [scope],
  );
  const ready =
    connection.status === "ready" &&
    saved.read &&
    !saved.error &&
    list.status === "ready" &&
    choices.selectable.some(canMessageAgent);
  useLayoutEffect(() => {
    const element = document.querySelector("[data-agent-ask]");
    setAnchor(
      ready && element?.getAttribute("data-agent-ask") === scope
        ? element
        : null,
    );
  }, [ready, scope]);
  const turn = useTourTurn(
    tours,
    pinnedAgentsTourKey,
    !!anchor && !!ready && !replay,
  );
  if ((!turn && !replay) || !anchor || !ready || !tours) return null;
  const bestie =
    registeredPages.snapshot().some((page) => page.key === BESTIE_PAGE) &&
    !choices.archives.archived.includes(saved.agent ?? "") &&
    !!bestieChat(list.channels, viewer, saved.agent);
  return (
    <PinnedAgentsTour
      key={`${scope}:${replay}`}
      anchor={anchor}
      tours={tours}
      bestie={bestie}
      onDismiss={() => setReplayScope(undefined)}
    />
  );
}

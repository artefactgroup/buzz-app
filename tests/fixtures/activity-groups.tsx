import { ChannelHeaderMenu } from "../../src/bundled/channels/ChannelHeaderMenu";
// Real timeline and Virtua, with local data and no broker or live credentials.
import { createRoot } from "react-dom/client";
import { useMemo, useState, useRef, type ReactNode } from "react";
import { ChannelTimeline } from "../../src/features/messages/ChannelTimeline";
import { MessageManagement } from "../../src/features/messages/MessageManagement";
import { createRelaySession } from "../../src/features/relay/session";
import { keypair, metadata, roster } from "../../src/features/relay/testing";
import type {
  ChannelMessage,
  ChannelWindow,
} from "../../src/features/relay/contracts";
import type { ConversationExtensions } from "../../src/features/conversation/contracts";
import { FlagIcon } from "../../src/shared/design-system/icons";
import { Button } from "../../src/shared/design-system/ui/Button";
import { useKeyboardFocusVisibility } from "../../src/shared/design-system/useKeyboardFocusVisibility";
import styles from "../../src/features/messages/Messages.module.css";
import "../../src/shared/styles/globals.css";
import { createAppearance } from "../../src/shared/theme/service";

const relayed = new URLSearchParams(location.search).get("relayed");
const titles = new URLSearchParams(location.search).has("thread-title");
const gutter = new URLSearchParams(location.search).has("gutter");
const splitDays = new URLSearchParams(location.search).has("split-days");
const tailHistory = new URLSearchParams(location.search).has("tail-history");
// Peer rows from this ID on are unread, so the New messages line lands there.
const newMessages = new URLSearchParams(location.search).get("new-messages");
// A one-line relayed row follows the viewer's titles, under a thread summary.
const relayedNeighbor = new URLSearchParams(location.search).has(
  "relayed-neighbor",
);
// A plugin gutter mark with a destination claims the third title.
const reviewMark = new URLSearchParams(location.search).has("review-mark");
// Earlier history above a gutter mark on the newest message.
const endMark = new URLSearchParams(location.search).has("end-mark");
// Left-side gutter mark below a reply summary and directly above a divider.
const dividerMarks = new URLSearchParams(location.search).get("divider-marks");
// Follows the system scheme, so its screenshots can show both themes.
const appearance = titles ? createAppearance() : undefined;
const viewer = keypair();
const relay = keypair();
const source = "source";
const sourceDetails = metadata(
  relay,
  source,
  "quarterly-infrastructure-planning-and-roadmap-review-for-all-teams",
);
const sourceRoster = roster(relay, source, [viewer.pubkey]);
const owner = createRelaySession({
  viewer: viewer.pubkey,
  relayAuthor: relay.pubkey,
  media: () => undefined,
  query: async (filters) =>
    filters.flatMap((filter) =>
      [sourceDetails, sourceRoster].filter((event) =>
        filter.kinds?.includes(event.kind),
      ),
    ),
});
if (relayed !== null || relayedNeighbor) owner.session.channels.ensureList();
const unreadFrom = (rows: readonly ChannelMessage[]) => {
  const target =
    newMessages ?? (dividerMarks === "unread" ? "2".repeat(64) : null);
  const first = rows.findIndex((row) => row.id === target);
  return new Set(first < 0 ? [] : rows.slice(first).map((row) => row.id));
};
let unreadIds = new Set<string>();
let currentWindow: ChannelWindow = {
  channelId: "solo",
  rows: [],
  status: "loading",
  hasMore: false,
  loadingOlder: false,
  freshness: "cached",
  error: undefined,
};
const channelList = {
  status: "ready" as const,
  channels: [{ id: "solo", name: "Example channel", members: [viewer.pubkey] }],
};
// Stores hand React the same snapshot until it changes.
const unreadSnapshot = {
  target: { kind: "channel" as const, channelId: "solo" },
  observedCount: 1,
  attentionCount: 0,
  coverage: "observed" as const,
  freshness: "observed" as const,
  manual: "none" as const,
};
const unreadSync = {
  ...owner.session.unread.sync(),
  completeness: "snapshot" as const,
};
const hasUnreadBoundary = newMessages !== null || dividerMarks === "unread";
const session = !hasUnreadBoundary
  ? owner.session
  : {
      ...owner.session,
      channels: {
        ...owner.session.channels,
        window: () => currentWindow,
        list: () => channelList,
        subscribeList: () => () => {},
      },
      unread: {
        ...owner.session.unread,
        enterChannel: async () => {},
        snapshot: () => unreadSnapshot,
        sync: () => unreadSync,
        attention: (_channel: string, id: string) => ({
          status: "eligible" as const,
          unread: unreadIds.has(id),
          viewing: false,
        }),
      },
    };
const agent = keypair().pubkey;
const update = (index: number, activity = true): ChannelMessage => ({
  id: `activity-${index}`,
  channelId: "solo",
  authorId: agent,
  ...(activity ? { audience: "agents" } : {}),
  createdAt: 1792152000 + index + (splitDays && index >= 3 ? 86400 : 0),
  content: `Activity update ${index}. Checked the conversation layout and kept the history available.\n\nThe expanded details explain what changed and why. They stay readable while the surrounding space opens.\n\nLinks, attachments and message actions continue to use the normal message renderer.`,
  mentions: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
  participants: [],
});
const note = "The complete handoff remains readable when this preview opens.";
function Fixture() {
  useKeyboardFocusVisibility();
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState<string>();
  const extensions = useMemo<ConversationExtensions | undefined>(() => {
    if (!reviewMark) return undefined;
    const entries = [
      {
        id: "review",
        key: "fixture/review",
        pluginId: "fixture",
        revision: "one",
        title: "Review",
        matches: (message: ChannelMessage) => message.content === "Third title",
        badge: FlagIcon,
        open: (message: ChannelMessage) => {
          setOpened(`review ${message.id}`);
          return true;
        },
      },
    ];
    const none = [] as const;
    const empty = { snapshot: () => none, subscribe: () => () => {} };
    return {
      inline: empty,
      tools: empty,
      gutterMarks: { snapshot: () => entries, subscribe: () => () => {} },
    };
  }, []);
  const [rows, setRows] = useState<ChannelMessage[]>(
    dividerMarks
      ? [
          {
            ...update(0, false),
            id: "5".repeat(64),
            content: "Peer message with an active thread",
            replyCount: 42,
            participants: [agent, owner.session.viewer],
          },
          {
            ...update(1, false),
            id: "1".repeat(64),
            authorId: agent,
            content: "Upper left-side title above divider",
            threadTitle: true,
          },
          {
            ...update(2, false),
            id: "2".repeat(64),
            authorId: agent,
            createdAt: 1792152000 + 2 + (dividerMarks === "day" ? 86400 : 0),
            content: "Lower left-side title below divider",
            threadTitle: true,
          },
          {
            ...update(4, false),
            id: "4".repeat(64),
            createdAt: 1792152000 + 4 + (dividerMarks === "day" ? 86400 : 0),
            content: "The surrounding conversation continues here.",
          },
        ]
      : titles
        ? [
            ...(tailHistory || endMark
              ? Array.from({ length: 80 }, (_, i) => ({
                  ...update(i - 80, false),
                  content: `Earlier message ${i}`,
                }))
              : []),
            {
              ...update(0, false),
              content: "Ordinary chat message",
              ...(relayedNeighbor
                ? {
                    id: "5".repeat(64),
                    replyCount: 11,
                    participants: [agent, owner.session.viewer],
                  }
                : {}),
            },
            {
              ...update(1, false),
              // Thread read state is keyed by event ID.
              id: "1".repeat(64),
              authorId: owner.session.viewer,
              content: `Thread title fixture. ${"A long title needs to fit the line. ".repeat(6)}`,
              threadTitle: true,
              replyCount: 4,
              participants: [agent, owner.session.viewer],
            },
            {
              ...update(2, false),
              id: "2".repeat(64),
              authorId: owner.session.viewer,
              content: "Second thread title",
              threadTitle: true,
              reactions: [
                {
                  content: "🎉",
                  events: [{ id: "3".repeat(64), authorId: agent }],
                },
              ],
            },
            ...(gutter
              ? [
                  {
                    ...update(3, false),
                    ...(relayedNeighbor
                      ? { authorId: owner.session.viewer }
                      : {}),
                    threadTitle: true,
                    content: "Third title",
                  },
                  ...(endMark
                    ? []
                    : [
                        relayedNeighbor
                          ? {
                              ...update(4, false),
                              id: "4".repeat(64),
                              authorId: owner.session.viewer,
                              content:
                                "WORKER REPORT: candidate ready for review. The checks passed and the branch is up to date.",
                              relayedFrom: {
                                agent,
                                channelId: source,
                                verified: true,
                              },
                              replyCount: 2,
                              participants: [agent],
                            }
                          : {
                              ...update(4, false),
                              id: "4".repeat(64),
                              content:
                                "The surrounding conversation continues here.",
                            },
                      ]),
                ]
              : []),
          ]
        : relayed !== null
          ? [
              {
                ...update(0, false),
                content: "Ordinary chat message",
              },
              {
                ...update(1, false),
                authorId: owner.session.viewer,
                content: `Relayed fixture update. ${"A long preview needs to fit the chat. ".repeat(9)}\n\n${note}`,
                relayedFrom: { agent, channelId: source, verified: true },
              },
              ...(relayed === "group"
                ? [
                    {
                      ...update(2, false),
                      authorId: owner.session.viewer,
                      content: "Second relayed fixture update.",
                      relayedFrom: { agent, channelId: source, verified: true },
                    },
                  ]
                : []),
            ]
          : Array.from({ length: 16 }, (_, index) => update(index)),
  );
  const channelWindow = useMemo(
    () => ({
      channelId: "solo",
      rows,
      status: "ready" as const,
      hasMore: false,
      loadingOlder: false,
      freshness: "verified" as const,
      error: undefined,
    }),
    [rows],
  );
  // The visit and unread evidence follow the rows the fixture shows.
  currentWindow = channelWindow;
  unreadIds = unreadFrom(rows);
  // Only the New messages case owns a visit; other cases keep a bare timeline.
  const wrap = (timeline: ReactNode) =>
    !hasUnreadBoundary ? (
      timeline
    ) : (
      <MessageManagement session={session} channelId="solo">
        {timeline}
      </MessageManagement>
    );
  const [inlineTarget, setTarget] = useState<{
    messageId: string;
    signal: AbortSignal;
  }>();
  return (
    <main
      style={{
        height: "100dvh",
        display: "flex",
        flexDirection: "column",
        padding: 24,
        gap: 8,
      }}
    >
      <nav style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {gutter && (
          <>
            <Button onClick={() => appearance?.setDensity("default")}>
              Bubbles
            </Button>
            <Button onClick={() => appearance?.setDensity("compact")}>
              Compact
            </Button>
            <ChannelHeaderMenu
              session={owner.session}
              channel={{
                id: "solo",
                name: "Example channel",
                channelType: "stream",
                members: [viewer.pubkey],
                readOnly: true,
              }}
              trigger={menuTrigger}
              openDetails={() => {}}
            />
            <Button
              onClick={() =>
                setRows([
                  ...Array.from({ length: 80 }, (_, i) => ({
                    ...update(i - 80, false),
                    content: `Earlier message ${i}`,
                  })),
                  ...rows,
                  ...Array.from({ length: 80 }, (_, i) => ({
                    ...update(i + 5, false),
                    content: `Later message ${i}`,
                  })),
                ])
              }
            >
              Surround with history
            </Button>
            {tailHistory && (
              <Button
                onClick={() =>
                  setRows([
                    ...rows,
                    ...Array.from({ length: 80 }, (_, i) => ({
                      ...update(rows.length + i, false),
                      content: `Incoming message ${i}`,
                    })),
                  ])
                }
              >
                Receive messages
              </Button>
            )}
          </>
        )}

        <Button
          onClick={() =>
            setRows([
              ...rows,
              update(Number(rows.at(-1)?.id.split("-").at(-1) ?? -1) + 1),
            ])
          }
        >
          Append update
        </Button>
        <Button
          onClick={() =>
            setTarget({
              messageId: gutter ? "2".repeat(64) : "activity-0",
              signal: new AbortController().signal,
            })
          }
        >
          Visit first update
        </Button>
        <Button onClick={() => setRows([update(-1), ...rows])}>
          Prepend history
        </Button>
      </nav>
      {opened && (
        <output style={{ overflowWrap: "anywhere" }}>
          Opened thread {opened}
        </output>
      )}
      <div className={styles.thread} style={{ flex: 1 }}>
        {wrap(
          <ChannelTimeline
            transient
            viewer={viewer.pubkey}
            channelId="solo"
            scope={gutter ? owner.session.scope : "activity-groups-fixture"}
            queries={session}
            marksRead={!hasUnreadBoundary}
            chatPresentation={!gutter}
            extensions={extensions}
            inlineTarget={inlineTarget}
            window={channelWindow}
            onOpenLink={() => false}
            {...(titles
              ? {
                  onOpenThread: (_id: string, rootId: string) =>
                    setOpened(rootId),
                }
              : {})}
          />,
        )}
      </div>
    </main>
  );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<Fixture />);

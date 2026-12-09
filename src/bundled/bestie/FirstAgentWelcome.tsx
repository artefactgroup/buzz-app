import { useEffect, useSyncExternalStore } from "react";
import type { RelaySession } from "../../features/relay/session";
import { useListedChannel } from "../../features/relay/listed-channel";
import { useAgentPortraitSource } from "../agents/AgentCard";
import messageStyles from "../../features/messages/Messages.module.css";
import { RobotIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import {
  MESSAGE_AVATAR,
  useMessageAvatarSize,
} from "../../shared/theme/message-density";
import {
  replaceView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";
import styles from "./PinnedBestie.module.css";

const key = (agent: string) => `bestie-first-agent.v1:${agent}`;

/** Capture creation provenance before the saved choice can unmount its chooser.
 * Optional local decoration: storage failure must not block agent creation. */
export function rememberFirstAgent(scope: string, agent: string) {
  writeView(scope, key(agent), { channel: null });
}

export function useFirstAgentWelcome(
  scope: string,
  agent: string | undefined,
  channel: string | undefined,
) {
  const revision = useSyncExternalStore(
    (listener) => subscribeView(scope, listener, key(agent ?? "")),
    () => viewRevision(scope, key(agent ?? "")),
  );
  let savedChannel: string | null | undefined;
  try {
    const receipt: unknown = JSON.parse(revision ?? "null");
    if (receipt && typeof receipt === "object" && "channel" in receipt) {
      if (receipt.channel === null || typeof receipt.channel === "string")
        savedChannel = receipt.channel;
    }
  } catch {
    // A malformed or unavailable receipt supplies no first-creation evidence.
  }
  useEffect(() => {
    if (agent && channel && savedChannel === null)
      replaceView(scope, key(agent), revision, { channel });
  }, [scope, agent, channel, revision, savedChannel]);
  return !!agent && !!channel && savedChannel === channel;
}

/** Keep the optional first-agent welcome in its original, verified DM. */
export function useFirstAgentIntroduction(
  session: RelaySession,
  scope: string,
  channelId: string,
) {
  const agent = useListedChannel(session.channels, channelId, (channel) => {
    if (
      channel?.channelType !== "dm" ||
      channel.cached ||
      channel.archived ||
      !session.viewer ||
      !channel.members?.includes(session.viewer)
    )
      return;
    const others = [...new Set(channel.members)].filter(
      (key) => key !== session.viewer,
    );
    return others.length === 1 ? others[0] : undefined;
  });
  const welcome = useFirstAgentWelcome(
    scope,
    agent,
    agent ? channelId : undefined,
  );
  const profile = useSyncExternalStore(session.profiles.subscribe, () =>
    agent ? session.profiles.snapshot().get(agent) : undefined,
  );
  const managedName = useSyncExternalStore(
    session.agentChoices.subscribe,
    () => {
      if (!agent) return;
      const identity = session.agentChoices
        .snapshot()
        .identities.find((choice) => choice.pubkey === agent);
      return identity?.managedName ?? identity?.name;
    },
  );
  return welcome ? (
    <FirstAgentWelcome
      name={managedName || profile?.name || "Your agent"}
      picture={profile?.picture}
      community={
        session.viewer
          ? scope.slice(0, -(session.viewer.length + 1))
          : undefined
      }
    />
  ) : undefined;
}

/** Local app content using incoming-message presentation, never a relay row. */
export function FirstAgentWelcome({
  name,
  picture,
  community,
}: {
  name: string;
  picture?: string | undefined;
  community?: string | undefined;
}) {
  const { src } = useAgentPortraitSource({ name, picture }, community);
  const avatarSize = useMessageAvatarSize();
  return (
    <article
      className={`${messageStyles.message} ${styles.welcome}`}
      data-layout="timeline"
      aria-label="Welcome to Buzz"
    >
      <span className={messageStyles.messageGutter} />
      <div className={messageStyles.messageBody}>
        <div className={messageStyles.messageContent}>
          <div className={messageStyles.messageAvatar}>
            <Avatar
              src={src}
              alt={`${name} avatar`}
              fallback={name}
              shape="squircle"
              size={MESSAGE_AVATAR[avatarSize]}
            />
          </div>
          <div className={messageStyles.byline}>
            <strong className={messageStyles.author}>
              <RobotIcon
                aria-hidden="true"
                className={messageStyles.authorAgentIcon}
              />
              {name}
            </strong>
          </div>
          <div className={messageStyles.messageBubble}>
            <div className={messageStyles.text}>
              <h3>Welcome to Buzz!</h3>
              <p>
                Since I’m your first agent, you can find our conversation in
                Direct messages. Pin your favorite agents to start a quick chat
                from anywhere.
              </p>
              <p>
                In addition to any instructions you’ve given me during setup, I
                can also answer questions about working in Buzz.
              </p>
              <p>Ask away, or tell me what you’d like to work on.</p>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

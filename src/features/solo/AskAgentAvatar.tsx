import { useEffect, useSyncExternalStore } from "react";
import { useProfileGeneration } from "../relay/react";
import type { RelaySession } from "../relay/session";
import type { AgentChoicesSnapshot } from "../agents/choices";
import { avatarMedia } from "../../shared/avatar-source";
import { Avatar } from "../../shared/design-system/ui/Avatar";

export function AskAgentAvatar({
  session,
  agent,
  size = "compact",
}: {
  session: RelaySession;
  agent: AgentChoicesSnapshot["selectable"][number];
  size?: "compact" | "small" | "default";
}) {
  const { profiles } = session;
  const generation = useProfileGeneration(profiles);
  const picture = useSyncExternalStore(
    profiles.subscribe,
    () => profiles.snapshot().get(agent.pubkey)?.picture,
  );
  useEffect(() => {
    void generation;
    void profiles.ensure([agent.pubkey]).catch(() => {});
  }, [profiles, agent.pubkey, generation]);
  const source =
    avatarMedia(picture, session.media) ??
    avatarMedia(agent.avatar, session.media);
  return (
    <Avatar
      src={source}
      fallback={agent.managedName ?? agent.name}
      alt=""
      shape="squircle"
      size={size}
    />
  );
}

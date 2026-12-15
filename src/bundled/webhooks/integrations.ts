import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { RelaySession } from "../../features/relay/session";
import { INTEGRATION_SOURCE_TAG } from "./message-data";

type Session = RelaySession;

export type Integration = Readonly<{
  agent: string;
  name: string;
  owner?: string;
}>;

export function parseIntegration(
  event: Readonly<{
    pubkey: string;
    content: string;
    tags: readonly (readonly string[])[];
  }>,
) {
  let name = "";
  try {
    const profile = JSON.parse(event.content) as {
      name?: unknown;
      display_name?: unknown;
    };
    name = String(profile.display_name || profile.name || "");
  } catch {}
  return { agent: event.pubkey, name: name || event.pubkey.slice(0, 8) };
}

const PAGE = 200;

export async function readIntegrationSources(
  session: Pick<Session, "readRemote">,
  pages = 50,
) {
  const found: Awaited<ReturnType<Session["readRemote"]>>[number][] = [];
  const seen = new Set<string>();
  let until: number | undefined;
  for (let page = 0; page < pages; page++) {
    const events = await session.readRemote([
      {
        kinds: [0],
        "#t": [INTEGRATION_SOURCE_TAG],
        limit: PAGE,
        ...(until !== undefined && { until }),
      },
    ]);
    const fresh = events.filter((event) => !seen.has(event.id));
    for (const event of fresh) seen.add(event.id);
    found.push(...fresh);
    if (events.length < PAGE || !fresh.length) break;
    until = Math.min(...events.map((event) => event.created_at));
  }
  return found;
}

export async function latestIntegrationSources(
  session: Pick<Session, "readRemote">,
) {
  const latest = new Map<
    string,
    Awaited<ReturnType<typeof readIntegrationSources>>[number]
  >();
  for (const event of await readIntegrationSources(session))
    if ((latest.get(event.pubkey)?.created_at ?? -1) < event.created_at)
      latest.set(event.pubkey, event);
  return [...latest.values()].map(parseIntegration);
}

export const ownerLabel = (viewer: string | undefined, owner?: string) =>
  !owner
    ? "Unknown owner"
    : owner === viewer
      ? "Yours"
      : `Owner ${owner.slice(0, 8)}`;

export function useIntegrations(
  session: Session,
  extra: readonly string[] = [],
  revision = 0,
) {
  const [found, setFound] = useState<readonly Integration[]>();
  const [error, setError] = useState("");
  const named = [...new Set(extra)].sort().join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new revision reads again.
  useEffect(() => {
    let live = true;
    const sources = readIntegrationSources(session);
    const others = named
      ? session.readRemote([
          { kinds: [0], authors: named.split(","), limit: 200 },
        ])
      : Promise.resolve([]);
    Promise.all([sources, others])
      .then(([tagged, named]) => {
        if (!live) return;
        const latest = new Map<string, (typeof tagged)[number]>();
        for (const event of [...tagged, ...named])
          if ((latest.get(event.pubkey)?.created_at ?? -1) < event.created_at)
            latest.set(event.pubkey, event);
        setFound([...latest.values()].map(parseIntegration));
        setError("");
      })
      .catch(
        (reason) =>
          live &&
          setError(reason instanceof Error ? reason.message : String(reason)),
      );
    return () => {
      live = false;
    };
  }, [session, named, revision]);
  const profiles = session.profiles;
  const agents =
    found
      ?.map((entry) => entry.agent)
      .sort()
      .join(",") ?? "";
  const owners = useSyncExternalStore(profiles.subscribe, () =>
    agents
      .split(",")
      .map((agent) => profiles.owner?.(agent) ?? "")
      .join(","),
  );
  useEffect(() => {
    if (agents) void profiles.ensure(agents.split(",")).catch(() => {});
  }, [profiles, agents]);
  const integrations = useMemo(() => {
    const verified = new Map(
      agents
        .split(",")
        .map((agent, index) => [agent, owners.split(",")[index] || undefined]),
    );
    return found?.map((entry) => ({
      ...entry,
      owner: verified.get(entry.agent),
    }));
  }, [found, agents, owners]);
  return { integrations, error };
}

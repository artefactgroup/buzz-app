import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Accordion } from "../../shared/design-system/ui/Accordion";
import { Button } from "../../shared/design-system/ui/Button";
import { ToastNotice } from "../../shared/design-system/ui/Toast";
import { messagePreview } from "../notifications/content";
import type { RelayEvent } from "../relay/events";
import { threadReference } from "../relay/thread-reference";
import styles from "./InterruptedNotice.module.css";
import { useAgentsSnapshot } from "./react";
import type { Agent, Agents } from "./service";

const names = (agents: readonly Agent[]) =>
  new Intl.ListFormat(undefined, { type: "conjunction" }).format(
    agents.map((agent) => agent.name),
  );
const pickedUp = (agents: readonly Agent[]) =>
  `${names(agents)} picked up where ${agents.length === 1 ? "it" : "they"} left off.`;
/** Why the interrupted agents stopped: Buzz closing or reloading, a change of
 * their harness, their harness being signed out, or more than one of those. */
const stopped = (service: Agents, agents: readonly Agent[]) => {
  const switched = agents.filter((agent) => service.interruptedBySwitch(agent));
  const signedOut = agents.filter(
    (agent) =>
      !switched.includes(agent) && !!service.interruptedBySignIn?.(agent),
  );
  const closed = agents.length - switched.length - signedOut.length;
  const one = agents.length === 1;
  const was = one ? "was" : "were";
  const its = one ? "its" : "their";
  if (switched.length === agents.length)
    return `${names(agents)} ${was} stopped when ${its} harness changed.`;
  if (signedOut.length === agents.length)
    return `${names(agents)} ${was} stopped when ${its} harness was signed out.`;
  if (!switched.length && !signedOut.length)
    return `${names(agents)} ${was} working when Buzz closed or reloaded.`;
  const causes = [
    ...(closed ? ["when Buzz closed or reloaded"] : []),
    ...(switched.length ? ["when a harness changed"] : []),
    ...(signedOut.length ? ["when a harness was signed out"] : []),
  ];
  return `${names(agents)} were stopped ${new Intl.ListFormat("en", { type: "disjunction" }).format(causes)}.`;
};

/** Asks the owner whether agents that were working when the app last closed
 * or reloaded, when their harness changed, or when it was signed out, carry
 * on; nothing resumes until they choose, unless they chose in Settings to
 * resume such agents without asking. Then it says which resumed, and asks only about turns that still
 * need their answer. */
export function InterruptedNotice({ agents }: { agents: Agents }) {
  const snapshot = useAgentsSnapshot(agents);
  const interrupted = snapshot?.interrupted ?? [];
  const resumed = snapshot?.resumedAutomatically ?? [];
  return (
    <>
      {resumed.length > 0 && (
        <ToastNotice
          title={
            resumed.length === 1
              ? "Resumed interrupted agent"
              : "Resumed interrupted agents"
          }
          description={pickedUp(resumed)}
          tone="info"
          timeout={8000}
          onDismiss={() => agents.dismissResumedAutomatically?.()}
        />
      )}
      {interrupted.length > 0 && (
        <ToastNotice
          title={
            interrupted.length === 1
              ? "Resume interrupted agent?"
              : "Resume interrupted agents?"
          }
          description={stopped(agents, interrupted)}
          details={
            <InterruptedDetails agents={agents} interrupted={interrupted} />
          }
          tone="info"
        >
          <Button
            type="button"
            size="sm"
            variant="prominent"
            onClick={agents.resumeInterrupted}
          >
            Resume
          </Button>
          <Button type="button" size="sm" onClick={agents.dismissInterrupted}>
            Don’t resume
          </Button>
        </ToastNotice>
      )}
    </>
  );
}

/** Where the agents were working, read from the relay only once opened.
 * Resume reads the mentions again, so this is a preview, not a promise. */
function InterruptedDetails({
  agents,
  interrupted,
}: {
  agents: Agents;
  interrupted: readonly Agent[];
}) {
  const [open, setOpen] = useState(false);
  const groups = interrupted.map((agent) => {
    const turns = agents.interruptedTurns(agent);
    const key = turns
      .map(({ id }) => id)
      .sort()
      .join(" ");
    return { agent, turns, key };
  });
  const [read, setRead] = useState<
    Readonly<
      Record<string, { key: string; result: readonly RelayEvent[] | "failed" }>
    >
  >({});
  const reading = useRef(
    new Map<string, { key: string; controller: AbortController }>(),
  );
  useEffect(() => {
    const current = reading.current;
    return () => {
      for (const { controller } of current.values()) controller.abort();
      current.clear();
    };
  }, []);
  const start = useEffectEvent(() => {
    for (const { agent, key } of groups) {
      const settled = read[agent.key];
      const active = reading.current.get(agent.key);
      if (active && active.key !== key) {
        reading.current.delete(agent.key);
        active.controller.abort();
      }
      if (
        !key ||
        (settled?.key === key && settled.result !== "failed") ||
        active?.key === key
      )
        continue;
      if (settled?.result === "failed")
        setRead(({ [agent.key]: _, ...rest }) => rest);
      const controller = new AbortController();
      reading.current.set(agent.key, { key, controller });
      const settle = (result: readonly RelayEvent[] | "failed") => {
        if (reading.current.get(agent.key)?.controller !== controller) return;
        reading.current.delete(agent.key);
        setRead((prior) => ({ ...prior, [agent.key]: { key, result } }));
      };
      agents
        .readInterrupted(agent, controller.signal)
        .then(settle, () => settle("failed"));
    }
  });
  const keys = groups.map(({ agent, key }) => `${agent.key}:${key}`).join("\n");
  useEffect(() => {
    if (open && keys) start();
  }, [open, keys]);
  const count = groups.reduce((sum, { turns }) => sum + turns.length, 0);
  return (
    <Accordion
      variant="activity"
      value={open ? ["details"] : []}
      onValueChange={(value) => setOpen(value.includes("details"))}
      items={[
        {
          value: "details",
          title: `${count} ${count === 1 ? "mention" : "mentions"}`,
          content: (
            <section
              aria-label="Interrupted conversations"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: Scroll owner supports keyboard access to the overflowing list.
              tabIndex={0}
              className={`grid max-h-48 gap-3 overflow-y-auto ${styles.conversations}`}
            >
              {groups.map(({ agent, turns, key }) => (
                <div key={agent.key} className="grid gap-2">
                  {interrupted.length > 1 && (
                    <h4 className="m-0 text-label-sm text-subtle">
                      {agent.name}
                    </h4>
                  )}
                  <ul className="m-0 grid list-none gap-2 p-0">
                    {conversations(
                      turns,
                      read[agent.key]?.key === key
                        ? read[agent.key]?.result
                        : undefined,
                    ).map((row) => (
                      <li key={row.key} className="min-w-0">
                        <div className="truncate text-label-sm">
                          {row.channel}
                        </div>
                        <div className="truncate text-body-sm text-subtle">
                          {row.place}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ),
        },
      ]}
    />
  );
}

/** One row per conversation once its mentions are read; until then, or when
 * a mention was not found, one per mention. */
function conversations(
  turns: ReturnType<Agents["interruptedTurns"]>,
  events: readonly RelayEvent[] | "failed" | undefined,
) {
  const rows = new Map<
    string,
    { key: string; channel: string; detail: string; count: number }
  >();
  for (const turn of turns) {
    const channel = turn.channel?.name ?? "Unknown channel";
    const event =
      events === "failed"
        ? undefined
        : events?.find((item) => item.id === turn.id);
    if (!event) {
      const detail =
        events === undefined
          ? "Checking…"
          : events === "failed"
            ? "Couldn’t load details"
            : "Details unavailable";
      rows.set(turn.id, { key: turn.id, channel, detail, count: 1 });
      continue;
    }
    const reply = threadReference(event);
    const key = `${turn.channelId}:${reply?.rootId ?? event.id}`;
    const row = rows.get(key);
    if (row) row.count++;
    else
      rows.set(key, {
        key,
        channel,
        detail: `${reply ? "Thread" : "In channel"} · “${messagePreview(event.content)}”`,
        count: 1,
      });
  }
  return [...rows.values()].map(({ key, channel, detail, count }) => ({
    key,
    channel,
    place: count > 1 ? `${detail} · ${count} mentions` : detail,
  }));
}

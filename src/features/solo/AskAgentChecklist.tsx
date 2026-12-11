import { useState, type Ref } from "react";
import type { AgentChoicesSnapshot } from "../agents/choices";
import type { RelaySession } from "../relay/session";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { SearchField } from "../../shared/design-system/ui/SearchField";
import { AskAgentAvatar } from "./AskAgentAvatar";
import { setAskAgentIncluded, useAskAgentList } from "./ask-agent-list";

/** Both introductions and Edit list edit the same saved inclusion preference. */
export function AskAgentChecklist({
  session,
  agents,
  disabled = false,
  inputRef,
}: {
  session: RelaySession;
  agents: AgentChoicesSnapshot["selectable"];
  disabled?: boolean;
  inputRef?: Ref<HTMLElement>;
}) {
  const selected = useAskAgentList(session.scope);
  const [query, setQuery] = useState("");
  const [error, setError] = useState(false);
  const matching = [...agents]
    .sort(
      (a, b) =>
        (a.managedName ?? a.name).localeCompare(b.managedName ?? b.name) ||
        a.pubkey.localeCompare(b.pubkey),
    )
    .filter((agent) =>
      (agent.managedName ?? agent.name)
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase()),
    );
  return (
    <div className="grid gap-2">
      <SearchField
        {...(inputRef && { inputRef })}
        label="Search agents"
        placeholder="Search agents"
        value={query}
        onValueChange={setQuery}
        disabled={disabled}
      />
      {error && (
        <p role="alert" className="text-body-sm text-danger">
          Couldn’t save your agent list. Try again.
        </p>
      )}
      <fieldset aria-label="Agents to include" className="grid gap-1">
        {matching.map((agent) => (
          <div key={agent.pubkey} className="py-2">
            <Checkbox
              disabled={disabled}
              checked={
                selected === undefined || selected.includes(agent.pubkey)
              }
              onCheckedChange={(included) => {
                setError(
                  !setAskAgentIncluded(
                    session.scope,
                    agent.pubkey,
                    included,
                    agents.map(({ pubkey }) => pubkey),
                  ),
                );
              }}
              label={
                <span className="flex min-w-0 items-center gap-2">
                  <AskAgentAvatar
                    session={session}
                    agent={agent}
                    size="small"
                  />
                  <span className="text-label break-words">
                    {agent.managedName ?? agent.name}
                  </span>
                </span>
              }
            />
          </div>
        ))}
        {matching.length === 0 && (
          <p role="status" className="py-2 text-body-sm text-subtle">
            {agents.length === 0
              ? "No agents are available right now."
              : "No agents match your search."}
          </p>
        )}
      </fieldset>
    </div>
  );
}

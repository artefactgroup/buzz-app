import { useState } from "react";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { Select } from "../../shared/design-system/ui/Select";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import {
  ANY_PAGERDUTY,
  FILTER_MODES,
  names,
  PAGERDUTY_EVENTS,
  type PagerDutyFilter,
  pagerDutyFilter,
  parsePagerDutyFilter,
  URGENCIES,
} from "./pagerduty-filter";
import styles from "./Webhooks.module.css";

type Mode = "pagerduty" | "custom";

export function choices(options: readonly (readonly [string, string])[]) {
  return [
    {
      label: "",
      options: options.map(([value, label]) => ({ value, label })),
    },
  ];
}

export function FilterEditor({
  value,
  disabled = false,
  onChange,
}: {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const parsed = parsePagerDutyFilter(value);
  const [mode, setMode] = useState<Mode>(parsed ? "pagerduty" : "custom");
  const [filter, setFilter] = useState(parsed ?? ANY_PAGERDUTY);
  const [services, setServices] = useState(filter.services.join(", "));
  const [teams, setTeams] = useState(filter.teams.join(", "));

  function update(change: Partial<PagerDutyFilter>) {
    const next = { ...filter, ...change };
    setFilter(next);
    onChange(pagerDutyFilter(next));
  }

  function switchMode(next: Mode) {
    setMode(next);
    if (next === "pagerduty") update({});
  }

  const modes = (
    <Select
      label="Filter by"
      variant="field"
      value={mode}
      disabled={disabled}
      groups={choices(FILTER_MODES)}
      onValueChange={(next) => switchMode(next as Mode)}
    />
  );
  if (mode === "custom")
    return (
      <>
        {modes}
        <Field
          label="Filter"
          description='A CEL expression over event and payload, such as event.provider == "pagerduty".'
        >
          <Textarea
            variant="code"
            rows={2}
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
          />
        </Field>
      </>
    );
  return (
    <>
      {modes}
      <Select
        label="Events"
        variant="field"
        value={filter.events}
        disabled={disabled}
        groups={choices(PAGERDUTY_EVENTS)}
        onValueChange={(events) => update({ events })}
      />
      <Field
        label="Services"
        description="PagerDuty service names or IDs, comma separated. Leave empty for every service."
      >
        <Input
          value={services}
          disabled={disabled}
          onValueChange={(text) => {
            setServices(text);
            update({ services: names(text) });
          }}
        />
      </Field>
      <Field
        label="Teams"
        description="PagerDuty team names or IDs, comma separated. Leave empty for every team."
      >
        <Input
          value={teams}
          disabled={disabled}
          onValueChange={(text) => {
            setTeams(text);
            update({ teams: names(text) });
          }}
        />
      </Field>
      <Select
        label="Urgency"
        variant="field"
        value={filter.urgency}
        disabled={disabled}
        groups={choices(URGENCIES)}
        onValueChange={(urgency) =>
          update({ urgency: urgency as PagerDutyFilter["urgency"] })
        }
      />
      <code className={styles.preview}>{value}</code>
    </>
  );
}

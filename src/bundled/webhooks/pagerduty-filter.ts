export type PagerDutyFilter = Readonly<{
  events: string;
  services: readonly string[];
  teams: readonly string[];
  urgency: "" | "high" | "low";
}>;

export const PAGERDUTY_EVENTS: readonly (readonly [string, string])[] = [
  ["", "All incident events"],
  ["incident.triggered", "New incidents"],
  ["incident.triggered,incident.resolved", "Triggered and resolved"],
  [
    "incident.triggered,incident.acknowledged,incident.resolved",
    "Triggered, acknowledged and resolved",
  ],
];

export const URGENCIES: readonly (readonly [
  PagerDutyFilter["urgency"],
  string,
])[] = [
  ["", "Any urgency"],
  ["high", "High"],
  ["low", "Low"],
];

export const FILTER_MODES: readonly (readonly [
  "pagerduty" | "custom",
  string,
])[] = [
  ["pagerduty", "PagerDuty fields"],
  ["custom", "Custom expression"],
];

export const ANY_PAGERDUTY: PagerDutyFilter = {
  events: "",
  services: [],
  teams: [],
  urgency: "",
};

const list = (values: readonly string[]) =>
  `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;

export function pagerDutyFilter(filter: PagerDutyFilter) {
  const clauses = ['event.provider == "pagerduty"'];
  if (filter.events)
    clauses.push(`event.type in ${list(filter.events.split(","))}`);
  if (filter.services.length) {
    const names = list(filter.services);
    clauses.push(
      `has(payload.event.data.service) && (payload.event.data.service.summary in ${names} || payload.event.data.service.id in ${names})`,
    );
  }
  if (filter.teams.length) {
    const names = list(filter.teams);
    clauses.push(
      `has(payload.event.data.teams) && payload.event.data.teams.exists(t, t.summary in ${names} || t.id in ${names})`,
    );
  }
  if (filter.urgency)
    clauses.push(
      `has(payload.event.data.urgency) && payload.event.data.urgency == "${filter.urgency}"`,
    );
  return clauses.join(" && ");
}

const LIST = String.raw`(\[(?:"(?:[^"\\]|\\.)*"(?:, "(?:[^"\\]|\\.)*")*)?\])`;
const SHAPE = new RegExp(
  [
    String.raw`^event\.provider == "pagerduty"`,
    String.raw`(?: && event\.type in ${LIST})?`,
    String.raw`(?: && has\(payload\.event\.data\.service\) && \(payload\.event\.data\.service\.summary in ${LIST} \|\| payload\.event\.data\.service\.id in ${LIST}\))?`,
    String.raw`(?: && has\(payload\.event\.data\.teams\) && payload\.event\.data\.teams\.exists\(t, t\.summary in ${LIST} \|\| t\.id in ${LIST}\))?`,
    String.raw`(?: && has\(payload\.event\.data\.urgency\) && payload\.event\.data\.urgency == "(high|low)")?$`,
  ].join(""),
);

const strings = (source: string | undefined) => {
  if (!source) return [];
  const parsed: unknown = JSON.parse(source);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry) => typeof entry === "string")
  )
    throw new Error("not a list");
  return parsed as string[];
};

export function parsePagerDutyFilter(
  source: string,
): PagerDutyFilter | undefined {
  const match = SHAPE.exec(source.trim());
  if (!match) return;
  try {
    const filter: PagerDutyFilter = {
      events: strings(match[1]).join(","),
      services: strings(match[2]),
      teams: strings(match[4]),
      urgency: (match[6] ?? "") as PagerDutyFilter["urgency"],
    };
    const known = PAGERDUTY_EVENTS.some(([events]) => events === filter.events);
    return known && pagerDutyFilter(filter) === source.trim()
      ? filter
      : undefined;
  } catch {
    return;
  }
}

export const names = (text: string) => [
  ...new Set(
    text
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  ),
];

export function summarizePagerDutyFilter(source: string) {
  const filter = parsePagerDutyFilter(source);
  if (!filter) return undefined;
  const parts = [
    filter.events
      ? filter.events
          .split(",")
          .map((type) => type.replace("incident.", ""))
          .join(", ")
      : "all events",
    ...(filter.urgency ? [`${filter.urgency} urgency`] : []),
    ...(filter.services.length
      ? [
          `${filter.services.length} ${filter.services.length === 1 ? "service" : "services"}`,
        ]
      : []),
    ...(filter.teams.length
      ? [
          `${filter.teams.length} ${filter.teams.length === 1 ? "team" : "teams"}`,
        ]
      : []),
  ];
  return parts.join(" · ");
}

import { expect, it } from "vitest";
import {
  ANY_PAGERDUTY,
  PAGERDUTY_EVENTS,
  pagerDutyFilter,
  parsePagerDutyFilter,
} from "./pagerduty-filter";

it("builds a guarded CEL filter from PagerDuty fields", () => {
  expect(pagerDutyFilter(ANY_PAGERDUTY)).toBe('event.provider == "pagerduty"');
  expect(
    pagerDutyFilter({
      events: "incident.triggered",
      services: ["Checkout API"],
      teams: ["Payments"],
      urgency: "high",
    }),
  ).toBe(
    'event.provider == "pagerduty"' +
      ' && event.type in ["incident.triggered"]' +
      ' && has(payload.event.data.service) && (payload.event.data.service.summary in ["Checkout API"] || payload.event.data.service.id in ["Checkout API"])' +
      ' && has(payload.event.data.teams) && payload.event.data.teams.exists(t, t.summary in ["Payments"] || t.id in ["Payments"])' +
      ' && has(payload.event.data.urgency) && payload.event.data.urgency == "high"',
  );
});

it("reads back every filter it builds, and nothing else", () => {
  for (const [events] of PAGERDUTY_EVENTS)
    for (const filter of [
      { ...ANY_PAGERDUTY, events },
      {
        events,
        services: ['Say "hi"', "a ] || b"],
        teams: ["Payments", "PTEAM1"],
        urgency: "low" as const,
      },
      { events, services: [], teams: ["Ops"], urgency: "" as const },
    ])
      expect(parsePagerDutyFilter(pagerDutyFilter(filter))).toEqual(filter);
  for (const source of [
    "true",
    'event.provider == "github"',
    'event.provider == "pagerduty" && event.type in ["incident.escalated"]',
    'event.provider == "pagerduty" && payload.event.data.urgency == "high"',
    'event.provider == "pagerduty" && has(payload.event.data.service) && (payload.event.data.service.summary in ["A"] || payload.event.data.service.id in ["B"])',
  ])
    expect(parsePagerDutyFilter(source)).toBeUndefined();
});

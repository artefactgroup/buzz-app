import {
  httpsUrl,
  type Message,
  nonempty,
  parseMessageData,
} from "./message-data";

export const statusLabels = {
  triggered: "Triggered",
  acknowledged: "Acknowledged",
  resolved: "Resolved",
} as const;

type Incident = {
  incidentId: string;
  title: string;
  service: string;
  status: keyof typeof statusLabels;
  url?: string | undefined;
  incidentType?: string | undefined;
  urgency?: string | undefined;
  serviceUrl?: string | undefined;
  triggeredVia?: string | undefined;
  triggeredViaUrl?: string | undefined;
};

export function parseIncidentMessage(message: Message): Incident | undefined {
  const payload = parseMessageData(message, "pagerduty-incident");
  if (!payload) return;

  const { incidentId, title, service, status } = payload;
  if (!nonempty(incidentId) || !nonempty(title) || !nonempty(service)) return;
  if (
    status !== "triggered" &&
    status !== "acknowledged" &&
    status !== "resolved"
  )
    return;
  const {
    url,
    incidentType,
    urgency,
    serviceUrl,
    triggeredVia,
    triggeredViaUrl,
  } = payload;
  return {
    incidentId,
    title,
    service,
    status,
    url: httpsUrl(url),
    incidentType: nonempty(incidentType) ? incidentType : undefined,
    urgency: nonempty(urgency) ? urgency : undefined,
    serviceUrl: httpsUrl(serviceUrl),
    triggeredVia: nonempty(triggeredVia) ? triggeredVia : undefined,
    triggeredViaUrl: httpsUrl(triggeredViaUrl),
  };
}

import {
  httpsUrl,
  type Message,
  nonempty,
  parseMessageData,
} from "./message-data";

export const monitorStatusLabels = {
  triggered: "Triggered",
  warning: "Warning",
  recovered: "Recovered",
  "no-data": "No Data",
} as const;

type Monitor = {
  title: string;
  status: keyof typeof monitorStatusLabels;
  description?: string | undefined;
  url?: string | undefined;
  tags: string[];
  notified: string[];
};

export function parseMonitorMessage(message: Message): Monitor | undefined {
  const payload = parseMessageData(message, "datadog-monitor");
  if (!payload) return;

  const { title, status, description, url, tags, notified } = payload;
  if (!nonempty(title)) return;
  if (
    status !== "triggered" &&
    status !== "warning" &&
    status !== "recovered" &&
    status !== "no-data"
  )
    return;
  return {
    title,
    status,
    description: nonempty(description) ? description.trim() : undefined,
    url: httpsUrl(url),
    tags: Array.isArray(tags) ? tags.filter(nonempty) : [],
    notified: Array.isArray(notified) ? notified.filter(nonempty) : [],
  };
}

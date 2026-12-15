import type { ChannelMessage } from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";

export type Message = ChannelMessage;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password)
      return url.href;
  } catch {
    return;
  }
}

export function parseMessageDataEnvelope(message: Message, schema: string) {
  if (message.messageData === undefined || message.forward) return;
  let data: unknown;
  try {
    data = JSON.parse(message.messageData);
  } catch {
    return;
  }
  return record(data) &&
    data.schema === schema &&
    typeof data.version === "string" &&
    record(data.payload)
    ? { version: data.version, payload: data.payload }
    : undefined;
}

export function parseMessageData(
  message: Message,
  schema: string,
): Record<string, unknown> | undefined {
  const data = parseMessageDataEnvelope(message, schema);
  return data?.version === "1" ? data.payload : undefined;
}

export const INTEGRATION_SOURCE_TAG = "buzz:integration-source";

export function fromIntegrationSource(relay: Pick<RelayData, "snapshot">) {
  return (message: Message) => {
    const connection = relay.snapshot();
    if (connection.status !== "ready") return false;
    const source = message.signerId ?? message.authorId;
    const { profiles } = connection.session;
    return (
      !!profiles.owner?.(source) &&
      !!profiles
        .event?.(source)
        ?.tags.some(
          ([name, value]) => name === "t" && value === INTEGRATION_SOURCE_TAG,
        )
    );
  };
}

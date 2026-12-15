import { bytesToHex } from "nostr-tools/utils";
import type { BuzzClient } from "../../buzz-mcp/client";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import type { RelayEvent } from "../relay/events";
import type { RelaySession } from "../relay/session";
import type { AgentKey } from "./membership";
import {
  messageRoute,
  messageText,
  messageTemplate,
  type MessageRoute,
} from "./message-delivery-intent";
import type { AgentEventTemplate } from "./native";
import type { GuardedWakeOptions, GuardedWakeOutcome } from "./runner";
import type { AgentWake } from "./types";
import { messageJournal } from "./message-delivery-storage";

export type QueueAgentMessage = Readonly<{
  operationId: string;
  channel: string;
  root?: string;
  replyTo?: string;
  text: string;
  wake?: AgentKey;
}>;

type PostStatus = "queued" | "confirmed" | "refused" | "unknown";
type WakeStatus = "pending" | "delivered" | "dropped" | "unknown";
export type AgentMessageReceipt = Readonly<{
  operationId: string;
  status: PostStatus;
  eventId?: string;
  wakeStatus?: WakeStatus;
}>;
export type AgentMessageDelivery = Readonly<{
  supportsPendingGuard: true;
  status(caller: AgentKey, operationId: string): Promise<AgentMessageReceipt>;
  wake(
    caller: AgentKey,
    operationId: string,
    recipient: AgentKey,
    wake: AgentWake,
    options: GuardedWakeOptions,
  ): Promise<Readonly<{ status: WakeStatus }>>;
}>;

type Operation = Readonly<{
  partition: string;
  plugin: string;
  caller: AgentKey;
}>;
export type MessageDeliveryRow = Readonly<{
  key: [string, string, AgentKey, string];
  partition: string;
  pending?: string;
  digest: string;
  route: MessageRoute;
  text?: string;
  signed?: RelayEvent;
  attempted?: boolean;
  retries?: number;
  retryAt?: number;
  wakeClaim?: string;
  receipt: AgentMessageReceipt;
}>;

type LocalAccess = "allowed" | "denied" | "unknown";
type DeliveryHost = Readonly<{
  access(
    operation: Operation,
    route: MessageRoute,
    admission?: true,
  ): LocalAccess;
  sign(operation: Operation, template: AgentEventTemplate): Promise<RelayEvent>;
  confirmed(operation: Operation, event: RelayEvent): Promise<boolean>;
  post(
    operation: Operation,
    event: RelayEvent,
    canDispatch: () => boolean,
  ): Promise<Exclude<PostStatus, "queued"> | "retry">;
}>;

export async function readAgentMessageReceipt(
  session: Pick<RelaySession, "readRemote">,
  event: RelayEvent,
  signal?: AbortSignal,
) {
  const channel = event.tags.find(([name]) => name === "h")?.[1];
  if (!channel) throw new Error("Queued message has no channel");
  const found = await session.readRemote(
    [
      {
        kinds: [9],
        authors: [event.pubkey],
        ids: [event.id],
        "#h": [channel],
        limit: 1,
        consistency: "strong",
      },
    ],
    { priority: "background", ...(signal && { signal }) },
  );
  return found.some(({ id }) => id === event.id);
}

// The relay checks its write window before it deduplicates exact event IDs.
const expired = (event: RelayEvent) =>
  event.created_at < Math.floor(Date.now() / 1_000) - 15 * 60;

const pending = (
  row: MessageDeliveryRow,
  current?: MessageDeliveryRow,
): current is MessageDeliveryRow =>
  current?.pending === row.partition && current.digest === row.digest;

const operationKey = (
  operation: Operation,
  id: string,
): MessageDeliveryRow["key"] => {
  if (typeof id !== "string" || !/^[!-~]{1,128}$/.test(id))
    throw new Error("Invalid message operation ID");
  return [operation.partition, operation.plugin, operation.caller, id];
};
type WakeDelivery = Readonly<{
  recipient: AgentKey;
  wake: AgentWake;
  run(route: MessageRoute): Promise<GuardedWakeOutcome>;
  check(): void;
}>;

function sameWake(route: MessageRoute, { recipient, wake }: WakeDelivery) {
  const thread = route.replyTo ?? route.root;
  return (
    route.wake === recipient &&
    wake.channel === route.channel &&
    wake.root === thread &&
    wake.topLevel === (thread ? undefined : true)
  );
}

const canClaimWake = ({ status, wakeStatus }: AgentMessageReceipt) =>
  status === "confirmed" && wakeStatus === "pending";

export class AgentMessageOutbox {
  private readonly draining = new Set<string>();

  constructor(private readonly host: DeliveryHost) {}

  private finish(
    row: MessageDeliveryRow,
    status: PostStatus,
    eventId?: string,
  ) {
    return messageJournal().change(row.key, (current) => {
      if (!pending(row, current)) return current;
      const wakeStatus =
        status !== "confirmed" && row.route.wake
          ? "dropped"
          : row.receipt.wakeStatus;
      return {
        key: row.key,
        partition: row.partition,
        digest: row.digest,
        route: row.route,
        receipt: {
          operationId: row.receipt.operationId,
          status,
          ...(eventId ? { eventId } : {}),
          ...(wakeStatus ? { wakeStatus } : {}),
        },
      };
    });
  }

  private async prepare(operation: Operation, row: MessageDeliveryRow) {
    if (row.signed) return row.signed;
    const signed = await this.host.sign(operation, messageTemplate(row));
    const saved = await messageJournal().change(row.key, (current) => {
      if (!pending(row, current)) return current;
      const { text: _, ...rest } = current;
      return { ...rest, signed };
    });
    return saved?.signed?.id === signed.id ? signed : undefined;
  }

  private defer(row: MessageDeliveryRow, uncertain?: boolean) {
    return messageJournal().change(row.key, (current) => {
      if (!pending(row, current)) return current;
      const retries = Math.min((current.retries ?? 0) + 1, 7);
      const delay = Math.min(5_000 * 2 ** (retries - 1), 300_000);
      return {
        ...current,
        retries,
        retryAt: Date.now() + delay,
        attempted: uncertain ?? current.attempted ?? false,
      };
    });
  }

  private pauseDelivery(
    access: LocalAccess,
    row: MessageDeliveryRow,
    eventId = row.signed?.id,
  ) {
    switch (access) {
      case "denied":
        return this.refuse(row, eventId);
      case "unknown":
        return this.defer(row);
      case "allowed":
        return undefined;
    }
  }

  private refuse(row: MessageDeliveryRow, eventId?: string) {
    // A new denial cannot settle an earlier attempt without a receipt.
    return this.finish(row, row.attempted ? "unknown" : "refused", eventId);
  }

  private async deliver(row: MessageDeliveryRow, signal: AbortSignal) {
    const [partition, plugin, caller] = row.key;
    const operation = { partition, plugin, caller };
    const access = (): LocalAccess =>
      signal.aborted ? "unknown" : this.host.access(operation, row.route);
    const paused = this.pauseDelivery(access(), row);
    if (paused) return paused;
    const signed = await this.prepare(operation, row);
    if (!signed) return;
    signal.throwIfAborted();
    const reconciled =
      row.attempted && (await this.host.confirmed(operation, signed));
    const pausedBeforeSend = this.pauseDelivery(access(), row, signed.id);
    if (pausedBeforeSend) return pausedBeforeSend;
    if (reconciled) return this.finish(row, "confirmed", signed.id);
    if (expired(signed)) return this.refuse(row, signed.id);
    return this.publish(operation, row, signed, access);
  }

  private async publish(
    operation: Operation,
    row: MessageDeliveryRow,
    signed: RelayEvent,
    access: () => LocalAccess,
  ) {
    // A restart after this write must reconcile even if the reply never arrived.
    const saved = await messageJournal().change(row.key, (current) =>
      pending(row, current)
        ? {
            ...current,
            attempted: true,
            receipt: { ...current.receipt, eventId: signed.id },
          }
        : current,
    );
    if (!pending(row, saved)) return;
    const guard = { denied: false };
    const status = await this.host
      .post(operation, signed, () => {
        const current = access();
        guard.denied = current === "denied";
        return current === "allowed";
      })
      .catch(() => "unknown" as const);
    if (guard.denied || status === "refused")
      return this.refuse(row, signed.id);
    if (status === "confirmed") return this.finish(row, status, signed.id);
    return this.defer(row, status === "unknown" || !!row.attempted);
  }

  async queue(
    operation: Operation,
    input: QueueAgentMessage,
    check: () => void,
  ) {
    const key = operationKey(operation, input.operationId);
    const route = messageRoute(input);
    const text = messageText(input);
    const intent = new TextEncoder().encode(JSON.stringify([key, route, text]));
    const digest = bytesToHex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", intent)),
    );
    const row = await messageJournal().change(key, (existing) => {
      check();
      if (existing) return existing;
      if (this.host.access(operation, route, true) !== "allowed")
        throw new Error(
          "Posting access to this exact conversation is unavailable",
        );
      return {
        key,
        partition: operation.partition,
        pending: operation.partition,
        retryAt: Date.now(),
        route,
        text,
        digest,
        receipt: {
          operationId: key[3],
          status: "queued",
          ...(route.wake ? { wakeStatus: "pending" } : {}),
        },
      };
    });
    if (row?.digest !== digest)
      throw new Error("Message operation ID already has a different intent");
    return row.receipt;
  }

  async status(operation: Operation, id: string) {
    return (
      (await messageJournal().get(operationKey(operation, id)))?.receipt ?? {
        operationId: id,
        status: "unknown" as const,
      }
    );
  }

  private async claimWake(
    key: MessageDeliveryRow["key"],
    delivery: WakeDelivery,
  ) {
    const claim = crypto.randomUUID();
    const row = await messageJournal().change(key, (existing) => {
      delivery.check();
      if (!existing) return;
      if (!sameWake(existing.route, delivery))
        throw new Error("Wake does not match the queued message");
      if (!canClaimWake(existing.receipt)) return existing;
      // A crash after this write may hide the only wake's outcome.
      return {
        ...existing,
        wakeClaim: claim,
        receipt: { ...existing.receipt, wakeStatus: "unknown" },
      };
    });
    return { row, claim };
  }

  async wake(
    operation: Operation,
    id: string,
    delivery: WakeDelivery,
  ): Promise<Readonly<{ status: WakeStatus }>> {
    const key = operationKey(operation, id);
    const { row, claim } = await this.claimWake(key, delivery);
    if (row?.wakeClaim !== claim)
      return { status: row?.receipt.wakeStatus ?? "unknown" };
    const outcome = await delivery
      .run(row.route)
      .catch(() => ({ status: "unknown" as const }));
    if (outcome.status === "unknown") return outcome;
    await messageJournal().change(key, (current) => {
      if (current?.wakeClaim !== claim) return current;
      const { wakeClaim, ...completed } = current;
      return {
        ...completed,
        receipt: { ...current.receipt, wakeStatus: outcome.status },
      };
    });
    return outcome;
  }

  async drain(partition: string, signal: AbortSignal) {
    if (this.draining.has(partition)) return;
    this.draining.add(partition);
    try {
      await navigator.locks.request(
        `buzz-agent-messages:${partition}`,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return;
          const rows = await messageJournal().due(partition, Date.now());
          for (const row of rows) {
            if (signal.aborted) break;
            await this.deliver(row, signal).catch(async (error: unknown) => {
              if (signal.aborted) return;
              console.warn(
                "Agent message delivery deferred",
                row.receipt.operationId,
                error,
              );
              await this.defer(row);
            });
          }
        },
      );
    } finally {
      this.draining.delete(partition);
    }
  }
}

type Queue = (
  client: BuzzClient,
  channel: string | undefined,
  input: QueueAgentMessage,
  check: () => void,
) => Promise<AgentMessageReceipt>;
export const messageQueues = new WeakMap<AddedTool, Queue>();

import type { RelaySession } from "../../features/relay/session";

type Session = RelaySession;
type Outbox = NonNullable<Session["outbox"]>;

export async function subscriptionId(channel: string, agent: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `nip-ar-artifact\0${channel}\0webhook.subscription\0${agent}`,
    ),
  );
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const SUBSCRIPTION_TYPE = "webhook.subscription";
export function parseSubscription(
  event: Readonly<{
    id: string;
    content: string;
    tags: readonly (readonly string[])[];
  }>,
) {
  const tag = (name: string) =>
    event.tags.find((entry) => entry[0] === name)?.[1];
  const agent = tag("p");
  if (tag("type") !== SUBSCRIPTION_TYPE || !agent) return undefined;
  try {
    const content = JSON.parse(event.content) as { filter?: unknown };
    return typeof content.filter === "string"
      ? { id: event.id, agent, filter: content.filter }
      : undefined;
  } catch {
    return undefined;
  }
}

type Revision = Readonly<{
  id: string;
  content: string;
  tags: readonly (readonly string[])[];
}>;

async function head(
  session: Pick<Session, "readRemote">,
  channel: string,
  d: string,
) {
  const revisions: readonly Revision[] = await session.readRemote([
    {
      kinds: [45010],
      "#h": [channel],
      "#d": [d],
      artifact: "history",
      limit: 500,
    },
  ]);
  const superseded = new Set(
    revisions.flatMap((event) =>
      event.tags.filter((tag) => tag[0] === "prev").map((tag) => tag[1]),
    ),
  );
  const current = revisions.filter((event) => !superseded.has(event.id));
  if (current.length > 1)
    throw new Error(
      "This channel's subscription history is ambiguous. Try again.",
    );
  const event = current[0];
  if (!event) return;
  const deleted = event.tags.some(
    (tag) => tag[0] === "op" && tag[1] === "delete",
  );
  const contentEvent = deleted
    ? revisions.find(
        (revision) =>
          revision.id === event.tags.find((tag) => tag[0] === "prev")?.[1],
      )
    : event;
  return { id: event.id, deleted, content: contentEvent?.content };
}

function previousContent(current: { content?: string | undefined }) {
  // Retention can drop a tombstone's predecessor; a restore is a complete
  // snapshot, so it starts over from the fields written here.
  if (current.content === undefined) return {};
  let content: unknown;
  try {
    content = JSON.parse(current.content);
  } catch {
    throw new Error("This channel's subscription has an unsupported format.");
  }
  if (!content || typeof content !== "object" || Array.isArray(content))
    throw new Error("This channel's subscription has an unsupported format.");
  return content as Record<string, unknown>;
}

export class SubscriptionUnconfirmed extends Error {}

async function confirm(outbox: Outbox, id: string) {
  await new Promise<void>((resolve, reject) => {
    let stop = () => {};
    const settle = (error?: Error) => {
      stop();
      if (error) reject(error);
      else resolve();
    };
    const inspect = () => {
      const item = outbox.snapshot().find((entry) => entry.event.id === id);
      if (!item || item.delivery === "accepted" || item.delivery === "seen")
        settle();
      else if (item.delivery === "unknown")
        settle(
          new SubscriptionUnconfirmed(
            item.error ?? "The relay didn't confirm the channel subscription.",
          ),
        );
      else if (item.delivery !== "sending")
        settle(
          new Error(
            item.error ?? "The relay didn't accept the channel subscription.",
          ),
        );
    };
    stop = outbox.subscribe(inspect);
    inspect();
  });
  await outbox.dismiss(id);
}

export function writer(session: Pick<Session, "outbox">) {
  const outbox = session.outbox;
  if (!outbox?.supports(45010))
    throw new Error("This sign-in can't publish channel subscriptions.");
  return outbox;
}

export async function ensureSubscription(
  session: Pick<Session, "outbox" | "readRemote">,
  channel: string,
  agent: string,
  filter: string,
  { adding = false } = {},
) {
  const outbox = writer(session);
  const d = await subscriptionId(channel, agent);
  const current = await head(session, channel, d);
  if (adding && current && !current.deleted)
    throw new Error("This integration is already subscribed here.");
  if (!adding && (!current || current.deleted))
    throw new Error(
      "This subscription was removed. Subscribe the integration again.",
    );
  const op = !current ? "create" : current.deleted ? "restore" : "update";
  await outbox.ready();
  const id = outbox.send({
    kind: 45010,
    content: JSON.stringify({
      ...(current && previousContent(current)),
      version: 1,
      filter,
    }),
    tags: [
      ["ar", "1"],
      ["d", d],
      ["h", channel],
      ["type", SUBSCRIPTION_TYPE],
      ["op", op],
      ...(current ? [["prev", current.id]] : []),
      ["title", "Webhook subscription"],
      ["p", agent],
    ],
  });
  try {
    await confirm(outbox, id);
  } catch (reason) {
    if (!(reason instanceof SubscriptionUnconfirmed)) throw reason;
    const landed = await head(session, channel, d).then(
      (found) => found?.id === id,
      () => false,
    );
    if (landed) {
      await outbox.dismiss(id);
      return;
    }
    outbox.retry(id);
    await confirm(outbox, id);
  }
}

export async function subscribed(
  session: Pick<Session, "readRemote">,
  channel: string,
  agent: string,
) {
  const current = await head(
    session,
    channel,
    await subscriptionId(channel, agent),
  );
  return !!current && !current.deleted;
}

export async function removeSubscription(
  session: Pick<Session, "outbox" | "readRemote">,
  channel: string,
  agent: string,
) {
  const outbox = writer(session);
  const d = await subscriptionId(channel, agent);
  const current = await head(session, channel, d);
  if (!current || current.deleted) return;
  await outbox.ready();
  await confirm(
    outbox,
    outbox.send({
      kind: 45010,
      content: "",
      tags: [
        ["ar", "1"],
        ["d", d],
        ["h", channel],
        ["type", SUBSCRIPTION_TYPE],
        ["op", "delete"],
        ["prev", current.id],
      ],
    }),
  );
}

type MemberAdministration = Session["memberAdministration"];
type MemberChange = Parameters<MemberAdministration["run"]>[1];

async function currentRoles(admin: MemberAdministration, channel: string) {
  await admin.refresh(channel);
  const read = admin.snapshot(channel);
  if (read.status !== "ready")
    throw new Error(read.error ?? "Channel roles are unavailable. Try again.");
  return read.authority.roles;
}

async function administer(
  admin: MemberAdministration,
  channel: string,
  change: MemberChange,
  failure: string,
) {
  await admin.run(channel, change);
  const { operation, error } = admin.snapshot(channel);
  if (
    operation?.change.pubkey !== change.pubkey ||
    operation.change.role !== change.role ||
    operation.status !== "confirmed"
  )
    throw new Error(error ?? failure);
}

export async function addMember(
  admin: MemberAdministration,
  channel: string,
  pubkey: string,
) {
  if ((await currentRoles(admin, channel))[pubkey]) return false;
  await administer(
    admin,
    channel,
    { pubkey, expectedRole: "absent", role: "member" },
    "Adding the agent isn't confirmed.",
  );
  return true;
}

export async function removeMember(
  admin: MemberAdministration,
  channel: string,
  pubkey: string,
) {
  const role = (await currentRoles(admin, channel))[pubkey];
  if (!role) return;
  await administer(
    admin,
    channel,
    { pubkey, expectedRole: role, role: "remove" },
    "Removing the agent isn't confirmed.",
  );
}

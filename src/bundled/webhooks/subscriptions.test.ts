import { expect, it, vi } from "vitest";
import { ensureSubscription } from "./subscriptions";

type Session = Parameters<typeof ensureSubscription>[0];

it.each([false, true])(
  "preserves transform and other fields when editing or restoring (deleted=%s)",
  async (deleted) => {
    const prior = {
      id: "old",
      content: JSON.stringify({
        version: 1,
        filter: "true",
        transform: '"channel view"',
        extra: { keep: 1 },
      }),
      tags: [] as string[][],
    };
    const tombstone = {
      id: "deleted",
      content: "",
      tags: [
        ["op", "delete"],
        ["prev", "old"],
      ],
    };
    const send = vi.fn(
      (_event: { content: string; tags: string[][] }) => "new",
    );
    const session = {
      readRemote: async () => (deleted ? [prior, tombstone] : [prior]),
      outbox: {
        supports: () => true,
        ready: async () => {},
        send,
        snapshot: () => [],
        subscribe: () => () => {},
        dismiss: async () => {},
      },
    } as unknown as Session;
    if (deleted) {
      await expect(
        ensureSubscription(session, "channel", "agent", "false"),
      ).rejects.toThrow("This subscription was removed.");
      expect(send).not.toHaveBeenCalled();
    }
    await ensureSubscription(session, "channel", "agent", "false", {
      adding: deleted,
    });
    const event = send.mock.calls[0]?.[0] as {
      content: string;
      tags: string[][];
    };
    expect(JSON.parse(event.content)).toEqual({
      version: 1,
      filter: "false",
      transform: '"channel view"',
      extra: { keep: 1 },
    });
    expect(event.tags).toContainEqual(["op", deleted ? "restore" : "update"]);
  },
);

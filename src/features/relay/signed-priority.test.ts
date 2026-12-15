import { expect, it, vi } from "vitest";
import { connectSignedTransport } from "./transport";
import { createRelayReader } from "./reader";
import { hostSigner } from "./testing";

it("production reader sends every foreground read at once and trickles background reads", async () => {
  const calls: number[] = [];
  const release: Array<() => void> = [];
  const signer = hostSigner(undefined, async (_url, body) => {
    calls.push(JSON.parse(body)[0].limit);
    await new Promise<void>((resolve) => release.push(resolve));
    return Response.json([]);
  });
  const t = await connectSignedTransport(
    signer,
    "https://priority-review.test",
    "relay",
  );
  const r = createRelayReader(t);
  try {
    const background = [101, 102, 103, 104, 105].map((limit) =>
      r.reader.read([{ kinds: [0], limit }], { priority: "background" }),
    );
    const foreground = Array.from({ length: 20 }, (_, i) =>
      r.reader.read([{ kinds: [0], limit: i + 1 }]),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(24));
    expect(calls).not.toContain(105);
    release.splice(calls.indexOf(101), 1)[0]?.();
    await vi.waitFor(() => expect(calls).toHaveLength(25));
    expect(calls.at(-1)).toBe(105);
    for (const finish of release) finish();
    await Promise.all([...background, ...foreground]);
  } finally {
    r.dispose();
  }
});

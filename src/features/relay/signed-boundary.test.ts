// Signed host-request admission controls, originally contributed by Brain.

import { assert, afterEach, expect, it, vi } from "vitest";
import { connectSignedTransport } from "./transport";
import { ApiPaused } from "./http-admission";
import { PublishRejected } from "./outbox";
import { hostSigner, signed } from "./testing";
const tick = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
afterEach(() => {
  vi.useRealTimers();
});
/** A host whose requests stay in flight until released. Like native IPC, an
 * in-flight request cannot be aborted. */
function heldHost() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const bodies: string[] = [];
  const request = vi.fn(async (_url: string, body: string) => {
    bodies.push(body);
    await held;
    const value = JSON.parse(body);
    return Response.json(
      Array.isArray(value) ? [] : { accepted: true, event_id: value.id },
    );
  });
  return { signer: hostSigner(undefined, request), request, bodies, release };
}

it("host requests start together without an admission timer", async () => {
  vi.useFakeTimers();
  const starts: number[] = [];
  const t = await connectSignedTransport(
    hostSigner(undefined, async () => {
      starts.push(performance.now());
      return Response.json([]);
    }),
    "https://fast-sign.test",
    "relay",
  );
  const p = Array.from({ length: 4 }, (_, i) =>
    t.query([{ kinds: [0], limit: i + 1 }]),
  );
  await tick();
  expect(starts).toEqual(Array(4).fill(starts[0]));
  expect(vi.getTimerCount()).toBe(0);
  await Promise.all(p);
});

it("a learned shared cooldown refuses later work as unsent, and a manual retry resends the signed message", async () => {
  vi.useFakeTimers();
  const host = heldHost();
  const event = signed(host.signer.key, {
    kind: 9,
    content: "exact",
    tags: [["h", "c"]],
  });
  host.request.mockImplementationOnce(async (_url, body) => {
    host.bodies.push(body);
    return Response.json(
      { error: "rate-limited: quota exceeded; retry in 2s" },
      { status: 429 },
    );
  });
  const t = await connectSignedTransport(
    host.signer,
    "https://pause-during-dispatch.test",
    "relay",
  );
  assert.exists(t.writer);
  expect(
    await t.query([{ kinds: [0], limit: 1 }]).catch((error) => error),
  ).toMatchObject({ status: 429, retryAfterMs: expect.any(Number) });
  await expect(t.query([{ kinds: [0], limit: 2 }])).rejects.toBeInstanceOf(
    ApiPaused,
  );
  await expect(
    t.writer.publish(event, new AbortController().signal),
  ).rejects.toBeInstanceOf(PublishRejected);
  expect(host.request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60000);
  expect(host.request).toHaveBeenCalledTimes(1); // No automatic resend.
  host.release();
  await t.writer.publish(event, new AbortController().signal);
  expect(host.request).toHaveBeenCalledTimes(2);
  expect(host.bodies.at(-1)).toBe(JSON.stringify(event));
});

it("host write ownership is bounded across signed constructor recreation", async () => {
  vi.useFakeTimers();
  const host = heldHost();
  const t = await connectSignedTransport(
    host.signer,
    "https://bounded-sign.test",
    "relay",
  );
  assert.exists(t.writer);
  const message = (content: string) =>
    signed(host.signer.key, { kind: 9, content, tags: [["h", "c"]] });
  const controller = new AbortController();
  const writes = Array.from({ length: 128 }, (_, i) =>
    t.writer
      ?.publish(message(String(i)), controller.signal)
      .catch((error) => error),
  );
  await tick();
  expect(host.request).toHaveBeenCalledTimes(128);
  const replacement = await connectSignedTransport(
    { ...host.signer },
    "https://bounded-sign.test/",
    "relay",
  );
  assert.exists(replacement.writer);
  // In-flight host requests cannot be aborted, so they keep their slots
  // until they settle. Reads are not refused.
  controller.abort();
  await tick();
  const signal = new AbortController().signal;
  await expect(
    replacement.writer.publish(message("overflow"), signal),
  ).rejects.toThrow("Too many relay requests in progress");
  const read = replacement.query([{ kinds: [0], limit: 1 }]);
  await tick();
  expect(host.request).toHaveBeenCalledTimes(129);
  host.release();
  await Promise.all([...writes, read]);
  await replacement.writer.publish(message("after"), signal);
  expect(host.request).toHaveBeenCalledTimes(130);
});

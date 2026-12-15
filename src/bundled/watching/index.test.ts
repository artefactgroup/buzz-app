import { afterEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  HostedAttention,
} from "../../features/agents/service";
import { apply } from "./index";

const shown: HostedAttention = {
  shown: true,
  attention: {},
  skipped: {},
  timers: {},
};
const hidden: HostedAttention = { shown: false };
const T0 = 1_800_000_000_000;
const tick = () => new Promise((resolve) => setTimeout(resolve));

type Read = {
  key: string;
  account: string;
  signal: AbortSignal | undefined;
  resolve(answer: HostedAttention): void;
};

/** The registered tab over a provider whose reads each test answers: by
 * `replies` for a membership key, else when it settles the read itself. */
function setup() {
  const registerTab = vi.fn<Agents["registerTab"]>();
  const reads: Read[] = [];
  const replies = new Map<string, () => HostedAttention | Promise<never>>();
  // Providers whose read throws before it returns a promise.
  const throwing = new Set<string>();
  let account: string | undefined = "account-a";
  let cleanup: (() => void) | undefined;
  const agents = {
    controlAttention: vi.fn(),
    registerTab,
    hostedAttention: (key: string) => {
      const asked = account;
      return asked === undefined
        ? undefined
        : {
            key: JSON.stringify([asked, key]),
            read: (signal?: AbortSignal) => {
              const read: Read = {
                key,
                account: asked,
                signal,
                resolve: () => {},
              };
              reads.push(read);
              if (throwing.has(key)) throw new Error("Finish setup first");
              return new Promise<HostedAttention>((resolve) => {
                read.resolve = resolve;
                const reply = replies.get(key);
                if (reply) resolve(reply());
              });
            },
          };
    },
  } as unknown as Agents;
  apply({
    agents,
    relay: {},
    navigation: {},
    effect: (start: () => () => void) => {
      cleanup = start();
    },
  } as never);
  const tab = registerTab.mock.calls[0]?.[0];
  const now = vi.spyOn(Date, "now").mockReturnValue(T0);
  return {
    tab,
    reads,
    replies,
    throwing,
    at: (place: Agent["place"], key = "a") =>
      tab?.when?.({ place, key, pubkey: key } as Agent),
    /** The provider's account changes: another, or none once signed out. */
    signIn: (next: string | undefined) => {
      account = next;
    },
    later: (ms: number) => now.mockReturnValue(T0 + ms),
    disable: () => cleanup?.(),
  };
}

afterEach(() => vi.restoreAllMocks());

it("adds Attention to agents here, and to hosted agents whose provider shows it", async () => {
  const { tab, at, reads, replies } = setup();
  replies.set("shown", () => shown);
  replies.set("hidden", () => hidden);
  expect([at("here"), at("elsewhere")]).toEqual([true, false]);
  // Unknown until its provider answers.
  expect([at("hosted", "shown"), at("hosted", "hidden")]).toEqual([
    false,
    false,
  ]);
  const changed = vi.fn();
  tab?.subscribe?.(changed);
  await tick();
  expect(at("hosted", "shown")).toBe(true);
  expect(at("hosted", "hidden")).toBe(false);
  expect(changed).toHaveBeenCalled();
  // Each is read once while fresh, however often the tab is asked about.
  expect(reads.map(({ key }) => key).sort()).toEqual(["hidden", "shown"]);
});

it("reads a hosted agent's attention again when asked after a minute", async () => {
  const { tab, at, reads, replies, later } = setup();
  replies.set("shown", () => shown);
  at("hosted", "shown");
  await tick();
  expect(at("hosted", "shown")).toBe(true);
  expect(reads).toHaveLength(1);
  later(59_999);
  at("hosted", "shown");
  await tick();
  expect(reads).toHaveLength(1);
  later(60_000);
  const changed = vi.fn();
  tab?.subscribe?.(changed);
  // The old answer stands while it is read again.
  expect(at("hosted", "shown")).toBe(true);
  await tick();
  expect(reads).toHaveLength(2);
  expect(changed).toHaveBeenCalled();
  expect(at("hosted", "shown")).toBe(true);
});

it("stops showing what its provider showed once it refuses a later read", async () => {
  const { at, replies, later } = setup();
  replies.set("a", () => shown);
  at("hosted");
  await tick();
  expect(at("hosted")).toBe(true);
  // A refused account reads as nothing to show; the old answer is dropped.
  replies.set("a", () => hidden);
  later(60_000);
  expect(at("hosted")).toBe(true);
  await tick();
  expect(at("hosted")).toBe(false);
});

it("keeps showing what it showed through a failed read", async () => {
  const { at, replies, later } = setup();
  replies.set("a", () => shown);
  at("hosted");
  await tick();
  replies.set("a", () => Promise.reject(new Error("Unavailable.")));
  later(60_000);
  at("hosted");
  await tick();
  expect(at("hosted")).toBe(true);
});

it("shows nothing from one account to another, or after sign-out", async () => {
  const { at, reads, replies, signIn } = setup();
  replies.set("a", () => shown);
  at("hosted");
  await tick();
  expect(at("hosted")).toBe(true);
  signIn(undefined);
  expect(at("hosted")).toBe(false);
  await tick();
  expect(reads).toHaveLength(1);
  // Another account has its own answer, unknown until its read settles.
  replies.set("a", () => hidden);
  signIn("account-b");
  expect(at("hosted")).toBe(false);
  await tick();
  expect(reads.map(({ account }) => account)).toEqual([
    "account-a",
    "account-b",
  ]);
  expect(at("hosted")).toBe(false);
});

it("does not let a read for one account fill another's answer", async () => {
  const { at, reads, signIn } = setup();
  at("hosted");
  await tick();
  const [first] = reads;
  signIn("account-b");
  at("hosted");
  await tick();
  expect(first?.signal?.aborted).toBe(true);
  first?.resolve(shown);
  await tick();
  expect(at("hosted")).toBe(false);
  reads[1]?.resolve(hidden);
  await tick();
  expect(at("hosted")).toBe(false);
  expect(reads).toHaveLength(2);
});

it("keeps one agent's answer apart in each community it is in", async () => {
  const { at, reads, replies } = setup();
  replies.set("a", () => shown);
  replies.set("a@other.example", () => hidden);
  at("hosted", "a");
  at("hosted", "a@other.example");
  await tick();
  expect([at("hosted", "a"), at("hosted", "a@other.example")]).toEqual([
    true,
    false,
  ]);
  expect(reads.map(({ key }) => key).sort()).toEqual(["a", "a@other.example"]);
});

it("reads again after a read that threw before it returned", async () => {
  const { at, reads, throwing, later } = setup();
  throwing.add("a");
  expect(at("hosted")).toBe(false);
  await tick();
  expect(reads).toHaveLength(1);
  // Settled as an error, not left loading: a minute on, it is asked again.
  later(60_000);
  at("hosted");
  await tick();
  expect(reads).toHaveLength(2);
});

it("stops reads in flight and to come when the plugin is turned off", async () => {
  const { at, reads, disable, later } = setup();
  at("hosted", "reading");
  await tick();
  expect(reads[0]?.signal?.aborted).toBe(false);
  // Asked for, not yet started.
  at("hosted", "queued");
  disable();
  expect(reads[0]?.signal?.aborted).toBe(true);
  await tick();
  later(120_000);
  at("hosted", "reading");
  at("hosted", "later");
  await tick();
  expect(reads).toHaveLength(1);
  expect(at("hosted", "reading")).toBe(false);
});

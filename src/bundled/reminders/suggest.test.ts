import { expect, it, vi } from "vitest";
import type {
  DecisionRequest,
  DecisionResult,
} from "../../features/decisions/service";
import { suggestFor } from "./suggest";

const message = {
  content: "Can you review **the release notes** by Friday?",
  own: false,
  dated: false,
  community: "wss://relay.example.org",
};
const answered = (
  label: [string, number],
  remind?: [string, number],
): DecisionResult => ({
  outcome: "answered",
  backend: "test/provider",
  model: "test",
  answers: {
    label: {
      type: "choice",
      choice: label[0],
      confidence: label[1],
      probabilities: {},
    },
    ...(remind
      ? {
          remind: {
            type: "choice",
            choice: remind[0],
            confidence: remind[1],
            probabilities: {},
          },
        }
      : {}),
  },
});

it("asks for a label and a reminder in plain text, for the message's community", async () => {
  const decide = vi.fn(async () => answered(["to-do", 0.9], ["tomorrow", 0.8]));
  const suggestion = await suggestFor({ decide }, message);
  expect(suggestion).toEqual({ label: "to-do", notBefore: expect.any(Number) });
  expect(decide).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      state: expect.stringContaining(
        "Can you review the release notes by Friday?",
      ),
      community: "wss://relay.example.org",
      questions: expect.objectContaining({
        label: expect.objectContaining({
          options: expect.objectContaining({ "to-do": expect.any(String) }),
        }),
        remind: expect.anything(),
      }),
    }),
  );
});

it("leaves a save unlabeled when the provider fails or isn't confident", async () => {
  for (const result of [
    { outcome: "failed", backend: undefined, reason: "unavailable" } as const,
    answered(["to-do", 0.3]),
    answered(["unknown", 0.9]),
  ])
    expect(
      await suggestFor({ decide: async () => result }, message),
    ).toBeUndefined();
});

it("keeps the label but drops an unsure or unneeded reminder", async () => {
  for (const remind of [
    ["tomorrow", 0.5],
    ["none", 0.95],
  ] as [string, number][])
    expect(
      await suggestFor(
        { decide: async () => answered(["keep", 0.8], remind) },
        message,
      ),
    ).toEqual({ label: "keep" });
  const decide = vi.fn(async (_request: DecisionRequest) =>
    answered(["to-do", 0.9]),
  );
  await suggestFor({ decide }, { ...message, dated: true });
  expect(decide.mock.calls[0]?.[0].questions).not.toHaveProperty("remind");
});

it("sets each suggested reminder to its exact time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // A Wednesday, 10:00 local.
  const now = new Date(2026, 11, 9, 10, 0, 0);
  vi.setSystemTime(now);
  const at = (date: Date) => Math.floor(date.getTime() / 1000);
  try {
    const timeOf = async (choice: string) =>
      (
        await suggestFor(
          { decide: async () => answered(["to-do", 0.9], [choice, 0.8]) },
          message,
        )
      )?.notBefore;
    expect(await timeOf("soon")).toBe(at(now) + 60 * 60);
    expect(await timeOf("tomorrow")).toBe(at(new Date(2026, 11, 10, 9)));
    expect(await timeOf("next-week")).toBe(at(new Date(2026, 11, 14, 9)));
    expect(await timeOf("none")).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

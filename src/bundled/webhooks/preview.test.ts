import { expect, it } from "vitest";
import { evaluatePreview } from "./preview";

it("evaluates nested GitHub numbers as CEL integers and rejects mixed arithmetic", () => {
  const preview = (expression: string) =>
    evaluatePreview({
      provider: "github",
      sample:
        '{"pull_request":{"number":42},"items":[42,42.0,18446744073709551615]}',
      expression,
    });
  expect(preview("string(payload.pull_request.number + 1)")).toEqual({
    messageData: '"43"',
  });
  expect(preview("string(payload.pull_request.number * 1.5)")).toHaveProperty(
    "error",
  );
  expect(
    preview("payload.items[0] + 1 == 43 && payload.items[1] * 2.0 == 84.0"),
  ).toEqual({ messageData: "true" });
  expect(preview("payload.items[2] - 1u")).toEqual({
    messageData: "18446744073709551614",
  });
});

it("builds event.type from the provider’s delivery metadata", () => {
  const expression = 'has(event.type) ? event.type : "Unknown"';
  const github = { provider: "github", githubEvent: "issues", expression };
  expect(evaluatePreview({ ...github, sample: '{"action":"closed"}' })).toEqual(
    { messageData: '"issues.closed"' },
  );
  expect(
    evaluatePreview({ ...github, githubEvent: "push", sample: "{}" }),
  ).toEqual({ messageData: '"push"' });
  expect(
    evaluatePreview({ provider: "internal", sample: "{}", expression }),
  ).toEqual({ messageData: '"webhook"' });
});

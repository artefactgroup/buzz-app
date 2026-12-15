import { Environment, UnsignedInt } from "@marcbachmann/cel-js/evaluator";
import { MAX_MESSAGE_DATA } from "./card-layout";

export type PreviewInput = {
  expression: string;
  provider: string;
  sample: string;
  githubEvent?: string | undefined;
};

export type PreviewResult = { messageData: string } | { error: string };

const cel = new Environment({
  // Card blocks contain strings, booleans, lists and nested maps together.
  homogeneousAggregateLiterals: false,
  unlistedVariablesAreDyn: true,
});

// The gateway reads JSON integers as int, then uint, then double. The reviver
// sees nested values too. Use the token when available to distinguish 42 from
// 42.0 and avoid rounding large IDs before converting them to a CEL integer.
function sampleValue(
  _key: string,
  value: unknown,
  context?: { source?: string },
) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    Object.is(value, -0)
  )
    return value;
  const source = context?.source;
  if (!source) return Number.isSafeInteger(value) ? BigInt(value) : value;
  if (source.length > 20 || /[.eE]/.test(source)) return value;
  const integer = BigInt(source);
  if (BigInt.asIntN(64, integer) === integer) return integer;
  if (BigInt.asUintN(64, integer) === integer) return new UnsignedInt(integer);
  return value;
}

function sampleEvent(
  { provider, githubEvent = "pull_request" }: PreviewInput,
  payload: unknown,
) {
  const body = payload as {
    event?: { event_type?: unknown };
    action?: unknown;
  } | null;
  if (provider === "pagerduty") {
    const type = body?.event?.event_type;
    if (typeof type === "string") return { provider, type };
  }
  if (provider === "internal") return { provider, type: "webhook" };
  if (provider === "github") {
    if (!/^[a-z0-9_]{1,64}$/.test(githubEvent))
      throw new Error("Enter a GitHub event name such as pull_request.");
    const action = body?.action;
    const type =
      typeof action === "string" ? `${githubEvent}.${action}` : githubEvent;
    if (
      type.length > 128 ||
      (typeof action === "string" && !/^[a-z0-9_]+$/.test(action))
    )
      throw new Error("Check the GitHub action in the sample payload.");
    return { provider, type };
  }
  return { provider };
}

export function evaluatePreview(input: PreviewInput): PreviewResult {
  let payload: unknown;
  try {
    payload = JSON.parse(input.sample, sampleValue);
  } catch {
    return { error: "Enter valid JSON in the sample payload." };
  }
  try {
    const result = cel.evaluate(input.expression, {
      payload,
      event: sampleEvent(input, payload),
    });
    const messageData = JSON.stringify(result, (_, value) => {
      if (typeof value !== "bigint" && !(value instanceof UnsignedInt))
        return value;
      return "rawJSON" in JSON && typeof JSON.rawJSON === "function"
        ? JSON.rawJSON(String(value))
        : Number(value);
    });
    if (messageData.length > MAX_MESSAGE_DATA)
      return { error: "The message data exceeds the 16 KB card limit." };
    return { messageData };
  } catch (reason) {
    const detail = reason instanceof Error ? reason.message.split("\n")[0] : "";
    return {
      error: `Couldn’t preview this expression with the sample payload. ${detail}`,
    };
  }
}

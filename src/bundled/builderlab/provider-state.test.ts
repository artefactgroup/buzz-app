import { expect, it } from "vitest";
import { providerState } from "./provider-state";
import { PENDING } from "./session";

it("lets the dialog close only while a community's server is unknown", () => {
  expect(providerState(PENDING.snapshot())).toEqual({ readiness: "checking" });
  // A sign-in in progress must be cancelled first, even while it restores a
  // saved sign-in before opening the browser.
  for (const state of [
    { status: "pending" },
    { status: "pending", checking: true },
  ] as const)
    expect(providerState(state)).toEqual({
      readiness: "checking",
      blocking: true,
    });
});

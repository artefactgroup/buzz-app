// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { LinkSettingsAction } from "./LinkSettingsAction";
import { ApiFailure } from "./communities/api";
import { createLinkOutcomes } from "./link-outcomes";
import type { BuilderlabSession } from "./session";

afterEach(cleanup);

it("offers Settings only for a refusal Settings still explains", () => {
  // The host closes first: Settings opens in place of it, not over it.
  const steps: string[] = [];
  const credential = {};
  const session = {
    snapshot: () => ({ status: "signed-in" }),
    subscribe: () => () => {},
    credential: () => credential,
  } as unknown as BuilderlabSession;
  const outcomes = createLinkOutcomes();
  const refusal = () => new ApiFailure("pubkey_already_bound", "Refused");
  const mine = refusal();
  // Another sign-in server's refusal, which Settings has nothing to say on.
  const theirs = refusal();
  outcomes.settled(credential, mine);
  outcomes.settled({}, theirs);
  const action = (error: unknown) => (
    <LinkSettingsAction
      error={error}
      outcomes={outcomes}
      session={session}
      close={() => steps.push("close")}
      openSettings={() => steps.push("open")}
    />
  );
  const settings = () => screen.queryByRole("button", { name: /settings/i });
  const view = render(action(theirs));
  expect(settings()).not.toBeInTheDocument();
  view.rerender(action(mine));
  expect(settings()).toBeInTheDocument();
  expect(outcomes.current(session)).toBe(mine);
  fireEvent.click(screen.getByRole("button", { name: /settings/i }));
  expect(steps).toEqual(["close", "open"]);

  // An attempt that got no answer changes nothing; one that links clears it.
  act(() => outcomes.settled(credential, new Error("Could not reach")));
  expect(settings()).toBeInTheDocument();
  act(() => outcomes.settled(credential));
  expect(settings()).not.toBeInTheDocument();
  expect(outcomes.current(session)).toBeUndefined();
});

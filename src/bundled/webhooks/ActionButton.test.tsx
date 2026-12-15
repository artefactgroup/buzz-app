// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ActionButton, type RunAction } from "./ActionButton";
import type { ActionFailure } from "./user-actions";

afterEach(cleanup);

const buttons = () => screen.getAllByRole<HTMLButtonElement>("button");
const statuses = () =>
  screen.getAllByRole("status").map((status) => status.textContent);

it("runs once across every view of the card, keeps focus while pending, and stays applied", async () => {
  let finish!: () => void;
  const pending = new Promise<undefined>((resolve) => {
    finish = () => resolve(undefined);
  });
  const run = vi.fn<RunAction>(() => pending);
  const view = (
    <ActionButton id="once" revision="1" label="Acknowledge" run={run} />
  );
  render(view);
  render(view);
  const [first, second] = buttons();
  if (!first || !second) throw new Error("Two views did not render");
  first.focus();
  fireEvent.click(first);
  fireEvent.click(first);
  fireEvent.click(second);
  expect(run).toHaveBeenCalledTimes(1);
  expect(statuses()).toEqual(["Applying action…", "Applying action…"]);
  expect(first.getAttribute("aria-busy")).toBe("true");
  expect(first.disabled).toBe(false);
  expect(document.activeElement).toBe(first);
  await act(async () => finish());
  expect(statuses()).toEqual(["Action applied.", "Action applied."]);
  expect(buttons().every((button) => button.disabled)).toBe(true);
  cleanup();
  render(view);
  expect(statuses()).toEqual(["Action applied."]);
  fireEvent.click(buttons()[0] as HTMLElement);
  expect(run).toHaveBeenCalledTimes(1);
});

it("offers the action again once the card is updated, but not while it is pending", async () => {
  let finish!: () => void;
  const run = vi
    .fn<RunAction>()
    .mockReturnValueOnce(Promise.resolve(undefined))
    .mockReturnValueOnce(
      new Promise<undefined>((resolve) => {
        finish = () => resolve(undefined);
      }),
    );
  const at = (revision: string) => (
    <ActionButton
      id="again"
      revision={revision}
      label="Acknowledge"
      run={run}
    />
  );
  const { rerender } = render(at("1"));
  await act(async () => fireEvent.click(buttons()[0] as HTMLElement));
  expect(statuses()).toEqual(["Action applied."]);
  rerender(at("2"));
  expect(statuses()).toEqual([""]);
  fireEvent.click(buttons()[0] as HTMLElement);
  expect(run).toHaveBeenCalledTimes(2);
  rerender(at("3"));
  expect(statuses()).toEqual(["Applying action…"]);
  fireEvent.click(buttons()[0] as HTMLElement);
  expect(run).toHaveBeenCalledTimes(2);
  await act(async () => finish());
  rerender(at("2"));
  expect(statuses()).toEqual(["Action applied."]);
});

it("does nothing when the click is refused, and retries after a failure", async () => {
  const connectionUrl = "https://identity.example.org/connections";
  const failure: ActionFailure = {
    message: "Connect your provider account and try again.",
    connectionUrl,
  };
  const run = vi
    .fn<RunAction>()
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(Promise.resolve(failure))
    .mockReturnValueOnce(Promise.resolve(undefined));
  render(
    <ActionButton id="retry" revision="1" label="Acknowledge" run={run} />,
  );
  const [button] = buttons();
  if (!button) throw new Error("The button did not render");
  fireEvent.click(button);
  expect(statuses()).toEqual([""]);
  await act(async () => fireEvent.click(button));
  expect(statuses()).toEqual([failure.message]);
  expect(screen.getByRole("link").getAttribute("href")).toBe(connectionUrl);
  expect(button.disabled).toBe(false);
  await act(async () => fireEvent.click(button));
  expect(run).toHaveBeenCalledTimes(3);
  expect(statuses()).toEqual(["Action applied."]);
  expect(screen.queryByRole("link")).toBeNull();
});

it("doesn't invite a blind retry when the request fails midway", async () => {
  const run = vi.fn<RunAction>(() => Promise.reject(new Error("offline")));
  render(
    <ActionButton id="midway" revision="1" label="Acknowledge" run={run} />,
  );
  await act(async () => fireEvent.click(buttons()[0] as HTMLElement));
  expect(statuses()).toEqual([
    "Couldn't confirm the action. Check the incident before trying again.",
  ]);
});

it("keeps a failure that lands after the card was edited", async () => {
  let fail!: () => void;
  const run = vi.fn<RunAction>(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new Error("timeout"));
      }),
  );
  const at = (revision: string) => (
    <ActionButton id="edited" revision={revision} label="Resolve" run={run} />
  );
  const { rerender } = render(at("1"));
  fireEvent.click(buttons()[0] as HTMLElement);
  rerender(at("2"));
  await act(async () => fail());
  expect(statuses()).toEqual([
    "Couldn't confirm the action. Check the incident before trying again.",
  ]);
});

it("is unavailable without a way to run", () => {
  render(<ActionButton id="unavailable" revision="1" label="Acknowledge" />);
  expect(buttons()[0]?.disabled).toBe(true);
  expect(statuses()).toEqual(["Needs Buzz desktop."]);
});

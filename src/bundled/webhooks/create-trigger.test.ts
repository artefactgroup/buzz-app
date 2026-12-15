import { expect, it, vi } from "vitest";
import { createTrigger, requestCreate } from "./create-trigger";

it("opens the form at once for a mounted page and on mount otherwise", () => {
  const trigger = createTrigger();
  const open = vi.fn();
  trigger.fire();
  expect(trigger.available()).toBe(false);
  const stop = trigger.listen(open);
  expect(open).toHaveBeenCalledTimes(1);
  trigger.fire();
  expect(open).toHaveBeenCalledTimes(2);
  stop();
  trigger.fire();
  trigger.cancel();
  trigger.listen(open);
  expect(open).toHaveBeenCalledTimes(2);
});

it.each([
  ["opened", 1],
  ["cancelled", 0],
  ["superseded", 0],
  ["failed", 0],
])(
  "opens the page and shows the form only if the opening %s",
  async (status, shown) => {
    const trigger = createTrigger();
    const open = vi.fn();
    requestCreate(trigger, async () => ({ status }));
    await new Promise((resolve) => setTimeout(resolve));
    trigger.listen(open);
    expect(open).toHaveBeenCalledTimes(shown);
  },
);

it("forgets the form when the page can't be opened, and skips opening a mounted page", async () => {
  const trigger = createTrigger();
  const open = vi.fn();
  requestCreate(trigger, async () => {
    throw new Error("refused");
  });
  await new Promise((resolve) => setTimeout(resolve));
  trigger.listen(open);
  expect(open).not.toHaveBeenCalled();
  const openPage = vi.fn(async () => ({ status: "opened" }));
  requestCreate(trigger, openPage);
  expect(open).toHaveBeenCalledTimes(1);
  expect(openPage).not.toHaveBeenCalled();
});

it("keeps a second request when the first opening is superseded by it", async () => {
  const trigger = createTrigger();
  const open = vi.fn();
  requestCreate(trigger, async () => ({ status: "superseded" }));
  requestCreate(trigger, async () => ({ status: "opened" }));
  await new Promise((resolve) => setTimeout(resolve));
  trigger.listen(open);
  expect(open).toHaveBeenCalledTimes(1);
});

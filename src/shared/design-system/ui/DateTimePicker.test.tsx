// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DateTimePicker } from "./DateTimePicker";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Picker({
  initial,
  onChange,
}: {
  initial: Date;
  onChange(value: Date): void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <DateTimePicker
      label="Send"
      step={15}
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

it("opens the time list from the keyboard on the chosen time, so the arrows go on from it", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(
    <Picker initial={new Date(2026, 5, 10, 21, 15)} onChange={onChange} />,
  );
  screen.getByRole("button", { name: "Send time: 9:15 PM" }).focus();
  await user.keyboard("{ArrowDown}");
  await waitFor(() =>
    expect(
      screen.getByRole("menuitemradio", { name: "9:15 PM" }),
    ).toHaveFocus(),
  );
  await user.keyboard("{ArrowDown}{Enter}");
  expect(onChange).toHaveBeenLastCalledWith(new Date(2026, 5, 10, 21, 30));
});

it("lists a time off the step as chosen, between its neighbours", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(<Picker initial={new Date(2026, 5, 10, 20, 1)} onChange={onChange} />);
  screen.getByRole("button", { name: "Send time: 8:01 PM" }).focus();
  await user.keyboard("{Enter}");
  const chosen = await screen.findByRole("menuitemradio", { name: "8:01 PM" });
  expect(chosen).toHaveAttribute("aria-checked", "true");
  await waitFor(() => expect(chosen).toHaveFocus());
  await user.keyboard("{ArrowUp}{Enter}");
  expect(onChange).toHaveBeenLastCalledWith(new Date(2026, 5, 10, 20, 0));
});

// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { chipFaces, resetChipFaces } from "../chips/faceResolver";
import { InlineChip } from "./InlineChip";

const address = { kind: "person" as const, id: "a".repeat(64) };
afterEach(() => {
  cleanup();
  resetChipFaces();
  vi.restoreAllMocks();
});

it("uses scoped faces without consulting or subscribing to the global registry", () => {
  const get = vi.spyOn(chipFaces, "get");
  const subscribe = vi.spyOn(chipFaces, "subscribe");
  const { rerender, container } = render(
    <InlineChip
      address={address}
      interactive={false}
      face={{ label: "Alice", loading: false, resolved: true }}
    />,
  );
  expect(screen.getByRole("img", { name: "Person Alice" })).toHaveTextContent(
    "@Alice",
  );
  rerender(
    <InlineChip
      address={address}
      interactive={false}
      face={{ label: "Other community", loading: false, resolved: true }}
    />,
  );
  expect(screen.queryByText("@Alice")).not.toBeInTheDocument();
  expect(
    screen.getByRole("img", { name: "Person Other community" }),
  ).toBeVisible();
  expect(get).not.toHaveBeenCalled();
  expect(subscribe).not.toHaveBeenCalled();
  expect(container.querySelector("button, a, [tabindex], [title]")).toBeNull();
});

it("retains registry-backed rendering for existing consumers", () => {
  chipFaces.put(address, { label: "Alice", loading: false, resolved: true });
  render(<InlineChip address={address} interactive={false} />);
  expect(screen.getByRole("img", { name: "Person Alice" })).toBeVisible();
  act(() => {
    chipFaces.put(address, {
      label: "Renamed",
      loading: false,
      resolved: true,
    });
  });
  expect(screen.getByRole("img", { name: "Person Renamed" })).toBeVisible();
});

it("announces unresolved identities without pretending the fallback is a name", () => {
  render(
    <InlineChip
      address={{ ...address, kind: "agent" }}
      interactive={false}
      face={{ label: "aaaaaaaa…aaaa", loading: false, resolved: false }}
    />,
  );
  expect(screen.getByRole("img", { name: "Unresolved agent" })).toHaveAttribute(
    "data-state",
    "unresolved",
  );
});

it("shows a resolving mention as a busy chip whose spinner borrows the sigil's box", () => {
  const { container } = render(
    <InlineChip
      address={{ kind: "agent", id: "pending-1" }}
      face={{ label: "Example", loading: true, resolved: false }}
    />,
  );
  const chip = screen.getByRole("img", { name: "Resolving mention Example" });
  expect(chip).toHaveAttribute("aria-busy", "true");
  expect(chip).toHaveAttribute("data-state", "loading");
  // The glyph stays in the flow so the chip keeps its width when it returns.
  expect(chip).toHaveTextContent("@Example");
  const trigger = chip.querySelector(".inline-chip-trigger");
  expect(trigger).toHaveAttribute("data-loading");
  expect(trigger?.querySelector(".inline-chip-spinner")).toHaveAttribute(
    "aria-hidden",
    "true",
  );
  // Nothing truthful to preview or open yet, even for an interactive consumer.
  expect(container.querySelector("button")).toBeNull();
});

it("settling drops the spinner and the busy state without changing the glyph", () => {
  const { rerender } = render(
    <InlineChip
      address={address}
      interactive={false}
      face={{ label: "Example", loading: true, resolved: false }}
    />,
  );
  rerender(
    <InlineChip
      address={address}
      interactive={false}
      face={{ label: "Example", loading: false, resolved: true }}
    />,
  );
  const chip = screen.getByRole("img", { name: "Person Example" });
  expect(chip).not.toHaveAttribute("aria-busy");
  expect(chip.querySelector(".inline-chip-spinner")).toBeNull();
  expect(chip.querySelector(".inline-chip-trigger")).not.toHaveAttribute(
    "data-loading",
  );
  expect(chip).toHaveTextContent("@Example");
});

it("keeps an accessible qualifier separate from the authored name and stays inert", () => {
  const { container } = render(
    <InlineChip
      address={address}
      interactive={false}
      face={{ label: "Honey", resolved: true, loading: false }}
      qualifier={{
        text: "npub…caj",
        accessibleLabel: "public key ending c a j",
        reveal: true,
      }}
    />,
  );
  expect(
    screen.getByRole("img", { name: "Person Honey, public key ending c a j" }),
  ).toHaveTextContent("@Honey npub…caj");
  expect(container.querySelector(".inline-chip-label")).toHaveTextContent(
    "@Honey",
  );
  expect(container.querySelector(".inline-chip-qualifier")).toHaveAttribute(
    "data-reveal",
  );
  expect(container.querySelector("button, a, [tabindex], [title]")).toBeNull();
});

it("shows a resolved identity's avatar in place of the sigil", () => {
  const { container, rerender } = render(
    <InlineChip
      address={{ kind: "agent", id: "b".repeat(64) }}
      interactive={false}
      face={{
        label: "Helper",
        avatarUrl: "https://example.org/helper.png",
        loading: false,
        resolved: true,
      }}
    />,
  );
  const chip = screen.getByRole("img", { name: "Agent Helper" });
  expect(chip.querySelector("img")).toHaveAttribute(
    "src",
    "https://example.org/helper.png",
  );
  expect(chip.querySelector("[data-avatar-shape]")).toHaveAttribute(
    "data-avatar-shape",
    "squircle",
  );
  expect(container.querySelector(".inline-chip-trigger")).toBeNull();

  rerender(
    <InlineChip
      address={{ kind: "agent", id: "b".repeat(64) }}
      interactive={false}
      face={{
        label: "Helper",
        avatarUrl: "https://example.org/helper.png",
        loading: true,
        resolved: true,
      }}
    />,
  );
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector(".inline-chip-trigger")).toHaveTextContent(
    "@",
  );
});

it("keeps the sigil in the chip text and shows the kind's icon when the avatar fails", () => {
  const { container } = render(
    <InlineChip
      address={address}
      interactive={false}
      face={{
        label: "Alice",
        avatarUrl: "https://example.org/missing.png",
        loading: false,
        resolved: true,
      }}
    />,
  );
  const chip = screen.getByRole("img", { name: "Person Alice" });
  expect(chip).toHaveTextContent("@Alice");
  const image = container.querySelector("img");
  if (!image) throw new Error("No avatar image");
  act(() => {
    image.dispatchEvent(new Event("error"));
  });
  const fallback = container.querySelector("[data-avatar-fallback]");
  expect(fallback?.querySelector("svg")).not.toBeNull();
  expect(fallback).toHaveTextContent("");
  expect(chip).toHaveTextContent("@Alice");
});

it("offers a remove X only on a settled, inert person or agent chip", () => {
  const onRemove = vi.fn();
  const settled = { label: "Alice", loading: false, resolved: true };
  const { rerender } = render(
    <InlineChip
      address={address}
      interactive={false}
      face={settled}
      onRemove={onRemove}
    />,
  );
  // The chip keeps its own name; the X beside it names what it removes.
  expect(screen.getByRole("img", { name: "Person Alice" })).toBeVisible();
  act(() => {
    screen.getByRole("button", { name: "Remove mention Alice" }).click();
  });
  expect(onRemove).toHaveBeenCalledWith(address);
  for (const props of [
    { address, face: { label: "Alice", loading: true, resolved: false } },
    { address, face: { label: "Alice", loading: false, resolved: false } },
    { address: { kind: "channel" as const, id: "c" }, face: settled },
  ]) {
    rerender(<InlineChip {...props} interactive={false} onRemove={onRemove} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  }
});

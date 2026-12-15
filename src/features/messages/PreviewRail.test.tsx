// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { PreviewRail, type RailItem } from "./PreviewRail";

afterEach(cleanup);

it("hides an attachment card that draws nothing, keeps one drawn as a bare picture, and names the small rail for what it holds", () => {
  const items: RailItem[] = [
    {
      key: "blank",
      kind: "attachment",
      slot: "small",
      render: () => <span hidden />,
    },
    {
      key: "waveform",
      kind: "attachment",
      slot: "small",
      render: () => (
        <svg aria-label="waveform">
          <rect width="4" height="4" />
        </svg>
      ),
    },
    {
      key: "https://a.example/",
      kind: "link",
      slot: { large: 1.5 },
      render: () => "large link",
    },
  ];
  render(<PreviewRail items={items} sent />);
  const small = screen.getByRole("group", { name: "Attachments" });
  expect(
    [...small.children].map((card) => (card as HTMLElement).hidden),
  ).toEqual([true, false]);
});

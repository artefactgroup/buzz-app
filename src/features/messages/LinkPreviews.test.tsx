// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { Contribution } from "../../plugins/contributions";
import type {
  ContributionReader,
  LinkPreviewContent,
  LinkPreviewProps,
  LinkPreviewRenderer,
} from "../conversation/contracts";
import { TargetOpenerProvider } from "../conversation/opener";
import { LinkPreviews } from "./LinkPreviews";
import { LargeRailTarget } from "./PreviewRail";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function entry(
  id: string,
  matches: (url: string) => boolean,
  order: number,
  component: LinkPreviewRenderer["component"],
): Contribution<LinkPreviewRenderer> {
  return {
    id,
    title: id,
    matches,
    order,
    component,
    key: id,
    pluginId: id,
    revision: "1",
  } as unknown as Contribution<LinkPreviewRenderer>;
}
const reader = (
  entries: Contribution<LinkPreviewRenderer>[],
): ContributionReader<LinkPreviewRenderer> => ({
  snapshot: () => entries,
  subscribe: () => () => {},
});
const card =
  (label: string) =>
  ({ url, open }: LinkPreviewProps) => (
    <button type="button" onClick={open}>
      {label} {url}
    </button>
  );

it("lets the lowest order claim a link ahead of the default card", () => {
  const registry = reader([
    entry("web", () => true, 100, card("web")),
    entry("special", (url) => url.includes("special"), 0, card("special")),
  ]);
  render(
    <LinkPreviews
      links={[
        { url: "https://a.example/" },
        { url: "https://special.example/" },
      ]}
      messageId="m"
      registry={registry}
      onOpenLink={() => true}
    />,
  );
  expect(screen.getByText("web https://a.example/")).toBeTruthy();
  expect(screen.getByText("special https://special.example/")).toBeTruthy();
  expect(screen.queryByText("web https://special.example/")).toBeNull();
});

it("tells only cards whose renderer opts into the rail which slot they get", () => {
  const sized = ({ url, size }: LinkPreviewProps) => (
    <span>
      {url} {size ?? "own size"}
    </span>
  );
  render(
    <LinkPreviews
      links={[
        { url: "https://rail.example/" },
        { url: "https://free.example/" },
      ]}
      messageId="m"
      registry={reader([
        {
          ...entry("rail", (url) => url.includes("rail"), 0, sized),
          rail: true,
        },
        entry("free", () => true, 100, sized),
      ])}
      onOpenLink={() => true}
    />,
  );
  expect(screen.getByText("https://rail.example/ small")).toBeTruthy();
  expect(screen.getByText("https://free.example/ own size")).toBeTruthy();
});

const sizedRenderer = (
  id: string,
  component: LinkPreviewRenderer["component"],
  sizes?: LinkPreviewRenderer["sizes"],
) =>
  ({
    ...entry(id, (url) => url.includes(id), 0, component),
    rail: true,
    drafts: true,
    sizes,
  }) as Contribution<LinkPreviewRenderer>;
const largeOnly = () => ({ large: { aspect: 16 / 9 } });

const rails = (within: ParentNode) =>
  [...within.querySelectorAll("[role=group]")].map((rail) => [
    rail.getAttribute("aria-label"),
    [...rail.querySelectorAll("[data-rail-slot]")].map(
      (slot) => slot.textContent,
    ),
  ]);
const file = { key: "file", kind: "attachment", slot: "small" } as const;
// A large-only frame, a chart that can be either and prefers small, an issue
// that is small only, and a file.
const mixed = (component: LinkPreviewRenderer["component"]) => ({
  links: ["frame", "chart", "issue"].map((id) => ({
    url: `https://${id}.example/`,
  })),
  registry: reader([
    sizedRenderer("frame", component, largeOnly),
    sizedRenderer("chart", component, () => ({
      small: true,
      large: { aspect: 1 },
    })),
    sizedRenderer("issue", component),
  ]),
  onOpenLink: () => true,
  attachments: [{ ...file, render: () => "notes.md" }],
});
const sized = ({ url, size }: LinkPreviewProps) => (
  <span>{`${url} ${size}`}</span>
);
const smallRail = [
  "Link previews and attachments",
  ["notes.md", "https://chart.example/ small", "https://issue.example/ small"],
];
const largeRail = ["Large link previews", ["https://frame.example/ large"]];

it("draws a message's large cards in a rail after the small one", () => {
  const { container } = render(
    <LinkPreviews {...mixed(sized)} messageId="m" />,
  );
  expect(rails(container)).toEqual([smallRail, largeRail]);
});

it("draws a draft's large cards in the host's target once it mounts, mounting each card once", () => {
  const mounted = vi.fn();
  const Mounting = (props: LinkPreviewProps) => {
    useLayoutEffect(() => mounted(props.url), [props.url]);
    return sized(props);
  };
  const props = mixed(Mounting);
  const draw = (target: HTMLElement | null) => (
    <LargeRailTarget.Provider value={target}>
      <LinkPreviews {...props} />
    </LargeRailTarget.Provider>
  );
  const view = render(draw(null));
  expect(rails(document.body)).toEqual([smallRail]);
  const target = document.createElement("div");
  document.body.append(target);
  view.rerender(draw(target));
  expect(rails(view.container)).toEqual([smallRail]);
  expect(rails(target)).toEqual([largeRail]);
  expect(mounted).toHaveBeenCalledTimes(3);
  target.remove();
});

it("tracks and quiets a large card's player with the row's attachments", () => {
  const Player = (props: LinkPreviewProps) =>
    props.size === "large" ? (
      <audio aria-label="Player">
        <track kind="captions" />
      </audio>
    ) : (
      sized(props)
    );
  const list = vi.fn(() => () => {});
  const onMedia = vi.fn();
  render(
    <LinkPreviews
      {...mixed(Player)}
      messageId="m"
      list={list}
      onMedia={onMedia}
      brief="m"
    />,
  );
  const rail = screen.getByRole("group", { name: "Large link previews" });
  expect(list).toHaveBeenCalledWith(rail);
  expect(rail.getAttribute("data-brief-of")).toBe("m");
  fireEvent.play(screen.getByLabelText("Player"));
  expect(onMedia).toHaveBeenCalled();
});

it("leaves the large rail undrawn when its only card is an empty one beside found cards", () => {
  const Reporting = ({ url, report }: LinkPreviewProps) => {
    useLayoutEffect(
      () => report?.(url.includes("frame") ? "empty" : "found"),
      [report, url],
    );
    return <span>{url}</span>;
  };
  render(<LinkPreviews {...mixed(Reporting)} messageId="m" />);
  const rail = screen.getByRole("group", { name: "Large link previews" });
  expect(rail.hasAttribute("data-drawn")).toBe(false);
});

it("draws every link's card and opens links through the host", () => {
  const onOpenLink = vi.fn(() => true);
  const urls = [1, 2, 3, 4, 5].map((n) => `https://${n}.example/`);
  render(
    <LinkPreviews
      links={urls.map((url) => ({ url }))}
      messageId="m"
      registry={reader([entry("web", () => true, 100, card("web"))])}
      onOpenLink={onOpenLink}
    />,
  );
  expect(screen.getAllByRole("button", { name: /^web/ })).toHaveLength(5);
  fireEvent.click(
    screen.getByRole("button", { name: "web https://5.example/" }),
  );
  expect(onOpenLink).toHaveBeenCalledWith("https://5.example/");
});

it("hides cards that draw nothing and keeps them mounted", async () => {
  const Removable = ({ url }: LinkPreviewProps) => {
    const [removed, setRemoved] = useState(false);
    return removed ? (
      <span hidden />
    ) : (
      <button type="button" onClick={() => setRemoved(true)}>
        Remove {url}
      </button>
    );
  };
  const urls = [1, 2, 3].map((n) => `https://${n}.example/`);
  const { container } = render(
    <LinkPreviews
      links={urls.map((url) => ({ url }))}
      messageId="m"
      registry={reader([entry("web", () => true, 100, Removable)])}
      onOpenLink={() => true}
    />,
  );
  const remove = (n: number) =>
    act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: `Remove https://${n}.example/` }),
      );
    });
  const hidden = () =>
    [
      ...container.querySelectorAll<HTMLElement>("[data-link-preview-card]"),
    ].map((card) => card.hidden);
  const group = () => screen.getByRole("group", { name: "Link previews" });
  await remove(1);
  expect(hidden()).toEqual([true, false, false]);
  expect(group().hasAttribute("data-drawn")).toBe(true);
  for (const n of [2, 3]) await remove(n);
  expect(hidden()).toEqual([true, true, true]);
  expect(group().hasAttribute("data-drawn")).toBe(false);
});

it("keeps keyboard focus in the previews when a focused card goes away", () => {
  const Card = ({ url }: LinkPreviewProps) => (
    <button type="button">Open {url}</button>
  );
  const registry = reader([entry("web", () => true, 100, Card)]);
  const draw = (ns: number[]) => (
    <LinkPreviews
      links={ns.map((n) => ({ url: `https://${n}.example/` }))}
      messageId="m"
      registry={registry}
      onOpenLink={() => true}
    />
  );
  const { rerender } = render(draw([1, 2]));
  screen.getByRole("button", { name: "Open https://1.example/" }).focus();
  rerender(draw([2]));
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Open https://2.example/" }),
  );
});

it("previews at most the first five links, in message order", () => {
  const Card = ({ url, report }: LinkPreviewProps) => {
    // An empty card is still one of the five, so the row never grows after load.
    useLayoutEffect(
      () => report?.(url.includes("/1") ? "empty" : "found"),
      [report, url],
    );
    return <button type="button">{url}</button>;
  };
  const urls = (count: number) =>
    Array.from({ length: count }, (_, n) => `https://a.example/${n + 1}`);
  const registry = reader([entry("web", () => true, 100, Card)]);
  const draw = (links: readonly string[]) => (
    <LinkPreviews
      links={links.map((url) => ({ url }))}
      messageId="m"
      registry={registry}
      onOpenLink={() => true}
    />
  );
  // Hidden cards count too: their buttons stay in the document.
  const drawn = () =>
    [...document.querySelectorAll("button")].map(
      (button) => button.textContent,
    );
  const { rerender } = render(draw(urls(5)));
  expect(drawn()).toEqual(urls(5));
  rerender(draw(urls(7)));
  expect(drawn()).toEqual(urls(5));
});

it("leaves links that get no card out of the five", () => {
  const Card = ({ url }: LinkPreviewProps) => (
    <button type="button">{url}</button>
  );
  const page = (n: number) => `https://a.example/page-${n}`;
  const file = (n: number) => `https://a.example/file-${n}.pdf`;
  const links = [file(1), page(1), file(2), page(2), page(3), file(3)].concat(
    [4, 5, 6].map(page),
  );
  render(
    <LinkPreviews
      links={links.map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        entry("web", (url) => !url.endsWith(".pdf"), 100, Card),
      ])}
      onOpenLink={() => true}
    />,
  );
  expect(
    screen.getAllByRole("button").map((button) => button.textContent),
  ).toEqual([1, 2, 3, 4, 5].map(page));
});

it("counts a draft's links toward the five as the sent message will", () => {
  const Card = ({ url }: LinkPreviewProps) => (
    <button type="button">{url}</button>
  );
  const sentOnly = entry("sent", (url) => url.endsWith("/1"), 10, Card);
  const drafts = {
    ...entry("web", () => true, 100, Card),
    drafts: true,
  } as Contribution<LinkPreviewRenderer>;
  const urls = [1, 2, 3, 4, 5, 6].map((n) => `https://a.example/${n}`);
  render(
    <LinkPreviews
      links={urls.map((url) => ({ url }))}
      registry={reader([sentOnly, drafts])}
      onOpenLink={() => true}
    />,
  );
  expect(
    screen.getAllByRole("button").map((button) => button.textContent),
  ).toEqual(urls.slice(1, 5));
});

it("hides empty cards beside a card that found something, and keeps the first when all are empty", () => {
  const set = new Map<string, (content: LinkPreviewContent) => void>();
  const Card = ({ url, report }: LinkPreviewProps) => {
    const [content, setContent] = useState<LinkPreviewContent>("loading");
    set.set(url, setContent);
    useLayoutEffect(() => report?.(content), [report, content]);
    return <button type="button">{url}</button>;
  };
  const [a, b, c] = [
    "https://a.example/",
    "https://b.example/",
    "https://c.example/",
  ];
  render(
    <LinkPreviews
      links={[a, b, c].map((url) => ({ url }))}
      messageId="m"
      registry={reader([entry("web", () => true, 100, Card)])}
      onOpenLink={() => true}
    />,
  );
  const shown = () =>
    screen.getAllByRole("button").map((button) => button.textContent);
  const settle = (url: string, content: LinkPreviewContent) =>
    act(() => set.get(url)?.(content));
  expect(shown()).toEqual([a, b, c]);
  settle(a, "empty");
  settle(b, "empty");
  // A card still loading may yet find nothing, so the first empty one waits.
  expect(shown()).toEqual([a, c]);
  settle(c, "empty");
  expect(shown()).toEqual([a]);
  settle(c, "found");
  expect(shown()).toEqual([c]);
});

it("leaves no card and no row once every card is blank or empty", () => {
  const Card = ({ url, report }: LinkPreviewProps) => {
    useLayoutEffect(
      () => report?.(url.includes("/1") ? "found" : "empty"),
      [report, url],
    );
    return <span hidden />;
  };
  render(
    <LinkPreviews
      links={[1, 2, 3].map((n) => ({ url: `https://a.example/${n}` }))}
      messageId="m"
      registry={reader([entry("web", () => true, 100, Card)])}
      onOpenLink={() => true}
    />,
  );
  const group = screen.getByRole("group", { name: "Link previews" });
  expect(
    [...group.children].map((card) => (card as HTMLElement).hidden),
  ).toEqual([true, true, true]);
  // Without data-drawn the group drops its margin and padding.
  expect(group.hasAttribute("data-drawn")).toBe(false);
});

it("keeps an empty card that draws when the first empty one draws nothing", () => {
  const [a, b] = ["https://a.example/", "https://b.example/"];
  const Card = ({ url, report }: LinkPreviewProps) => {
    useLayoutEffect(() => report?.("empty"), [report]);
    return url === a ? <span hidden /> : <button type="button">{url}</button>;
  };
  const { container } = render(
    <LinkPreviews
      links={[a, b].map((url) => ({ url }))}
      messageId="m"
      registry={reader([entry("web", () => true, 100, Card)])}
      onOpenLink={() => true}
    />,
  );
  expect(
    [
      ...container.querySelectorAll<HTMLElement>("[data-link-preview-card]"),
    ].map((card) => card.hidden),
  ).toEqual([true, false]);
});

it("lets a card open its plugin's own target while its link opens as before", () => {
  const onOpenLink = vi.fn(() => true);
  const openTarget = vi.fn(() => true);
  const Card = ({ url, open, opener }: LinkPreviewProps) => (
    <>
      <button type="button" onClick={() => open()}>
        Link {url}
      </button>
      <button
        type="button"
        disabled={!opener?.canOpen("example-panel:item/7")}
        onClick={() => opener?.open("example-panel:item/7")}
      >
        Open panel
      </button>
    </>
  );
  render(
    <TargetOpenerProvider
      canOpen={(target) => target.startsWith("example-panel:")}
      open={openTarget}
    >
      <LinkPreviews
        links={[{ url: "https://item.example/7" }]}
        messageId="m"
        registry={reader([entry("item", () => true, 0, Card)])}
        onOpenLink={onOpenLink}
      />
    </TargetOpenerProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Open panel" }));
  expect(openTarget).toHaveBeenCalledWith("example-panel:item/7");
  expect(onOpenLink).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Link https://item.example/7" }),
  );
  expect(onOpenLink).toHaveBeenCalledWith("https://item.example/7");
  expect(openTarget).toHaveBeenCalledTimes(1);
});

it("closes a card's opener once its contribution is removed or outside a conversation", () => {
  const results: boolean[] = [];
  const Card = ({ opener }: LinkPreviewProps) => (
    <button
      type="button"
      onClick={() =>
        results.push(opener?.open("example-panel:item/7") ?? false)
      }
    >
      Open panel
    </button>
  );
  const openTarget = vi.fn(() => true);
  const live = [entry("item", () => true, 0, Card)];
  const { unmount } = render(
    <TargetOpenerProvider canOpen={() => true} open={openTarget}>
      <LinkPreviews
        links={[{ url: "https://item.example/7" }]}
        messageId="m"
        registry={reader(live)}
        onOpenLink={() => true}
      />
    </TargetOpenerProvider>,
  );
  const button = screen.getByRole("button", { name: "Open panel" });
  fireEvent.click(button);
  live.length = 0;
  fireEvent.click(button);
  expect(results).toEqual([true, false]);
  expect(openTarget).toHaveBeenCalledTimes(1);
  unmount();

  render(
    <LinkPreviews
      links={[{ url: "https://item.example/7" }]}
      messageId="m"
      registry={reader([entry("item", () => true, 0, Card)])}
      onOpenLink={() => true}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Open panel" }));
  expect(results).toEqual([true, false, false]);
});

it("drops a card whose renderer throws and keeps the rest", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const Broken = () => {
    throw new Error("broken");
  };
  render(
    <LinkPreviews
      links={[
        { url: "https://broken.example/" },
        { url: "https://ok.example/" },
      ]}
      messageId="m"
      registry={reader([
        entry("broken", (url) => url.includes("broken"), 0, Broken),
        entry("web", () => true, 100, card("web")),
      ])}
      onOpenLink={() => true}
    />,
  );
  expect(screen.getByText("web https://ok.example/")).toBeTruthy();
});

function provider(initial: "checking" | "ready" | "needs-setup") {
  let status = initial;
  const listeners = new Set<() => void>();
  return {
    status: vi.fn(() => status),
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    set(next: typeof status) {
      status = next;
      for (const listener of [...listeners]) listener();
    },
    listeners,
  };
}

function settingsWith(
  open: (section: string) => void = () => {},
  sections: string[] = ["tracker/setup"],
) {
  const listeners = new Set<() => void>();
  return {
    has: (section: string) => sections.includes(section),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open,
    add(section: string) {
      sections.push(section);
      for (const listener of [...listeners]) listener();
    },
  };
}

function withStatus(
  base: Contribution<LinkPreviewRenderer>,
  state: ReturnType<typeof provider>,
): Contribution<LinkPreviewRenderer> {
  return {
    ...base,
    title: "Tracker",
    status: state.status,
    subscribe: state.subscribe,
    settings: "setup",
  } as Contribution<LinkPreviewRenderer>;
}

it("draws a setup card that opens the plugin's Settings card while a renderer needs setup", () => {
  const state = provider("needs-setup");
  const Card = vi.fn(card("tracker"));
  const onOpenSettings = vi.fn();
  const onOpenLink = vi.fn(() => true);
  render(
    <LinkPreviews
      links={["https://tracker.example/1", "https://tracker.example/2"].map(
        (url) => ({ url }),
      )}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, Card),
          state,
        ),
      ])}
      onOpenLink={onOpenLink}
      settings={settingsWith(onOpenSettings)}
    />,
  );
  const setups = screen.getAllByRole("button", {
    name: "Set up Tracker for previews tracker.example · Open Settings",
  });
  expect(setups).toHaveLength(2);
  expect(Card).not.toHaveBeenCalled();
  expect(state.subscribe).toHaveBeenCalledTimes(1);
  const [firstSetup] = setups;
  if (!firstSetup) throw new Error("missing setup button");
  fireEvent.click(firstSetup);
  expect(onOpenSettings).toHaveBeenCalledWith("tracker/setup");
  expect(onOpenLink).not.toHaveBeenCalled();
});

it("swaps every card from a renderer once it reports ready, and draws none while checking", () => {
  const state = provider("checking");
  render(
    <LinkPreviews
      links={["https://tracker.example/1", "https://tracker.example/2"].map(
        (url) => ({ url }),
      )}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, card("tracker")),
          state,
        ),
      ])}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  act(() => state.set("needs-setup"));
  expect(
    screen.getAllByRole("button", { name: /^Set up Tracker/ }),
  ).toHaveLength(2);
  act(() => state.set("ready"));
  expect(screen.queryAllByRole("button", { name: /^Set up/ })).toHaveLength(0);
  expect(screen.getByText("tracker https://tracker.example/1")).toBeTruthy();
  expect(screen.getByText("tracker https://tracker.example/2")).toBeTruthy();
});

it("draws no setup card where the host cannot open Settings", () => {
  const state = provider("needs-setup");
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, card("tracker")),
          state,
        ),
      ])}
      onOpenLink={() => true}
    />,
  );
  expect(screen.queryAllByRole("button")).toHaveLength(0);
});

it("ignores a retired registration's updates and stops listening when its cards unmount", () => {
  const state = provider("needs-setup");
  const onOpenSettings = vi.fn();
  const live = [
    withStatus(
      entry("tracker", () => true, 0, card("t")),
      state,
    ),
  ];
  const { unmount } = render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader(live)}
      onOpenLink={() => true}
      settings={settingsWith(onOpenSettings)}
    />,
  );
  const setup = screen.getByRole("button", { name: /^Set up Tracker/ });
  live.length = 0;
  fireEvent.click(setup);
  expect(onOpenSettings).not.toHaveBeenCalled();
  const reads = state.status.mock.calls.length;
  act(() => state.set("ready"));
  expect(state.status.mock.calls.length).toBe(reads);
  unmount();
  expect(state.listeners.size).toBe(0);
});

it("treats a status that throws as ready", () => {
  const base = entry("tracker", () => true, 0, card("tracker"));
  const throwing = {
    ...base,
    status: () => {
      throw new Error("broken");
    },
    subscribe: () => () => {},
    settings: "setup",
  } as unknown as Contribution<LinkPreviewRenderer>;
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([throwing])}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  expect(screen.getByText("tracker https://tracker.example/1")).toBeTruthy();
});

it("draws the setup card again after a ready preview failed to render", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const state = provider("ready");
  const Broken = () => {
    throw new Error("broken");
  };
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, Broken),
          state,
        ),
      ])}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  act(() => state.set("needs-setup"));
  expect(
    screen.getAllByRole("button", { name: /^Set up Tracker/ }),
  ).toHaveLength(1);
});

it("mounts no preview on a status read before its subscription", () => {
  const state = provider("ready");
  state.subscribe.mockImplementation((listener: () => void) => {
    state.set("needs-setup");
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  });
  const Card = vi.fn(card("tracker"));
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, Card),
          state,
        ),
      ])}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  expect(Card).not.toHaveBeenCalled();
  expect(
    screen.getAllByRole("button", { name: /^Set up Tracker/ }),
  ).toHaveLength(1);
});

it("does not subscribe to a registration that left before its cards mounted", () => {
  const state = provider("needs-setup");
  const retired = withStatus(
    entry("tracker", () => true, 0, card("t")),
    state,
  );
  const registry: ContributionReader<LinkPreviewRenderer> = {
    snapshot: vi
      .fn<() => readonly Contribution<LinkPreviewRenderer>[]>()
      .mockReturnValueOnce([retired])
      .mockReturnValue([]),
    subscribe: () => () => {},
  };
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={registry}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  expect(state.subscribe).not.toHaveBeenCalled();
});

it("draws previews when a provider's subscribe throws, and tries again on the next mount", () => {
  const state = provider("checking");
  state.subscribe.mockImplementationOnce(() => {
    throw new Error("broken");
  });
  const registry = reader([
    withStatus(
      entry("tracker", () => true, 0, card("tracker")),
      state,
    ),
  ]);
  const view = (
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={registry}
      onOpenLink={() => true}
      settings={settingsWith()}
    />
  );
  const { unmount } = render(view);
  expect(screen.getByText("tracker https://tracker.example/1")).toBeTruthy();
  unmount();
  render(view);
  expect(state.subscribe).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("tracker https://tracker.example/1")).toBeNull();
  act(() => state.set("ready"));
  expect(screen.getByText("tracker https://tracker.example/1")).toBeTruthy();
});

it("offers setup only once the plugin's Settings card is registered", () => {
  const state = provider("needs-setup");
  const settings = settingsWith(() => {}, []);
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, card("t")),
          state,
        ),
      ])}
      onOpenLink={() => true}
      settings={settings}
    />,
  );
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  act(() => settings.add("other/setup"));
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  act(() => settings.add("tracker/setup"));
  expect(
    screen.getAllByRole("button", { name: /^Set up Tracker/ }),
  ).toHaveLength(1);
});

it("keeps keyboard focus in the message when a focused setup card goes away", () => {
  const state = provider("needs-setup");
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, card("tracker")),
          state,
        ),
      ])}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  screen.getByRole("button", { name: /^Set up Tracker/ }).focus();
  act(() => state.set("checking"));
  expect(document.activeElement).toBe(
    screen.getByRole("group", { name: "Link previews" }),
  );
  act(() => state.set("needs-setup"));
  screen.getByRole("button", { name: /^Set up Tracker/ }).focus();
  act(() => state.set("ready"));
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "tracker https://tracker.example/1" }),
  );
});

it("moves focus to another setup card when the focused one's renderer is ready", () => {
  const tracker = provider("needs-setup");
  const other = provider("needs-setup");
  const otherEntry = {
    ...withStatus(
      entry("other", (url) => url.includes("other"), 0, card("other")),
      other,
    ),
    title: "Other",
  } as Contribution<LinkPreviewRenderer>;
  render(
    <LinkPreviews
      links={["https://tracker.example/1", "https://other.example/1"].map(
        (url) => ({ url }),
      )}
      messageId="m"
      registry={reader([
        otherEntry,
        withStatus(
          entry("tracker", (url) => url.includes("tracker"), 1, card("t")),
          tracker,
        ),
      ])}
      onOpenLink={() => true}
      settings={settingsWith(() => {}, ["tracker/setup", "other/setup"])}
    />,
  );
  screen.getByRole("button", { name: /^Set up Tracker/ }).focus();
  act(() => tracker.set("checking"));
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: /^Set up Other/ }),
  );
});

it("focuses the labelled previews group when a ready preview has nothing to focus", () => {
  const state = provider("needs-setup");
  const Plain = ({ url }: LinkPreviewProps) => <p>Preview {url}</p>;
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, Plain),
          state,
        ),
      ])}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  screen.getByRole("button", { name: /^Set up Tracker/ }).focus();
  act(() => state.set("ready"));
  expect(screen.getByText("Preview https://tracker.example/1")).toBeTruthy();
  expect(document.activeElement).toBe(
    screen.getByRole("group", { name: "Link previews" }),
  );
});

it("skips hidden, inert and aria-hidden controls when a focused setup card becomes a ready preview", () => {
  const state = provider("needs-setup");
  const Hidden = ({ url }: LinkPreviewProps) => (
    <div>
      <a href={url} hidden>
        Hidden {url}
      </a>
      <span style={{ display: "none" }}>
        <button type="button">Collapsed</button>
      </span>
      <a href={url} style={{ visibility: "hidden" }}>
        Invisible {url}
      </a>
      <div inert>
        <button type="button">Inert</button>
      </div>
      <div aria-hidden="true">
        <button type="button">Unexposed</button>
      </div>
      <button type="button">Open {url}</button>
    </div>
  );
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, Hidden),
          state,
        ),
      ])}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  screen.getByRole("button", { name: /^Set up Tracker/ }).focus();
  act(() => state.set("ready"));
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Open https://tracker.example/1" }),
  );
});

it("focuses the labelled previews group when a ready preview's only control is hidden", () => {
  const state = provider("needs-setup");
  const Hidden = ({ url }: LinkPreviewProps) => (
    <p>
      Preview {url}
      <a href={url} hidden>
        Hidden
      </a>
    </p>
  );
  render(
    <LinkPreviews
      links={["https://tracker.example/1"].map((url) => ({ url }))}
      messageId="m"
      registry={reader([
        withStatus(
          entry("tracker", () => true, 0, Hidden),
          state,
        ),
      ])}
      onOpenLink={() => true}
      settings={settingsWith()}
    />,
  );
  screen.getByRole("button", { name: /^Set up Tracker/ }).focus();
  act(() => state.set("ready"));
  expect(document.activeElement).toBe(
    screen.getByRole("group", { name: "Link previews" }),
  );
  expect(document.activeElement).not.toBe(document.body);
});

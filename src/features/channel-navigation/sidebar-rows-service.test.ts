import { Context } from "@deepseek-ai/cordis";
import { expect, it } from "vitest";
import type {
  SidebarRowContribution,
  SidebarRows,
} from "./sidebar-rows-service";
import {
  applySidebarRowSortModifiers,
  sidebarRow,
  sidebarRowSortModifiers,
  SidebarRowsService,
} from "./sidebar-rows-service";

it.each(["team", "dm", "solo"] as const)(
  "represents %s without changing channel or unread data",
  (kind) => {
    const channel = {
      id: "chat",
      name: "A chat",
      channelType: kind === "team" ? ("stream" as const) : kind,
      lastActivityAt: 123,
    };
    const unread = {
      target: { kind: "channel" as const, channelId: channel.id },
      observedCount: null,
      attentionCount: null,
      coverage: "unknown" as const,
      freshness: "unknown" as const,
      manual: "none" as const,
    };
    const row = sidebarRow(channel, "workspace", unread, true);
    expect(row).toEqual({
      id: "chat",
      kind,
      label: "A chat",
      sectionKey: "workspace",
      channel,
      unread,
      selected: true,
    });
    expect(row.channel).toBe(channel);
    expect(row.unread).toBe(unread);
  },
);

it("orders active scopes by contribution key and removes registrations on disable and teardown", async () => {
  const root = new Context();
  const active = new Set(["z.plugin", "a.plugin"]);
  const listeners = new Set<() => void>();
  root.provide("pluginStatus", {
    isActive: (id: string) => active.has(id),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const registry = new SidebarRowsService(root);
  const value: SidebarRowContribution = {
    version: 1,
    id: "rows",
    render: (_, Default) => Default,
  };
  const fibers = ["z.plugin", "a.plugin"].map((id) =>
    root
      .extend({ pluginOwner: { id, revision: "one" } })
      .plugin((ctx) => ctx.reflect.get("sidebarRows")?.register(value)),
  );
  try {
    await Promise.all(fibers.map((fiber) => fiber.await()));
    expect(registry.snapshot().map((entry) => entry.key)).toEqual([
      "a.plugin/rows",
      "z.plugin/rows",
    ]);
    expect(registry.snapshot()).toBe(registry.snapshot());
    active.delete("a.plugin");
    for (const listener of listeners) listener();
    expect(registry.snapshot().map((entry) => entry.key)).toEqual([
      "z.plugin/rows",
    ]);
    await fibers[0]?.dispose();
    expect(registry.snapshot()).toEqual([]);
  } finally {
    await root.fiber.dispose();
  }
});

it.each([
  [
    "duplicate mode ids",
    "example.plugin",
    {
      sortModes: [
        { id: "one", label: "One", compare: (): number => 0 },
        { id: "one", label: "Two", compare: (): number => 0 },
      ],
    },
  ],
  [
    "blank label",
    "example.plugin",
    { sortModes: [{ id: "one", label: "  ", compare: (): number => 0 }] },
  ],
  [
    "non-function comparator",
    "example.plugin",
    { sortModes: [{ id: "one", label: "One", compare: null }] },
  ],
  ["non-function renderer", "example.plugin", { render: false }],
  [
    "incompatible owner id",
    "MixedCase",
    { sortModes: [{ id: "one", label: "One", compare: (): number => 0 }] },
  ],
  [
    "duplicate modifier ids",
    "example.plugin",
    {
      sortModifiers: [
        { id: "one", label: "One", compare: (): number => 0 },
        { id: "one", label: "Two", compare: (): number => 0 },
      ],
    },
  ],
  [
    "blank modifier label",
    "example.plugin",
    { sortModifiers: [{ id: "one", label: "  ", compare: (): number => 0 }] },
  ],
  [
    "non-boolean modifier defaultEnabled",
    "example.plugin",
    {
      sortModifiers: [
        {
          id: "one",
          label: "One",
          defaultEnabled: "yes",
          compare: (): number => 0,
        },
      ],
    },
  ],
  [
    "non-function modifier comparator",
    "example.plugin",
    { sortModifiers: [{ id: "one", label: "One", compare: null }] },
  ],
  [
    "incompatible modifier owner id",
    "MixedCase",
    { sortModifiers: [{ id: "one", label: "One", compare: (): number => 0 }] },
  ],
] as const)(
  "rejects %s without publishing a partial contribution",
  async (_, owner, fields) => {
    const root = new Context();
    root.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    const registry = new SidebarRowsService(root);
    let register = () => {};
    const fiber = root
      .extend({ pluginOwner: { id: owner, revision: "one" } })
      .plugin((ctx) => {
        register = () =>
          ctx.reflect.get("sidebarRows")?.register({
            version: 1,
            id: "rows",
            render: (_, Default) => Default,
            ...fields,
          } as SidebarRowContribution);
      });
    try {
      await fiber.await();
      expect(register).toThrow();
      expect(registry.snapshot()).toEqual([]);
    } finally {
      await root.fiber.dispose();
    }
  },
);

it("exposes sortModifiers and menuGroups capabilities and applies stacked modifiers stably while skipping broken ones", async () => {
  const root = new Context();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const registry = new SidebarRowsService(root);
  expect(registry.sortModifiers).toBe(true);
  expect(registry.menuGroups).toBe(true);
  const fiber = root
    .extend({ pluginOwner: { id: "example.plugin", revision: "one" } })
    .plugin((ctx) => {
      const rows: SidebarRows | undefined = ctx.reflect.get("sidebarRows");
      rows?.register({
        version: 1,
        id: "rows",
        sortModifiers: [
          {
            id: "tier-a",
            label: "Tier A first",
            defaultEnabled: true,
            compare: (a, b) =>
              Number(a.label.startsWith("muted:")) -
              Number(b.label.startsWith("muted:")),
          },
          {
            id: "broken",
            label: "Broken",
            compare: () => Number.NaN,
          },
          {
            id: "tier-b",
            label: "Tier B first",
            compare: (a, b) =>
              Number(!a.label.includes("vip")) -
              Number(!b.label.includes("vip")),
          },
        ],
      });
    });
  try {
    await fiber.await();
    const modifiers = sidebarRowSortModifiers(registry.snapshot());
    expect(modifiers.map((m) => [m.id, m.defaultEnabled])).toEqual([
      ["plugin:example.plugin/rows/tier-a", true],
      ["plugin:example.plugin/rows/broken", false],
      ["plugin:example.plugin/rows/tier-b", false],
    ]);
    const unread = {
      target: { kind: "channel" as const, channelId: "c" },
      observedCount: null,
      attentionCount: null,
      coverage: "unknown" as const,
      freshness: "unknown" as const,
      manual: "none" as const,
    };
    const row = (id: string, label: string) =>
      sidebarRow(
        { id, name: label, channelType: "stream" },
        "channels",
        unread,
        false,
      );
    // Start in A-Z order; top-listed modifier (tier-a) takes outer precedence
    // over tier-b, while broken modifier is skipped and primary ties hold.
    const rows = [
      row("1", "alpha"),
      row("2", "beta vip"),
      row("3", "muted: gamma"),
      row("4", "muted: delta vip"),
      row("5", "zeta"),
    ];
    const sorted = applySidebarRowSortModifiers(rows, modifiers, (r) => r);
    expect(sorted.map((r) => r.id)).toEqual(["2", "1", "5", "4", "3"]);
  } finally {
    await root.fiber.dispose();
  }
});

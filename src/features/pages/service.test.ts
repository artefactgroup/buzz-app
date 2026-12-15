import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { PagesService } from "./service";

it("validates the primary flag and exposes it on registered pages", async () => {
  const root = new Context();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const pages = new PagesService(root);
  const scope = root.extend({
    pluginOwner: { id: "example", revision: "one" },
  });
  const fiber = scope.plugin((ctx) => {
    const base = { id: "main", title: "Main", component: () => null };
    for (const primary of [null, "yes", 1, {}])
      expect(() => ctx.pages.register({ ...base, primary } as never)).toThrow();
    ctx.pages.register({
      ...base,
      id: "listed",
      primary: true,
      placement: "topbar",
    });
    // Omitting the flag keeps a page registered without a navigation row.
    ctx.pages.register({ ...base, id: "vended" });
  });
  await fiber.await();
  expect(pages.snapshot().map((page) => [page.id, page.primary])).toEqual([
    ["listed", true],
    ["vended", undefined],
  ]);
  await fiber.dispose();
  expect(pages.snapshot()).toEqual([]);
  await root.fiber.dispose();
});

it("accepts the thread-open opt-in only as a boolean beside a message link resolver", async () => {
  const root = new Context();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const pages = new PagesService(root);
  const scope = root.extend({
    pluginOwner: { id: "example", revision: "one" },
  });
  const fiber = scope.plugin((ctx) => {
    const base = { title: "Board", component: () => null };
    const route = { version: 1, validate: () => true };
    const resolveMessageLink = () => "board";
    for (const offerThreadOpens of [1, "yes", null])
      expect(() =>
        ctx.pages.register({
          ...base,
          id: "invalid",
          route: { ...route, resolveMessageLink, offerThreadOpens },
        } as never),
      ).toThrow("Invalid page route contract");
    expect(() =>
      ctx.pages.register({
        ...base,
        id: "unresolved",
        route: { ...route, offerThreadOpens: true },
      }),
    ).toThrow("Invalid page route contract");
    ctx.pages.register({
      ...base,
      id: "threads",
      route: { ...route, resolveMessageLink, offerThreadOpens: true },
    });
    ctx.pages.register({
      ...base,
      id: "links",
      route: { ...route, resolveMessageLink, offerThreadOpens: false },
    });
  });
  await fiber.await();
  expect(
    pages.snapshot().map((page) => [page.id, page.route?.offerThreadOpens]),
  ).toEqual([
    ["threads", true],
    ["links", false],
  ]);
  await root.fiber.dispose();
});

describe("page decoration validation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function registerMain(fields: object) {
    const root = new Context();
    root.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    const pages = new PagesService(root);
    const scope = root.extend({
      pluginOwner: { id: "example", revision: "one" },
    });
    const fiber = scope.plugin((ctx) => {
      ctx.pages.register({
        id: "main",
        title: "Main",
        component: () => null,
        ...fields,
      } as never);
    });
    // A bad icon must not fail plugin activation.
    await expect(fiber.await().then(() => "activated")).resolves.toBe(
      "activated",
    );
    const snapshot = pages.snapshot();
    await root.fiber.dispose();
    return snapshot;
  }

  it.each([undefined, "sidebar", "dock", "topbar", "toolbar"])(
    "preserves placement %j without changing the primary opt-in",
    async (placement) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      for (const primary of [undefined, false, true]) {
        const [page] = await registerMain({ placement, primary });
        expect(page?.placement).toBe(placement);
        expect(page?.primary).toBe(primary);
      }
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([null, "unknown", "TOPBAR", 1, {}])(
    "drops placement %j without failing activation or losing other metadata",
    async (placement) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const icon = "data:image/png,x";
      const [page] = await registerMain({ placement, primary: true, icon });
      expect(page).toMatchObject({ key: "example/main", primary: true, icon });
      expect(page).not.toHaveProperty("placement");
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Ignoring page placement for example/main: expected sidebar or dock",
      );
    },
  );

  it.each([
    "data:image/svg+xml,%3Csvg%3E",
    "data:image/png;base64,iVBOR",
    "DATA:IMAGE/PNG;base64,iVBOR",
    "data:image/png,",
  ])("keeps %j on the registered page without a warning", async (icon) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = await registerMain({ icon });
    expect(snapshot.map((page) => page.key)).toEqual(["example/main"]);
    expect(snapshot[0]?.icon).toEqual(icon);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["", "data:image/", null, 1, {}])(
    "drops %j with one warning naming the page and still registers it",
    async (icon) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const snapshot = await registerMain({ icon });
      expect(snapshot.map((page) => page.key)).toEqual(["example/main"]);
      expect(Object.keys(snapshot[0] ?? {})).not.toContain("icon");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("example/main"),
      );
    },
  );

  it.each([
    "data:image/png;base64",
    "https://example.com/a.png",
    "/bestie.png",
    "blob:https://buzz.example/5d1e",
    "javascript:alert(1)",
    " data:image/png,x",
  ])(
    "drops %j with one warning that names the page but not the value",
    async (icon) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const snapshot = await registerMain({ icon });
      expect(snapshot.map((page) => page.key)).toEqual(["example/main"]);
      expect(Object.keys(snapshot[0] ?? {})).not.toContain("icon");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("example/main"),
      );
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(icon));
    },
  );

  it("an absent icon registers the page without an icon key or a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = await registerMain({});
    expect(snapshot.map((page) => page.key)).toEqual(["example/main"]);
    expect(Object.keys(snapshot[0] ?? {})).not.toContain("icon");
    expect(warn).not.toHaveBeenCalled();
  });

  it("requires a callable page sidebar and disposes its scoped contribution", async () => {
    const root = new Context();
    root.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    const pages = new PagesService(root);
    const scope = root.extend({
      pluginOwner: { id: "example", revision: "one" },
    });
    const sidebar = () => null;
    const fiber = scope.plugin((ctx) => {
      expect(() =>
        ctx.pages.register({
          id: "invalid",
          title: "Invalid",
          component: () => null,
          sidebar: "not a component",
        } as never),
      ).toThrow("A page needs an id, a title, and a React component function");
      ctx.pages.register({
        id: "main",
        title: "Main",
        component: () => null,
        sidebar,
      });
    });
    await fiber.await();
    expect(typeof pages.snapshot()[0]?.sidebar).toBe("function");
    await fiber.dispose();
    expect(pages.snapshot()).toEqual([]);
    await root.fiber.dispose();
  });

  it("requires a callable page preview", async () => {
    const root = new Context();
    root.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    const pages = new PagesService(root);
    const scope = root.extend({
      pluginOwner: { id: "example", revision: "one" },
    });
    const fiber = scope.plugin((ctx) => {
      const base = { id: "main", title: "Main", component: () => null };
      for (const preview of [null, "card", {}])
        expect(() => ctx.pages.register({ ...base, preview } as never)).toThrow(
          "A page needs an id, a title, and a React component function",
        );
      ctx.pages.register({ ...base, primary: true, preview: () => null });
    });
    await fiber.await();
    expect(typeof pages.snapshot()[0]?.preview).toBe("function");
    await root.fiber.dispose();
  });
});

it("validates search supplements and removes them with their plugin", async () => {
  const root = new Context();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const pages = new PagesService(root);
  const scope = root.extend({
    pluginOwner: { id: "example", revision: "one" },
  });
  const search = () => ({ items: [] });
  const fiber = scope.plugin((ctx) => {
    const base = { id: "tasks", title: "Tasks", search };
    for (const invalid of [
      { ...base, id: "Bad id" },
      { ...base, title: " " },
      { ...base, search: "search" },
      { ...base, subscribe: {} },
    ])
      expect(() =>
        ctx.pages.registerSearchSupplement?.(invalid as never),
      ).toThrow();
    ctx.pages.registerSearchSupplement?.({ ...base, title: " Tasks " });
  });
  await fiber.await();
  expect(
    pages.searchSupplements
      .snapshot()
      .map(({ key, title, pluginId }) => [key, title, pluginId]),
  ).toEqual([["example/tasks", "Tasks", "example"]]);
  await fiber.dispose();
  expect(pages.searchSupplements.snapshot()).toEqual([]);
  await root.fiber.dispose();
});

import { test, expect } from "./fixture.mjs";
import { newChat, openPage } from "./navigation.mjs";

const alpha = "33333333-3333-4333-8333-333333333333";
const beta = "44444444-4444-4444-8444-444444444444";
test.use({
  pluginFixtures: true,
  productionBroker: true,
  channelIds: [alpha, beta],
  channelNames: { [alpha]: "Alpha", [beta]: "Beta" },
  soloChannels: [alpha, beta],
  ownSoloChannels: [alpha, beta],
  historyCounts: { [alpha]: 1, [beta]: 1 },
});

async function createWorkspace(page, id, name) {
  await page
    .locator(`[data-solo-destination-id="${id}"]`)
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…", exact: true }).hover();
  await page
    .getByRole("menuitem", { name: "Create new…", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(page.locator('[role="menu"]')).toHaveCount(0);
  const field = dialog.getByRole("textbox", { name: "Name", exact: true });
  await expect(field).toBeFocused();
  await field.fill(name);
  await dialog.getByRole("button", { name: "Create and move" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(
    page.getByText("Saving workspace…", { exact: true }),
  ).toHaveCount(0);
}

async function pull(page, from, to) {
  // Keep the header clear of the sidebar's floating New button.
  await from.evaluate((node) => node.scrollIntoView({ block: "center" }));
  const start = await from.boundingBox();
  const end = await to.boundingBox();
  if (!start || !end) throw new Error("Missing workspace header");
  await page.mouse.move(start.x + 12, start.y + start.height / 2);
  await page.mouse.down();
  // The target header's middle is the tie between its two sides: aim at the
  // half facing the way the card moves.
  const toward = end.y < start.y ? 0.25 : 0.75;
  await page.mouse.move(end.x + 12, end.y + end.height * toward, {
    steps: 8,
  });
}

function moveOrder(order, active, target, edge) {
  const activeIndex = order.indexOf(active);
  const targetIndex = order.indexOf(target);
  if (activeIndex < 0 || targetIndex < 0 || active === target)
    throw new Error(`Cannot calculate section move: ${active} -> ${target}`);
  const next = order.filter((_, index) => index !== activeIndex);
  next.splice(next.indexOf(target) + (edge === "after" ? 1 : 0), 0, active);
  return next;
}

async function sectionOrder(sidebar) {
  return sidebar
    .locator("[data-sidebar-section]")
    .evaluateAll((sections) =>
      sections.map((section) => section.getAttribute("data-sidebar-section")),
    );
}

// Pointer activation, collision geometry, click suppression and the signed
// broker/readback/reload boundary require the real app in a browser. Failure
// and stale-head matrices remain in the preference/component tests.
test("ordinary and composed workspace headers reorder, cancel and restore", async ({
  page,
  app,
}) => {
  const published = async (count) => {
    await expect
      .poll(() => app.report.sidebarPublications?.length ?? 0)
      .toBe(count);
  };
  await page.goto(app.origin);
  await newChat(page);
  await createWorkspace(page, alpha, "Work");
  await published(1);
  await createWorkspace(page, beta, "Home");
  await published(2);
  // Reuse the saved workspaces while exercising both host header shapes.
  for (const [phase, composed] of [false, true].entries()) {
    const baseline = 2 + phase * 2;
    if (composed) {
      await page.goto(
        `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets`,
      );
      await newChat(page);
    }
    const sidebar = page.getByRole("navigation", {
      name: "Subscribed channels",
    });
    const sidebarPanel = page.getByRole("complementary", {
      name: "Sidebar",
      exact: true,
    });
    const heading = (name) =>
      composed
        ? sidebar.getByRole("button", { name, exact: true })
        : sidebar.locator(`summary[aria-label="${name}"]`);
    const frame = (name) =>
      heading(name).locator(
        composed
          ? "xpath=ancestor::*[@data-project][1]"
          : "xpath=ancestor::*[@data-sidebar-section][1]",
      );
    const work = frame("Work");
    const home = frame("Home");
    const order = () =>
      sidebar
        .locator(
          '[data-sidebar-section^="group:"] summary, [data-solo-workspace-id]',
        )
        .evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
    await expect.poll(order).toEqual(["Work", "Home"]);
    const disclosure = composed
      ? home.getByRole("button", { name: /docs and chats in Home/ })
      : heading("Home");
    const isOpen = () =>
      composed
        ? disclosure
            .getAttribute("aria-expanded")
            .then((value) => value === "true")
        : disclosure
            .locator("..")
            .getAttribute("open")
            .then((value) => value !== null);
    if (!(await isOpen())) await disclosure.click();
    await disclosure.click();
    const expanded = () =>
      composed
        ? home.getByRole("button", { name: "Show docs and chats in Home" })
        : heading("Home");
    const expectClosed = async () => {
      if (composed)
        await expect(expanded()).toHaveAttribute("aria-expanded", "false");
      else await expect(expanded().locator("..")).not.toHaveAttribute("open");
    };
    await expectClosed();
    if (composed) {
      await heading("Work").click();
      await expect(heading("Work")).toHaveAttribute("aria-current", "page");
      await expect(heading("Home")).not.toHaveAttribute("aria-current");
    }

    await pull(page, heading("Home"), heading("Work"));
    await expect(home).toHaveAttribute("data-section-dragging");
    await expect(work).toHaveAttribute("data-drop-edge", "before");
    await expect(work).not.toHaveAttribute("data-drop-target");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(
      sidebar.locator("[data-drop-edge], [data-section-dragging]"),
    ).toHaveCount(0);
    await expect.poll(order).toEqual(["Work", "Home"]);
    expect(app.report.sidebarPublications).toHaveLength(baseline);

    // Dropping outside the navigation must leave the workspace order intact.
    await pull(page, heading("Home"), page.getByRole("main"));
    await expect(home).toHaveAttribute("data-section-dragging");
    await expect(
      sidebar.locator("[data-drop-edge], [data-drop-target]"),
    ).toHaveCount(0);
    await page.mouse.up();
    await expect(sidebar.locator("[data-section-dragging]")).toHaveCount(0);
    await expect.poll(order).toEqual(["Work", "Home"]);
    expect(app.report.sidebarPublications).toHaveLength(baseline);

    await pull(page, heading("Home"), heading("Work"));
    await expect(work).toHaveAttribute("data-drop-edge", "before");
    await page.mouse.up();
    await expect.poll(order).toEqual(["Home", "Work"]);
    await published(baseline + 1);
    await expectClosed();
    // Suppress a late pointer click after the drop without disabling keyboard
    // activation or the next deliberate pointer action.
    await heading("Home").dispatchEvent("click", { detail: 1 });
    await expectClosed();
    if (composed) {
      await expect(heading("Work")).toHaveAttribute("aria-current", "page");
      await expect(heading("Home")).not.toHaveAttribute("aria-current");
      await heading("Home").press("Enter");
      await expect(heading("Home")).toHaveAttribute("aria-current", "page");
      await heading("Work").click();
      await expect(heading("Work")).toHaveAttribute("aria-current", "page");
    }

    await page.reload();
    // The restored headings can appear while sidebar actions are still settling.
    await expect(sidebarPanel).not.toHaveAttribute("aria-busy", "true");
    await expect.poll(order).toEqual(["Home", "Work"]);
    await expectClosed();
    await expect(
      work.locator(`[data-solo-destination-id="${alpha}"]`),
    ).toBeVisible();
    await expect(sidebar.getByRole("alert")).toHaveCount(0);
    // The reloaded New chat composer claims focus late; let it settle so it
    // can't take focus back from the header's actions button before Enter.
    await expect(
      page.getByRole("textbox", { name: "Message your agents" }),
    ).toBeFocused();

    await sidebar
      .getByRole("button", {
        name: composed ? "Actions for Home" : "More actions for Home",
        exact: true,
      })
      .focus();
    await page.keyboard.press("Enter");
    await page
      .getByRole("menuitem", { name: "Move down", exact: true })
      .focus();
    await page.keyboard.press("Enter");
    await expect.poll(order).toEqual(["Work", "Home"]);
    await published(baseline + 2);
    await expectClosed();
  }
});

test("independent Solo sections drag among native cards and keep their local order", async ({
  page,
  app,
}) => {
  await page.goto(`${app.origin}/?solo-region-fixture&independent-workspaces`);
  await openPage(page, "Messages");
  await page.evaluate(() => window.fixtureSoloRegion.createWorkspace());
  const sidebar = page.getByRole("navigation", {
    name: "Subscribed channels",
  });
  const itemKey = "solo-region:fixture.solo-region/work";
  const items = sidebar.locator(`[data-sidebar-section="${itemKey}"]`);
  const itemsHeading = items.locator('summary[aria-label="Items"]');
  const favorites = sidebar.locator('[data-sidebar-section="starred"]');
  const favoritesHeading = favorites.locator('summary[aria-label="Favorites"]');
  const solo = sidebar.locator('[data-sidebar-section="solo"]');
  const soloHeading = solo.locator('summary[aria-label="Solo"]');
  const publications = app.report.sidebarPublications?.length ?? 0;
  const order = () => sectionOrder(sidebar);

  await expect(items).toHaveCount(1);
  await expect(
    items.locator('[data-solo-workspace="fixture-workspace"]'),
  ).toBeVisible();
  await expect(
    solo.getByRole("button", { name: "Alpha", exact: true }),
  ).toBeVisible();

  const beforeFavorites = await order();
  expect(beforeFavorites.indexOf(itemKey)).toBeGreaterThan(
    beforeFavorites.indexOf("starred"),
  );
  const afterFavoritesMove = moveOrder(
    beforeFavorites,
    itemKey,
    "starred",
    "before",
  );
  await pull(page, itemsHeading, favoritesHeading);
  await expect(items).toHaveAttribute("data-section-dragging");
  await expect(favorites).toHaveAttribute("data-drop-edge", "before");
  await page.mouse.up();
  await expect.poll(order).toEqual(afterFavoritesMove);
  expect(app.report.sidebarPublications?.length ?? 0).toBe(publications);

  await page.reload();
  await expect.poll(order).toEqual(afterFavoritesMove);
  await expect(
    items.locator('[data-solo-workspace="fixture-workspace"]'),
  ).toBeVisible();
  await expect(
    solo.getByRole("button", { name: "Alpha", exact: true }),
  ).toBeVisible();

  const beforeSoloSetup = await order();
  expect(beforeSoloSetup.indexOf(itemKey)).toBeGreaterThan(
    beforeSoloSetup.indexOf("solo"),
  );
  const beforeSoloOrder = moveOrder(beforeSoloSetup, itemKey, "solo", "before");
  await pull(page, itemsHeading, soloHeading);
  await expect(items).toHaveAttribute("data-section-dragging");
  await expect(solo).toHaveAttribute("data-drop-edge", "before");
  await page.mouse.up();
  await expect.poll(order).toEqual(beforeSoloOrder);
  expect(app.report.sidebarPublications?.length ?? 0).toBe(publications);

  await page.reload();
  await expect.poll(order).toEqual(beforeSoloOrder);
  await expect(
    items.locator('[data-solo-workspace="fixture-workspace"]'),
  ).toBeVisible();
  await expect(
    solo.getByRole("button", { name: "Alpha", exact: true }),
  ).toBeVisible();

  const beforeSolo = await order();
  expect(beforeSolo.indexOf(itemKey)).toBeLessThan(beforeSolo.indexOf("solo"));
  const afterSoloMove = moveOrder(beforeSolo, itemKey, "solo", "after");
  expect(afterSoloMove).not.toEqual(beforeSolo);
  await pull(page, itemsHeading, soloHeading);
  await expect(items).toHaveAttribute("data-section-dragging");
  await expect(solo).toHaveAttribute("data-drop-edge", "after");
  await page.mouse.up();
  await expect.poll(order).toEqual(afterSoloMove);
  expect(app.report.sidebarPublications?.length ?? 0).toBe(publications);

  await page.reload();
  await expect.poll(order).toEqual(afterSoloMove);
  await expect(
    items.locator('[data-solo-workspace="fixture-workspace"]'),
  ).toBeVisible();
  await expect(
    solo.getByRole("button", { name: "Alpha", exact: true }),
  ).toBeVisible();
});

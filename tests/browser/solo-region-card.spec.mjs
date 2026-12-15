import { test, expect } from "./fixture.mjs";
import { activate, openPage } from "./navigation.mjs";

const itemChat = "55555555-5555-4555-8555-555555555555";
const ordinaryChat = "66666666-6666-4666-8666-666666666666";

test.use({
  video: "on",
  pluginFixtures: true,
  productionBroker: true,
  channelIds: [itemChat, ordinaryChat],
  channelNames: { [itemChat]: "Tracked item", [ordinaryChat]: "Ordinary chat" },
  soloChannels: [itemChat, ordinaryChat],
  ownSoloChannels: [itemChat, ordinaryChat],
  historyCounts: { [itemChat]: 1, [ordinaryChat]: 1 },
});

test("hosts a Solo region in one movable sidebar card with native workspace selection and reveal", async ({
  page,
  app,
}) => {
  await page.goto(
    `${app.origin}/?solo-region-fixture&independent-workspaces&solo-region-card`,
  );
  await openPage(page, "Messages");

  const card = page.locator(
    '[data-sidebar-section="plugin:fixture.solo-region/work"]',
  );
  await expect(card).toBeVisible();
  await expect(
    page.locator('[data-sidebar-section^="solo-region:"]'),
  ).toHaveCount(0);

  // Move the card one slot and verify the actual swap before checking persistence.
  const sectionOrder = () =>
    page
      .locator("[data-sidebar-section]")
      .evaluateAll((nodes) => nodes.map((node) => node.dataset.sidebarSection));
  const beforeMove = await sectionOrder();
  const cardIndexBefore = beforeMove.indexOf("plugin:fixture.solo-region/work");
  expect(cardIndexBefore).toBeGreaterThan(0);
  const expectedOrder = [...beforeMove];
  [expectedOrder[cardIndexBefore - 1], expectedOrder[cardIndexBefore]] = [
    expectedOrder[cardIndexBefore],
    expectedOrder[cardIndexBefore - 1],
  ];
  await card.locator("summary").hover();
  await card.getByRole("button", { name: "More actions for Items" }).click();
  await page.getByRole("menuitem", { name: "Move up" }).click();
  await expect.poll(sectionOrder).toEqual(expectedOrder);

  await page.reload();
  await openPage(page, "Messages");
  await expect(card).toBeVisible();
  await expect.poll(sectionOrder).toEqual(expectedOrder);

  // Classify a Solo chat into the region and verify it renders inside the card, not ordinary Solo.
  await page.evaluate((id) => window.fixtureSoloRegion?.classify(id), itemChat);
  await expect(page.locator(`[data-channel-id="${itemChat}"]`)).toHaveCount(0);
  const itemRow = card.locator(`[data-solo-destination-id="${itemChat}"]`);
  await expect(itemRow).toBeVisible();
  await activate(itemRow);
  await expect(itemRow).toHaveAttribute("aria-current", "page");

  // Create a workspace via the global New menu and verify openWorkspace selects it in the card.
  await page.getByRole("button", { name: "New options", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "New workspace", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("Roadmap");
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).not.toBeVisible();

  const workspaceRow = card.locator("[data-solo-workspace-id]", {
    hasText: "Roadmap",
  });
  await expect(workspaceRow).toBeVisible();
  await expect(workspaceRow).toHaveAttribute("data-selected", "true");

  // The Solo heading's reveal button targets the card-hosted region (including when collapsed).
  const inItems = page.getByRole("button", { name: "In Items", exact: true });
  await expect(inItems).toBeVisible();
  await card.locator("summary").click();
  await expect(itemRow).toBeHidden();
  await inItems.click();
  await expect(card.locator("summary")).toBeFocused();
  await card.locator("summary").click();
  await expect(itemRow).toBeVisible();
  await inItems.click();
  await expect(card.locator('[aria-current="page"]').first()).toBeFocused();
});

const secondItemChat = "77777777-7777-4777-8777-777777777777";

test.describe("conversation stepping across plugin and host rows", () => {
  test.use({
    readState: true,
    threadUnread: true,
    exactMessages: true,
    channelIds: ["alpha", itemChat, secondItemChat],
    channelNames: {
      alpha: "Alpha",
      [itemChat]: "First item",
      [secondItemChat]: "Second item",
    },
    soloChannels: [itemChat, secondItemChat],
    ownSoloChannels: [itemChat, secondItemChat],
    historyCounts: { alpha: 80, [itemChat]: 1, [secondItemChat]: 1 },
  });

  test("steps through plugin rows and host rows in visible order without opening Activity", async ({
    page,
    app,
  }) => {
    await page.goto(
      `${app.origin}/?solo-region-fixture&independent-workspaces&solo-region-card`,
    );
    await openPage(page, "Messages");

    const card = page.locator(
      '[data-sidebar-section="plugin:fixture.solo-region/work"]',
    );
    const alphaRow = page.locator('button[data-channel-id="alpha"]');
    await expect(card).toBeVisible();
    await expect(alphaRow).toBeVisible();

    // Classify both items into the plugin card and move the card above Channels.
    await page.evaluate(
      (ids) => {
        for (const id of ids) window.fixtureSoloRegion?.classify(id);
      },
      [itemChat, secondItemChat],
    );
    const firstItem = card.locator(`[data-solo-destination-id="${itemChat}"]`);
    const secondItem = card.locator(
      `[data-solo-destination-id="${secondItemChat}"]`,
    );
    await expect(firstItem).toBeVisible();
    await expect(secondItem).toBeVisible();

    const sectionOrder = () =>
      page
        .locator("[data-sidebar-section]")
        .evaluateAll((nodes) =>
          nodes.map((node) => node.dataset.sidebarSection),
        );
    while (
      (await sectionOrder()).indexOf("plugin:fixture.solo-region/work") >
      (await sectionOrder()).indexOf("channels")
    ) {
      await card.locator("summary").hover();
      await card
        .getByRole("button", { name: "More actions for Items" })
        .click();
      await page.getByRole("menuitem", { name: "Move up" }).click();
    }

    // Confirm Alpha has unread thread activity ready for its Activity popup.
    await alphaRow.focus();
    await alphaRow.press("Enter");
    const popup = page.getByRole("dialog", { name: "Activity in Alpha" });
    await expect(popup).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);

    // Open the first plugin row and focus it, then step down through the sidebar.
    await activate(firstItem);
    await expect(firstItem).toHaveAttribute("aria-current", "page");
    await firstItem.focus();

    await page.keyboard.press("Alt+ArrowDown");
    await expect(secondItem).toHaveAttribute("aria-current", "page");
    await expect(alphaRow).not.toHaveAttribute("aria-current", "page");
    await expect(popup).toHaveCount(0);

    // Next step crosses from the plugin card to Alpha without opening Activity.
    await page.keyboard.press("Alt+ArrowDown");
    await expect(alphaRow).toHaveAttribute("aria-current", "page");
    await expect(popup).toHaveCount(0);

    // Previous steps back into the plugin card in reverse visible order.
    await page.keyboard.press("Alt+ArrowUp");
    await expect(secondItem).toHaveAttribute("aria-current", "page");
    await page.keyboard.press("Alt+ArrowUp");
    await expect(firstItem).toHaveAttribute("aria-current", "page");
  });
});

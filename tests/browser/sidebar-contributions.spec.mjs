import { test as appTest } from "./fixture.mjs";
import { test, expect } from "./playwright-test.mjs";
import {
  clickSidebarHeadingAction,
  closeMenus,
  closeSettings,
  moreActionsButton,
  openMenu,
  openPage,
  openSettings,
  selectSettingsSection,
  settleShellToggle,
} from "./navigation.mjs";
import { setPluginEnabled } from "./plugin-settings.mjs";
import { holdReadingFocus, readJournal } from "./reading.mjs";

appTest.use({ pluginFixtures: true });

test.describe("plugin sidebar contributions", () => {
  appTest(
    "stay inside the unified Messages sidebar",
    async ({ page, app }, testInfo) => {
      const title = "Sidebar section fixture";
      const section = page.locator(
        '[data-sidebar-section="plugin:fixture.sidebar-sections/work"]',
      );
      const toggle = page.locator("[data-shell-sidebar-toggle]");
      const openSidebar = async () => {
        await settleShellToggle(page);
        if ((await toggle.getAttribute("aria-label"))?.startsWith("Show"))
          await toggle.click();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
      };
      await page.goto(app.origin);
      await openPage(page, "Messages");

      for (const [width, mode, fontSize] of [
        [1440, "light", "16px"],
        [1440, "dark", "20px"],
        [390, "light", "20px"],
        [390, "dark", "16px"],
      ]) {
        await page.setViewportSize({ width, height: 850 });
        await page.evaluate(
          ({ mode, fontSize }) => {
            document.documentElement.setAttribute("data-color-mode", mode);
            document.documentElement.style.fontSize = fontSize;
          },
          { mode, fontSize },
        );
        await openSidebar();
        await expect(
          page.locator('[data-sidebar-section="solo"]'),
        ).toBeVisible();

        await openSettings(page);
        await selectSettingsSection(page, "Manage plugins");
        await setPluginEnabled(page, title, false);
        await closeSettings(page);
        await openSidebar();
        await expect(section).toHaveCount(0);
        await page.screenshot({
          path: testInfo.outputPath(
            `sidebar-contribution-before-${width}-${mode}-${fontSize}-${testInfo.project.name}.png`,
          ),
        });

        await openSettings(page);
        await selectSettingsSection(page, "Manage plugins");
        await setPluginEnabled(page, title, true);
        await closeSettings(page);
        await openSidebar();
        await expect(section).toBeVisible();
        await expect(
          section.getByRole("button", { name: "Queue" }),
        ).toBeVisible();
        if (width === 390) {
          const label = section
            .getByRole("button", { name: "Queue" })
            .locator(".navigation-item-label");
          await expect
            .poll(() =>
              label.evaluate(
                (element) => element.scrollWidth <= element.clientWidth,
              ),
            )
            .toBe(true);
        }
        const sectionHeader = section.locator("summary");
        await sectionHeader.focus();
        await page.keyboard.press("Space");
        await expect(
          section.getByRole("button", { name: "Queue" }),
        ).toBeHidden();
        await page.keyboard.press("Space");
        await expect(
          section.getByRole("button", { name: "Queue" }),
        ).toBeVisible();
        await sectionHeader.evaluate((element) => element.blur());
        await sectionHeader.click();
        await expect(
          section.getByRole("button", { name: "Queue" }),
        ).toBeHidden();
        await sectionHeader.click();
        await expect(
          section.getByRole("button", { name: "Queue" }),
        ).toBeVisible();
        const sidebar = page.getByRole("complementary", {
          name: "Sidebar",
          exact: true,
        });
        await expect(
          sidebar.locator('[data-sidebar-section="solo"]'),
        ).toBeVisible();
        await expect(
          sidebar.locator('[data-sidebar-section="channels"]'),
        ).toBeVisible();
        await expect(
          page.locator('button[data-channel-id="alpha"]'),
        ).toBeVisible();

        const geometry = await sidebar.evaluate((panel) => {
          const shell = panel.closest(".shell-sidebar");
          const group = panel.querySelector(
            '[data-sidebar-section="plugin:fixture.sidebar-sections/work"]',
          );
          if (
            !(shell instanceof HTMLElement) ||
            !(group instanceof HTMLElement)
          )
            throw new Error("Sidebar contribution geometry is unavailable");
          const shellBox = shell.getBoundingClientRect();
          const groupBox = group.getBoundingClientRect();
          return {
            noHorizontalOverflow: shell.scrollWidth <= shell.clientWidth,
            contained:
              groupBox.left >= shellBox.left &&
              groupBox.right <= shellBox.right,
          };
        });
        expect(geometry).toEqual({
          noHorizontalOverflow: true,
          contained: true,
        });
        await page.screenshot({
          path: testInfo.outputPath(
            `sidebar-contribution-after-${width}-${mode}-${fontSize}-${testInfo.project.name}.png`,
          ),
        });
      }
    },
  );

  appTest(
    "shows a drag preview for contributed sections",
    async ({ page, app }) => {
      await page.goto(app.origin);
      await openPage(page, "Messages");

      const section = page.locator(
        '[data-sidebar-section="plugin:fixture.sidebar-sections/work"]',
      );
      const header = section.locator("summary");
      await expect(section).toBeVisible();
      const bounds = await header.boundingBox();
      if (!bounds)
        throw new Error("Sidebar contribution header is unavailable");

      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 12, y + 12, { steps: 3 });

      await expect(section).toHaveAttribute("data-section-dragging");
      await expect(page.getByText("Workspace", { exact: true })).toHaveCount(2);

      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect(page.locator("[data-section-dragging]")).toHaveCount(0);
    },
  );

  appTest(
    "moves a contributed card among Buzz's own sections",
    async ({ page, app }) => {
      await page.goto(app.origin);
      await openPage(page, "Messages");

      const order = () =>
        page
          .locator("[data-sidebar-cards] [data-sidebar-section]")
          .evaluateAll((sections) =>
            sections
              .filter(
                (section) =>
                  !section.parentElement?.closest("[data-sidebar-section]"),
              )
              .map((section) => section.getAttribute("data-sidebar-section")),
          );
      const card = "plugin:fixture.sidebar-sections/work";
      const before = await order();
      // Team takes rows, which can't move in this host: cards still land by it.
      const target = "channels";
      if (before.indexOf(card) < before.indexOf(target))
        throw new Error(`Unexpected starting order: ${before.join(", ")}`);

      const source = page.locator(`[data-sidebar-section="${card}"]`);
      const destination = page.locator(`[data-sidebar-section="${target}"]`);
      const from = await source.locator("summary").boundingBox();
      if (!from) throw new Error("The card header is unavailable");
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + from.width / 2, from.y - 12, {
        steps: 3,
      });
      await expect(source).toHaveAttribute("data-section-dragging");
      // Measure after the drag starts: the sidebar may shift as it begins.
      const to = await destination.locator("summary").boundingBox();
      if (!to) throw new Error("The target header is unavailable");
      // Above the section's header middle lands before it.
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 4, {
        steps: 8,
      });
      await expect(destination).toHaveAttribute("data-drop-edge", "before");
      await page.mouse.up();

      const after = before.filter((key) => key !== card);
      after.splice(after.indexOf(target), 0, card);
      await expect.poll(order).toEqual(after);
      // The move stays local: Buzz's own sections keep their order.
      await page.reload();
      await openPage(page, "Messages");
      await expect.poll(order).toEqual(after);
    },
  );

  appTest(
    "runs a card body's item from its header's More actions menu",
    async ({ page, app }) => {
      await page.addInitScript(() => {
        window.fixtureMenuCard = true;
      });
      await page.goto(app.origin);
      await openPage(page, "Messages");

      const card = page.locator(
        '[data-sidebar-section="plugin:fixture.sidebar-sections/builds"]',
      );
      await expect(card.getByText("Showing: All builds")).toBeVisible();
      await clickSidebarHeadingAction(moreActionsButton(card, "Builds"));
      const menu = openMenu(page, "More actions for Builds");
      await menu.getByRole("menuitem", { name: "Edit filter…" }).click();

      // The menu closes first, so the dialog the item opens keeps focus.
      const dialog = page.getByRole("dialog", { name: "Edit filter" });
      await expect(dialog).toBeVisible();
      await expect
        .poll(() =>
          dialog.evaluate((node) => node.contains(document.activeElement)),
        )
        .toBe(true);
      await dialog.getByRole("button", { name: "Failing only" }).click();
      await expect(dialog).toBeHidden();
      await expect(card.getByText("Showing: Failing only")).toBeVisible();
      await expect(
        card.getByRole("button", { name: /release\/1\.2/ }),
      ).toBeVisible();
      await expect(card.getByRole("button", { name: /^main/ })).toHaveCount(0);

      // By keyboard too, and closing the dialog returns focus to the menu's
      // button.
      const more = moreActionsButton(card, "Builds");
      await more.focus();
      await page.keyboard.press("Enter");
      await expect(
        menu.getByRole("menuitem", { name: "Edit filter…" }),
      ).toBeVisible();
      await page.keyboard.press("End");
      await expect(
        menu.getByRole("menuitem", { name: "Edit filter…" }),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      await expect
        .poll(() =>
          dialog.evaluate((node) => node.contains(document.activeElement)),
        )
        .toBe(true);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(more).toBeFocused();
    },
  );

  appTest(
    "moves a card without a header by its body",
    async ({ page, app }) => {
      await page.addInitScript(() => {
        window.fixtureHeaderlessCard = true;
      });
      await page.goto(app.origin);
      await openPage(page, "Messages");

      const order = () =>
        page
          .locator("[data-sidebar-cards] [data-sidebar-section]")
          .evaluateAll((sections) =>
            sections
              .filter(
                (section) =>
                  !section.parentElement?.closest("[data-sidebar-section]"),
              )
              .map((section) => section.getAttribute("data-sidebar-section")),
          );
      const card = "plugin:fixture.sidebar-sections/agenda";
      const source = page.locator(`[data-sidebar-section="${card}"]`);
      const body = source.getByRole("group", { name: "Agenda" });
      await expect(body).toBeVisible();
      const before = await order();
      const target = "channels";
      if (before.indexOf(card) < before.indexOf(target))
        throw new Error(`Unexpected starting order: ${before.join(", ")}`);
      const destination = page.locator(`[data-sidebar-section="${target}"]`);
      await body.scrollIntoViewIfNeeded();
      await expect(body).toBeInViewport({ ratio: 1 });
      const header = await destination.locator("summary").boundingBox();
      const tall = await body.boundingBox();
      if (!header || !tall) throw new Error("The cards are unavailable");
      // Tall enough that a preview the size of the body would show.
      expect(tall.height).toBeGreaterThan(header.height * 4);

      // Grab its text, well below the body's top edge.
      const grab = await source.getByText("Retro").boundingBox();
      if (!grab) throw new Error("The card's text is unavailable");
      const x = grab.x + grab.width / 2;
      const y = grab.y + grab.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y - 12, { steps: 3 });
      await expect(source).toHaveAttribute("data-section-dragging");
      // The preview is the card's header alone, under the pointer.
      const preview = await page
        .locator("[data-card-drag-preview]")
        .boundingBox();
      if (!preview) throw new Error("The drag preview is unavailable");
      expect(preview.height).toBeLessThan(header.height * 2);
      expect(preview.y).toBeLessThan(y - 12);
      expect(preview.y + preview.height).toBeGreaterThan(y - 12);

      // Measure after the drag starts: the sidebar may shift as it begins.
      const to = await destination.locator("summary").boundingBox();
      if (!to) throw new Error("The target header is unavailable");
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 4, {
        steps: 8,
      });
      await expect(destination).toHaveAttribute("data-drop-edge", "before");
      await page.mouse.up();
      const after = before.filter((key) => key !== card);
      after.splice(after.indexOf(target), 0, card);
      await expect.poll(order).toEqual(after);

      // After the drag, the card's controls and fields take clicks again.
      const prepared = source.getByRole("checkbox", { name: "Prepared" });
      await prepared.click();
      await expect(prepared).toBeChecked();
      const note = source.getByRole("textbox", { name: "Agenda note" });
      await note.click();
      await page.keyboard.type("Bring slides");
      await expect(note).toHaveValue("Bring slides");

      await page.reload();
      await openPage(page, "Messages");
      await expect.poll(order).toEqual(after);
    },
  );

  appTest(
    "renders unpadded headerless and titled cards flush against the card edges",
    async ({ page, app }) => {
      await page.addInitScript(() => {
        window.fixtureUnpaddedCards = true;
      });
      await page.goto(app.origin);
      await openPage(page, "Messages");

      const headerlessCard = page.locator(
        '[data-sidebar-section="plugin:fixture.sidebar-sections/bleed-scene"]',
      );
      const headerlessBody = headerlessCard.locator(
        '[data-bleed-body="headerless"]',
      );
      await headerlessBody.scrollIntoViewIfNeeded();
      await expect(headerlessBody).toBeVisible();
      const headerlessCardBox = await headerlessCard.boundingBox();
      const headerlessBodyBox = await headerlessBody.boundingBox();
      if (!headerlessCardBox || !headerlessBodyBox)
        throw new Error("Headerless unpadded card bounds unavailable");
      expect(Math.abs(headerlessBodyBox.x - headerlessCardBox.x)).toBeLessThan(
        1,
      );
      expect(Math.abs(headerlessBodyBox.y - headerlessCardBox.y)).toBeLessThan(
        1,
      );
      expect(
        Math.abs(
          headerlessBodyBox.x +
            headerlessBodyBox.width -
            (headerlessCardBox.x + headerlessCardBox.width),
        ),
      ).toBeLessThan(1);
      expect(
        Math.abs(
          headerlessBodyBox.y +
            headerlessBodyBox.height -
            (headerlessCardBox.y + headerlessCardBox.height),
        ),
      ).toBeLessThan(1);

      const titledCard = page.locator(
        '[data-sidebar-section="plugin:fixture.sidebar-sections/bleed-titled"]',
      );
      const titledSummary = titledCard.locator("summary");
      const titledBody = titledCard.locator('[data-bleed-body="titled"]');
      await titledBody.scrollIntoViewIfNeeded();
      await expect(titledSummary).toBeVisible();
      await expect(titledBody).toBeVisible();
      const titledCardBox = await titledCard.boundingBox();
      const titledSummaryBox = await titledSummary.boundingBox();
      const titledBodyBox = await titledBody.boundingBox();
      if (!titledCardBox || !titledSummaryBox || !titledBodyBox)
        throw new Error("Titled unpadded card bounds unavailable");
      // Header stays inset from the card's top and side edges.
      expect(titledSummaryBox.x).toBeGreaterThan(titledCardBox.x);
      expect(titledSummaryBox.y).toBeGreaterThan(titledCardBox.y);
      // Body sits below the header and flush with left, right, and bottom edges.
      expect(titledBodyBox.y).toBeGreaterThan(
        titledSummaryBox.y + titledSummaryBox.height,
      );
      expect(Math.abs(titledBodyBox.x - titledCardBox.x)).toBeLessThan(1);
      expect(
        Math.abs(
          titledBodyBox.x +
            titledBodyBox.width -
            (titledCardBox.x + titledCardBox.width),
        ),
      ).toBeLessThan(1);
      expect(
        Math.abs(
          titledBodyBox.y +
            titledBodyBox.height -
            (titledCardBox.y + titledCardBox.height),
        ),
      ).toBeLessThan(1);

      // Collapsing hides the body while keeping the header framed.
      await titledSummary.click();
      await expect(titledBody).toBeHidden();
      const collapsedCardBox = await titledCard.boundingBox();
      const collapsedSummaryBox = await titledSummary.boundingBox();
      if (!collapsedCardBox || !collapsedSummaryBox)
        throw new Error("Collapsed titled card bounds unavailable");
      expect(
        collapsedCardBox.y +
          collapsedCardBox.height -
          (collapsedSummaryBox.y + collapsedSummaryBox.height),
      ).toBeGreaterThan(0);

      // Dragging an unpadded headerless card keeps its preview aligned to the
      // card width rather than overhanging by the host padding on each side.
      await headerlessBody.scrollIntoViewIfNeeded();
      await expect(headerlessBody).toBeInViewport({ ratio: 1 });
      const dragCardBox = await headerlessCard.boundingBox();
      if (!dragCardBox)
        throw new Error("Headerless unpadded card bounds unavailable for drag");
      const grabX = dragCardBox.x + dragCardBox.width / 2;
      const grabY = dragCardBox.y + dragCardBox.height / 2;
      await page.mouse.move(grabX, grabY);
      await page.mouse.down();
      await page.mouse.move(grabX, grabY - 12, { steps: 3 });
      await expect(headerlessCard).toHaveAttribute("data-section-dragging");
      const previewBox = await page
        .locator("[data-card-drag-preview]")
        .boundingBox();
      await page.mouse.up();
      await expect(page.locator("[data-section-dragging]")).toHaveCount(0);
      if (!previewBox) throw new Error("Unpadded drag preview is unavailable");
      expect(Math.abs(previewBox.x - dragCardBox.x)).toBeLessThan(1);
      expect(Math.abs(previewBox.width - dragCardBox.width)).toBeLessThan(1);
    },
  );

  appTest.describe("failed section icon recovery", () => {
    appTest.use({ expectedSidebarIconFailure: true });

    appTest(
      "contains a failed contributed icon while dragging its fallback section",
      async ({ page, app }) => {
        await page.addInitScript(() => {
          window.fixtureSidebarWorkIconThrows = true;
        });
        await page.goto(app.origin);
        await openPage(page, "Messages");

        const sidebar = page.getByRole("complementary", {
          name: "Sidebar",
          exact: true,
        });
        const section = page.locator(
          '[data-sidebar-section="plugin:fixture.sidebar-sections/work"]',
        );
        await expect(section).toContainText("Workspace is unavailable.");
        await expect(
          sidebar.locator('[data-sidebar-section="solo"]'),
        ).toBeVisible();

        const failureCountBeforeDrag = app.report.consoleErrors.filter(
          (message) => message.includes("Fixture sidebar icon failure"),
        ).length;
        const header = section.locator("summary");
        const bounds = await header.boundingBox();
        if (!bounds)
          throw new Error("Failed contribution header is unavailable");

        const x = bounds.x + bounds.width / 2;
        const y = bounds.y + bounds.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 12, y + 12, { steps: 3 });

        await expect(section).toHaveAttribute("data-section-dragging");
        await expect(
          sidebar.locator('[data-sidebar-section="solo"]'),
        ).toBeVisible();
        await expect(
          sidebar.getByText("Conversations couldn’t open."),
        ).toHaveCount(0);
        await expect
          .poll(
            () =>
              app.report.consoleErrors.filter((message) =>
                message.includes("Fixture sidebar icon failure"),
              ).length,
          )
          .toBeGreaterThan(failureCountBeforeDrag);

        await page.keyboard.press("Escape");
        await page.mouse.up();
        await expect(page.locator("[data-section-dragging]")).toHaveCount(0);
      },
    );
  });
});

appTest.describe("workspace composition", () => {
  appTest.use({
    // Keep the fixture's framed Work and Mixed headings in view together.
    // This journey tests cross-frame collision independently of auto-scroll.
    viewport: { width: 1440, height: 1300 },
    productionBroker: true,
    channelIds: ["alpha", "beta", "gamma"],
    channelNames: { alpha: "Alpha", beta: "Beta", gamma: "Gamma" },
    soloChannels: ["beta"],
    ownSoloChannels: ["beta"],
    savedSidebar: [{ id: "mixed", name: "Mixed", order: 1 }],
  });

  // Real pointer collision across the contribution portal and the host's
  // sidebar slots. A move can switch the destination's rendering owner.
  appTest(
    "drags between framed and mixed workspaces in the same sidebar",
    async ({ page, app }) => {
      await page.goto(
        `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets`,
      );
      await openPage(page, "Messages");
      const work = page.locator('[data-sidebar-section="group:work"]');
      const mixed = page.locator('[data-sidebar-section="group:mixed"]');
      const beta = page.getByRole("button", { name: "Beta", exact: true });
      const gamma = page.getByRole("button", { name: "Gamma", exact: true });
      await expect(work).toHaveCount(1);
      await expect(work.locator('[data-solo-workspace="work"]')).toContainText(
        "Beta",
      );
      await expect(
        mixed.locator('[data-solo-workspace="mixed"]'),
      ).toBeVisible();

      const sidebar = page.getByRole("complementary", {
        name: "Sidebar",
        exact: true,
      });
      const moveToMixed = async (row, header) => {
        await expect(row).toBeInViewport({ ratio: 1 });
        await expect(header).toBeInViewport({ ratio: 1 });
        const start = await row.boundingBox();
        const panel = await sidebar.boundingBox();
        const target = await header.boundingBox();
        if (!start || !panel || !target)
          throw new Error("Workspace drag source or target is missing");
        const outside = panel.x + panel.width + 16;
        const startY = start.y + start.height / 2;
        await page.mouse.move(start.x + start.width / 2, startY);
        await page.mouse.down();
        // Move vertically outside the sidebar so crossing the workspace
        // creation slot cannot expand it and move Mixed during the drag.
        await page.mouse.move(outside, startY);
        await expect(page.locator("[data-channel-dragging]")).toHaveCount(1);
        const targetY = target.y + target.height / 2;
        await page.mouse.move(outside, targetY);
        await page.mouse.move(target.x + target.width / 2, targetY);
        await expect(mixed).toHaveAttribute("data-drop-target");
        await Promise.all([
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname.endsWith("/sidebar-star") &&
              response.ok(),
          ),
          page.mouse.up(),
        ]);
      };

      await moveToMixed(
        gamma,
        mixed.getByRole("button", { name: "Mixed", exact: true }),
      );
      await expect(mixed.locator('[data-solo-workspace="mixed"]')).toHaveCount(
        0,
      );
      await expect(
        mixed.getByRole("button", { name: "Gamma", exact: true }),
      ).toBeVisible();
      await moveToMixed(beta, mixed.locator("summary"));
      await expect(
        mixed.getByRole("button", { name: "Beta", exact: true }),
      ).toBeVisible();
      await expect(
        work.getByRole("button", { name: "Beta", exact: true }),
      ).toHaveCount(0);
    },
  );

  appTest.describe(() => {
    appTest.use({ readState: true });

    appTest(
      "a workspace of only Solo chats marks them from its menu",
      async ({ page, app }) => {
        await holdReadingFocus(page);
        await page.goto(
          `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets`,
        );
        await openPage(page, "Messages");
        const work = page.locator('[data-solo-workspace="work"]');
        await expect(work).toContainText("Beta");
        await work.getByRole("button", { name: "Work", exact: true }).focus();
        await page.keyboard.press("Shift+F10");
        await page
          .getByRole("menuitem", { name: "Mark all as read", exact: true })
          .click();
        await expect(page.getByText("Marked all as read.")).toBeVisible();
        // Alpha isn't in the workspace and stays unread.
        await expect
          .poll(async () => {
            const frontiers = (await readJournal(page))?.state.frontiers ?? {};
            return [!!frontiers.beta, !!frontiers.alpha];
          })
          .toEqual([true, false]);
      },
    );
  });
});

appTest.describe("independent workspace controls", () => {
  const ordinary = "61000000-0000-4000-8000-000000000001";
  const owned = "61000000-0000-4000-8000-000000000002";
  appTest.use({
    viewport: { width: 1440, height: 1000 },
    productionBroker: true,
    channelIds: ["alpha", "beta", ordinary, owned],
    channelNames: {
      alpha: "Alpha",
      beta: "Beta",
      [ordinary]: "Ordinary chat",
      [owned]: "Owned item",
    },
    soloChannels: ["beta", ordinary, owned],
    ownSoloChannels: ["beta", ordinary, owned],
    savedSidebar: [{ id: "mixed", name: "Mixed", order: 1 }],
    historyCounts: { alpha: 1, beta: 1, [ordinary]: 1, [owned]: 1 },
  });

  // Real pointer/keyboard disclosure, creation, workspace routing and reload
  // persistence across both sections require the built browser shell.
  appTest(
    "keeps Solo and an independent source separate with native workspace controls and new-workspace routing across reload",
    async ({ page, app }) => {
      await page.goto(
        `${app.origin}/?solo-region-fixture&independent-workspaces`,
      );
      await openPage(page, "Messages");
      const sidebar = page.getByRole("navigation", {
        name: "Subscribed channels",
      });
      const solo = sidebar.locator('[data-sidebar-section="solo"]');
      const items = sidebar.locator(
        '[data-sidebar-section="solo-region:fixture.solo-region/work"]',
      );
      const workGroup = sidebar.locator('[data-sidebar-section="group:work"]');
      const mixedGroup = sidebar.locator(
        '[data-sidebar-section="group:mixed"]',
      );

      // Put Alpha in Mixed so Mixed is a real mixed/Team workspace, and classify
      // Owned item into the independent source.
      await sidebar
        .locator('button[data-channel-id="alpha"]')
        .first()
        .click({ button: "right" });
      await page
        .getByRole("menuitem", { name: "Move to…", exact: true })
        .hover();
      await page
        .getByRole("menuitemradio", { name: "Mixed", exact: true })
        .click();
      await expect(
        mixedGroup.getByRole("button", { name: "Alpha", exact: true }),
      ).toBeVisible();
      await page.evaluate((id) => window.fixtureSoloRegion.classify(id), owned);

      await expect(
        items.getByRole("button", { name: "Owned item", exact: true }),
      ).toBeVisible();
      await expect(
        solo.getByRole("button", { name: "Ordinary chat", exact: true }),
      ).toBeVisible();
      await expect(
        workGroup.getByRole("button", { name: "Beta", exact: true }),
      ).toBeVisible();
      await expect(items.locator('[data-solo-workspace="work"]')).toBeVisible();
      await expect(
        items.locator('[data-solo-workspace="mixed"]'),
      ).toBeVisible();

      const expectUniqueRows = async () => {
        await expect(
          sidebar.locator(`[data-solo-destination-id="${ordinary}"]`),
        ).toHaveCount(1);
        await expect(
          sidebar.locator('[data-solo-destination-id="beta"]'),
        ).toHaveCount(1);
        await expect(
          sidebar.locator(`[data-solo-destination-id="${owned}"]`),
        ).toHaveCount(1);
        await expect(
          items.locator(
            `[data-solo-destination-id="${ordinary}"], [data-solo-destination-id="beta"]`,
          ),
        ).toHaveCount(0);
        await expect(
          solo.locator(`[data-solo-destination-id="${owned}"]`),
        ).toHaveCount(0);
      };
      await expectUniqueRows();

      // Close Items by pointer; Solo navigation and host New chat stay usable.
      const itemsSummary = items.locator("summary");
      const soloSummary = solo.locator("summary");
      await itemsSummary.click();
      await expect(
        items.getByRole("button", { name: "Owned item", exact: true }),
      ).toBeHidden();
      await solo
        .getByRole("button", { name: "Ordinary chat", exact: true })
        .click();
      await expect(
        page.getByRole("region", { name: "Chat Ordinary chat", exact: true }),
      ).toBeVisible();
      const newSoloChat = solo.getByRole("button", {
        name: "New Solo chat",
        exact: true,
      });
      await clickSidebarHeadingAction(newSoloChat);
      await expect(
        page.getByRole("heading", { name: "New chat", exact: true }),
      ).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.fixtureNavigation.snapshot().entry.target.route?.params,
          ),
        )
        .toEqual({ kind: "solo-draft" });

      // Reopen Items and close Solo by keyboard; Items navigation and source New stay usable.
      await itemsSummary.focus();
      await page.keyboard.press("Enter");
      await expect(
        items.getByRole("button", { name: "Owned item", exact: true }),
      ).toBeVisible();
      await soloSummary.focus();
      await page.keyboard.press("Enter");
      await expect(
        solo.getByRole("button", { name: "Ordinary chat", exact: true }),
      ).toBeHidden();
      await items
        .getByRole("button", { name: "Owned item", exact: true })
        .click();
      await expect(
        page.getByRole("region", { name: "Chat Owned item", exact: true }),
      ).toBeVisible();
      const newItem = items.getByRole("button", {
        name: "New item",
        exact: true,
      });
      await clickSidebarHeadingAction(newItem);
      await expect(
        page.getByRole("heading", { name: "New chat", exact: true }),
      ).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.fixtureNavigation.snapshot().entry.target.route?.params,
          ),
        )
        .toEqual({
          kind: "solo-draft",
          region: "buzz.region:fixture.solo-region:work",
        });

      // Native workspace disclosure inside Items stays independent of unified Work.
      const itemsWork = items.locator('[data-solo-workspace="work"]');
      await itemsWork
        .getByRole("button", { name: "Hide docs in Work", exact: true })
        .click();
      await expect(
        itemsWork.getByRole("button", { name: "Work item", exact: true }),
      ).toBeHidden();
      await expect(
        workGroup.getByRole("button", { name: "Beta", exact: true }),
      ).toBeVisible();

      // Reopen Solo by pointer.
      await soloSummary.click();
      await expect(
        solo.getByRole("button", { name: "Ordinary chat", exact: true }),
      ).toBeVisible();

      // Create a workspace via New options -> New workspace and verify openWorkspace routing.
      await page
        .getByRole("button", { name: "New options", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "New workspace", exact: true })
        .click();
      const dialog = page.getByRole("dialog", {
        name: "New workspace",
        exact: true,
      });
      await dialog
        .getByRole("textbox", { name: "Name", exact: true })
        .fill("Roadmap");
      await dialog.getByRole("button", { name: "Create", exact: true }).click();
      await expect(dialog).toHaveCount(0);

      const roadmapHeading = items.getByRole("button", {
        name: "Roadmap",
        exact: true,
      });
      await expect(roadmapHeading).toBeVisible();
      await expect(roadmapHeading).toHaveAttribute("aria-current", "page");
      await expect(
        sidebar.locator('[data-sidebar-section^="group:"] summary', {
          hasText: "Roadmap",
        }),
      ).toHaveCount(1);
      await expect(
        items.locator("[data-solo-workspace]", { hasText: "Roadmap" }),
      ).toHaveCount(1);

      // Reload and verify persisted workspace selection, collapse state, uniqueness and reopening.
      await page.reload();
      await expect(
        solo.getByRole("button", { name: "Ordinary chat", exact: true }),
      ).toBeVisible();
      await expect(
        items.getByRole("button", { name: "Owned item", exact: true }),
      ).toBeVisible();
      await expectUniqueRows();

      const reloadedRoadmap = items.getByRole("button", {
        name: "Roadmap",
        exact: true,
      });
      await expect(reloadedRoadmap).toBeVisible();
      await expect(reloadedRoadmap).toHaveAttribute("aria-current", "page");

      // Work stays collapsed inside Items while unified Work stays open; keyboard reopens it.
      const reloadedItemsWork = items.locator('[data-solo-workspace="work"]');
      const showWork = reloadedItemsWork.getByRole("button", {
        name: "Show docs in Work",
        exact: true,
      });
      await expect(showWork).toHaveAttribute("aria-expanded", "false");
      await expect(
        workGroup.getByRole("button", { name: "Beta", exact: true }),
      ).toBeVisible();
      await showWork.focus();
      await page.keyboard.press("Enter");
      await expect(
        reloadedItemsWork.getByRole("button", {
          name: "Work item",
          exact: true,
        }),
      ).toBeVisible();

      // Reopen destinations in both sections and select a workspace after reload.
      await items.getByRole("button", { name: "Mixed", exact: true }).click();
      await expect(
        items.getByRole("button", { name: "Mixed", exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await reloadedRoadmap.focus();
      await page.keyboard.press("Enter");
      await expect(reloadedRoadmap).toHaveAttribute("aria-current", "page");
      const roadmapCard = items.locator("[data-solo-workspace]", {
        hasText: "Roadmap",
      });
      await expect(roadmapCard).toBeVisible();
      const roadmapId = await roadmapCard.getAttribute("data-solo-workspace");
      // Native workspace header menu, Workspace settings, and the create action work in both dark and light modes.
      for (const theme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-color-mode",
          theme,
        );
        await reloadedRoadmap.hover();
        await roadmapCard
          .getByRole("button", { name: "Actions for Roadmap", exact: true })
          .click();
        await page
          .getByRole("menuitem", { name: "Workspace settings", exact: true })
          .click();
        const settings = page.getByRole("dialog", {
          name: "Workspace settings",
          exact: true,
        });
        await expect(settings).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(settings).toHaveCount(0);
        await expect(reloadedRoadmap).toBeFocused();
        await reloadedRoadmap.hover();
        await roadmapCard
          .getByRole("button", { name: "New doc in Roadmap", exact: true })
          .click();
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                window.fixtureNavigation.snapshot().entry.target.route?.params,
            ),
          )
          .toEqual({
            kind: "solo-draft",
            region: "buzz.region:fixture.solo-region:work",
            project: roadmapId,
          });
      }
      await solo
        .getByRole("button", { name: "Ordinary chat", exact: true })
        .click();
      await expect(
        page.getByRole("region", { name: "Chat Ordinary chat", exact: true }),
      ).toBeVisible();
      await items
        .getByRole("button", { name: "Owned item", exact: true })
        .click();
      await expect(
        page.getByRole("region", { name: "Chat Owned item", exact: true }),
      ).toBeVisible();
      await expectUniqueRows();
    },
  );
});

appTest.describe("sidebar refresh", () => {
  const soloChannels = Array.from(
    { length: 16 },
    (_, i) => `60000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
  appTest.use({
    productionBroker: true,
    channelIds: soloChannels,
    soloChannels,
    ownSoloChannels: soloChannels,
    viewport: { width: 1100, height: 375 },
  });

  // A repaint can change visible rows while scrollTop stays the same.
  appTest(
    "keeps visible Solo rows in place when an item moves above them",
    async ({ page, app }) => {
      await page.goto(`${app.origin}/?solo-region-fixture`);
      await openPage(page, "Messages");
      const viewport = page.getByRole("navigation", {
        name: "Subscribed channels",
      });
      const lastSoloRow = viewport.locator(
        `[data-solo-destination-id="${soloChannels.at(-1)}"]`,
      );
      const showMore = viewport.getByRole("button", {
        name: "Show more in Solo",
      });
      // The roster can be ready while the Solo section lists only its first rows.
      await expect(lastSoloRow.or(showMore).first()).toBeVisible();
      if (await showMore.isVisible()) await showMore.click();
      await expect(lastSoloRow).toBeVisible();
      await page.evaluate(async (ids) => {
        for (const id of ids) await window.fixtureSoloRegion.classify(id);
      }, soloChannels);
      const rowSelector =
        '[data-sidebar-section^="solo-region:"] [data-solo-destination-id]';
      const rows = viewport.locator(rowSelector);
      await expect(rows).toHaveCount(soloChannels.length);
      // Finish moving the original Solo rows before measuring the anchor.
      await expect(
        viewport.locator(
          '[data-sidebar-section="solo"] [data-solo-destination-id]',
        ),
      ).toHaveCount(0);
      // A contributed item can have a compact link inside its full-width row.
      await rows.evaluateAll((links) => {
        for (const link of links)
          link.style.clipPath = "inset(0 calc(100% - 72px) 0 0)";
      });
      const anchor = rows.nth(6);
      const anchorId = await anchor.getAttribute("data-solo-destination-id");
      const promotedId = await rows
        .nth(12)
        .getAttribute("data-solo-destination-id");
      const position = (id = anchorId) =>
        rows
          .and(page.locator(`[data-solo-destination-id="${id}"]`))
          .evaluate((row) => {
            const port = row.closest('nav[aria-label="Subscribed channels"]');
            return (
              row.getBoundingClientRect().top - port.getBoundingClientRect().top
            );
          });
      await viewport.evaluate(
        async (port, offset) => {
          port.scrollTop += offset - 12;
          // Let the scroll event record this position before publishing rows.
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        },
        await position(),
      );
      const before = await position();
      expect(before).toBeGreaterThanOrEqual(0);
      expect(before).toBeLessThan(
        await viewport.evaluate((port) => port.clientHeight),
      );

      const order = await rows.evaluateAll((elements) =>
        elements.map((element) => element.dataset.soloDestinationId),
      );
      const index = order.indexOf(anchorId);
      const neighbor = order[index + 1];
      const removed = order[index + 2];
      const neighborBefore = await position(neighbor);
      const afterFirst = await viewport.evaluate(
        (port, { rowSelector, promotedId, removed, anchorId }) =>
          new Promise((resolve) => {
            const observer = new MutationObserver(() => {
              const rows = port.querySelectorAll(rowSelector);
              if (rows[0]?.dataset.soloDestinationId !== promotedId) return;
              observer.disconnect();
              const anchor = [...rows].find(
                (row) => row.dataset.soloDestinationId === anchorId,
              );
              resolve(
                anchor.getBoundingClientRect().top -
                  port.getBoundingClientRect().top,
              );
              // Publish again before the browser dispatches the scroll event
              // for the first correction. Keep the surviving neighbor in place.
              window.fixtureSoloRegion.present([removed], [], anchorId);
            });
            observer.observe(port, { childList: true, subtree: true });
            window.fixtureSoloRegion.present([], [], promotedId);
          }),
        { rowSelector, promotedId, removed, anchorId },
      );
      expect(afterFirst).toBe(before);
      await expect(rows.first()).toHaveAttribute(
        "data-solo-destination-id",
        anchorId,
      );
      await expect(rows).toHaveCount(soloChannels.length - 1);
      await expect.poll(() => position(neighbor)).toBe(neighborBefore);

      const focusOrder = await rows.evaluateAll((elements) =>
        elements.map((element) => element.dataset.soloDestinationId),
      );
      const focusedId = focusOrder[3];
      const next = focusOrder[4];
      await viewport.evaluate(
        async (port, offset) => {
          port.scrollTop += offset;
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        },
        await position(focusOrder[0]),
      );
      const focused = rows.and(
        page.locator(`[data-solo-destination-id="${focusedId}"]`),
      );
      await focused.evaluate((row) => row.focus({ preventScroll: true }));
      await expect(focused).toBeFocused();
      await page.evaluate(
        ({ removed, focusedId, next }) =>
          window.fixtureSoloRegion.present([removed, focusedId], [], next),
        { removed, focusedId, next },
      );
      await expect(rows.first()).toHaveAttribute(
        "data-solo-destination-id",
        next,
      );
      await expect(focused).toHaveCount(0);
      await expect
        .poll(() =>
          viewport.evaluate((port) => {
            const focus = document.activeElement;
            if (
              !port.contains(focus) ||
              !focus.hasAttribute("data-solo-destination-id")
            )
              return false;
            const frame = port.getBoundingClientRect();
            const box = focus.getBoundingClientRect();
            return box.top >= frame.top && box.bottom <= frame.bottom;
          }),
        )
        .toBe(true);
    },
  );
});

appTest.describe("Solo header accessories", () => {
  appTest.use({
    productionBroker: true,
    savedSidebar: [{ id: "other", name: "Other", order: 1 }],
    channelIds: ["alpha", "beta", "gamma"],
    channelNames: { alpha: "Alpha", beta: "Beta", gamma: "Gamma" },
    soloChannels: ["beta"],
    ownSoloChannels: ["beta"],
    historyCounts: { alpha: 0, beta: 0, gamma: 0 },
  });

  const admitChatStarts = async (page) => {
    await page.route("**/api/relay/*/session", async (route) => {
      const response = await route.fetch();
      const session = await response.json();
      await route.fulfill({
        response,
        json: { ...session, writeKinds: [...session.writeKinds, 9007] },
      });
    });
  };

  appTest.describe("Selected row buttons", () => {
    appTest.use({
      channelNames: {
        alpha: "design-review",
        beta: "Beta",
        gamma: "general",
      },
    });

    appTest(
      "show a channel menu panel's button on the selected row, after its controls",
      async ({ page, app }) => {
        await admitChatStarts(page);
        await page.goto(
          `${app.origin}/?solo-region-fixture&team-row-channel-group&team-row-controls&channel-row-button`,
        );
        await openPage(page, "Messages");
        const general = page.getByRole("button", {
          name: "general",
          exact: true,
        });
        const row = general.locator(
          "xpath=ancestor::*[@data-channel-sidebar-row][1]",
        );
        const rowButton = row.getByRole("button", { name: "New sketch" });
        // The row's buttons fade together in their slot.
        const shown = row.locator("[data-row-button-slot]");
        // An unselected row has none.
        await general.hover();
        await expect(rowButton).toHaveCount(0);
        await general.click();
        await page.mouse.move(0, 0);
        await expect(shown).toHaveCSS("opacity", "0");
        // Point at the name: the button holds its place beside it.
        await general.hover({ position: { x: 20, y: 8 } });
        await expect(shown).toHaveCSS("opacity", "1");
        await expect(rowButton).toHaveText("Sketch");
        // It follows the name, inside the row.
        const name = await general.evaluate((button) => {
          const range = document.createRange();
          range.selectNodeContents(
            button.querySelector("[data-row-button-space]").parentElement
              .firstElementChild,
          );
          return range.getBoundingClientRect().right;
        });
        const box = await rowButton.boundingBox();
        const rowBox = await row.boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(name);
        expect(box.x + box.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
        // Tab reaches it from the row, and keyboard focus shows it.
        await page.mouse.move(0, 0);
        await general.focus();
        await page.keyboard.press("Tab");
        await expect(rowButton).toBeFocused();
        await expect(shown).toHaveCSS("opacity", "1");
        await page.keyboard.press("Enter");
        await expect(page.getByText("New sketch for gamma")).toBeVisible();

        // A Team row with controls shows the button right after them, clear
        // of the revealed actions.
        const team = page.locator('[data-team-row-channel-group="alpha"]');
        const review = team.getByRole("button", {
          name: "design-review",
          exact: true,
        });
        await review.click({ position: { x: 40, y: 8 } });
        await review.hover({ position: { x: 40, y: 8 } });
        const control = team.getByRole("button", {
          name: "Open contact: alpha",
        });
        const teamButton = team.getByRole("button", { name: "New sketch" });
        await expect(control).toBeVisible();
        await expect(teamButton).toBeVisible();
        const controlBox = await control.boundingBox();
        const teamButtonBox = await teamButton.boundingBox();
        const controlEnd = controlBox.x + controlBox.width;
        expect(teamButtonBox.x).toBeGreaterThanOrEqual(controlEnd);
        expect(teamButtonBox.x).toBeLessThan(controlEnd + 12);
        const actions = team.getByRole("button", {
          name: "Actions for design-review",
        });
        expect(teamButtonBox.x + teamButtonBox.width).toBeLessThanOrEqual(
          (await actions.boundingBox()).x,
        );
        await teamButton.click();
        await expect(page.getByText("New sketch for alpha")).toBeVisible();
      },
    );

    appTest(
      "leave the button off a row its plugin rules out, keeping the menu item",
      async ({ page, app }) => {
        await admitChatStarts(page);
        await page.goto(
          `${app.origin}/?solo-region-fixture&channel-row-button&row-button-off=gamma`,
        );
        await openPage(page, "Messages");
        const general = page.getByRole("button", {
          name: "general",
          exact: true,
        });
        await general.click();
        await general.hover();
        const row = general.locator(
          "xpath=ancestor::*[@data-channel-sidebar-row][1]",
        );
        await expect(
          row.getByRole("button", { name: "New sketch" }),
        ).toHaveCount(0);
        await page
          .getByRole("button", { name: "Channel actions", exact: true })
          .click();
        await page
          .getByRole("menu", { name: "Channel actions", exact: true })
          .getByRole("menuitem", { name: "New sketch", exact: true })
          .click();
        await expect(page.getByText("New sketch for gamma")).toBeVisible();
      },
    );

    appTest(
      "keep a selected Team row's button while its own actions hold the pointer",
      async ({ page, app }) => {
        await admitChatStarts(page);
        await page.goto(
          `${app.origin}/?solo-region-fixture&team-row-channel-group&channel-row-button`,
        );
        await openPage(page, "Messages");
        const team = page.locator('[data-team-row-channel-group="alpha"]');
        const review = team.getByRole("button", {
          name: "design-review",
          exact: true,
        });
        const rowButton = team.getByRole("button", { name: "New sketch" });
        const createButton = team.getByRole("button", {
          name: "Log call in design-review",
        });
        await review.click({ position: { x: 40, y: 8 } });
        await createButton.hover();
        await expect(team.locator("[data-row-button-slot]")).toHaveCSS(
          "opacity",
          "1",
        );
        expect(
          (await rowButton.boundingBox()).x +
            (await rowButton.boundingBox()).width,
        ).toBeLessThanOrEqual((await createButton.boundingBox()).x);
        await rowButton.click();
        await expect(page.getByText("New sketch for alpha")).toBeVisible();

        // An ineligible channel has no button.
        await page.goto(
          `${app.origin}/?solo-region-fixture&team-row-channel-group&channel-row-button&row-button-ineligible`,
        );
        await openPage(page, "Messages");
        await review.click({ position: { x: 40, y: 8 } });
        await review.hover({ position: { x: 40, y: 8 } });
        await expect(createButton).toHaveCSS("opacity", "1");
        await expect(rowButton).toHaveCount(0);
      },
    );
  });

  appTest.describe("Team channel actions", () => {
    const title = "alpha-channel-planning-and-weekly-status-updates";
    appTest.use({
      channelNames: { alpha: title, beta: "Beta", gamma: "Gamma" },
    });

    appTest(
      "keeps both actions clickable and clear of the title",
      async ({ page, app }) => {
        await admitChatStarts(page);
        await page.goto(
          `${app.origin}/?solo-region-fixture&team-row-channel-group`,
        );
        await openPage(page, "Messages");
        const group = page.locator('[data-team-row-channel-group="alpha"]');
        const actions = group.getByRole("button", {
          name: `Actions for ${title}`,
        });
        const createButton = group.getByRole("button", {
          name: `Log call in ${title}`,
        });
        const draft = group.getByRole("textbox", { name: "Call summary" });
        const channel = group.getByRole("button", { name: title, exact: true });
        await channel.hover();
        await expect(actions).toHaveCSS("opacity", "1");
        await expect(createButton).toHaveCSS("opacity", "1");
        const actionsBox = await actions.boundingBox();
        const createBox = await createButton.boundingBox();
        expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(
          createBox.x,
        );
        await createButton.hover();
        await actions.click();
        const menu = page.getByRole("menu", { name: `Actions for ${title}` });
        await expect(menu).toBeVisible();
        await expect(draft).toHaveCount(0);
        await menu.getByRole("menuitem").first().focus();
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
        await createButton.hover();
        await expect(actions).toHaveCSS("opacity", "1");
        await createButton.click();
        await expect(draft).toBeVisible();
      },
    );

    appTest.describe("with an unread indicator", () => {
      appTest.use({ readState: true });

      appTest(
        "keeps the indicator hidden while the Actions menu holds the pointer",
        async ({ page, app }) => {
          await admitChatStarts(page);
          await page.goto(
            `${app.origin}/?solo-region-fixture&team-row-channel-group`,
          );
          await openPage(page, "Messages");
          const group = page.locator('[data-team-row-channel-group="alpha"]');
          const channel = group.locator('button[data-channel-id="alpha"]');
          const actions = group.getByRole("button", {
            name: `Actions for ${title}`,
          });
          const indicator = channel.getByRole("img", {
            name: /observed unread messages/,
          });
          // The selected row stays quiet: move off it, then let a peer post.
          await page.locator('button[data-channel-id="beta"]').click();
          await expect
            .poll(() => app.relay.hasRoute("primary", "alpha"))
            .toBe(true);
          app.append("primary", "alpha", "A new message", true, false);
          await page.mouse.move(0, 0);
          await expect(indicator).toBeVisible();
          await channel.hover();
          await expect(indicator).toBeHidden();
          await actions.click();
          const menu = page.getByRole("menu", {
            name: `Actions for ${title}`,
          });
          await expect(menu).toBeVisible();
          // Rest in the menu's padding, off the row and off every item.
          const menuBox = await menu.boundingBox();
          await page.mouse.move(menuBox.x + 2, menuBox.y + 2);
          await expect(actions).toHaveCSS("opacity", "1");
          await expect(indicator).toBeHidden();
          await menu.getByRole("menuitem").first().focus();
          await page.keyboard.press("Escape");
          await expect(menu).toBeHidden();
        },
      );
    });

    appTest(
      "shows row controls after the title, in order and clear of the row's actions",
      async ({ page, app }, testInfo) => {
        await admitChatStarts(page);
        const fixture = `${app.origin}/?solo-region-fixture&team-row-channel-group&team-row-controls&team-row-second-control`;
        await page.goto(fixture);
        await openPage(page, "Messages");
        const group = page.locator('[data-team-row-channel-group="alpha"]');
        const first = group.getByRole("button", {
          name: "Open contact: alpha",
        });
        const last = group.getByRole("button", { name: "Open notes: alpha" });
        const channel = group.getByRole("button", { name: title, exact: true });
        const createButton = group.getByRole("button", {
          name: `Log call in ${title}`,
        });
        const actions = group.getByRole("button", {
          name: `Actions for ${title}`,
        });
        // A pointer that lands straight on the last resting control's trailing
        // part, where the hidden create action and revealed actions sit, opens it.
        const pressRestingControl = async () => {
          await page.mouse.move(0, 0);
          await expect(actions).toHaveCSS("opacity", "0");
          const resting = await last.boundingBox();
          await page.mouse.move(
            resting.x + resting.width - 12,
            resting.y + resting.height / 2,
          );
          await expect(actions).toHaveCSS("opacity", "1");
          await page.mouse.down();
          await page.mouse.up();
          await expect(last).toHaveAttribute("aria-current", "page");
        };
        // The name truncates before the controls, which stay on its line.
        const layout = () =>
          group.evaluate((element) => {
            const space = element.querySelector(
              "[data-team-row-control-space]",
            );
            const name = space?.parentElement?.firstElementChild;
            const controls = [
              ...element.querySelectorAll("[data-team-row-control]"),
            ];
            const row = element.querySelector("[data-channel-id]");
            const box = (node) => node?.getBoundingClientRect().toJSON();
            return {
              name: box(name),
              controls: controls.map(box),
              row: box(row),
              truncated: name ? name.scrollWidth > name.clientWidth : false,
            };
          });
        const expectInOrder = ({ name, controls, row }) => {
          expect(controls).toHaveLength(2);
          let edge = name.right;
          for (const control of controls) {
            expect(control.left).toBeGreaterThanOrEqual(edge);
            expect(
              Math.abs(
                control.top + control.height / 2 - (row.top + row.height / 2),
              ),
            ).toBeLessThan(2);
            edge = control.right;
          }
          expect(edge).toBeLessThanOrEqual(row.right);
        };
        const shot = (name) =>
          group.screenshot({
            path: testInfo.outputPath(
              `team-row-controls-${name}-${testInfo.project.name}.png`,
            ),
          });
        // Another channel is open: the row rests unselected.
        await page.getByRole("button", { name: "Gamma", exact: true }).click();
        for (const mode of ["light", "dark"]) {
          await page.evaluate(
            (mode) =>
              document.documentElement.setAttribute("data-color-mode", mode),
            mode,
          );
          await page.mouse.move(0, 0);
          await expect(
            first.getByText("Contact", { exact: true }),
          ).toBeVisible();
          const rest = await layout();
          expect(rest.truncated).toBe(true);
          expectInOrder(rest);
          await shot(`rest-${mode}`);
          // The revealed row actions keep their own place beside the controls.
          await channel.hover({ position: { x: 60, y: 8 } });
          await expect(createButton).toHaveCSS("opacity", "1");
          const hovered = await layout();
          expectInOrder(hovered);
          // Actions leads the revealed pair, so the last control ends before it.
          expect(hovered.controls[1].right).toBeLessThanOrEqual(
            (await actions.boundingBox()).x,
          );
          await shot(`row-hover-${mode}`);
        }
        await pressRestingControl();
        await expect(first).not.toHaveAttribute("aria-current");
        // An open control marks only itself: the unselected row, and so its
        // Actions button, keeps the sidebar's ink.
        const ink = await actions.evaluate((element) => {
          const row = element.closest("[data-channel-sidebar-row]");
          const value = (node) =>
            getComputedStyle(node).getPropertyValue("--text-standard");
          return { row: value(row), around: value(row.parentElement) };
        });
        expect(ink.row).toBe(ink.around);
        await page.mouse.move(0, 0);
        await shot("open-dark");

        // A narrow row keeps an icon and drops its text; a control without an
        // icon keeps its text.
        await page.evaluate(() => {
          document.documentElement.style.fontSize = "20px";
        });
        await expect(first.getByText("Contact", { exact: true })).toBeHidden();
        await expect(last.getByText("Notes", { exact: true })).toBeVisible();
        const narrow = await layout();
        expectInOrder(narrow);
        expect(narrow.controls[0].width).toBeLessThan(
          narrow.controls[0].height * 1.5,
        );
        await shot("narrow-dark");

        // Without a create action, a truncated name still moves the controls clear
        // of the revealed Actions button.
        await page.goto(`${fixture}&team-row-read-only`);
        await openPage(page, "Messages");
        await page.getByRole("button", { name: "Gamma", exact: true }).click();
        await page.mouse.move(0, 0);
        await expect(createButton).toHaveCount(0);
        expect((await layout()).truncated).toBe(true);
        await pressRestingControl();
        await channel.hover({ position: { x: 60, y: 8 } });
        await expect(actions).toHaveCSS("opacity", "1");
        await expect
          .poll(async () => {
            const box = await last.boundingBox();
            return box.x + box.width;
          })
          .toBeLessThanOrEqual((await actions.boundingBox()).x);
      },
    );

    appTest("use the selected row's ink on its fill", async ({ page, app }) => {
      await admitChatStarts(page);
      await page.goto(
        `${app.origin}/?solo-region-fixture&team-row-channel-group`,
      );
      await openPage(page, "Messages");
      const group = page.locator('[data-team-row-channel-group="alpha"]');
      const channel = group.getByRole("button", { name: title, exact: true });
      await channel.click();
      await expect(group.locator("[data-selected]").first()).toBeAttached();
      await channel.hover();
      const colors = await group.evaluate((element) => {
        const color = (selector) => {
          const target = element.querySelector(selector);
          return target ? getComputedStyle(target).color : null;
        };
        return {
          actions: color("[data-channel-row-action]"),
          disclosure: color("[data-solo-disclosure]"),
          createButton: color("[data-solo-channel-create-action]"),
        };
      });
      expect(colors.actions).not.toBeNull();
      expect(colors.disclosure).toBe(colors.actions);
      expect(colors.createButton).toBe(colors.actions);
    });
  });

  appTest.describe("Non-expandable Team rows", () => {
    appTest.use({
      savedSidebar: false,
      channelNames: { alpha: "accounts", beta: "Beta", gamma: "handbook" },
    });

    appTest(
      "keeps the channel icon visible on hover while retaining create and row controls",
      async ({ page, app }, testInfo) => {
        await admitChatStarts(page);
        await page.goto(
          `${app.origin}/?solo-region-fixture&team-row-channel-group&team-row-controls&team-row-non-expandable`,
        );
        await openPage(page, "Messages");

        const expandable = page.locator(
          '[data-team-row-channel-group="alpha"]',
        );
        const nonExpandable = page.locator(
          '[data-team-row-channel-group="gamma"]',
        );
        const accountsRow = expandable.getByRole("button", {
          name: "accounts",
          exact: true,
        });
        const handbookRow = nonExpandable.getByRole("button", {
          name: "handbook",
          exact: true,
        });
        const accountsIcon = expandable.locator("[data-channel-row-icon]");
        const handbookIcon = nonExpandable.locator("[data-channel-row-icon]");
        const accountsDisclosure = expandable.locator("[data-solo-disclosure]");
        const handbookCreate = nonExpandable.getByRole("button", {
          name: "New doc in handbook",
        });
        const handbookOwner = nonExpandable.getByRole("button", {
          name: "Open owner: gamma",
        });
        const handbookActions = nonExpandable.getByRole("button", {
          name: "Actions for handbook",
        });

        // Move selection off the Team rows so both rest unselected.
        await page.getByRole("button", { name: "Beta", exact: true }).click();
        await page.mouse.move(0, 0);

        // Non-expandable row has no disclosure and no body even when expanded={true}.
        await expect(
          nonExpandable.locator("[data-solo-disclosure]"),
        ).toHaveCount(0);
        await expect(
          nonExpandable.getByRole("button", { name: "Linked doc" }),
        ).toHaveCount(0);

        // Hovering the non-expandable row keeps its channel icon visible while
        // revealing + and keeping its row control clickable (both themes).
        const teamCard = page.locator('[data-sidebar-section="channels"]');
        for (const mode of ["light", "dark"]) {
          await page.evaluate(
            (next) =>
              document.documentElement.setAttribute("data-color-mode", next),
            mode,
          );
          await handbookRow.hover({ position: { x: 40, y: 8 } });
          await expect(handbookIcon).toBeVisible();
          await expect(handbookCreate).toBeVisible();
          await expect(handbookOwner).toBeVisible();
          await teamCard.screenshot({
            path: testInfo.outputPath(
              `team-row-non-expandable-hover-${mode}-${testInfo.project.name}.png`,
            ),
          });

          // Hovering the expandable sibling still swaps its icon for the chevron.
          await accountsRow.hover({ position: { x: 40, y: 8 } });
          await expect(accountsIcon).toBeHidden();
          await expect(accountsDisclosure).toBeVisible();
          await teamCard.screenshot({
            path: testInfo.outputPath(
              `team-row-expandable-hover-${mode}-${testInfo.project.name}.png`,
            ),
          });
        }

        // Actions menu and keyboard focus on the non-expandable row also keep its icon visible.
        await handbookRow.hover({ position: { x: 40, y: 8 } });
        await handbookActions.click();
        const menu = page.getByRole("menu", { name: "Actions for handbook" });
        await expect(menu).toBeVisible();
        await expect(handbookIcon).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();

        await handbookRow.focus();
        await expect(handbookIcon).toBeVisible();

        // Create action and row control both work on the non-expandable row.
        await handbookRow.hover({ position: { x: 40, y: 8 } });
        await handbookCreate.click();
        await expect(page.getByLabel("Created docs")).toHaveText("1");
        await handbookOwner.click();
        await expect(handbookOwner).toHaveAttribute("aria-current", "page");

        // Expandable sibling still expands and collapses normally.
        await accountsRow.hover({ position: { x: 40, y: 8 } });
        await accountsDisclosure.click();
        await expect(
          expandable.getByRole("button", { name: "Open case" }),
        ).toBeVisible();
        await accountsDisclosure.click();
        await expect(
          expandable.getByRole("button", { name: "Open case" }),
        ).toBeHidden();
      },
    );
  });

  // Real hit testing catches an accessory covered by the workspace selection
  // target. Text truncation, the trailing swap and focus use browser layout.
  appTest(
    "keeps optional controls usable in collapsed headings",
    async ({ page, app }) => {
      // The layout must fit the create button when the relay admits chat starts.
      await admitChatStarts(page);
      await page.goto(
        `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets&header-accessories`,
      );
      await openPage(page, "Messages");
      const sidebar = page.getByRole("complementary", { name: "Sidebar" });
      const resize = page.getByRole("separator", { name: "Resize sidebar" });
      await resize.dblclick();
      await expect(resize).toHaveAttribute("aria-valuenow", "260");
      for (const [selector, title] of [
        ['[data-solo-workspace="other"]', "Other"],
        ['[data-solo-channel-group="gamma"]', "Gamma"],
      ]) {
        const group = sidebar.locator(selector);
        const heading = group.getByRole("button", { name: title, exact: true });
        const disclosure = group.getByRole("button", {
          name: /\b(items|docs)\b/i,
        });
        await heading.hover();
        expect((await heading.boundingBox())?.x).toBeLessThan(
          (await disclosure.boundingBox())?.x,
        );
        await heading.focus();
        await page.keyboard.press("Tab");
        await expect(disclosure).toBeFocused();
        if (title === "Other") {
          await expect(heading.locator("svg")).toHaveCount(0);
          const actions = group.getByRole("button", {
            name: "Actions for Other",
          });
          const pencil = group.getByRole("button", {
            name: "New doc in Other",
          });
          expect((await actions.boundingBox())?.x).toBeLessThan(
            (await pencil.boundingBox())?.x,
          );
        }
      }
      const headers = [
        {
          group: sidebar.locator('[data-solo-workspace="work"]'),
          title: "Work",
          accessory: "Mark Work workspace",
          activity: "3m",
          item: "Workspace item",
          create: "New doc",
        },
        {
          group: sidebar.locator('[data-solo-channel-group="alpha"]'),
          title: "Alpha",
          accessory: "Mark Alpha channel",
          activity: "1d",
          item: "Channel item",
          create: "Log call",
        },
      ];

      const workspaceDisclosure = headers[0].group.getByRole("button", {
        name: "Hide docs and chats in Work",
      });
      await workspaceDisclosure.click();
      for (const theme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-color-mode",
          theme,
        );
        for (const {
          group,
          title,
          accessory,
          activity,
          item,
          create,
        } of headers) {
          const disclosure = group.getByRole("button", {
            name: /\b(items|docs)\b/i,
          });
          const action = group.getByRole("button", { name: accessory });
          const heading = group.getByRole("button", {
            name: title,
            exact: true,
          });
          const nativeMenu = group.getByRole("button", {
            name: `Actions for ${title}`,
            exact: true,
          });
          const pencil = group.getByRole("button", {
            name: `${create} in ${title}`,
            exact: true,
          });
          const metadata = group.getByText(activity, { exact: true });
          const name = heading.getByText(title, { exact: true });
          const actionPositions = async () =>
            Promise.all(
              [name, action, nativeMenu].map(
                async (button) => (await button.boundingBox())?.x,
              ),
            );
          await expect(disclosure).toHaveAttribute("aria-expanded", "false");
          await expect(group.getByRole("button", { name: item })).toBeHidden();
          await action.scrollIntoViewIfNeeded();
          await page.mouse.move(0, 0);
          await resize.focus();
          await expect(metadata).toBeVisible();
          await expect(nativeMenu.locator("..")).toHaveCSS("opacity", "0");
          const activityBox = await metadata.boundingBox();
          const menuBox = await nativeMenu.boundingBox();
          const pencilBox = await pencil.boundingBox();
          expect(activityBox).not.toBeNull();
          expect(menuBox).not.toBeNull();
          expect(pencilBox).not.toBeNull();
          expect(menuBox.x).toBeLessThan(pencilBox.x);
          expect(pencilBox.x + pencilBox.width).toBeGreaterThanOrEqual(
            activityBox.x + activityBox.width,
          );
          const restingPositions = await actionPositions();
          expect(restingPositions).toEqual([
            expect.any(Number),
            expect.any(Number),
            expect.any(Number),
          ]);
          await expect
            .poll(() =>
              name.evaluate((label) => label.clientWidth >= label.scrollWidth),
            )
            .toBe(true);
          expect((await heading.boundingBox())?.x).toBeLessThan(
            (await disclosure.boundingBox())?.x,
          );
          await heading.hover();
          await expect(nativeMenu.locator("..")).toHaveCSS("opacity", "1");
          await expect(metadata).toBeHidden();
          await page.mouse.move(
            activityBox.x + activityBox.width / 2,
            activityBox.y + activityBox.height / 2,
          );
          await expect(nativeMenu.locator("..")).toHaveCSS("opacity", "1");
          await expect(metadata).toBeHidden();
          await expect(pencil).toBeVisible();
          await expect.poll(actionPositions).toEqual(restingPositions);

          await heading.click();
          await expect(heading).toHaveAttribute("data-selected");
          await page.mouse.move(
            activityBox.x + activityBox.width / 2,
            activityBox.y + activityBox.height / 2,
          );
          await pencil.click();
          await expect(heading).not.toHaveAttribute("data-selected");
          await resize.focus();
          await heading.hover();
          await expect(nativeMenu.locator("..")).toHaveCSS("opacity", "1");

          await page.mouse.move(0, 0);
          await action.focus();
          await page.keyboard.press("Shift+Tab");
          await expect(action).not.toBeFocused();
          await page.keyboard.press("Tab");
          await expect(action).toBeFocused();
          await expect(action).toHaveCSS("outline-style", "solid");
          await expect(metadata).toBeVisible();
          await expect.poll(actionPositions).toEqual(restingPositions);
          await page.keyboard.press("Shift+F10");
          await expect(page.getByRole("menu")).toHaveCount(0);
          await page.keyboard.press("Enter");
          await expect(action).toHaveAttribute("aria-pressed", "true");
          await action.click();
          await expect(action).toHaveAttribute("aria-pressed", "false");
          await expect(disclosure).toHaveAttribute("aria-expanded", "false");
          await expect(heading).not.toHaveAttribute("aria-current");
          await expect(page.getByRole("menu")).toHaveCount(0);
          await disclosure.press("Enter");
          await expect(disclosure).toHaveAttribute("aria-expanded", "true");
          await expect.poll(actionPositions).toEqual(restingPositions);
          await disclosure.press("Enter");
          await expect(disclosure).toHaveAttribute("aria-expanded", "false");
          await action.focus();
          await page.keyboard.press("Tab");
          await expect(nativeMenu).toBeFocused();
          await expect(metadata).toBeHidden();
          await page.keyboard.press("Tab");
          await expect(pencil).toBeFocused();
        }
      }
      await expect(sidebar.getByRole("button", { name: /^Mark / })).toHaveCount(
        2,
      );
      for (const { group, title, accessory, activity } of headers) {
        const mark = group.getByRole("button", { name: accessory });
        const actions = group.getByRole("button", {
          name: `Actions for ${title}`,
        });
        const time = group.getByText(activity, { exact: true });
        await mark.press("Enter");
        await expect(mark).toHaveAttribute("aria-pressed", "true");
        await actions.focus();
        await page.evaluate(() =>
          window.fixtureSoloRegion.showHeaderMetadata(false),
        );
        await expect(time).toHaveCount(0);
        await expect.soft(actions).toBeFocused();
        await expect.soft(mark).toHaveAttribute("aria-pressed", "true");
        await actions.focus();
        await page.evaluate(() =>
          window.fixtureSoloRegion.showHeaderMetadata(true),
        );
        await expect(time).toHaveCount(1);
        await expect(actions).toBeFocused();
        await expect(mark).toHaveAttribute("aria-pressed", "true");
        await actions.press("Enter");
        const menu = page.getByRole("menu");
        await expect(menu).toBeVisible();
        await page.evaluate(() =>
          window.fixtureSoloRegion.showHeaderMetadata(false),
        );
        await expect(time).toHaveCount(0);
        await expect(menu).toBeVisible();
        await page.evaluate(() =>
          window.fixtureSoloRegion.showHeaderMetadata(true),
        );
        await expect(time).toHaveCount(1);
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
      }
      const work = headers[0].group;
      const workActions = work.getByRole("button", {
        name: "Actions for Work",
      });
      const workTitle = work.getByRole("button", { name: "Work", exact: true });
      await workTitle.hover();
      await workActions.click();
      const workMenu = page.getByRole("menu", { name: "Actions for Work" });
      const newDoc = workMenu.getByRole("menuitem", { name: "New doc" });
      await expect(newDoc).toBeVisible();
      await expect(
        workMenu.getByRole("menuitem", { name: "New chat" }),
      ).toBeVisible();
      // Start Escape inside the menu. A pointer click can leave focus outside it.
      await newDoc.focus();
      await expect(newDoc).toBeFocused();
      await newDoc.press("Escape");
      await expect(workMenu).toHaveCount(0);
      await expect(workTitle).toBeFocused();
      await sidebar.getByRole("button", { name: "Other", exact: true }).hover();
      await expect(workActions.locator("..")).toHaveCSS("opacity", "0");
      const channelGroup = headers[1].group;
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "24px";
      });
      await channelGroup
        .getByRole("button", { name: "Alpha", exact: true })
        .hover();
      await channelGroup
        .getByRole("button", { name: "Actions for Alpha" })
        .press("Enter");
      await expect(
        page.getByRole("menuitem", { name: "Log call" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      const channelTitle = channelGroup.getByText("Alpha", { exact: true });
      await expect
        .poll(() =>
          channelTitle.evaluate(
            (label) => label.clientWidth >= label.scrollWidth,
          ),
        )
        .toBe(true);
      await resize.press("ArrowRight");
      for (const { group, title, accessory, activity, create } of headers) {
        const pencil = group.getByRole("button", {
          name: `${create} in ${title}`,
        });
        await page.evaluate(() => {
          document.documentElement.style.fontSize = "16px";
        });
        await pencil.focus();
        await page.evaluate(() => {
          document.documentElement.style.fontSize = "32px";
        });
        await expect(pencil).toBeFocused();
        await resize.focus();
        await expect(pencil).toBeHidden();
        const label = group.getByText(title, { exact: true });
        const titleBox = await label.boundingBox();
        expect(titleBox.width, title).toBeGreaterThan(0);
        const signal = await group
          .getByRole("button", { name: accessory })
          .boundingBox();
        const time = await group
          .getByText(activity, { exact: true })
          .boundingBox();
        expect(
          Math.abs(signal.y + signal.height / 2 - time.y - time.height / 2),
        ).toBeLessThan(1);
        await page.evaluate(() =>
          window.fixtureSoloRegion.showHeaderMetadata(false),
        );
        await expect(group.getByText(activity, { exact: true })).toHaveCount(0);
        await expect(pencil).toBeHidden();
        await page.evaluate(() =>
          window.fixtureSoloRegion.showHeaderMetadata(true),
        );
        await expect(group.getByText(activity, { exact: true })).toHaveCount(1);
      }
    },
  );

  appTest(
    "keeps a channel menu hint hoverable and uses the action label for typeahead",
    async ({ page, app, browserName }) => {
      await page.clock.install();
      await page.goto(
        `${app.origin}/?solo-region-fixture&compose-workspaces&channel-menu-action`,
      );
      await openPage(page, "Messages");
      const trigger = page
        .locator('[data-solo-channel-group="alpha"]')
        .getByRole("button", { name: "Actions for Alpha" });
      const menu = page.getByRole("menu", { name: "Actions for Alpha" });
      const action = menu.getByRole("menuitem", { name: "Inspect catalog" });
      const hint = page.getByRole("tooltip", {
        name: "Inspect the catalog for this channel",
      });

      await trigger.press("Enter");
      await action.hover();
      if (browserName === "webkit") {
        // Playwright WebKit omits the delta Base UI uses for real movement.
        await action.dispatchEvent("pointermove", {
          movementX: 1,
          pointerType: "mouse",
        });
        await action.dispatchEvent("mousemove", { movementX: 1 });
      }
      await expect(action).toBeFocused();
      await expect(action).toHaveAccessibleDescription(
        "Inspect the catalog for this channel",
      );
      await hint.hover();
      // Let the focus reset and its deferred blur handler finish.
      await page.clock.runFor(500);
      await expect(action).toHaveAccessibleDescription(
        "Inspect the catalog for this channel",
      );
      await page.mouse.move(0, 0);
      await expect(hint).toBeHidden();
      await expect(menu).toBeVisible();

      await menu
        .getByRole("menuitem", { name: "View channel details" })
        .focus();
      await page.keyboard.press("i");
      await expect(action).toBeFocused();
      await expect(hint).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await expect(hint).toBeHidden();
      await expect(trigger).toBeFocused();
    },
  );

  appTest(
    "keeps the Actions trigger visible after closing channel creation",
    async ({ page, app }) => {
      await admitChatStarts(page);
      await page.goto(
        `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets&header-accessories&leading-header`,
      );
      await openPage(page, "Messages");
      const workspace = page.locator('[data-solo-workspace="work"]');
      const time = workspace.getByText("3m", { exact: true });
      const actions = workspace.getByRole("button", {
        name: "Actions for Work",
      });
      await workspace
        .getByRole("button", { name: "Work", exact: true })
        .hover();
      await expect(actions.locator("..")).toHaveCSS("opacity", "1");
      await actions.click();
      await page
        .getByRole("menuitem", { name: "New channel", exact: true })
        .click();
      const dialog = page.getByRole("dialog", {
        name: "Create a channel in Work",
      });
      await dialog
        .getByRole("button", { name: "Close channel creation" })
        .click();
      await page.mouse.move(0, 0);
      await expect(dialog).toBeHidden();
      await expect(actions).toBeFocused();
      await expect(time).toBeHidden();
      await expect(actions.locator("..")).toHaveCSS("opacity", "1");
    },
  );

  for (const hasTouch of [false, true]) {
    appTest.describe(hasTouch ? "touch metadata" : "pointer metadata", () => {
      const workspaceTitle = "Workspace planning and weekly status";
      const channelTitle = "channel-planning-and-weekly-status";
      appTest.use({
        hasTouch,
        savedSidebar: [{ id: "other", name: workspaceTitle, order: 1 }],
        channelNames: { alpha: "Alpha", beta: "Beta", gamma: channelTitle },
      });

      if (hasTouch) {
        // A real tap detects an always-visible action stealing the accessory's hit target.
        appTest(
          "keeps narrow touch headings on one line with the create action in Actions",
          async ({ page, app }) => {
            await admitChatStarts(page);
            await page.goto(
              `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets&header-accessories`,
            );
            await openPage(page, "Messages");
            const resize = page.getByRole("separator", {
              name: "Resize sidebar",
            });
            await resize.dblclick();
            await expect(resize).toHaveAttribute("aria-valuenow", "260");
            await page.evaluate(() => {
              document.documentElement.style.fontSize = "20px";
            });
            for (const [selector, title, accessory, create] of [
              [
                '[data-solo-workspace="work"]',
                "Work",
                "Mark Work workspace",
                "New doc",
              ],
              [
                '[data-solo-channel-group="alpha"]',
                "Alpha",
                "Mark Alpha channel",
                "Log call",
              ],
            ]) {
              const group = page.locator(selector);
              const mark = group.getByRole("button", { name: accessory });
              await mark.scrollIntoViewIfNeeded();
              const box = await mark.boundingBox();
              await page.touchscreen.tap(
                box.x + box.width / 2,
                box.y + box.height / 2,
              );
              await expect.soft(mark).toHaveAttribute("aria-pressed", "true");
              const actions = group.getByRole("button", {
                name: `Actions for ${title}`,
              });
              const actionsBox = await actions.boundingBox();
              const titleBox = await group
                .getByRole("button", { name: title, exact: true })
                .boundingBox();
              const actionCenter = actionsBox.y + actionsBox.height / 2;
              expect(actionCenter, title).toBeGreaterThan(titleBox.y);
              expect(actionCenter, title).toBeLessThan(
                titleBox.y + titleBox.height,
              );
              await expect(
                group.getByRole("button", { name: `${create} in ${title}` }),
              ).toBeHidden();
              await page.touchscreen.tap(
                actionsBox.x + actionsBox.width / 2,
                actionCenter,
              );
              await expect(actions).toHaveAttribute("aria-expanded", "true");
              await expect(
                page.getByRole("menuitem", { name: create }),
              ).toBeVisible();
              await page.keyboard.press("Escape");
            }
          },
        );
      }

      appTest(
        "keeps actions and accessories clear of long titles",
        async ({ page, app }) => {
          await admitChatStarts(page);
          await page.goto(
            `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets&header-accessories&leading-header&channel-header-accessory`,
          );
          await openPage(page, "Messages");
          const resize = page.getByRole("separator", {
            name: "Resize sidebar",
          });
          await resize.dblclick();
          await expect(resize).toHaveAttribute("aria-valuenow", "260");
          for (const [selector, title, activity, fontSize, create] of [
            [
              '[data-solo-workspace="other"]',
              workspaceTitle,
              "3m",
              "16px",
              "New doc",
            ],
            [
              '[data-solo-channel-group="gamma"]',
              channelTitle,
              "1d",
              "19px",
              "Log call",
            ],
          ]) {
            await page.evaluate((fontSize) => {
              document.documentElement.style.fontSize = fontSize;
            }, fontSize);
            const group = page.locator(selector);
            const heading = group.getByRole("button", {
              name: title,
              exact: true,
            });
            const label = heading.getByText(title, { exact: true });
            const time = group.getByText(activity, { exact: true });
            const pencil = group.getByRole("button", {
              name: `${create} in ${title}`,
            });
            const actions = group.getByRole("button", {
              name: `Actions for ${title}`,
            });
            await heading.scrollIntoViewIfNeeded();
            const rest = await label.boundingBox();
            if (!hasTouch) {
              await expect(time).toBeVisible();
              const timing = await time.boundingBox();
              await page.mouse.move(
                timing.x + timing.width / 2,
                timing.y + timing.height / 2,
              );
            }
            await expect(time).toBeHidden();
            await expect(actions.locator("..")).toHaveCSS("opacity", "1");
            expect(await label.boundingBox()).toEqual(rest);
            if (hasTouch) await expect(pencil).toBeHidden();
            else await expect(pencil).toBeVisible();
            const intersectsTitle = await label.evaluate((element) => {
              const label = element.getBoundingClientRect();
              const row = element.closest(".navigation-section-heading");
              return [
                ...row.querySelectorAll(
                  ".navigation-section-heading-trailing button",
                ),
              ].some((button) => {
                const control = button.getBoundingClientRect();
                return (
                  control.x < label.right &&
                  control.right > label.x &&
                  control.y < label.bottom &&
                  control.bottom > label.y
                );
              });
            });
            expect(intersectsTitle, title).toBe(false);
          }
        },
      );
    });
  }
  appTest(
    "shares the leading slot between a header action and disclosure",
    async ({ page, app }) => {
      await page.clock.install();
      await page.goto(
        `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets&header-accessories&leading-header`,
      );
      await openPage(page, "Messages");
      const sidebar = page.getByRole("complementary", { name: "Sidebar" });
      const resize = page.getByRole("separator", { name: "Resize sidebar" });
      await resize.dblclick();
      for (const [selector, title, icon] of [
        ['[data-solo-workspace="work"]', "Work", "cube-3d-sphere"],
        ['[data-solo-channel-group="alpha"]', "Alpha", "hash"],
      ]) {
        const group = sidebar.locator(selector);
        const heading = group.getByRole("button", { name: title, exact: true });
        const action = group.getByRole("button", { name: /open .* summary/i });
        const disclosure = group.getByRole("button", {
          name: /\b(items|docs)\b/i,
        });
        const marker = heading.locator(`:scope > svg.tabler-icon-${icon}`);
        await expect(marker).toHaveCount(1);
        await expect(marker).toBeVisible();
        await expect(heading).toHaveText(title);
        if ((await disclosure.getAttribute("aria-expanded")) === "true") {
          await disclosure.click();
        }
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");
        await heading.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        await resize.focus();
        await expect(action).toHaveCSS("opacity", "1");
        await expect(disclosure).toHaveCSS("opacity", "0");
        const titleBox = await heading.boundingBox();
        const leadingBox = await action.boundingBox();
        await heading.hover();
        await expect(action).toHaveCSS("opacity", "0");
        await expect(disclosure).toHaveCSS("opacity", "1");
        await expect(marker).toBeVisible();
        expect(await disclosure.boundingBox()).toEqual(leadingBox);
        expect(await heading.boundingBox()).toEqual(titleBox);
        const anchor = group.locator("[data-fixture-summary-anchor]");
        await expect(anchor).toHaveCount(1);
        await expect(anchor.getByRole("button")).toHaveCount(2);
        await disclosure.hover();
        await expect(anchor).toHaveAttribute("data-hovered", "true");
        await page.clock.runFor(1_000);
        await expect(
          page.getByRole("tooltip").filter({
            hasText: await disclosure.getAttribute("aria-label"),
          }),
        ).toHaveCount(0);
        await heading.hover();
        await expect(anchor).not.toHaveAttribute("data-hovered");
        await disclosure.click();
        await expect(disclosure).toHaveAttribute("aria-expanded", "true");
        await disclosure.click();
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");

        await page.mouse.move(0, 0);
        await heading.focus();
        await page.keyboard.press("Shift+Tab");
        await expect(disclosure).toBeFocused();
        await expect(disclosure).toHaveCSS("opacity", "1");
        await page.keyboard.press("Shift+Tab");
        await expect(action).toBeFocused();
        await expect(action).toHaveCSS("opacity", "1");
        await expect(disclosure).toHaveCSS("opacity", "0");
        await page.keyboard.press("Enter");
        await expect(action).toHaveAccessibleName(`Reopen ${title} summary`);
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");

        await group
          .getByRole("button", { name: `Actions for ${title}` })
          .press("Enter");
        await page
          .getByRole("menuitem", { name: `Reopen ${title} summary` })
          .click();
        await expect(action).toHaveAccessibleName(`Open ${title} summary`);
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");
        await expect(heading).not.toHaveAttribute("data-selected");
      }
      for (const [selector, title, icon] of [
        ['[data-solo-workspace="other"]', "Other", undefined],
        ['[data-solo-channel-group="gamma"]', "Gamma", "hash"],
      ]) {
        const heading = sidebar
          .locator(selector)
          .getByRole("button", { name: title, exact: true });
        const marker = heading.locator(":scope > svg");
        await heading.hover();
        if (icon) {
          await expect(marker).toHaveClass(new RegExp(`tabler-icon-${icon}`));
          await expect(marker).toBeVisible();
        } else {
          await expect(marker).toHaveCount(0);
        }
        await expect(heading).toHaveText(title);
      }
      await expect(resize).toHaveAttribute("aria-valuenow", "260");
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "32px";
      });
      const workspaceTitle = sidebar
        .getByRole("button", { name: "Work", exact: true })
        .getByText("Work", { exact: true });
      await expect
        .poll(() =>
          workspaceTitle.evaluate(
            (label) => label.clientWidth >= label.scrollWidth,
          ),
        )
        .toBe(true);
    },
  );

  appTest.describe("touch workspace header", () => {
    appTest.use({ hasTouch: true });

    appTest(
      "opens the leading action after a workspace drag",
      async ({ page, app }) => {
        await page.goto(
          `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets&header-accessories&leading-header`,
        );
        await openPage(page, "Messages");
        const workspace = page.locator('[data-solo-workspace="work"]');
        const title = workspace.getByRole("button", {
          name: "Work",
          exact: true,
        });
        const leading = workspace.getByRole("button", {
          name: /open work summary/i,
        });
        await title.scrollIntoViewIfNeeded();
        const box = await title.boundingBox();
        if (!box) throw new Error("Workspace title is missing");
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 40, y);
        await expect(page.locator("[data-section-dragging]")).toHaveCount(1);
        await page.keyboard.press("Escape");
        await page.mouse.up();
        await expect(page.locator("[data-section-dragging]")).toHaveCount(0);
        await leading.tap();
        await expect(leading).toHaveAccessibleName("Reopen Work summary");
        await expect(title).not.toHaveAttribute("data-selected");
      },
    );
  });

  appTest.describe("workspace move focus", () => {
    appTest.use({
      soloChannels: ["beta", "gamma"],
      ownSoloChannels: ["beta", "gamma"],
    });

    appTest(
      "shows the focused disclosure after a pointer move into a closed workspace",
      async ({ page, app }) => {
        await page.goto(
          `${app.origin}/?solo-region-fixture&compose-workspaces&workspace-hit-targets&leading-header`,
        );
        await openPage(page, "Messages");
        const sidebar = page.getByRole("complementary", { name: "Sidebar" });
        const workspace = sidebar.locator('[data-solo-workspace="work"]');
        const disclosure = workspace.getByRole("button", {
          name: /docs and chats in Work/,
        });
        const chat = sidebar.getByRole("button", {
          name: "Gamma",
          exact: true,
        });
        await expect(
          workspace.getByRole("button", { name: /open work summary/i }),
        ).toHaveCount(1);
        await expect(disclosure).toHaveAttribute("aria-expanded", "true");
        await disclosure.click();
        await chat.click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "Move to", exact: true })
          .hover();
        await page.getByRole("menuitem", { name: "Work", exact: true }).click();
        await page.mouse.move(0, 0);
        await expect(disclosure).toBeFocused();
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");
        await expect(disclosure).toHaveCSS("opacity", "1");
        await expect(chat).toBeHidden();
        await page.keyboard.press("Enter");
        await expect(
          workspace.getByRole("button", { name: "Gamma", exact: true }),
        ).toBeVisible();
      },
    );
  });
});

appTest.describe("Focus", () => {
  appTest.use({
    enabledPlugins: ["buzz.focus"],
    channelWriteKinds: [9],
  });

  // The shell enables its shortcut only while the sidebar's trigger is mounted.
  appTest(
    "keeps the New shortcut when Solo has no rows",
    async ({ page, app }) => {
      await page.goto(app.origin);
      await openPage(page, "Messages");
      const solo = page.locator('[data-sidebar-section="solo"]');
      const team = page.locator('[data-sidebar-section="channels"]');
      await expect(team).toBeVisible();
      await expect(solo.locator("[data-solo-destination-id]")).toHaveCount(0);
      await page.keyboard.press("Alt+f");
      await expect(page.getByText(/^Focusing until/)).toBeVisible();
      await expect(team).toHaveCount(0);
      const modifier = await page.evaluate(() =>
        /Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control",
      );
      await page.keyboard.press(`${modifier}+n`);
      await expect(
        page.getByRole("menuitem", { name: "New chat", exact: true }),
      ).toBeVisible();
    },
  );
});

// Tiles wrap in a real grid: an empty wrapper takes a cell only in layout.
appTest.describe("Team-row tiles", () => {
  appTest.use({
    channelIds: ["alpha", "beta", "gamma", "delta"],
    channelNames: {
      alpha: "Alpha",
      beta: "Beta",
      gamma: "Gamma",
      delta: "Delta",
    },
  });

  appTest(
    "draw a Team-row channel as a plain tile with its group's dot in icons",
    async ({ page, app }) => {
      await page.goto(
        `${app.origin}/?solo-region-fixture&team-row-channel-group&team-row-tiles`,
      );
      await openPage(page, "Messages");
      const team = page.locator('[data-sidebar-section="channels"]');
      const alpha = team.locator('button[data-channel-id="alpha"]');
      // The list keeps the group on the row.
      await expect(
        page.locator('[data-team-row-channel-group="alpha"]'),
      ).toBeVisible();
      await clickSidebarHeadingAction(moreActionsButton(page, "Team"));
      await expect(openMenu(page, "More actions for Team")).toBeVisible();
      await page.getByRole("menuitemradio", { name: "Icons" }).click();
      await closeMenus(page);
      await expect(team.locator('[data-card-display="icons"]')).toBeAttached();

      // The tile has no room for the group: none of it mounts.
      await expect(page.locator("[data-team-row-channel-group]")).toHaveCount(
        0,
      );
      await expect(page.locator("[data-solo-channel-group]")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Toggle alpha items" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Channel item" }),
      ).toHaveCount(0);
      // Its dot sits on the tile's lower half and says why.
      await expect(alpha).toHaveAccessibleDescription("2 items to review");
      const dot = team.locator("[data-tile-attention]");
      await expect(dot).toHaveCount(1);
      const tile = await alpha.boundingBox();
      const mark = await dot.boundingBox();
      expect(mark.x + mark.width / 2).toBeGreaterThan(tile.x + tile.width / 2);
      expect(mark.y + mark.height / 2).toBeGreaterThan(
        tile.y + tile.height / 2,
      );
      expect(mark.x + mark.width).toBeLessThanOrEqual(tile.x + tile.width + 1);
      await alpha.hover();
      await expect(page.getByRole("tooltip")).toHaveText(
        "Alpha · 2 items to review",
      );

      // A hidden row leaves no cell: every grid cell holds a tile.
      await expect(team.locator('button[data-channel-id="beta"]')).toHaveCount(
        0,
      );
      const cells = team.locator("[data-card-row]");
      for (const cell of await cells.all())
        if (await cell.isVisible())
          await expect(cell.locator("button[data-channel-id]")).toHaveCount(1);
      // Tab leaves the tile for the next one, not a hidden group control.
      await alpha.focus();
      await page.keyboard.press("Tab");
      await expect(
        team.locator('button[data-channel-id="delta"]'),
      ).toBeFocused();
    },
  );
});

appTest.describe("Team-row tiles in a clipped card", () => {
  const ids = Array.from(
    { length: 12 },
    (_, index) => `c${String(index + 1).padStart(2, "0")}`,
  );
  appTest.use({
    channelIds: ids,
    channelNames: Object.fromEntries(ids.map((id) => [id, `Room ${id}`])),
  });

  const team = (page) => page.locator('[data-sidebar-section="channels"]');
  const grip = (page) => page.getByRole("separator", { name: "Resize Team" });
  const showAs = async (page, layout) => {
    await clickSidebarHeadingAction(moreActionsButton(page, "Team"));
    await expect(openMenu(page, "More actions for Team")).toBeVisible();
    await page.getByRole("menuitemradio", { name: layout }).click();
    await closeMenus(page);
  };
  // Load the Team card with one row hidden by a contribution, in icons.
  const hiding = async (page, app, index) => {
    await page.goto(`${app.origin}/?solo-region-fixture&team-row-tiles`);
    await openPage(page, "Messages");
    const order = await team(page)
      .locator("[data-card-row] button[data-channel-id]")
      .evaluateAll((buttons) =>
        buttons.map((button) => button.dataset.channelId),
      );
    expect(order).toHaveLength(ids.length);
    const hidden = order[index];
    await page.goto(
      `${app.origin}/?solo-region-fixture&team-row-tiles&team-row-hide=${hidden}`,
    );
    await openPage(page, "Messages");
    await expect(
      team(page).locator(`button[data-channel-id="${hidden}"]`),
    ).toHaveCount(0);
    if (!(await team(page).locator('[data-card-display="icons"]').count()))
      await showAs(page, "Icons");
    await expect(
      team(page).locator('[data-card-display="icons"]'),
    ).toBeAttached();
    return hidden;
  };
  // Every tile the card shows lies inside its edge and takes focus; every
  // tile past it is inert. Returns how many show.
  const shownTiles = (page) =>
    team(page)
      .locator("[data-card-rows]")
      .evaluate((list) => {
        const edge = list.getBoundingClientRect();
        const problems = [];
        let shown = 0;
        for (const row of list.querySelectorAll("[data-card-row]")) {
          const button = row.querySelector("button[data-channel-id]");
          if (!button) continue;
          const id = button.dataset.channelId;
          const box = row.getBoundingClientRect();
          if (row.hasAttribute("data-card-clipped")) {
            if (!row.inert)
              problems.push(`${id} is past the edge but focusable`);
            continue;
          }
          shown += 1;
          if (row.inert) problems.push(`${id} shows but is inert`);
          if (box.bottom > edge.bottom + 1 || box.top < edge.top - 1)
            problems.push(`${id} shows but is cut by the edge`);
        }
        return { shown, problems };
      });

  appTest(
    "a hidden seventh tile leaves the default edge on a whole line",
    async ({ page, app }) => {
      await hiding(page, app, 6);
      await expect
        .poll(async () => (await shownTiles(page)).problems)
        .toEqual([]);
      await expect(grip(page)).toHaveAttribute(
        "aria-valuemax",
        String(ids.length - 1),
      );
      const { shown } = await shownTiles(page);
      // The default shows at least seven, rounded up to fill their line.
      expect(shown).toBeGreaterThanOrEqual(7);
      expect(shown).toBeLessThan(ids.length - 1);
      await expect(grip(page)).toHaveAttribute("aria-valuenow", String(shown));
    },
  );

  appTest(
    "a hidden first tile keeps the grip's minimum on the first line",
    async ({ page, app }) => {
      await hiding(page, app, 0);
      const handle = grip(page);
      await handle.focus();
      // Step up until the card stops shrinking.
      let previous = "";
      for (let step = 0; step < ids.length; step++) {
        const now = await handle.getAttribute("aria-valuenow");
        if (now === previous) break;
        previous = now ?? "";
        await handle.press("ArrowUp");
        await expect(handle).not.toHaveAttribute("data-resizing");
      }
      await expect
        .poll(async () => (await shownTiles(page)).problems)
        .toEqual([]);
      const { shown } = await shownTiles(page);
      expect(shown).toBeGreaterThan(0);
      await expect(handle).toHaveAttribute("aria-valuenow", String(shown));
    },
  );

  appTest("a list still counts every row", async ({ page, app }) => {
    await page.goto(
      `${app.origin}/?solo-region-fixture&team-row-tiles&team-row-hide=c01`,
    );
    await openPage(page, "Messages");
    await expect(team(page).locator('[data-card-display="icons"]')).toHaveCount(
      0,
    );
    await expect(grip(page)).toHaveAttribute(
      "aria-valuemax",
      String(ids.length),
    );
  });
});
